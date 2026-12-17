import { randomInt } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';
import {
  extractStoryUiVariableBindings,
  latestStoryUiPins,
  mergeStoryUiPinsWithStarters,
  parseStoryUi,
  type StoryUiAction,
  type StoryUiSegment,
  validateStoryUiAction,
} from '#story-ui';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { CHAT_VARIABLE_LIMITS } from '../../core/chat-variables.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { mergeStoryUiVariablesInTransaction } from '../chat/chat-variables.js';
import { latestTranslation } from '../chat/source-editing.js';
import { isReservedStoryUiEventName, storyUiPinSlot } from '#story-ui/scan';
import type { RunSnapshot } from '../../core/types.js';
import { storyEndpoints } from '#contracts';
import { storyOperations } from '#contracts/operations';
import { AppError } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import { HttpError, number, record } from '../request-validation.js';
import type { Store } from '../store.js';
import { runResponse } from '../execution/run-projections.js';
import { compileNativeWorkStarterPins, sanitizeStoryUiSegmentImages } from './story-ui.js';
import { projectNativeWorkVisualCatalog, resolveChatNativeWorkState } from './story-ui-assets.js';
import type { NarrativeLedgerExtractorRunner } from './narrative-ledger-extractor-runner.js';

const PACKAGE_BLOB_URL_RE = /^\/api\/package-image-blobs\/[a-f0-9]{64}$/u;

type ActionCommand = Omit<StoryUiAction, 'roll'>;
type UiBlock = Extract<StoryUiSegment, { kind: 'ui' }>;

function findStoryUiBlock(
  store: Store,
  source: { id: string; text: string; hash: string },
  blockId: string
): UiBlock | undefined {
  const fromSource = parseStoryUi(source.text).find(
    (part): part is UiBlock => part.kind === 'ui' && part.id === blockId
  );
  if (fromSource) return fromSource;
  const translation = latestTranslation(store, source.id);
  if (
    translation?.status === 'completed' &&
    translation.sourceHash === source.hash &&
    translation.result?.text
  ) {
    return parseStoryUi(translation.result.text).find(
      (part): part is UiBlock => part.kind === 'ui' && part.id === blockId
    );
  }
  return undefined;
}

function validateStoryUiInputValues(block: UiBlock, rawValues: unknown): Record<string, string> {
  const entries = record(rawValues);
  const allowed = new Set(
    extractStoryUiVariableBindings(block.messages).map((binding) => binding.variableName)
  );
  const validated: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (!allowed.has(key)) throw new AppError(400, 'STORY_UI_INVALID_ACTION');
    if (typeof value !== 'string' || value.length > CHAT_VARIABLE_LIMITS.maxValueChars)
      throw new AppError(400, 'STORY_UI_INVALID_ACTION');
    validated[key] = value;
  }
  return validated;
}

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

