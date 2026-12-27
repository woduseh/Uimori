import { randomInt } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';
import {
  extractStoryUiScenePins,
  parseStoryUi,
  type ExtractedStoryUiPin,
  type StoryUiAction,
  type StoryUiBlockSegment,
  type StoryUiPin,
  validateStoryUiAction,
} from '#story-ui';
import { isReservedStoryUiEventName, storyUiPinSlot } from '#story-ui/scan';
import { storyEndpoints } from '#contracts';
import { storyOperations } from '#contracts/operations';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import type { RunSnapshot } from '../../core/types.js';
import { AppError } from '../app-errors.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import type { PinCandidateScene } from '../chat/source-store.js';
import { registerEndpoint } from '../endpoint.js';
import { runResponse } from '../execution/run-projections.js';
import { HttpError, number } from '../request-validation.js';
import type { Store } from '../store.js';
import { sanitizeStoryUiSegmentImages } from './story-ui.js';
import { projectNativeWorkVisualCatalog, resolveChatNativeWorkState } from './story-ui-assets.js';

const PACKAGE_BLOB_URL_RE = /^\/api\/package-image-blobs\/[a-f0-9]{64}$/u;
const MAX_PARSED_PIN_CACHE_ENTRIES = 512;
const parsedScenePinCache = new Map<string, readonly ExtractedStoryUiPin[]>();

function readParsedScenePins(candidate: PinCandidateScene): readonly ExtractedStoryUiPin[] {
  const key = `${candidate.id}\0${candidate.hash}`;
  const cached = parsedScenePinCache.get(key);
  if (cached !== undefined) {
    parsedScenePinCache.delete(key);
    parsedScenePinCache.set(key, cached);
    return cached;
  }
  const parsed = extractStoryUiScenePins(candidate.text);
  if (parsedScenePinCache.size >= MAX_PARSED_PIN_CACHE_ENTRIES) {
    const oldestKey = parsedScenePinCache.keys().next().value;
    if (oldestKey !== undefined) parsedScenePinCache.delete(oldestKey);
  }
  parsedScenePinCache.set(key, parsed);
  return parsed;
}

type ResolvedPin = StoryUiPin & { sourceHash: string };

function resolvePinsFromCandidates(
  candidates: readonly PinCandidateScene[],
  limit = 16
): ResolvedPin[] {
  const pins = new Map<string, ResolvedPin>();
  for (let i = 0; i < candidates.length && pins.size < limit; i++) {
    const candidate = candidates[i]!;
    for (const extracted of readParsedScenePins(candidate)) {
      if (pins.size >= limit) break;
      if (!pins.has(extracted.slot)) {
        pins.set(extracted.slot, {
          slot: extracted.slot,
          sourceId: candidate.id,
          sourceHash: candidate.hash,
          segment: extracted.segment,
          index: extracted.index,
        });
      }
    }
  }
  return [...pins.values()].sort((left, right) => left.slot.localeCompare(right.slot));
}

type ActionCommand = Omit<StoryUiAction, 'roll'>;

function assertStoryUiInteractiveInTransaction(
  store: Store,
  chatId: string,
  sourceRevision: string,
  sourceHash: string
) {
  const chat = store.writableChat(chatId);
  if (!chat.settings.storyUi) throw new AppError(400, 'STORY_UI_DISABLED');
  if (chat.headRevision !== sourceRevision) throw new AppError(409, 'STORY_UI_STALE_SOURCE');
  const source = store.source(sourceRevision);
  if (source.chatId !== chatId || source.hash !== sourceHash)
    throw new AppError(409, 'STORY_UI_STALE_SOURCE');
  if (
    store.db
      .prepare("SELECT 1 FROM runs WHERE chat_id=? AND status IN ('queued','running') LIMIT 1")
      .get(chatId)
  )
    throw new HttpError(409, 'A run already owns this head');
  return { chat, source };
}

function actionRequest(label: string | undefined, action: StoryUiAction): string {
  const valueText = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    if (typeof value !== 'object') return String(value);
    if (Array.isArray(value)) return value.map(valueText).join(', ');
    return Object.entries(value)
      .map(([key, entry]) => `${key}: ${valueText(entry)}`)
      .join('; ');
  };
  const details = Object.entries(action.context).map(
    ([key, value]) => `${key}: ${valueText(value)}`
  );
  return [
    label || action.name,
    ...details,
    ...(action.roll
      ? [
          `🎲 ${action.roll.results.length}d${action.roll.sides} → ${action.roll.results.join(', ')}`,
        ]
      : []),
  ].join('\n');
}

