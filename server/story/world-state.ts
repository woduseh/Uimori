import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { chatEndpoints } from '#contracts';
import { chatOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { illustrationProfileNameKey } from '../../core/illustration-profiles.js';
import { generationFromModel } from '../../core/model-capabilities.js';
import { modelRequestFields } from '../../core/model-request-fields.js';
import { modelTimeoutMs, workspaceModelRef } from '../../core/product.js';
import {
  executeProvider,
  ProviderContractError,
  type ProviderExecutionOptions,
  type ProviderRequest,
  transportConnection,
} from '../../core/transport.js';
import {
  type ChatWorldState,
  emptyChatWorldState,
  type WorldCharacterState,
  type WorldGoalItem,
} from '../../core/world-state.js';
import type { RunSnapshot } from '../../core/types.js';
import { AppError } from '../app-errors.js';
import {
  illustrationReferenceCandidates,
  illustrationReferences,
  updateIllustrationReferences,
} from '../illustration/illustration-settings.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import { captureSceneCheckpointInTransaction } from '../chat/scene-tree.js';
import type { Store } from '../store.js';

type Options = Pick<
  ProviderExecutionOptions,
  'resolveCredential' | 'executeCodex' | 'vertexRequestTier'
> & {
  signal: AbortSignal;
  track: (work: Promise<void>) => void;
  publish: (chatId: string) => void;
};

const WORLD_STATE_CONTRACT = [
  'Extract the current story world status snapshot from the recent interactive fiction scenes for the World Hub UI.',
  'Return strictly a single JSON object (no markdown fences, no commentary):',
  '{"time": string, "location": string, "summary": string, "goals": [{"text": string, "done": boolean}], "characters": [{"name": string, "role": string, "location": string, "outfit": string, "outfitPrompt"?: string, "relation": string, "affection": string, "mood": string, "note": string}]}',
  'Rules:',
  "- Write human-readable fields concisely in the story's primary language (defaulting to Korean if unclear).",
  '- When a character has a concrete outfit, also set "outfitPrompt" to concise lowercase English visual tags/phrases suitable for illustration prompts (omit or leave empty if unclear).',
  '- Include all active or recently relevant characters and current story goals/threads.',
  '- Record only facts supported by the scenes or existing state; keep each field clear and scannable.',
].join('\n');

function sanitizeCharacters(raw: unknown): WorldCharacterState[] {
  if (!Array.isArray(raw)) return [];
  const out: WorldCharacterState[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 120) : '';
    if (!name) continue;
    const outfitPrompt =
      typeof obj.outfitPrompt === 'string' ? obj.outfitPrompt.trim().slice(0, 1_000) : '';
    out.push({
      id:
        typeof obj.id === 'string' && obj.id.trim()
          ? obj.id.trim().slice(0, 100)
          : randomUUID().slice(0, 12),
      name,
      role: typeof obj.role === 'string' ? obj.role.trim().slice(0, 200) : '',
      location: typeof obj.location === 'string' ? obj.location.trim().slice(0, 240) : '',
      outfit: typeof obj.outfit === 'string' ? obj.outfit.trim().slice(0, 1_000) : '',
      ...(outfitPrompt ? { outfitPrompt } : {}),
      relation: typeof obj.relation === 'string' ? obj.relation.trim().slice(0, 240) : '',
      affection: typeof obj.affection === 'string' ? obj.affection.trim().slice(0, 300) : '',
      mood: typeof obj.mood === 'string' ? obj.mood.trim().slice(0, 300) : '',
      note: typeof obj.note === 'string' ? obj.note.trim().slice(0, 2_000) : '',
      ...(typeof obj.portraitUrl === 'string' && obj.portraitUrl.startsWith('/api/')
        ? { portraitUrl: obj.portraitUrl }
        : {}),
    });
    if (out.length >= 100) break;
  }
  return out;
}

