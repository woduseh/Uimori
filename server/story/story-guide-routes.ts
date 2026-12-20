import type { FastifyInstance } from 'fastify';
import { chatSettingsEndpoints } from '#contracts';
import { chatSettingsOperations } from '#contracts/operations';
import { preparationCallLimit } from '../../core/chat-settings.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { storyGuideWebSearchCapability } from '../../core/helper-web-search.js';
import { generationFromModel } from '../../core/model-capabilities.js';
import { modelRequestFields } from '../../core/model-request-fields.js';
import { modelTimeoutMs } from '../../core/product.js';
import { isNativeWorkContent } from '../../core/content-model.js';
import {
  isStoryGuideCardEligible,
  resolveVisibleHistoryBasis,
  selectLatestEligibleStoryGuideCards,
  type ProjectedScene,
} from '../../core/narrative-visibility.js';
import { sceneInContext } from '../../core/scene-context.js';
import { sha256Hex } from '../../core/sha256.js';
import {
  normalizeStoryGuideCards,
  storyGuideCardScopeKey,
  type StoryGuideCharacterCard,
} from '../../core/story-guide.js';
import {
  executeProvider,
  ProviderContractError,
  type ProviderExecutionOptions,
  type ProviderRequest,
  transportConnection,
} from '../../core/transport.js';
import type { RunSnapshot } from '../../core/types.js';
import { AppError } from '../app-errors.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { registerEndpoint } from '../endpoint.js';
import { freezeReservationSnapshot } from '../execution/reservation-snapshot.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import { prepareNativeRisuRun } from '../risu/risu-native-run.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import { withContextProjection } from './context-planning.js';
import {
  applyManualStoryGuideCardPolicy,
  resolveVisibleContextForChat,
} from './narrative-context.js';
import { prepareStoryGuide, StoryGuideCancelledError } from './story-guide-runtime.js';

type StoryGuideRouteOptions = Pick<
  ProviderExecutionOptions,
  'resolveCredential' | 'executeCodex'
> & {
  signal: AbortSignal;
  track: (work: Promise<void>) => void;
  publish: (chatId: string) => void;
};

const CHARACTER_CARD_CONTRACT = [
  'Create concise character-voice reference cards for interactive fiction writing.',
  'Return strictly a single JSON object (no markdown fences, no commentary):',
  '{"cards": [{"name": string, "aliases": string[], "speechRegister": string, "catchphrases": string[], "relationships": string, "coreTraits": string}]}',
  'Rules:',
  "- Write descriptions concisely in the story's primary language (defaulting to Korean if unclear).",
  '- Focus on how each character speaks (speech register, pronouns/address forms, tone—e.g. 존댓말/반말 when Korean applies), signature catchphrases, key relationships, and core behavioral traits.',
  '- Respect any configured spoiler/position limit strictly.',
].join('\n');

const CHARACTER_CARD_SEARCH_CONTRACT = [
  'Web search is enabled: verify public facts for the requested or relevant characters using whichever language gives the strongest official, primary, or wiki sources (such as the original work language like Japanese or English, or Korean).',
  'Never quote private chat, card, or author-note text in search queries, and do not paste raw URLs into the JSON values.',
].join('\n');

const CHARACTER_CARD_FROM_BRIEF_CONTRACT = [
  'Extract or enrich character reference cards primarily from the supplied briefText and existing context.',
  'Keep only characters with concrete speech, relationship, or behavioral details mentioned in the brief.',
].join('\n');

export function parseGeneratedCharacterCards(rawText: string): StoryGuideCharacterCard[] {
  const fenced = rawText.match(/```(?:json)?\s*([\s\S]*?)```/iu);
  const cleaned = (fenced ? fenced[1] : rawText).trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  const candidate = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    throw new HttpError(502, '캐릭터 캐해 카드 응답을 해석하지 못했어요.');
  }
  const obj =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  const list = Array.isArray(parsed) ? parsed : Array.isArray(obj?.cards) ? obj.cards : null;
  if (!list) throw new HttpError(502, '캐릭터 캐해 카드 목록을 찾지 못했어요.');
  const cards = normalizeStoryGuideCards(list);
  if (!cards.length) throw new HttpError(502, '유효한 캐릭터 캐해 카드를 추출하지 못했어요.');
  return cards;
}

