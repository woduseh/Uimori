import { createHash, randomUUID } from 'node:crypto';
import { numberedContextScenes } from '../../core/scene-context.js';
import { applyVisibleHistory } from '../../core/narrative-visibility.js';
import type { FastifyInstance } from 'fastify';
import { chatEndpoints } from '#contracts';
import { chatOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import {
  appendHandoverLoreEntries,
  type EpisodeHandoverApplyMode,
  type EpisodeHandoverApplyResult,
  type EpisodeHandoverLoreDraft,
  type EpisodeHandoverPreview,
} from '../../core/episode-handover.js';
import { generationFromModel } from '../../core/model-capabilities.js';
import { modelRequestFields } from '../../core/model-request-fields.js';
import {
  isLegacyRisuContent,
  isNativeWorkContent,
  NATIVE_WORK_FORMAT,
  type Content,
  modelTimeoutMs,
  workspaceModelRef,
} from '../../core/product.js';
import {
  hasNonEmptyNarrativeDefaults,
  mapLedgerPayloadTexts,
  type EpistemicLedgerPayload,
  type FactLedgerPayload,
  type ThreadLedgerPayload,
} from '../../core/narrative-ledger.js';
import { independentTextMedia } from './chat-media.js';
import {
  resolveWorkControlsAtRevision,
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointWorkControlsInTransaction,
} from './scene-tree.js';
import type { WorkSession, WorkValues } from '../../core/work-fields.js';
import { cloneNarrativeGraphInTransaction } from '../library/narrative-graph-store.js';
import { createPackageStartInTransaction } from '../library/package-start.js';
import {
  executeProvider,
  ProviderContractError,
  type ProviderExecutionOptions,
  type ProviderRequest,
  transportConnection,
} from '../../core/transport.js';
import { AppError } from '../app-errors.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import { resolveVisibleContextForChat } from '../story/narrative-context.js';

type Options = Pick<ProviderExecutionOptions, 'resolveCredential' | 'executeCodex'> & {
  signal: AbortSignal;
  track: (work: Promise<void>) => void;
  publish: (chatId: string) => void;
};

const HANDOVER_CONTRACT = [
  'You distill a completed interactive fiction episode into durable, compact lorebook memory entries so the author can launch a fresh session or a time-skip spinoff bot (e.g., "7 Years Later") with clean context.',
  'Return strictly a single JSON object (no markdown fences, no extra prose):',
  '{"summaryTitle": string, "suggestedSpinoffTitle": string, "suggestedChatTitle": string, "suggestedFirstMessage": string, "loreEntries": [{"name": string, "keys": string[], "content": string, "constant": boolean}]}',
  'Guidelines:',
  '- Produce crisp, factual loreEntries capturing canonical events, relationship shifts, promises, injuries, acquired items, and emotional milestones from this session.',
  '- Mark the primary episode summary entry as `constant: true` so it carries over cleanly into the next session; mark entity/topic-specific memories as `constant: false` with focused trigger `keys`.',
  '- Match the language of the story/bot card for `content` and `suggestedFirstMessage`; keep `summaryTitle` and `suggestedChatTitle` concise and readable.',
  '- Do not invent events that did not occur in the provided scenes unless the author explicitly asked for a time-skip premise in `focus`.',
].join('\n');

function parseHandoverJson(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/iu);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start)
    throw new HttpError(502, 'Episode handover output was not valid JSON');
  const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(502, 'Episode handover output was not a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function normalizeLoreEntries(value: unknown): EpisodeHandoverLoreDraft[] {
  if (!Array.isArray(value)) return [];
  const entries: EpisodeHandoverLoreDraft[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 160) : '';
    const content = typeof item.content === 'string' ? item.content.trim().slice(0, 32_000) : '';
    if (!name || !content) continue;
    const keys = Array.isArray(item.keys)
      ? item.keys
          .filter((k): k is string => typeof k === 'string')
          .map((k) => k.trim().slice(0, 80))
          .filter(Boolean)
          .slice(0, 40)
      : [];
    entries.push({
      name,
      keys,
      content,
      constant: Boolean(item.constant),
    });
    if (entries.length >= 30) break;
  }
  return entries;
}

function attachedBot(store: Store, chatId: string): Content {
  const chat = store.chat(chatId);
  return store.product.available('content', chat.botId);
}

