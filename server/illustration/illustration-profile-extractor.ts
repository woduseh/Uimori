import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { illustrationEndpoints } from '#contracts';
import { illustrationOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import {
  ILLUSTRATION_ADULT_FICTION_CONTEXT,
  ILLUSTRATION_CONTEXT_GUARD,
  promoteLegacyOutfitPrompt,
  sanitizeIllustrationRefusalReason,
  type IllustrationCharacterProfile,
  type IllustrationOutfitSlot,
} from '../../core/illustration.js';
import {
  ILLUSTRATION_CHARACTER_GENDERS,
  MAX_ILLUSTRATION_PROFILES,
  type IllustrationCharacterGender,
} from '../../core/illustration-profiles.js';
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
import { isVisibilityRuleAllowed } from '../../core/visibility-rule.js';
import { AppError } from '../app-errors.js';
import { resolvePackageProfile } from '../library/package-features.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import { HttpError } from '../request-validation.js';
import { resolveVisibleContextForChat } from '../story/narrative-context.js';
import type { Store } from '../store.js';

type Options = Pick<ProviderExecutionOptions, 'resolveCredential' | 'executeCodex'> & {
  signal: AbortSignal;
  track: (work: Promise<void>) => void;
};

const EXTRACTOR_CONTRACT = [
  'Extract objective visual character sheets from the provided interactive fiction bot and persona cards for image generation (NovelAI V5 / ComfyUI Anima / Codex).',
  ILLUSTRATION_CONTEXT_GUARD,
  [
    'Return strictly a single JSON object (no markdown fences, no commentary):',
    '{"profiles": [{"name": string, "gender": "girl"|"boy"|"other", "appearance": string, "outfits": [{"label": string, "prompt": string}]}]}',
    'Rules:',
    '- Put immutable physical identity traits in `appearance` (lower-case English visual tags with spaces: hair color/length/style, eye color, build, distinctive permanent features). Do NOT put removable clothes in `appearance`.',
    '- Put distinct clothing sets in `outfits` (e.g. label "기본 복장", "교복", "사복", "잠옷") with concise lower-case English visual tags in `prompt` (headwear, tops, bottoms, legwear, footwear, accessories).',
    '- Extract all recurring visible characters (main bot character(s), supporting cast, and persona if described). Omit unstated traits rather than inventing contradictions.',
  ].join('\n'),
  ILLUSTRATION_ADULT_FICTION_CONTEXT,
].join('\n\n');

export function sanitizeExtractedIllustrationProfiles(raw: string): IllustrationCharacterProfile[] {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/iu);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new HttpError(502, 'Character profile extractor did not return valid JSON');
  }
  const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(502, 'Character profile extractor did not return a JSON object');
  }
  const rawProfiles = (parsed as { profiles?: unknown }).profiles;
  if (!Array.isArray(rawProfiles)) {
    throw new HttpError(502, 'Character profile extractor returned no profiles array');
  }
  const seen = new Set<string>();
  const profiles: IllustrationCharacterProfile[] = [];
  for (const entry of rawProfiles) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 200) : '';
    const appearance =
      typeof item.appearance === 'string' ? item.appearance.trim().slice(0, 4_000) : '';
    if (!name || !appearance) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const outfits: IllustrationOutfitSlot[] = [];
    if (Array.isArray(item.outfits)) {
      for (const rawSlot of item.outfits) {
        if (!rawSlot || typeof rawSlot !== 'object' || Array.isArray(rawSlot)) continue;
        const slot = rawSlot as Record<string, unknown>;
        const label = typeof slot.label === 'string' ? slot.label.trim().slice(0, 100) : '';
        const rawPrompt = typeof slot.prompt === 'string' ? slot.prompt.trim().slice(0, 2_000) : '';
        const prompt = promoteLegacyOutfitPrompt(rawPrompt, slot.parts, 2_000);
        if (!label || !prompt) continue;
        outfits.push({
          id: randomUUID().slice(0, 8),
          label,
          prompt,
        });
        if (outfits.length >= 16) break;
      }
    }
    const rawGender = typeof item.gender === 'string' ? item.gender.trim().toLowerCase() : '';
    const gender = (ILLUSTRATION_CHARACTER_GENDERS as readonly string[]).includes(rawGender)
      ? (rawGender as IllustrationCharacterGender)
      : undefined;
    profiles.push({
      id: randomUUID(),
      name,
      ...(gender ? { gender } : {}),
      appearance,
      ...(outfits.length ? { outfits, activeOutfitId: outfits[0].id } : {}),
    });
    if (profiles.length >= MAX_ILLUSTRATION_PROFILES) break;
  }
  return profiles;
}

export type IllustrationExtractorSource = {
  role: 'bot' | 'persona';
  title: string;
  description: string;
  personality: string;
  loreSnippet: string;
};