function sanitizeGoals(raw: unknown): WorldGoalItem[] {
  if (!Array.isArray(raw)) return [];
  const out: WorldGoalItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const goalText = typeof obj.text === 'string' ? obj.text.trim().slice(0, 500) : '';
    if (!goalText) continue;
    out.push({
      id:
        typeof obj.id === 'string' && obj.id.trim()
          ? obj.id.trim().slice(0, 100)
          : randomUUID().slice(0, 12),
      text: goalText,
      done: Boolean(obj.done),
    });
    if (out.length >= 100) break;
  }
  return out;
}

function attachPortraits(store: Store, chatId: string, state: ChatWorldState): ChatWorldState {
  const candidates = illustrationReferenceCandidates(store, chatId);
  if (!candidates.length || !state.characters.length) return state;
  const refs = illustrationReferences(store, chatId);
  const byProfileName = new Map(
    refs.characterProfiles
      .filter((p) => p.referenceRef)
      .map((p) => [
        illustrationProfileNameKey(p.name),
        candidates.find((c) => c.id === p.referenceRef)?.url,
      ])
  );
  return {
    ...state,
    characters: state.characters.map((character) => {
      if (character.portraitUrl) return character;
      const key = illustrationProfileNameKey(character.name);
      const fromProfile = byProfileName.get(key);
      if (fromProfile) return { ...character, portraitUrl: fromProfile };
      const byAsset = candidates.find(
        (asset) =>
          illustrationProfileNameKey(asset.actor || asset.title).includes(key) ||
          key.includes(illustrationProfileNameKey(asset.actor || asset.title))
      );
      return byAsset ? { ...character, portraitUrl: byAsset.url } : character;
    }),
  };
}

function syncOutfitsToIllustrationProfiles(
  store: Store,
  chatId: string,
  characters: WorldCharacterState[]
): void {
  const outfitsByName = new Map(
    characters
      .map((c) => {
        const prompt = c.outfitPrompt?.trim() || c.outfit.trim();
        return prompt ? ([illustrationProfileNameKey(c.name), prompt] as const) : null;
      })
      .filter((entry): entry is readonly [string, string] => entry !== null)
  );
  if (!outfitsByName.size) return;
  const refs = illustrationReferences(store, chatId);
  if (!refs.characterProfiles.length) return;
  let changed = false;
  const nextChatProfiles = [...refs.chatCharacterProfiles];
  for (const profile of refs.characterProfiles) {
    const outfitText = outfitsByName.get(illustrationProfileNameKey(profile.name));
    if (!outfitText) continue;
    const existingSlot = profile.outfits?.find(
      (slot) =>
        slot.prompt.trim().toLowerCase() === outfitText.toLowerCase() ||
        slot.id === 'world-current' ||
        slot.label === '현재 착장'
    );
    const slotId = existingSlot?.id ?? 'world-current';
    const nextOutfits = existingSlot
      ? (profile.outfits ?? []).map((slot) => {
          if (slot.id !== slotId) return slot;
          if (slot.prompt.trim().toLowerCase() === outfitText.toLowerCase()) return slot;
          const { parts: _staleParts, ...rest } = slot;
          return { ...rest, prompt: outfitText };
        })
      : [...(profile.outfits ?? []), { id: slotId, label: '현재 착장', prompt: outfitText }];
    if (
      profile.activeOutfitId === slotId &&
      existingSlot &&
      existingSlot.prompt.trim() === outfitText
    ) {
      continue;
    }
    const updated = { ...profile, outfits: nextOutfits, activeOutfitId: slotId };
    const idx = nextChatProfiles.findIndex((p) => p.id === profile.id);
    if (idx >= 0) nextChatProfiles[idx] = updated;
    else nextChatProfiles.push(updated);
    changed = true;
  }
  if (!changed) return;
  try {
    updateIllustrationReferences(
      store,
      chatId,
      {
        expectedRevision: refs.revision,
        references: refs.references,
        chatCharacterProfiles: nextChatProfiles,
      },
      { allowUnavailableReferences: true }
    );
  } catch {}
}