export function applyEpisodeHandover(
  store: Store,
  chatId: string,
  value: unknown
): EpisodeHandoverApplyResult {
  const body = record(value);
  fields(body, [
    'mode',
    'expectedBotRevision',
    'loreEntries',
    'spinoffTitle',
    'chatTitle',
    'firstMessage',
  ]);
  const mode = body.mode as EpisodeHandoverApplyMode;
  if (mode !== 'merge-bot' && mode !== 'spinoff-bot') {
    throw new HttpError(400, 'Invalid episode handover mode');
  }
  const expectedBotRevision = number(body.expectedBotRevision, 'expectedBotRevision', 1);
  const loreEntries = normalizeLoreEntries(body.loreEntries);
  if (!loreEntries.length) {
    throw new HttpError(400, 'At least one lore entry is required');
  }
  const chatTitle = text(body.chatTitle ?? '', 'chatTitle', 200, true).trim();
  const spinoffTitle = text(body.spinoffTitle ?? '', 'spinoffTitle', 200, true).trim();
  const firstMessage = text(body.firstMessage ?? '', 'firstMessage', 40_000, true).trim();

  return store.transaction(() => {
    const originalChat = store.writableChat(chatId);
    const bot = store.product.editable('content', originalChat.botId, expectedBotRevision);
    const originalProfile = store.product.profile(chatId);
    const originalAttachments = originalProfile.packageAttachments ?? [];
    const personaAttachment = originalAttachments.find((item) => item.role === 'persona');
    const personaRef = personaAttachment
      ? { id: personaAttachment.id, revision: personaAttachment.revision }
      : null;
    let nextWorkSession: WorkSession | undefined;
    let carriedWorkControls: WorkValues | undefined;
    if (originalProfile.workSession?.fields.length) {
      carriedWorkControls =
        resolveWorkControlsAtRevision(store, chatId, originalChat.headRevision, {
          profile: originalProfile,
        }) ?? originalProfile.workSession.initialValues;
      nextWorkSession = {
        fields: structuredClone(originalProfile.workSession.fields),
        initialValues: structuredClone(carriedWorkControls),
      };
    }

    const hasLedgerActivity = store.narrativeLedger.hasNarrativeActivity(chatId);
    const activeHandoverState = hasLedgerActivity
      ? store.narrativeLedger.readReplayedState(chatId, originalChat.headRevision).state
      : null;

    const normalizeHandoverText = (value: string) => value.trim().replace(/\s+/gu, ' ');
    const ledgerFactTexts = new Set<string>();
    if (activeHandoverState) {
      for (const fact of activeHandoverState.facts) {
        ledgerFactTexts.add(normalizeHandoverText(fact.textMd));
      }
      for (const thread of activeHandoverState.openThreads) {
        ledgerFactTexts.add(normalizeHandoverText(thread.summaryMd));
      }
    }
    const nativeNonDuplicateLoreEntries = loreEntries.filter((entry) => {
      const normalized = normalizeHandoverText(entry.content);
      return normalized.length > 0 && !ledgerFactTexts.has(normalized);
    });

    let targetBot: Content;
    let handoverOpeningId: string | null = null;
    if (isNativeWorkContent(bot)) {
      if (mode === 'merge-bot') {
        // Keep shared NativeWork canon clean; carry session-specific handover notes on the new chat instead.
        targetBot = bot;
      } else {
        const nextBotTitle = spinoffTitle || `${bot.title} — 새 에피소드`;
        const handoverMd = nativeNonDuplicateLoreEntries
          .map((entry) => `### ${entry.name}\n\n${entry.content}`)
          .join('\n\n');
        const nextWorldMd = handoverMd
          ? bot.work.worldMd.trim()
            ? `${bot.work.worldMd.trimEnd()}\n\n## 에피소드 인계\n\n${handoverMd}`
            : `## 에피소드 인계\n\n${handoverMd}`
          : bot.work.worldMd;
        let nextOpenings = structuredClone(bot.work.openings);
        if (firstMessage) {
          const existingIds = new Set(nextOpenings.map((o) => o.id));
          let openingId = 'handover-opening';
          let suffix = 2;
          while (existingIds.has(openingId)) {
            openingId = `handover-opening-${suffix++}`;
          }
          handoverOpeningId = openingId;
          nextOpenings = [
            { id: openingId, title: '이어지는 첫 장면', textMd: firstMessage },
            ...nextOpenings,
          ];
        }
        targetBot = store.product.content(
          {
            format: NATIVE_WORK_FORMAT,
            kind: 'bot',
            title: nextBotTitle,
            description: bot.description,
            work: {
              ...structuredClone(bot.work),
              worldMd: nextWorldMd,
              openings: nextOpenings,
            },
          },
          undefined,
          true
        ) as Content;
        cloneNarrativeGraphInTransaction(store.db, bot.id, targetBot.id);
      }
    } else if (isLegacyRisuContent(bot)) {
      const nativeRisu = structuredClone(bot.package.nativeRisu);
      const updatedCard = appendHandoverLoreEntries(
        nativeRisu.card as Record<string, unknown>,
        loreEntries
      );

      if (mode === 'merge-bot') {
        nativeRisu.card = updatedCard;
        targetBot = store.product.content(
          {
            kind: bot.kind,
            title: bot.title,
            description: bot.description,
            text: bot.text,
            loading: bot.loading,
            relatedIds: bot.relatedIds,
            expectedRevision: bot.revision,
            package: {
              ...bot.package,
              nativeRisu,
            },
          },
          bot.id,
          true
        ) as Content;
      } else {
        const nextBotTitle = spinoffTitle || `${bot.title} — 새 에피소드`;
        updatedCard.name = nextBotTitle;
        if (firstMessage) updatedCard.first_mes = firstMessage;
        nativeRisu.card = updatedCard;
        targetBot = store.product.content(
          {
            kind: bot.kind,
            title: nextBotTitle,
            description: bot.description,
            text: bot.text,
            loading: bot.loading,
            relatedIds: bot.relatedIds,
            package: {
              ...bot.package,
              nativeRisu,
            },
          },
          undefined,
          true
        ) as Content;
        cloneNarrativeGraphInTransaction(store.db, bot.id, targetBot.id);
      }
    } else {
      throw new HttpError(400, 'Bot content is required');
    }

    const nextChatTitle = chatTitle || `${targetBot.title} · 새 세션`;
    const nextChat = store.createChatInTransaction(nextChatTitle, {
      botId: targetBot.id,
      persona: personaRef,
      ...(nextWorkSession ? { workSession: nextWorkSession } : {}),
    });
    if (carriedWorkControls) {
      writeSceneCheckpointWorkControlsInTransaction(
        store,
        nextChat.id,
        ROOT_SCENE_CHECKPOINT_ID,
        carriedWorkControls,
        0
      );
    }
    const nextProfile = store.product.profile(nextChat.id);
    const extraModules = originalAttachments.filter((item) => item.role === 'module');
    store.product.updateProfile(
      nextChat.id,
      {
        expectedRevision: nextProfile.revision,
        loreContext: originalProfile.loreContext,
        pinned: originalProfile.pinned,
        authorNote: originalProfile.authorNote,
        packageAttachments: [
          { id: targetBot.id, revision: targetBot.revision, role: 'bot' },
          ...(personaRef ? [{ ...personaRef, role: 'persona' as const }] : []),
          ...extraModules,
        ],
      },
      {
        packageAttachments: [
          { id: targetBot.id, revision: targetBot.revision, role: 'bot' },
          ...(personaRef ? [{ ...personaRef, role: 'persona' as const }] : []),
          ...extraModules,
        ],
        pinned: originalProfile.pinned,
      }
    );
    store.settings(nextChat.id, nextChat.settingsRevision, originalChat.settings);
    if (isNativeWorkContent(bot) && mode === 'merge-bot' && nativeNonDuplicateLoreEntries.length) {
      const refreshed = store.chat(nextChat.id);
      for (const [index, entry] of nativeNonDuplicateLoreEntries.entries()) {
        const noteText = entry.content.trim().slice(0, 32_000);
        if (!noteText) continue;
        const noteTitle = entry.name.trim().slice(0, 200) || '에피소드 인계';
        store.story.notes.write(nextChat.id, {
          text: noteText,
          author: '에피소드 인계',
          kind: 'imported-memory',
          origin: {
            fileHash: createHash('sha256')
              .update(`episode-handover:${chatId}:${index}:${noteTitle}:${noteText}`)
              .digest('hex'),
            entryId: `handover-${chatId.slice(0, 16)}-${index + 1}`,
            title: noteTitle,
          },
          expectedRevision: store.story.notes.revision(nextChat.id),
          expectedHeadRevision: refreshed.headRevision,
        });
      }
    }
    if (isNativeWorkContent(bot) && mode === 'spinoff-bot' && handoverOpeningId) {
      const refreshed = store.chat(nextChat.id);
      createPackageStartInTransaction(store, nextChat.id, {
        packageId: targetBot.id,
        packageRevision: targetBot.revision,
        startId: handoverOpeningId,
        expectedSettingsRevision: refreshed.settingsRevision,
        expectedProfileRevision: store.product.profile(nextChat.id).revision,
        idempotencyKey: `episode-handover-start:${nextChat.id}:${handoverOpeningId}`,
      });
    }
    const guideRow = store.db
      .prepare('SELECT config, cards FROM chat_story_guides WHERE chat_id=?')
      .get(chatId) as { config: string; cards: string | null } | undefined;
    if (guideRow) {
      store.db
        .prepare(
          'INSERT OR REPLACE INTO chat_story_guides(chat_id,revision,config,brief,cards) VALUES(?,1,?,NULL,?)'
        )
        .run(nextChat.id, guideRow.config, guideRow.cards ?? null);
    }
    const varRow = store.db
      .prepare('SELECT values_json FROM chat_variable_states WHERE chat_id=?')
      .get(chatId) as { values_json: string } | undefined;
    if (varRow && varRow.values_json && varRow.values_json !== '{}') {
      store.db
        .prepare(
          'INSERT OR REPLACE INTO chat_variable_states(chat_id,revision,values_json) VALUES(?,1,?)'
        )
        .run(nextChat.id, varRow.values_json);
    }
    const frame = store.narrativeLedger.readFrame(chatId);
    const handoverAt = new Date().toISOString();
    // Strip previous-episode sourceId sceneOverrides on episode handover (new episode has fresh scenes).
    const { sceneOverrides: _oldEpisodeSceneOverrides, ...handoverDefaults } = frame.defaults;
    if (hasNonEmptyNarrativeDefaults(handoverDefaults)) {
      store.db
        .prepare(
          `INSERT INTO chat_turn_frame(chat_id, head_source_id, defaults_json, direction_json, revision, updated_at)
           VALUES(?, NULL, ?, NULL, 1, ?)`
        )
        .run(nextChat.id, JSON.stringify(handoverDefaults), handoverAt);
    }
    if (activeHandoverState) {
      const state = activeHandoverState;
      const insertHandoverEvent = store.db.prepare(
        `INSERT INTO narrative_ledger_events(
           id, chat_id, source_id, source_hash, seq, kind, op, claim_id,
           supersedes_event_id, status, origin, payload, created_at
         ) VALUES(?, ?, NULL, NULL, ?, ?, 'assert', ?, NULL, 'confirmed', 'handover', ?, ?)`
      );
      const portable = <T extends FactLedgerPayload | ThreadLedgerPayload | EpistemicLedgerPayload>(
        payload: T
      ) => mapLedgerPayloadTexts(payload, (value) => independentTextMedia(store, value));
      let seq = 1;
      for (const fact of state.facts) {
        const payload: FactLedgerPayload = {
          kind: 'fact',
          factType: fact.factType,
          ...(fact.subjectEntityId !== undefined ? { subjectEntityId: fact.subjectEntityId } : {}),
          ...(fact.entityIds.length ? { entityIds: fact.entityIds } : {}),
          ...(fact.locationId !== undefined ? { locationId: fact.locationId } : {}),
          textMd: fact.textMd,
          ...(fact.visibility.kind !== 'public' ? { visibility: fact.visibility } : {}),
          ...(fact.evidenceQuote !== undefined ? { evidenceQuote: fact.evidenceQuote } : {}),
        };
        insertHandoverEvent.run(
          randomUUID(),
          nextChat.id,
          seq++,
          'fact',
          fact.claimId,
          JSON.stringify(portable(payload)),
          handoverAt
        );
      }
      for (const thread of state.openThreads) {
        const payload: ThreadLedgerPayload = {
          kind: 'thread',
          title: thread.title,
          summaryMd: thread.summaryMd,
          ...(thread.entityIds.length ? { entityIds: thread.entityIds } : {}),
          ...(thread.visibility.kind !== 'public' ? { visibility: thread.visibility } : {}),
          ...(thread.evidenceQuote !== undefined ? { evidenceQuote: thread.evidenceQuote } : {}),
        };
        insertHandoverEvent.run(
          randomUUID(),
          nextChat.id,
          seq++,
          'thread',
          thread.claimId,
          JSON.stringify(portable(payload)),
          handoverAt
        );
      }
      for (const holders of Object.values(state.epistemicStates)) {
        for (const holder of Object.values(holders)) {
          if (holder.eventId === null) continue;
          const payload: EpistemicLedgerPayload = {
            kind: 'epistemic',
            epistemicId: holder.epistemicId,
            holderEntityId: holder.holderEntityId,
            state: holder.state,
            ...(holder.perceivedMd !== undefined ? { perceivedMd: holder.perceivedMd } : {}),
          };
          insertHandoverEvent.run(
            randomUUID(),
            nextChat.id,
            seq++,
            'epistemic',
            holder.claimId ?? `handover_ep_${seq}`,
            JSON.stringify(portable(payload)),
            handoverAt
          );
        }
      }
    }
    store.event(
      nextChat.id,
      'chat.episode-handover',
      JSON.stringify({ fromChatId: chatId, mode, botId: targetBot.id })
    );

    return {
      mode,
      botId: targetBot.id,
      botTitle: targetBot.title,
      botRevision: targetBot.revision,
      addedLoreCount: isNativeWorkContent(bot)
        ? nativeNonDuplicateLoreEntries.length
        : loreEntries.length,
      chat: store.chat(nextChat.id),
    };
  });
}