export function storyUiRoutes(
  app: FastifyInstance,
  store: Store,
  options: {
    publish: (chatId: string) => void;
    execute: (runId: string) => void;
    requireRequestModel: (snapshot: RunSnapshot) => void;
  }
): void {
  registerEndpoint(
    app,
    storyEndpoints.readStoryUiPins,
    storyOperations.readStoryUiPins,
    async ({ chatId, at: requestedAt }) => {
      const chat = store.chat(chatId);
      const at = requestedAt ?? chat.headRevision;
      let scenePins: ResolvedPin[] = [];
      if (at) {
        if (store.sourceMetadata(at).chatId !== chat.id)
          throw new HttpError(404, 'Scene not found');
        const candidates = store.sources.pinCandidates(at);
        scenePins = resolvePinsFromCandidates(candidates, 16);
      }
      if (scenePins.length === 0) return { pins: [] };
      const allowAssets = botAssetsEnabled(resolveRunSettings(store.db, chat.settings));
      const { nativeWork } = resolveChatNativeWorkState(store, chatId, chat);
      const nativePinCatalog = nativeWork
        ? projectNativeWorkVisualCatalog(store, nativeWork, allowAssets, {
            chatId,
            throughSourceId: at,
            audience: 'reader',
          })
        : undefined;
      const allowedNativePinUrls = nativePinCatalog
        ? new Set(nativePinCatalog.allowedImageUrls)
        : undefined;
      const isPinImageUrlAllowed = (url: string) => {
        if (!PACKAGE_BLOB_URL_RE.test(url)) return true;
        if (!allowAssets) return false;
        if (allowedNativePinUrls) return allowedNativePinUrls.has(url);
        return true;
      };
      const translationsBySourceId = store.sources.latestCompletedTranslations(
        scenePins.map((pin) => ({ sourceId: pin.sourceId, sourceHash: pin.sourceHash }))
      );
      const translatedBlocksBySourceId = new Map<string, StoryUiBlockSegment[]>();
      const readTranslatedBlocks = (sourceId: string): StoryUiBlockSegment[] | undefined => {
        const text = translationsBySourceId.get(sourceId);
        if (!text) return undefined;
        let blocks = translatedBlocksBySourceId.get(sourceId);
        if (!blocks) {
          blocks = parseStoryUi(text).filter(
            (part): part is StoryUiBlockSegment => part.kind === 'ui'
          );
          translatedBlocksBySourceId.set(sourceId, blocks);
        }
        return blocks;
      };
      return {
        pins: scenePins.map((pin) => {
          const translated = readTranslatedBlocks(pin.sourceId)?.[pin.index];
          const sanitizedOriginal = sanitizeStoryUiSegmentImages(pin.segment, isPinImageUrlAllowed);
          const sanitizedTranslated =
            translated && storyUiPinSlot(translated.doc) === pin.slot
              ? sanitizeStoryUiSegmentImages(translated, isPinImageUrlAllowed)
              : undefined;
          return {
            slot: pin.slot,
            sourceId: pin.sourceId,
            original: sanitizedOriginal,
            ...(sanitizedTranslated ? { translated: sanitizedTranslated } : {}),
          };
        }),
      };
    }
  );

  registerEndpoint(
    app,
    storyEndpoints.runStoryUiAction,
    storyOperations.runStoryUiAction,
    async (
      {
        chatId,
        sourceRevision,
        sourceHash,
        blockId,
        componentId,
        eventName,
        context,
        mode,
        idempotencyKey,
      },
      request
    ) => {
      if (isReservedStoryUiEventName(eventName)) {
        throw new AppError(400, 'STORY_UI_INVALID_ACTION');
      }
      const action: ActionCommand = {
        sourceRevision,
        sourceHash,
        blockId,
        ...(componentId !== undefined ? { componentId } : {}),
        name: eventName,
        context,
        mode,
      };
      const result = store.transaction(() => {
        const previous = store.db
          .prepare(
            `SELECT id,json_extract(command,'$.storyUiAction') AS action
             FROM runs WHERE chat_id=? AND request_key=?`
          )
          .get(chatId, idempotencyKey);
        if (previous) {
          if (
            typeof previous.action !== 'string' ||
            !isDeepStrictEqual(JSON.parse(previous.action), action)
          )
            throw new HttpError(409, 'Idempotency key reused with different command');
          return { run: store.run(String(previous.id)), created: false };
        }

        const { chat, source } = assertStoryUiInteractiveInTransaction(
          store,
          chatId,
          action.sourceRevision,
          action.sourceHash
        );
        const event = validateStoryUiAction(
          source.text,
          action.blockId,
          action.name,
          action.context,
          action.componentId
        );
        if (!event) throw new AppError(400, 'STORY_UI_INVALID_ACTION');

        const receipt: StoryUiAction = {
          ...action,
          name: event.name,
          context: event.context,
        };
        if (event.name === 'roll') {
          const sides = number(event.context.sides, 'number of dice sides', 2, 1000);
          const count = number(event.context.count ?? 1, 'number of dice', 1, 20);
          receipt.roll = {
            sides,
            results: Array.from({ length: count }, () => randomInt(1, sides + 1)),
          };
        }
        const prompt = actionRequest(event.label, receipt);
        return store.createRunInTransaction(
          chatId,
          {
            request: prompt,
            expectedRevision: action.sourceRevision,
            expectedSourceHash: action.sourceHash,
            expectedSettingsRevision: chat.settingsRevision,
            idempotencyKey,
            storyUiAction: action,
          },
          (current) => {
            const profile = store.profiles.snapshot(chatId);
            const snapshot: RunSnapshot = {
              chatId,
              parentRevision: current.headRevision,
              settingsRevision: current.settingsRevision,
              settings: resolveRunSettings(store.db, current.settings),
              request: prompt,
              storyUiAction: receipt,
              history: store.history(current.headRevision),
              resources: store.profiles.resources(chatId, profile),
              ...(profile ? { profile } : {}),
            };
            options.requireRequestModel(snapshot);
            return snapshot;
          }
        );
      });
      if (result.created) {
        options.publish(chatId);
        if (result.run.status === 'queued') options.execute(result.run.id);
      }
      return runResponse(request.headers.prefer, result.run);
    }
  );
}