export function mergeStoryGuideCards(
  existing: readonly StoryGuideCharacterCard[],
  generated: readonly StoryGuideCharacterCard[],
  options: { preserveExisting?: boolean } = {}
): StoryGuideCharacterCard[] {
  const byScopedName = new Map(
    existing.map((card) => [
      `${storyGuideCardScopeKey(card)}\0${card.name.trim().toLowerCase()}`,
      card,
    ])
  );
  const aliasToKeyByScope = new Map<string, string>();
  for (const card of existing) {
    const scope = storyGuideCardScopeKey(card);
    const scopedKey = `${scope}\0${card.name.trim().toLowerCase()}`;
    for (const alias of card.aliases) {
      const normalized = alias.trim().toLowerCase();
      const aliasKey = `${scope}\0${normalized}`;
      if (normalized && !aliasToKeyByScope.has(aliasKey)) {
        aliasToKeyByScope.set(aliasKey, scopedKey);
      }
    }
  }
  for (const card of generated) {
    const scope = storyGuideCardScopeKey(card);
    const rawScopedKey = `${scope}\0${card.name.trim().toLowerCase()}`;
    const matchedKey = byScopedName.has(rawScopedKey)
      ? rawScopedKey
      : (aliasToKeyByScope.get(rawScopedKey) ??
        card.aliases
          .map((alias) => aliasToKeyByScope.get(`${scope}\0${alias.trim().toLowerCase()}`))
          .find(Boolean) ??
        rawScopedKey);
    const prev = byScopedName.get(matchedKey);
    if (!prev) {
      byScopedName.set(rawScopedKey, card);
      continue;
    }
    // Same policy & basis scope: either preserve existing fields or replace this scope's card
    if (options.preserveExisting) {
      const mergedAliases = [
        ...new Set([
          ...prev.aliases,
          ...(card.name.trim().toLowerCase() !== prev.name.trim().toLowerCase() ? [card.name] : []),
          ...card.aliases,
        ]),
      ];
      const mergedCatchphrases = [...new Set([...prev.catchphrases, ...card.catchphrases])];
      byScopedName.set(matchedKey, {
        ...prev,
        aliases: mergedAliases,
        speechRegister: prev.speechRegister || card.speechRegister,
        catchphrases: mergedCatchphrases,
        relationships: prev.relationships || card.relationships,
        coreTraits: prev.coreTraits || card.coreTraits,
        updatedAt: card.updatedAt,
      });
    } else {
      byScopedName.set(matchedKey, { ...card, id: prev.id });
    }
  }
  return normalizeStoryGuideCards([...byScopedName.values()]);
}

function previewErrorToHttp(error: string | null): HttpError {
  if (error === 'STORY_GUIDE_MODEL_REQUIRED')
    return new HttpError(409, '원작 참고에 사용할 모델이 설정되어 있지 않아요.');
  if (error === 'STORY_GUIDE_WEB_SEARCH_UNSUPPORTED')
    return new HttpError(409, '현재 모델 연결은 웹 검색을 지원하지 않아요.');
  if (error === 'STORY_GUIDE_TIMEOUT')
    return new HttpError(504, '원작 참고문 생성 시간이 초과되었어요.');
  return new HttpError(502, '원작 참고문을 생성하지 못했어요.');
}