export function readChatWorldState(store: Store, chatId: string): ChatWorldState {
  store.chat(chatId);
  const row = store.db
    .prepare('SELECT revision, body, updated_at FROM chat_world_state WHERE chat_id=?')
    .get(chatId) as { revision: number; body: string; updated_at: string } | undefined;
  if (!row) return emptyChatWorldState();
  const parsed = JSON.parse(row.body) as Partial<ChatWorldState>;
  return attachPortraits(store, chatId, {
    revision: Number(row.revision),
    time: typeof parsed.time === 'string' ? parsed.time : '',
    location: typeof parsed.location === 'string' ? parsed.location : '',
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    goals: sanitizeGoals(parsed.goals),
    characters: sanitizeCharacters(parsed.characters),
    injectInPrompt: parsed.injectInPrompt !== false,
    updatedAt: row.updated_at,
  });
}

export function freezeWorldStateForPrompt(
  store: Store,
  chatId: string
): RunSnapshot['worldState'] | undefined {
  const state = readChatWorldState(store, chatId);
  if (state.revision === 0 || !state.injectInPrompt) return undefined;
  const goals = state.goals
    .filter((g) => g.text.trim())
    .map((g) => ({ text: g.text.trim(), done: g.done }));
  const characters = state.characters
    .filter((c) => c.name.trim())
    .map((c) => ({
      name: c.name.trim(),
      ...(c.role.trim() ? { role: c.role.trim() } : {}),
      ...(c.location.trim() ? { location: c.location.trim() } : {}),
      ...(c.outfit.trim() ? { outfit: c.outfit.trim() } : {}),
      ...(c.relation.trim() ? { relation: c.relation.trim() } : {}),
      ...(c.affection.trim() ? { affection: c.affection.trim() } : {}),
      ...(c.mood.trim() ? { mood: c.mood.trim() } : {}),
      ...(c.note.trim() ? { note: c.note.trim() } : {}),
    }));
  if (
    !state.time.trim() &&
    !state.location.trim() &&
    !state.summary.trim() &&
    !goals.length &&
    !characters.length
  ) {
    return undefined;
  }
  return {
    ...(state.time.trim() ? { time: state.time.trim() } : {}),
    ...(state.location.trim() ? { location: state.location.trim() } : {}),
    ...(state.summary.trim() ? { summary: state.summary.trim() } : {}),
    ...(goals.length ? { goals } : {}),
    ...(characters.length ? { characters } : {}),
  };
}