function actionRequest(source: string, action: StoryUiAction): string {
  const block = parseStoryUi(source).find(
    (part) => part.kind === 'ui' && part.id === action.blockId
  );
  if (block?.kind !== 'ui') throw new AppError(400, 'STORY_UI_INVALID_ACTION');
  const surface = (
    block.messages[0] as unknown as { createSurface: { components: Record<string, unknown>[] } }
  ).createSurface;
  const components = surface.components;
  const button = components.find(
    (item) =>
      item.component === 'Button' &&
      (action.componentId === undefined || action.componentId === item.id) &&
      validateStoryUiAction(source, action.blockId, action.name, action.context, String(item.id))
  );
  const label = (id: unknown): string => {
    const item = components.find((component) => component.id === id);
    if (!item) return '';
    if (item.component === 'Text' && typeof item.text === 'string') return item.text;
    if (typeof item.child === 'string') return label(item.child);
    if (Array.isArray(item.children)) return item.children.map(label).filter(Boolean).join(' ');
    return '';
  };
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
    label(button?.child) || action.name,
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
    narrativeExtractor?: Pick<NarrativeLedgerExtractorRunner, 'onRunQueued'>;
  }
): void {
  registerEndpoint(
    app,
    storyEndpoints.readStoryUiPins,
    storyOperations.readStoryUiPins,
    async ({ chatId, at: requestedAt }) => {
      const chat = store.chat(chatId);
      const at = requestedAt ?? chat.headRevision;
      let scenePins: ReturnType<typeof latestStoryUiPins> = [];
      if (at) {
        if (store.source(at).chatId !== chat.id) throw new HttpError(404, 'Scene not found');
        const scenes = store.history(at).map((entry) => ({ id: entry.revision, text: entry.text }));
        scenePins = latestStoryUiPins(scenes, 16);
      }
      const allowAssets = botAssetsEnabled(resolveRunSettings(store.db, chat.settings));
      const { nativeWork } = resolveChatNativeWorkState(store, chatId, chat);
      const nativePinCatalog = nativeWork
        ? projectNativeWorkVisualCatalog(store, nativeWork, allowAssets, {
            chatId,
            throughSourceId: at,
            audience: 'story-guide',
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
      let starterPins: ReturnType<typeof compileNativeWorkStarterPins> = [];
      if (chat.settings.storyUi === true) {
        const rawStarterPins = nativeWork?.work.presentation?.storyUi?.starterPins;
        if (nativeWork && rawStarterPins?.length) {
          const starterCatalog = projectNativeWorkVisualCatalog(store, nativeWork, allowAssets, {
            audience: 'translator',
          });
          const starterAllowedUrls = new Set(starterCatalog.allowedImageUrls);
          starterPins = compileNativeWorkStarterPins(rawStarterPins, {
            lenient: true,
            resolveImage: allowAssets
              ? (name) => starterCatalog.urlMap.get(name.trim().toLowerCase()) ?? undefined
              : undefined,
            isImageUrlAllowed: (url) =>
              !PACKAGE_BLOB_URL_RE.test(url) || (allowAssets && starterAllowedUrls.has(url)),
          });
        }
      }
      const merged = mergeStoryUiPinsWithStarters(scenePins, starterPins, 16);
      return {
        pins: merged.map((pin) => {
          if (pin.starter) {
            return {
              slot: pin.slot,
              sourceId: null,
              starter: true as const,
              original: pin.segment,
            };
          }
          const source = store.source(pin.sourceId);
          const job = latestTranslation(store, source.id);
          const translated =
            job?.status === 'completed' && job.sourceHash === source.hash && job.result?.text
              ? parseStoryUi(job.result.text).filter((part) => part.kind === 'ui')[pin.index]
              : undefined;
          const sanitizedOriginal = sanitizeStoryUiSegmentImages(pin.segment, isPinImageUrlAllowed);
          const sanitizedTranslated =
            translated?.kind === 'ui' && storyUiPinSlot(translated.messages) === pin.slot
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
    storyEndpoints.saveStoryUiInputs,
    storyOperations.saveStoryUiInputs,
    async ({ chatId, sourceRevision, sourceHash, blockId, values }) => {
      const outcome = store.transaction(() => {
        const { chat, source } = assertStoryUiInteractiveInTransaction(
          store,
          chatId,
          sourceRevision,
          sourceHash
        );
        if (resolveChatNativeWorkState(store, chatId, chat).isNativeWorkOnly) {
          throw new AppError(400, 'STORY_UI_INVALID_ACTION');
        }
        const block = findStoryUiBlock(store, source, blockId);
        if (!block) throw new AppError(400, 'STORY_UI_INVALID_ACTION');
        const updates = validateStoryUiInputValues(block, values);
        return mergeStoryUiVariablesInTransaction(
          store,
          chatId,
          sourceRevision,
          sourceHash,
          updates
        );
      });
      if (outcome.changed) options.publish(chatId);
      return {
        ok: true as const,
        revision: outcome.state.revision,
        values: outcome.state.values,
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
        surfaceId,
        componentId,
        eventName,
        context,
        mode,
        idempotencyKey,
        inputValues,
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
        surfaceId: surfaceId ?? 'main',
        ...(componentId !== undefined ? { componentId } : {}),
        name: eventName,
        context,
        mode,
      };
      const result = store.transaction(() => {
        const previous = store.db
          .prepare(`SELECT id,json_extract(command,'$.storyUiAction') AS action,
              json_extract(command,'$.storyUiInputValues') AS inputValues
            FROM runs WHERE chat_id=? AND request_key=?`)
          .get(chatId, idempotencyKey);
        if (previous) {
          const prevInputs =
            typeof previous.inputValues === 'string' ? JSON.parse(previous.inputValues) : undefined;
          if (
            typeof previous.action !== 'string' ||
            !isDeepStrictEqual(JSON.parse(previous.action), action) ||
            !isDeepStrictEqual(prevInputs, inputValues)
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

        if (inputValues !== undefined) {
          if (
            Object.keys(record(inputValues)).length > 0 &&
            resolveChatNativeWorkState(store, chatId, chat).isNativeWorkOnly
          ) {
            throw new AppError(400, 'STORY_UI_INVALID_ACTION');
          }
          const block = findStoryUiBlock(store, source, action.blockId);
          if (!block) throw new AppError(400, 'STORY_UI_INVALID_ACTION');
          const updates = validateStoryUiInputValues(block, inputValues);
          if (Object.keys(updates).length > 0) {
            mergeStoryUiVariablesInTransaction(
              store,
              chatId,
              action.sourceRevision,
              action.sourceHash,
              updates
            );
          }
        }

        const receipt: StoryUiAction = { ...action, ...event };
        if (event.name === 'roll') {
          const sides = number(event.context.sides, 'number of dice sides', 2, 1000);
          const count = number(event.context.count ?? 1, 'number of dice', 1, 20);
          receipt.roll = {
            sides,
            results: Array.from({ length: count }, () => randomInt(1, sides + 1)),
          };
        }
        const prompt = actionRequest(source.text, receipt);
        return store.createRunInTransaction(
          chatId,
          {
            request: prompt,
            expectedRevision: action.sourceRevision,
            expectedSourceHash: action.sourceHash,
            expectedSettingsRevision: chat.settingsRevision,
            idempotencyKey,
            storyUiAction: action,
            ...(inputValues !== undefined ? { storyUiInputValues: inputValues } : {}),
          },
          (current) => {
            const profile = store.product.snapshot(chatId);
            const snapshot: RunSnapshot = {
              chatId,
              parentRevision: current.headRevision,
              settingsRevision: current.settingsRevision,
              settings: resolveRunSettings(store.db, current.settings),
              request: prompt,
              storyUiAction: receipt,
              history: store.history(current.headRevision),
              resources: store.product.resources(chatId, profile),
              ...(profile ? { profile } : {}),
            };
            options.requireRequestModel(snapshot);
            return snapshot;
          }
        );
      });
      if (result.created) {
        options.publish(chatId);
        options.narrativeExtractor?.onRunQueued(chatId, result.run.parentRevision, null);
        if (result.run.status === 'queued') options.execute(result.run.id);
      }
      return runResponse(request.headers.prefer, result.run);
    }
  );
}
