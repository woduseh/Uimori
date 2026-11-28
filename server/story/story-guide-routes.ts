import type { FastifyInstance } from 'fastify';
import { chatSettingsEndpoints } from '#contracts';
import { chatSettingsOperations } from '#contracts/operations';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { generationFromModel } from '../../core/model-capabilities.js';
import { modelRequestFields } from '../../core/model-request-fields.js';
import { modelTimeoutMs } from '../../core/product.js';
import { normalizeStoryGuideCards, type StoryGuideCharacterCard } from '../../core/story-guide.js';
import {
  executeProvider,
  ProviderContractError,
  type ProviderExecutionOptions,
  type ProviderRequest,
  transportConnection,
} from '../../core/transport.js';
import { AppError } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import { fields, HttpError, record } from '../request-validation.js';
import type { Store } from '../store.js';

type StoryGuideRouteOptions = Pick<
  ProviderExecutionOptions,
  'resolveCredential' | 'executeCodex' | 'vertexRequestTier'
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
  '- Write all descriptions cleanly in Korean.',
  '- Focus on how each character speaks (존댓말/반말, 1인칭/2인칭, 어조), signature catchphrases, key relationships, and core behavioral traits.',
  '- Respect any configured spoiler/position limit strictly.',
  '- Generate up to 6 concise, practical cards.',
].join('\n');

export function parseGeneratedCharacterCards(rawText: string): StoryGuideCharacterCard[] {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .trim();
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
  generated: readonly StoryGuideCharacterCard[]
): StoryGuideCharacterCard[] {
  const byName = new Map(existing.map((card) => [card.name.trim().toLowerCase(), card]));
  for (const card of generated) {
    const key = card.name.trim().toLowerCase();
    const prev = byName.get(key);
    byName.set(key, prev ? { ...card, id: prev.id } : card);
  }
  return normalizeStoryGuideCards([...byName.values()]);
}

export function storyGuideRoutes(
  app: FastifyInstance,
  store: Store,
  options: StoryGuideRouteOptions
) {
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

  app.put('/api/chats/:chatId/story-guide/cards', async (request) => {
    const { chatId } = request.params as { chatId: string };
    const body = record(request.body);
    fields(body, ['cards']);
    if (!Array.isArray(body.cards)) throw new HttpError(400, 'cards 배열이 필요해요.');
    const detail = store.storyGuide.saveCards(chatId, normalizeStoryGuideCards(body.cards));
    options.publish(chatId);
    return detail;
  });

  app.post('/api/chats/:chatId/story-guide/cards/generate', async (request) => {
    const { chatId } = request.params as { chatId: string };
    const body = request.body ? record(request.body) : {};
    fields(body, ['names']);
    const names = Array.isArray(body.names)
      ? body.names
          .map((entry) => {
            if (typeof entry !== 'string')
              throw new HttpError(400, '캐릭터 이름은 문자열이어야 해요.');
            return entry.trim().slice(0, 80);
          })
          .filter(Boolean)
          .slice(0, 10)
      : [];
    const chat = store.chat(chatId);
    const profile = store.product.snapshot(chatId, 'main', chat.headRevision);
    const target = profile.scriptModel ?? profile.contextModel ?? profile.models.main;
    if (!target) throw new AppError(409, 'MODEL_REQUIRED', { role: 'script' });

    const guide = store.storyGuide.get(chatId);
    const recentScenes = store
      .history(chat.headRevision)
      .slice(-4)
      .map((entry, idx) => `[최근 장면 ${idx + 1}]\n${entry.text.slice(0, 1500)}`);
    const roleById = new Map((profile.packageAttachments ?? []).map((att) => [att.id, att.role]));
    const botContext = (profile.packages ?? [])
      .filter((pkg) => {
        const role = roleById.get(pkg.id);
        return role === 'bot' || role === 'persona';
      })
      .map((pkg) => {
        const role = roleById.get(pkg.id);
        return [
          `${role === 'bot' ? '봇' : '페르소나'}: ${pkg.identity?.name || pkg.title}`,
          pkg.identity?.description?.slice(0, 1400) ?? '',
        ]
          .filter(Boolean)
          .join('\n');
      });

    const providerRequest: ProviderRequest = {
      role: 'main',
      ...modelRequestFields(target),
      stable: { contract: CHARACTER_CARD_CONTRACT, tools: [] },
      generation: generationFromModel(target),
      contextBudget: contextBudgetForModel(target),
      input: {
        task: names.length
          ? `다음 캐릭터들의 캐해 카드 JSON을 작성해 주세요: ${names.join(', ')}`
          : '작품 설정과 봇·최근 장면에서 핵심 등장인물의 캐해 카드 JSON을 작성해 주세요.',
        controls: { purpose: 'story-guide-cards' },
        source: {
          config: guide.config,
          requestedNames: names,
          existingCards: guide.cards.map((card) => ({
            name: card.name,
            aliases: card.aliases,
            speechRegister: card.speechRegister,
          })),
          botContext,
          recentScenes,
        },
        catalog: {},
        results: [],
      },
    };

    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal.addEventListener('abort', abort, { once: true });
    request.raw.once('close', () => {
      if (!request.raw.complete) controller.abort();
    });

    const authorize = () => {
      if (controller.signal.aborted) throw new HttpError(409, '캐해 카드 생성이 취소되었어요.');
      const authorized = store.product.authorize(target.connection);
      if (!authorized.enabled || authorized.id !== target.connectionId)
        throw new HttpError(409, '연결 설정이 변경되었어요.');
      return authorized;
    };

    let attemptId: string | undefined;
    let finished = false;
    const work = (async () => {
      try {
        const authorized = authorize();
        const result = await executeProvider(transportConnection(authorized), providerRequest, {
          signal: controller.signal,
          resolveCredential: options.resolveCredential,
          executeCodex: options.executeCodex,
          vertexRequestTier: options.vertexRequestTier,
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
        if (result.status !== 'completed' || !result.text.trim())
          throw new HttpError(502, '캐해 카드를 생성하지 못했어요.');
        const generated = parseGeneratedCharacterCards(result.text);
        const merged = mergeStoryGuideCards(guide.cards, generated);
        const detail = store.storyGuide.saveCards(chatId, merged);
        options.publish(chatId);
        return {
          detail,
          generatedCount: generated.length,
          modelTitle: target.title,
        };
      } catch (error) {
        if (attemptId && !finished) {
          store.product.finishAttempt(attemptId, uncertainAttemptResult(controller.signal.aborted));
        }
        if (error instanceof ProviderContractError) {
          throw new HttpError(502, '캐해 카드를 생성하지 못했어요.');
        }
        throw error;
      } finally {
        options.signal.removeEventListener('abort', abort);
      }
    })();

    options.track(
      work.then(
        () => undefined,
        () => undefined
      )
    );
    return await work;
  });
}