export function saveChatWorldState(
  store: Store,
  chatId: string,
  value: unknown,
  options: { syncOutfits?: boolean; partial?: boolean } = {}
): ChatWorldState {
  const body = record(value);
  fields(body, [
    'expectedRevision',
    'time',
    'location',
    'summary',
    'goals',
    'characters',
    'injectInPrompt',
  ]);
  const expectedRevision = number(body.expectedRevision, 'expectedRevision', 0);
  const injectInPromptInput =
    typeof body.injectInPrompt === 'boolean' ? body.injectInPrompt : undefined;
  const partial = options.partial === true;

  return store.transaction(() => {
    store.writableChat(chatId);
    const current = readChatWorldState(store, chatId);
    if (current.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
    const prevById = new Map(current.characters.map((c) => [c.id, c]));
    const prevByName = new Map(
      current.characters.map((c) => [illustrationProfileNameKey(c.name), c])
    );
    const characters =
      partial && body.characters === undefined
        ? current.characters
        : sanitizeCharacters(body.characters).map((character) => {
            const prev =
              prevById.get(character.id) ??
              prevByName.get(illustrationProfileNameKey(character.name));
            if (
              prev &&
              character.outfitPrompt &&
              character.outfit !== prev.outfit &&
              character.outfitPrompt === (prev.outfitPrompt ?? '')
            ) {
              const { outfitPrompt: _stalePrompt, ...rest } = character;
              return rest;
            }
            return character;
          });
    const nextBody = {
      time:
        partial && body.time === undefined
          ? current.time
          : text(body.time ?? '', 'time', 400, true).trim(),
      location:
        partial && body.location === undefined
          ? current.location
          : text(body.location ?? '', 'location', 400, true).trim(),
      summary:
        partial && body.summary === undefined
          ? current.summary
          : text(body.summary ?? '', 'summary', 8_000, true).trim(),
      goals: partial && body.goals === undefined ? current.goals : sanitizeGoals(body.goals),
      characters,
      injectInPrompt: injectInPromptInput ?? current.injectInPrompt,
    };
    const nextRevision = current.revision + 1;
    const now = new Date().toISOString();
    store.db
      .prepare(
        'INSERT INTO chat_world_state(chat_id,revision,body,updated_at) VALUES(?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,body=excluded.body,updated_at=excluded.updated_at'
      )
      .run(chatId, nextRevision, JSON.stringify(nextBody), now);
    if (options.syncOutfits !== false) {
      syncOutfitsToIllustrationProfiles(store, chatId, nextBody.characters);
    }
    const headRevision = store.chat(chatId).headRevision;
    if (headRevision) {
      captureSceneCheckpointInTransaction(store, chatId, headRevision);
    }
    store.event(chatId, 'world-state.updated', chatId, { notify: false });
    return readChatWorldState(store, chatId);
  });
}

export function captureWorldState(store: Store, chatId: string): ChatWorldState | undefined {
  const state = readChatWorldState(store, chatId);
  return state.revision > 0 ? state : undefined;
}

export function restoreWorldState(store: Store, chatId: string, value: unknown): void {
  if (value === undefined || value === null) return;
  const obj = record(value);
  saveChatWorldState(
    store,
    chatId,
    {
      expectedRevision: 0,
      time: typeof obj.time === 'string' ? obj.time : '',
      location: typeof obj.location === 'string' ? obj.location : '',
      summary: typeof obj.summary === 'string' ? obj.summary : '',
      goals: obj.goals ?? [],
      characters: obj.characters ?? [],
      injectInPrompt: obj.injectInPrompt !== false,
    },
    { syncOutfits: false }
  );
}

export function parseRefreshedWorldState(raw: string) {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/iu);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new HttpError(502, 'World state refresh output was not valid JSON');
  }
  const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(502, 'World state refresh output was not a JSON object');
  }
  return {
    time: typeof parsed.time === 'string' ? parsed.time.trim().slice(0, 400) : '',
    location: typeof parsed.location === 'string' ? parsed.location.trim().slice(0, 400) : '',
    summary: typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 8_000) : '',
    goals: sanitizeGoals(parsed.goals),
    characters: sanitizeCharacters(parsed.characters),
  };
}