export function episodeHandoverContext(store: Store, chatId: string) {
  const current = store.context.current(chatId);
  const rawHistory = store.history(current.headRevision);
  const visibleCtx = resolveVisibleContextForChat(store, chatId, 'story-guide');
  const visibleHistory = visibleCtx
    ? applyVisibleHistory(rawHistory, visibleCtx.visible.history)
    : rawHistory;
  const scenes = numberedContextScenes(visibleHistory).slice(-60);
  if (!scenes.length) throw new HttpError(400, 'Chat has no scenes to distill');
  const contextSummary = current.usable ? current.checkpoint?.plan.summary?.trim() || null : null;
  return { scenes, contextSummary };
}

export function episodeHandoverRoutes(app: FastifyInstance, store: Store, options: Options) {
  registerEndpoint(
    app,
    chatEndpoints.previewEpisodeHandover,
    chatOperations.previewEpisodeHandover,
    async ({ chatId, ...rawBody }, _request, reply): Promise<EpisodeHandoverPreview> => {
      const body = record(rawBody);
      fields(body, ['focus']);
      const focus = text(body.focus ?? '', 'focus', 2_000, true).trim();

      const chat = store.chat(chatId);
      const bot = attachedBot(store, chatId);
      const { scenes: selectedHistory, contextSummary } = episodeHandoverContext(store, chatId);

      const workspace = promptWorkspace(store);
      const selected =
        workspaceModelRef(workspace, 'context') ??
        workspaceModelRef(workspace, 'script') ??
        workspaceModelRef(workspace, 'main');
      if (!selected) throw new AppError(409, 'MODEL_REQUIRED', { role: 'context' });
      const model = store.product.modelSnapshot(selected.id, 'context');

      let existingLoreTitles: string[];
      if (isNativeWorkContent(bot)) {
        existingLoreTitles = (
          store.db
            .prepare(
              'SELECT name FROM narrative_entities WHERE content_id=? AND archived=0 ORDER BY sort_order, id LIMIT 300'
            )
            .all(bot.id) as { name: string }[]
        ).map((row) => String(row.name));
      } else if (isLegacyRisuContent(bot)) {
        const existingBook = bot.package.nativeRisu.card.character_book as
          | { entries?: { name?: string; comment?: string }[] }
          | undefined;
        existingLoreTitles = (existingBook?.entries ?? [])
          .map((entry) => entry.comment || entry.name || '')
          .filter(Boolean)
          .slice(0, 300);
      } else {
        existingLoreTitles = [];
      }

      const budget = contextBudgetForModel(model);
      const totalCharBudget = Math.min(
        240_000,
        Math.max(48_000, Math.floor((budget.inputTokenLimit || 32_000) * 1.4))
      );
      const perSceneCap = Math.max(60_000, Math.floor(totalCharBudget / 4));
      const formattedScenes: string[] = [];
      let usedChars = 0;
      for (let i = selectedHistory.length - 1; i >= 0; i--) {
        const { source, sceneNumber } = selectedHistory[i]!;
        let textSlice = source.text;
        if (textSlice.length > perSceneCap) {
          const headLen = Math.floor(perSceneCap * 0.45);
          const tailLen = perSceneCap - headLen;
          textSlice = `${textSlice.slice(0, headLen)}\n…\n${textSlice.slice(-tailLen)}`;
        }
        const entry = `[Scene ${sceneNumber}]\n${textSlice}`;
        if (formattedScenes.length > 0 && usedChars + entry.length + 2 > totalCharBudget) break;
        formattedScenes.push(entry);
        usedChars += entry.length + 2;
      }
      const scenesExcerpt = formattedScenes.reverse().join('\n\n');

      const input: ProviderRequest = {
        role: 'context',
        ...modelRequestFields(model),
        generation: generationFromModel(model),
        contextBudget: budget,
        stable: { contract: HANDOVER_CONTRACT, tools: [] },
        input: {
          task: JSON.stringify({
            botTitle: bot.title,
            chatTitle: chat.title,
            existingLoreTitles,
            ...(contextSummary ? { contextSummary } : {}),
            ...(focus ? { focus } : {}),
            scenes: scenesExcerpt,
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
        if (signal.aborted) throw new HttpError(408, 'Episode handover cancelled');
        store.product.authorize(model.connection);
      };

      const work = (async (): Promise<EpisodeHandoverPreview> => {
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
              attemptId = store.product.startAttempt(chatId, null, null, wire, {
                kind: 'summary',
                retainContent: false,
              });
            },
          });
          if (attemptId) store.product.finishAttempt(attemptId, result);
          finished = true;
          if (timeout.aborted) throw new HttpError(504, 'Episode handover timed out');
          if (signal.aborted) throw new HttpError(408, 'Episode handover cancelled');
          if (result.status !== 'completed' || !result.text.trim()) {
            throw new HttpError(502, 'Episode handover model did not return content');
          }
          const parsed = parseHandoverJson(result.text);
          const loreEntries = normalizeLoreEntries(parsed.loreEntries);
          if (!loreEntries.length) {
            throw new HttpError(502, 'Episode handover did not produce lore entries');
          }
          return {
            botId: bot.id,
            botTitle: bot.title,
            botRevision: bot.revision,
            summaryTitle:
              typeof parsed.summaryTitle === 'string' && parsed.summaryTitle.trim()
                ? parsed.summaryTitle.trim().slice(0, 200)
                : `${chat.title} 요약`,
            suggestedSpinoffTitle:
              typeof parsed.suggestedSpinoffTitle === 'string' &&
              parsed.suggestedSpinoffTitle.trim()
                ? parsed.suggestedSpinoffTitle.trim().slice(0, 200)
                : `${bot.title} — 이어지는 이야기`,
            suggestedChatTitle:
              typeof parsed.suggestedChatTitle === 'string' && parsed.suggestedChatTitle.trim()
                ? parsed.suggestedChatTitle.trim().slice(0, 200)
                : `${chat.title} (새 세션)`,
            suggestedFirstMessage:
              typeof parsed.suggestedFirstMessage === 'string'
                ? parsed.suggestedFirstMessage.trim().slice(0, 40_000)
                : '',
            loreEntries,
          };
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
          throw new HttpError(502, 'Episode handover model call failed');
        }
        throw error;
      } finally {
        reply.raw.off('close', onClose);
      }
    }
  );

  registerEndpoint(
    app,
    chatEndpoints.applyEpisodeHandover,
    chatOperations.applyEpisodeHandover,
    ({ chatId, ...body }) => {
      const result = applyEpisodeHandover(store, chatId, body);
      options.publish(result.chat.id);
      return result;
    }
  );
}