export function collectIllustrationExtractorSources(
  store: Store,
  chatId: string
): IllustrationExtractorSource[] {
  const resolved = resolvePackageProfile(store.product, store.profiles.get(chatId));
  let remainingChars = 120_000;
  const takeChars = (value: string, max: number) => {
    const budget = Math.max(0, Math.min(max, remainingChars));
    const sliced = value.slice(0, budget);
    remainingChars -= sliced.length;
    return sliced;
  };
  return (resolved.packageAttachments ?? []).flatMap((attachment) => {
    if (attachment.role !== 'bot' && attachment.role !== 'persona') return [];
    const pkg = resolved.packages?.find(
      (item) => item.id === attachment.id && item.revision === attachment.revision
    );
    if (!pkg) {
      const nw = resolved.nativeWork;
      if (
        attachment.role !== 'bot' ||
        !nw ||
        nw.id !== attachment.id ||
        nw.revision !== attachment.revision
      ) {
        return [];
      }
      const visibleCtx = resolveVisibleContextForChat(store, chatId, 'illustrator');
      const truthVisibleSet = new Set(visibleCtx?.visible.truthVisibleEpistemicIds ?? []);
      const description = takeChars(
        [nw.work.premiseMd.trim(), nw.work.worldMd.trim()].filter(Boolean).join('\n\n') ||
          nw.description,
        40_000
      );
      const loreLines: string[] = [];
      for (const entity of visibleCtx?.visible.entities ?? []) {
        if (remainingChars <= 0) break;
        const detail = [
          entity.summaryMd.trim(),
          entity.sceneBriefMd.trim(),
          entity.canonDetailMd.trim(),
          entity.projection.illustration?.appearanceMd?.trim(),
        ]
          .filter(Boolean)
          .join(' / ');
        if (!detail) continue;
        const sliced = takeChars(`${entity.name} (${entity.kind}): ${detail}`, 4_000);
        if (sliced) loreLines.push(sliced);
      }
      for (const doc of nw.work.documents ?? []) {
        if (remainingChars <= 0) break;
        const body = doc.textMd.trim();
        if (!body) continue;
        if (doc.visibility && doc.visibility.kind !== 'public') {
          if (
            !visibleCtx ||
            !isVisibilityRuleAllowed(doc.visibility, visibleCtx.visible.scope, truthVisibleSet)
          ) {
            continue;
          }
        }
        const sliced = takeChars(`${doc.title}: ${body}`, 4_000);
        if (sliced) loreLines.push(sliced);
      }
      return [
        {
          role: attachment.role,
          title: nw.title,
          description,
          personality: '',
          loreSnippet: loreLines.join('\n'),
        },
      ];
    }
    if (!pkg.nativeRisu) {
      const description = takeChars(String(pkg.body ?? pkg.description ?? ''), 40_000);
      const loreLines: string[] = [];
      for (const lore of pkg.lore) {
        if (remainingChars <= 0) break;
        const content = lore.text.trim();
        if (!content) continue;
        const sliced = takeChars(`${lore.title}: ${content}`, 4_000);
        if (sliced) loreLines.push(sliced);
      }
      return [
        {
          role: attachment.role,
          title: pkg.title,
          description,
          personality: '',
          loreSnippet: loreLines.join('\n'),
        },
      ];
    }
    const card = pkg.nativeRisu.card as Record<string, unknown>;
    const entries = Array.isArray(
      (card.character_book as { entries?: unknown[] } | undefined)?.entries
    )
      ? ((card.character_book as { entries: unknown[] }).entries ?? [])
      : [];
    const description = takeChars(String(card.description ?? pkg.body ?? ''), 40_000);
    const personality = takeChars(String(card.personality ?? ''), 12_000);
    const loreLines: string[] = [];
    for (const e of entries) {
      if (remainingChars <= 0) break;
      const r = e as { enabled?: boolean; comment?: string; name?: string; content?: string };
      if (r.enabled === false) continue;
      const content = String(r.content ?? '').trim();
      if (!content) continue;
      const line = `${r.comment || r.name || ''}: ${content}`;
      const sliced = takeChars(line, 4_000);
      if (sliced) loreLines.push(sliced);
    }
    return [
      {
        role: attachment.role,
        title: pkg.title,
        description,
        personality,
        loreSnippet: loreLines.join('\n'),
      },
    ];
  });
}

export function illustrationProfileExtractorRoutes(
  app: FastifyInstance,
  store: Store,
  options: Options
) {
  registerEndpoint(
    app,
    illustrationEndpoints.extractProfiles,
    illustrationOperations.extractProfiles,
    async ({ chatId }, _request, reply) => {
      store.chat(chatId);
      const workspace = promptWorkspace(store);
      const selected =
        workspaceModelRef(workspace, 'auxiliary') ?? workspaceModelRef(workspace, 'main');
      if (!selected) throw new AppError(409, 'MODEL_REQUIRED', { role: 'auxiliary' });
      const model = store.product.modelSnapshot(selected.id, 'script');

      const sources = collectIllustrationExtractorSources(store, chatId);

      const input: ProviderRequest = {
        role: 'script',
        ...modelRequestFields(model),
        generation: generationFromModel(model),
        contextBudget: contextBudgetForModel(model),
        stable: { contract: EXTRACTOR_CONTRACT, tools: [] },
        input: {
          task: JSON.stringify({ sources }),
          controls: { contentPolicy: ILLUSTRATION_ADULT_FICTION_CONTEXT },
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
        if (signal.aborted) throw new HttpError(408, 'Profile extraction cancelled');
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
              attemptId = store.attempts.start(chatId, null, null, wire, {
                kind: 'script',
                retainContent: false,
              });
            },
          });
          if (attemptId) store.attempts.finish(attemptId, result);
          finished = true;
          if (timeout.aborted) throw new HttpError(504, 'Profile extraction timed out');
          if (signal.aborted) throw new HttpError(408, 'Profile extraction cancelled');
          if (result.status === 'refused') {
            const reason = sanitizeIllustrationRefusalReason(result.refusal);
            throw new HttpError(
              502,
              reason
                ? `Profile extraction was refused by the model (${reason})`
                : 'Profile extraction was refused by the model'
            );
          }
          if (result.status !== 'completed' || !result.text.trim()) {
            throw new HttpError(502, 'Profile extraction returned empty output');
          }
          return { profiles: sanitizeExtractedIllustrationProfiles(result.text) };
        } catch (error) {
          if (attemptId && !finished) {
            store.attempts.finish(attemptId, uncertainAttemptResult(signal.aborted));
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
          throw new HttpError(502, 'Profile extraction model call failed');
        }
        throw error;
      } finally {
        reply.raw.off('close', onClose);
      }
    }
  );
}