export function worldStateRoutes(app: FastifyInstance, store: Store, options: Options) {
  registerEndpoint(app, chatEndpoints.readWorldState, chatOperations.readWorldState, ({ chatId }) =>
    readChatWorldState(store, chatId)
  );

  registerEndpoint(
    app,
    chatEndpoints.saveWorldState,
    chatOperations.saveWorldState,
    ({ chatId, ...body }) => {
      const saved = saveChatWorldState(store, chatId, body);
      options.publish(chatId);
      return saved;
    }
  );

  registerEndpoint(
    app,
    chatEndpoints.refreshWorldState,
    chatOperations.refreshWorldState,
    async ({ chatId }, _request, reply) => {
      const chat = store.chat(chatId);
      const history = store.history(chat.headRevision);
      if (!history.length) throw new HttpError(400, 'Chat has no scenes to analyze');
      const current = readChatWorldState(store, chatId);

      const workspace = promptWorkspace(store);
      const selected =
        workspaceModelRef(workspace, 'script') ??
        workspaceModelRef(workspace, 'context') ??
        workspaceModelRef(workspace, 'main');
      if (!selected) throw new AppError(409, 'MODEL_REQUIRED', { role: 'script' });
      const model = store.product.modelSnapshot(selected.id, 'script');

      const budget = contextBudgetForModel(model);
      const totalCharBudget = Math.min(
        240_000,
        Math.max(36_000, Math.floor((budget.inputTokenLimit || 32_000) * 1.4))
      );
      const selectedScenes = history.slice(-32);
      const perSceneCap = Math.max(60_000, Math.floor(totalCharBudget / 4));
      const formattedRecent: string[] = [];
      let usedRecentChars = 0;
      for (let i = selectedScenes.length - 1; i >= 0; i--) {
        const scene = selectedScenes[i]!;
        let textSlice = scene.text;
        if (textSlice.length > perSceneCap) {
          const headLen = Math.floor(perSceneCap * 0.45);
          const tailLen = perSceneCap - headLen;
          textSlice = `${textSlice.slice(0, headLen)}\n…\n${textSlice.slice(-tailLen)}`;
        }
        const entry = `[Scene ${i + 1}]\n${textSlice}`;
        if (formattedRecent.length > 0 && usedRecentChars + entry.length + 2 > totalCharBudget)
          break;
        formattedRecent.push(entry);
        usedRecentChars += entry.length + 2;
      }
      const recentScenes = formattedRecent.reverse().join('\n\n');
      const contextSummary =
        store.context.current(chatId)?.checkpoint?.plan.summary?.trim() || null;

      const input: ProviderRequest = {
        role: 'script',
        ...modelRequestFields(model),
        generation: generationFromModel(model),
        contextBudget: budget,
        stable: { contract: WORLD_STATE_CONTRACT, tools: [] },
        input: {
          task: JSON.stringify({
            chatTitle: chat.title,
            ...(contextSummary ? { contextSummary } : {}),
            previousState: current.revision > 0 ? current : null,
            recentScenes,
          }),
          controls: {},
        },
      };

      const disconnected = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) disconnected.abort();
      };
      reply.raw.on('close', onClose);
      const timeoutMs = modelTimeoutMs(model);
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([options.signal, disconnected.signal, timeout]);
      const authorize = () => {
        if (signal.aborted) throw new HttpError(408, 'World state refresh cancelled');
        store.product.authorize(model.connection);
      };

      const work = (async () => {
        let attemptId: string | undefined;
        let finished = false;
        try {
          authorize();
          const result = await executeProvider(transportConnection(model.connection), input, {
            ...options,
            signal,
            timeoutMs,
            beforeTurn: authorize,
            onWire: (wire) => {
              authorize();
              attemptId = store.product.startAttempt(chatId, null, null, wire, {
                kind: 'status',
                retainContent: false,
              });
            },
          });
          if (attemptId) store.product.finishAttempt(attemptId, result);
          finished = true;
          if (timeout.aborted) throw new HttpError(504, 'World state refresh timed out');
          authorize();
          if (result.status !== 'completed' || !result.text.trim()) {
            throw new HttpError(502, 'World state refresh returned empty output');
          }
          const next = parseRefreshedWorldState(result.text);
          const latest = readChatWorldState(store, chatId);
          const saved = saveChatWorldState(store, chatId, {
            expectedRevision: latest.revision,
            injectInPrompt: latest.injectInPrompt,
            ...next,
          });
          options.publish(chatId);
          return saved;
        } catch (error) {
          if (attemptId && !finished) {
            store.product.finishAttempt(attemptId, uncertainAttemptResult(signal.aborted));
          }
          throw error;
        }
      })();

      options.track(
        work.then(
          () => {},
          () => {}
        )
      );
      try {
        return await work;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (error instanceof ProviderContractError) {
          throw new HttpError(502, 'World state refresh failed');
        }
        throw error;
      } finally {
        reply.raw.off('close', onClose);
      }
    }
  );
}