export function storyGuideRoutes(
  app: FastifyInstance,
  store: Store,
  options: StoryGuideRouteOptions
) {
  const activeCardGenerations = new Set<string>();
  const activeBriefPreviews = new Set<string>();

  registerEndpoint(
    app,
    chatSettingsEndpoints.readStoryGuide,
    chatSettingsOperations.readStoryGuide,
    ({ chatId }) => store.storyGuide.detail(chatId)
  );
  registerEndpoint(
    app,
    chatSettingsEndpoints.updateStoryGuide,
    chatSettingsOperations.updateStoryGuide,
    (input) => {
      const { detail, changed } = store.storyGuide.applyUpdate(input);
      if (changed) options.publish(input.chatId);
      return detail;
    }
  );

  registerEndpoint(
    app,
    chatSettingsEndpoints.saveStoryGuideCards,
    chatSettingsOperations.saveStoryGuideCards,
    ({ chatId, cards }) => {
      const detail = store.transaction(() => {
        const existingCards = store.storyGuide.get(chatId).cards;
        const stamped = applyManualStoryGuideCardPolicy(
          store,
          chatId,
          existingCards,
          normalizeStoryGuideCards(cards)
        );
        return store.storyGuide.saveCards(chatId, stamped);
      });
      options.publish(chatId);
      return detail;
    }
  );

  registerEndpoint(
    app,
    chatSettingsEndpoints.clearStoryGuidePreview,
    chatSettingsOperations.clearStoryGuidePreview,
    ({ chatId }) => {
      const detail = store.storyGuide.clearPreviewBrief(chatId);
      options.publish(chatId);
      return detail;
    }
  );

  registerEndpoint(
    app,
    chatSettingsEndpoints.previewStoryGuideBrief,
    chatSettingsOperations.previewStoryGuideBrief,
    async ({ chatId, focus }, _request, reply) => {
      if (activeBriefPreviews.has(chatId))
        throw new HttpError(409, '이미 원작 참고문을 생성하고 있어요.');
      activeBriefPreviews.add(chatId);

      const controller = new AbortController();
      const abort = () => controller.abort();
      const onClose = () => {
        if (!reply.raw.writableEnded) controller.abort();
      };
      options.signal.addEventListener('abort', abort, { once: true });
      reply.raw.once('close', onClose);

      const work = (async () => {
        try {
          const chat = store.writableChat(chatId);
          const profile = store.product.snapshot(chatId, 'main', chat.headRevision);
          const guide = store.storyGuide.get(chatId);
          const focusText = focus?.trim();
          let snapshot: RunSnapshot = {
            chatId: chat.id,
            parentRevision: chat.headRevision,
            settingsRevision: chat.settingsRevision,
            settings: {
              ...resolveRunSettings(store.db, chat.settings),
              maxCalls: preparationCallLimit(chat.settings.maxCalls),
            },
            request:
              focusText ||
              '현재 이야기 흐름과 설정을 바탕으로 다음 집필에 필요한 원작 참고문을 작성해 주세요.',
            history: store.history(chat.headRevision),
            resources: store.product.resources(chat.id, profile),
            profile,
          };
          snapshot = freezeReservationSnapshot(store, snapshot, {
            purpose: 'preview-main',
            executionClock: () => {
              const iso = new Date().toISOString();
              return { iso, unix: Math.floor(Date.parse(iso) / 1000) };
            },
          });
          snapshot = await prepareNativeRisuRun(snapshot, { preview: true });
          snapshot = store.context.prepareRun(snapshot);
          const previous = store.context.previous(snapshot);
          if (snapshot.contextPlan) {
            if (previous?.checkpoint) snapshot.contextPlan.checkpoint = previous.checkpoint;
            snapshot = withContextProjection(
              snapshot,
              previous?.compacted ?? [],
              previous?.summary ?? null
            );
          }
          snapshot = {
            ...snapshot,
            storyGuide: {
              revision: guide.revision,
              config: { ...guide.config, enabled: true },
              ...(guide.cards.length ? { cards: guide.cards } : {}),
            },
          };

          const result = await prepareStoryGuide(
            snapshot,
            {
              signal: controller.signal,
              authorize: (connection) => store.product.authorize(connection),
              resolveCredential: options.resolveCredential,
              executeCodex: options.executeCodex,
              onAttemptStart: (wire) =>
                store.product.startAttempt(chatId, null, null, wire, {
                  kind: 'story-guide',
                }),
              onAttemptFinish: (attempt, attemptResult) => {
                store.product.finishAttempt(attempt, attemptResult);
              },
            },
            {
              origin: 'preview',
              allowPreviewReuse: false,
            }
          );
          if (result.error || !result.brief) throw previewErrorToHttp(result.error);
          const detail = store.storyGuide.savePreviewBrief(chatId, result.brief);
          options.publish(chatId);
          return {
            detail,
            modelTitle: result.brief.modelTitle,
          };
        } catch (error) {
          if (error instanceof StoryGuideCancelledError)
            throw new HttpError(409, '원작 참고문 생성이 취소되었어요.');
          if (error instanceof ProviderContractError)
            throw new HttpError(502, '원작 참고문을 생성하지 못했어요.');
          throw error;
        } finally {
          activeBriefPreviews.delete(chatId);
          options.signal.removeEventListener('abort', abort);
          reply.raw.off('close', onClose);
        }
      })();

      options.track(
        work.then(
          () => undefined,
          () => undefined
        )
      );
      return await work;
    }
  );

  registerEndpoint(
    app,
    chatSettingsEndpoints.generateStoryGuideCards,
    chatSettingsOperations.generateStoryGuideCards,
    async ({ chatId, names: rawNames, fromBrief }, _request, reply) => {
      if (activeCardGenerations.has(chatId))
        throw new HttpError(409, '이미 캐릭터 캐해 카드를 생성하고 있어요.');
      activeCardGenerations.add(chatId);

      const controller = new AbortController();
      const abort = () => controller.abort();
      const onClose = () => {
        if (!reply.raw.writableEnded) controller.abort();
      };
      options.signal.addEventListener('abort', abort, { once: true });
      reply.raw.once('close', onClose);

      let attemptId: string | undefined;
      let finished = false;
      const work = (async () => {
        try {
          const names = (rawNames ?? [])
            .map((entry) => entry.trim().slice(0, 80))
            .filter(Boolean)
            .slice(0, 30);
          const chat = store.writableChat(chatId);
          const profile = store.product.snapshot(chatId, 'main', chat.headRevision);
          const guide = store.storyGuide.get(chatId);
          const visibleCtx = resolveVisibleContextForChat(store, chatId, 'story-guide');
          const visiblePolicyHash = visibleCtx?.policyHash;
          const history = store.history(chat.headRevision);
          const effectiveVisibleHistory: readonly ProjectedScene[] =
            visibleCtx?.visible.history ??
            history.map((entry) =>
              sceneInContext(entry)
                ? {
                    kind: 'verbatim' as const,
                    sourceId: entry.revision,
                    sourceHash: entry.contentHash ?? sha256Hex(entry.text),
                    text: entry.text,
                  }
                : { kind: 'omitted' as const, sourceId: entry.revision }
            );
          const currentBasis = resolveVisibleHistoryBasis(effectiveVisibleHistory);
          const activeBrief =
            fromBrief === true ? (store.storyGuide.detail(chatId).brief ?? guide.brief) : null;
          if (fromBrief === true && !activeBrief?.text.trim())
            throw new HttpError(409, '추출할 원작 참고문이 아직 없어요.');
          const briefBasisMismatch = Boolean(
            fromBrief === true &&
              activeBrief?.cardBasis &&
              !isStoryGuideCardEligible(
                {
                  policyHash: activeBrief.cardPolicyHash,
                  basis: activeBrief.cardBasis,
                },
                visiblePolicyHash,
                effectiveVisibleHistory
              )
          );
          if (
            fromBrief === true &&
            ((visiblePolicyHash && activeBrief?.cardPolicyHash !== visiblePolicyHash) ||
              briefBasisMismatch)
          )
            throw new HttpError(
              409,
              '현재 시점·공개 범위와 일치하는 원작 참고문이 없어요. 참고문을 다시 생성해 주세요.'
            );

          const wantsWebSearch = fromBrief !== true && guide.config.webSearch === true;
          const candidates = [profile.scriptModel, profile.contextModel, profile.models.main];
          const target = wantsWebSearch
            ? (candidates.find(
                (candidate) =>
                  candidate &&
                  storyGuideWebSearchCapability(candidate.connection.protocol).supported
              ) ??
              profile.scriptModel ??
              profile.contextModel ??
              profile.models.main)
            : (profile.scriptModel ?? profile.contextModel ?? profile.models.main);
          if (!target) throw new AppError(409, 'MODEL_REQUIRED', { role: 'script' });
          const useWebSearch =
            wantsWebSearch && storyGuideWebSearchCapability(target.connection.protocol).supported;

          const visibleHistoryTextBySource = new Map(
            effectiveVisibleHistory.map((scene) => [
              scene.sourceId,
              scene.kind === 'omitted'
                ? null
                : scene.kind === 'restricted'
                  ? scene.visibleText
                  : scene.text,
            ])
          );
          const recentScenes: string[] = [];
          let sceneChars = 0;
          const sceneBudget = 120_000;
          for (let i = history.length - 1; i >= 0; i--) {
            const scene = history[i]!;
            const visibleText = visibleHistoryTextBySource.get(scene.revision);
            if (visibleText === null || visibleText === undefined) continue;
            const entryText = `[Recent Scene ${i + 1}]\n${visibleText}`;
            if (recentScenes.length > 0 && sceneChars + entryText.length + 2 > sceneBudget) break;
            recentScenes.push(
              entryText.length > sceneBudget ? entryText.slice(-sceneBudget) : entryText
            );
            sceneChars += entryText.length + 2;
          }
          recentScenes.reverse();

          const roleById = new Map(
            (profile.packageAttachments ?? []).map((att) => [att.id, att.role])
          );
          const botContext = (profile.packages ?? [])
            .filter((pkg) => {
              const role = roleById.get(pkg.id);
              return role === 'bot' || role === 'persona';
            })
            .map((pkg) => {
              const role = roleById.get(pkg.id);
              const card = pkg.nativeRisu?.card as Record<string, unknown> | undefined;
              const desc = String(
                card?.description ?? pkg.identity?.description ?? pkg.body ?? ''
              ).slice(0, 24_000);
              return [
                `${role === 'bot' ? 'Bot' : 'Persona'}: ${pkg.identity?.name || pkg.title}`,
                desc,
              ]
                .filter(Boolean)
                .join('\n');
            });

          if (visibleCtx) {
            const { bot, visible } = visibleCtx;
            if (isNativeWorkContent(bot)) {
              const workDesc = [bot.work.premiseMd.trim(), bot.work.worldMd.trim()]
                .filter(Boolean)
                .join('\n\n')
                .slice(0, 24_000);
              botContext.push([`Work: ${bot.title}`, workDesc].filter(Boolean).join('\n'));
            }
            if (visible.entities.length > 0) {
              const entitySummaryLines = visible.entities
                .map((entity) =>
                  [
                    `${entity.name}${entity.aliases.length ? ` (${entity.aliases.join(', ')})` : ''}`,
                    entity.summaryMd.trim(),
                    entity.sceneBriefMd.trim(),
                  ]
                    .filter(Boolean)
                    .join('\n')
                )
                .join('\n\n')
                .slice(0, 24_000);
              if (entitySummaryLines) {
                botContext.push(`[Visible Entities]\n${entitySummaryLines}`);
              }
            }
          }

          const loreLines: string[] = [];
          let loreChars = 0;
          const loreBudget = 40_000;
          for (const pkg of profile.packages ?? []) {
            if (!pkg.nativeRisu) {
              for (const item of pkg.lore) {
                const content = String(item.text ?? '').trim();
                if (!content) continue;
                const line = `${item.title || 'Lore'}: ${content}`;
                if (loreChars + line.length + 1 > loreBudget) {
                  if (loreLines.length === 0) loreLines.push(line.slice(0, loreBudget));
                  break;
                }
                loreLines.push(line);
                loreChars += line.length + 1;
              }
              if (loreChars >= loreBudget) break;
              continue;
            }
            const card = pkg.nativeRisu.card as Record<string, unknown> | undefined;
            const cardEntries = (card?.character_book as { entries?: unknown[] } | undefined)
              ?.entries;
            const rawEntries = [
              ...(Array.isArray(cardEntries) ? cardEntries : []),
              ...(Array.isArray(pkg.nativeRisu?.module?.lorebook)
                ? pkg.nativeRisu.module.lorebook
                : []),
            ];
            for (const rawEntry of rawEntries) {
              if (!rawEntry || typeof rawEntry !== 'object') continue;
              const item = rawEntry as {
                enabled?: boolean;
                comment?: string;
                name?: string;
                content?: string;
              };
              if (item.enabled === false) continue;
              const content = String(item.content ?? '').trim();
              if (!content) continue;
              const line = `${item.comment || item.name || 'Lore'}: ${content}`;
              if (loreChars + line.length + 1 > loreBudget) {
                if (loreLines.length === 0) loreLines.push(line.slice(0, loreBudget));
                break;
              }
              loreLines.push(line);
              loreChars += line.length + 1;
            }
            if (loreChars >= loreBudget) break;
          }

          const contract = [
            CHARACTER_CARD_CONTRACT,
            ...(fromBrief === true ? [CHARACTER_CARD_FROM_BRIEF_CONTRACT] : []),
            ...(useWebSearch ? [CHARACTER_CARD_SEARCH_CONTRACT] : []),
          ].join('\n');

          const providerRequest: ProviderRequest = {
            role: 'main',
            ...(useWebSearch ? { webSearch: true } : {}),
            ...modelRequestFields(target),
            stable: { contract, tools: [] },
            generation: generationFromModel(target),
            contextBudget: contextBudgetForModel(target),
            input: {
              task:
                fromBrief === true
                  ? 'Extract character-voice reference cards JSON for the main characters from the supplied briefText.'
                  : names.length
                    ? `Generate character-voice reference cards JSON for: ${names.join(', ')}`
                    : 'Generate character-voice reference cards JSON for the key characters from the work config, bot context, and recent scenes.',
              controls: { purpose: 'story-guide-cards', inlineCitations: false },
              source: {
                config: guide.config,
                requestedNames: names,
                existingCards: selectLatestEligibleStoryGuideCards(
                  guide.cards,
                  visiblePolicyHash,
                  effectiveVisibleHistory
                ).map((card) => ({
                  name: card.name,
                  aliases: card.aliases,
                  speechRegister: card.speechRegister,
                  catchphrases: card.catchphrases,
                  relationships: card.relationships,
                  coreTraits: card.coreTraits,
                })),
                ...(activeBrief?.text ? { briefText: activeBrief.text } : {}),
                botContext,
                ...(loreLines.length ? { lorebookContext: loreLines.join('\n') } : {}),
                recentScenes,
              },
              catalog: {},
              results: [],
            },
          };

          const authorize = () => {
            if (controller.signal.aborted)
              throw new HttpError(409, '캐해 카드 생성이 취소되었어요.');
            const authorized = store.product.authorize(target.connection);
            if (!authorized.enabled || authorized.id !== target.connectionId)
              throw new HttpError(409, '연결 설정이 변경되었어요.');
            return authorized;
          };

          let currentRequest = providerRequest;
          let result: Awaited<ReturnType<typeof executeProvider>> | undefined;
          for (let turn = 0; turn < 3; turn++) {
            const authorized = authorize();
            attemptId = undefined;
            finished = false;
            result = await executeProvider(transportConnection(authorized), currentRequest, {
              signal: controller.signal,
              resolveCredential: options.resolveCredential,
              executeCodex: options.executeCodex,
              timeoutMs: modelTimeoutMs(target),
              beforeTurn: authorize,
              onWire: async (wire) => {
                authorize();
                attemptId = store.product.startAttempt(chatId, null, null, wire, {
                  kind: 'story-guide',
                });
              },
            });
            if (attemptId) {
              store.product.finishAttempt(attemptId, result);
              finished = true;
            }
            if (
              useWebSearch &&
              target.connection.protocol === 'anthropic-messages-v1' &&
              result.status === 'partial' &&
              result.continuation === 'web-search-pause' &&
              !result.error &&
              !result.toolCalls.length &&
              result.opaqueState
            ) {
              currentRequest = { ...currentRequest, opaqueState: result.opaqueState };
              continue;
            }
            break;
          }
          if (!result || result.status !== 'completed' || !result.text.trim())
            throw new HttpError(502, '캐해 카드를 생성하지 못했어요.');
          const rawGenerated = parseGeneratedCharacterCards(result.text);
          // P0-4: Always bind newly extracted/generated cards to the active extraction branch's
          // currentBasis (even when fromBrief=true) because recentScenes & existingCards come from
          // the current branch; inheriting an ancestor brief's cardBasis would leak into sibling branches.
          const cardBasis = currentBasis;
          const generated = rawGenerated.map((card) => ({
            ...card,
            ...(visiblePolicyHash ? { policyHash: visiblePolicyHash } : {}),
            ...(cardBasis ? { basis: cardBasis } : {}),
          }));
          const detail = store.transaction(() => {
            const latestCards = store.storyGuide.get(chatId).cards;
            const merged = mergeStoryGuideCards(latestCards, generated, {
              preserveExisting: fromBrief === true,
            });
            return store.storyGuide.saveCards(chatId, merged);
          });
          options.publish(chatId);
          return {
            detail,
            generatedCount: generated.length,
            modelTitle: target.title,
          };
        } catch (error) {
          if (attemptId && !finished) {
            store.product.finishAttempt(
              attemptId,
              uncertainAttemptResult(controller.signal.aborted)
            );
          }
          if (error instanceof ProviderContractError) {
            throw new HttpError(502, '캐해 카드를 생성하지 못했어요.');
          }
          throw error;
        } finally {
          activeCardGenerations.delete(chatId);
          options.signal.removeEventListener('abort', abort);
          reply.raw.off('close', onClose);
        }
      })();

      options.track(
        work.then(
          () => undefined,
          () => undefined
        )
      );
      return await work;
    }
  );
}
