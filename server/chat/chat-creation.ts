import { newChatPersona } from '../../core/bot-defaults.js';
import { isNativeWorkContent, type ContentRef } from '../../core/product.js';
import type { Chat } from '../../core/types.js';
import { ValidationError } from '../../core/validation-error.js';
import {
  defaultWorkValues,
  normalizeWorkValues,
  type WorkSession,
  type WorkValues,
} from '../../core/work-fields.js';
import { AppError, validationAppError } from '../app-errors.js';
import { canonicalPayloadHash } from '../json-hash.js';
import { readImportReceipt, saveImportReceipt } from '../library/import-operations.js';
import {
  createPackageStartInTransaction,
  type RenderedNativeOpeningPayload,
} from '../library/package-start.js';
import { runWorkScriptRenderOpening } from '../work-scripts/work-script-runtime.js';
import { chatTitle, fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import { chatGenerationDefaults } from './chat-generation-defaults.js';
import {
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointWorkControlsInTransaction,
} from './scene-tree.js';

type ParsedNativeStart = {
  packageRevision: number;
  startId: string | null;
  values?: unknown;
  modules?: ContentRef[];
  storyUi?: boolean;
  idempotencyKey: string;
};

function parseNativeStart(value: unknown): ParsedNativeStart {
  const ns = record(value);
  fields(ns, ['packageRevision', 'startId', 'values', 'modules', 'storyUi', 'idempotencyKey']);
  const packageRevision = number(ns.packageRevision, 'package revision', 1);
  const startId = ns.startId === null ? null : text(ns.startId, 'start ID', 200);
  const idempotencyKey = text(ns.idempotencyKey, 'idempotency key', 120);
  if (ns.storyUi !== undefined && typeof ns.storyUi !== 'boolean') {
    throw new HttpError(400, 'Invalid storyUi choice');
  }
  let modules: ContentRef[] | undefined;
  if (ns.modules !== undefined) {
    if (!Array.isArray(ns.modules) || ns.modules.length > 100) {
      throw new HttpError(400, 'Invalid modules list');
    }
    modules = ns.modules.map((item) => {
      const ref = record(item);
      fields(ref, ['id', 'revision']);
      return {
        id: text(ref.id, 'module ID', 100),
        revision: number(ref.revision, 'module revision', 1),
      };
    });
  }
  return {
    packageRevision,
    startId,
    ...(ns.values !== undefined ? { values: ns.values } : {}),
    ...(modules !== undefined ? { modules } : {}),
    ...(ns.storyUi !== undefined ? { storyUi: ns.storyUi } : {}),
    idempotencyKey,
  };
}

export function createChat(
  store: Store,
  value: unknown,
  renderedOpening?: RenderedNativeOpeningPayload
): { chat: Chat; autoTitle: boolean; created: boolean } {
  const body = record(value);
  fields(body, ['title', 'botId', 'autoTitle', 'titleLocale', 'persona', 'nativeStart']);
  if (body.autoTitle !== undefined && typeof body.autoTitle !== 'boolean')
    throw new HttpError(400, 'Invalid automatic title choice');
  let persona: ContentRef | null | undefined;
  if (body.persona === null) persona = null;
  else if (body.persona !== undefined) {
    const ref = record(body.persona);
    fields(ref, ['id', 'revision']);
    persona = {
      id: text(ref.id, 'persona ID', 100),
      revision: number(ref.revision, 'persona revision'),
    };
  }
  const botId = body.botId === undefined ? undefined : text(body.botId, 'bot ID', 100);
  const title = chatTitle(body.title);
  const autoTitle = body.autoTitle === true;

  if (body.nativeStart === undefined) {
    return store.transaction(() => {
      let workSession: WorkSession | undefined;
      if (botId !== undefined) {
        const bot = store.product.available('content', botId);
        if (isNativeWorkContent(bot) && bot.work.controls?.length) {
          workSession = {
            fields: structuredClone(bot.work.controls),
            initialValues: defaultWorkValues(bot.work.controls),
          };
        }
      }
      const chat = store.createChatInTransaction(title, {
        ...(botId === undefined ? {} : { botId }),
        ...(persona === undefined ? {} : { persona }),
        ...(workSession ? { workSession } : {}),
      });
      if (workSession) {
        writeSceneCheckpointWorkControlsInTransaction(
          store,
          chat.id,
          ROOT_SCENE_CHECKPOINT_ID,
          workSession.initialValues,
          0
        );
      }
      return {
        chat,
        autoTitle,
        created: true,
      };
    });
  }

  if (botId === undefined) throw new HttpError(400, 'Native start requires a bot ID');
  const nativeStart = parseNativeStart(body.nativeStart);
  const receiptKey = `chat:create-native:${nativeStart.idempotencyKey}`;
  const digest = canonicalPayloadHash({
    title,
    botId,
    autoTitle,
    persona: persona ?? null,
    nativeStart,
  });

  return store.transaction(() => {
    const prior = readImportReceipt<{ chatId: string; autoTitle: boolean }>(
      store,
      receiptKey,
      digest
    );
    if (prior) {
      if (!store.db.prepare('SELECT 1 FROM chats WHERE id=?').get(prior.chatId)) {
        throw new AppError(410, 'CHAT_COPY_REMOVED');
      }
      return {
        chat: store.chat(prior.chatId),
        autoTitle: prior.autoTitle,
        created: false,
      };
    }

    const bot = store.product.available('content', botId);
    if (!isNativeWorkContent(bot)) {
      throw new HttpError(400, 'Native start requires a native work bot');
    }
    if (bot.revision !== nativeStart.packageRevision) {
      throw new AppError(409, 'REVISION_CONFLICT');
    }
    if (
      nativeStart.startId !== null &&
      !bot.work.openings.some((opening) => opening.id === nativeStart.startId)
    ) {
      throw new AppError(400, 'PACKAGE_START_NOT_FOUND');
    }

    let workSession: WorkSession | undefined;
    if (bot.work.controls?.length) {
      let initialValues: WorkValues;
      try {
        initialValues = normalizeWorkValues(bot.work.controls, nativeStart.values, {
          errorCode: 'INVALID_REQUEST',
        });
      } catch (error) {
        if (error instanceof ValidationError) throw validationAppError(error);
        throw error;
      }
      workSession = {
        fields: structuredClone(bot.work.controls),
        initialValues,
      };
    } else if (nativeStart.values !== undefined) {
      const provided = record(nativeStart.values);
      if (Object.keys(provided).length > 0) {
        throw new AppError(400, 'INVALID_REQUEST');
      }
    }

    const chat = store.createChatInTransaction(title, {
      botId,
      ...(persona === undefined ? {} : { persona }),
      ...(workSession ? { workSession } : {}),
      ...(nativeStart.storyUi === undefined ? {} : { storyUi: nativeStart.storyUi }),
      ...(nativeStart.modules?.length ? { modules: nativeStart.modules } : {}),
    });

    if (workSession) {
      writeSceneCheckpointWorkControlsInTransaction(
        store,
        chat.id,
        ROOT_SCENE_CHECKPOINT_ID,
        workSession.initialValues,
        0
      );
    }

    if (nativeStart.startId !== null) {
      createPackageStartInTransaction(
        store,
        chat.id,
        {
          packageId: bot.id,
          packageRevision: bot.revision,
          startId: nativeStart.startId,
          expectedSettingsRevision: chat.settingsRevision,
          expectedProfileRevision: store.product.profile(chat.id).revision,
          idempotencyKey: `native-create-start:${nativeStart.idempotencyKey}`,
        },
        renderedOpening
      );
    }

    saveImportReceipt(store, receiptKey, digest, { chatId: chat.id, autoTitle });
    return {
      chat: store.chat(chat.id),
      autoTitle,
      created: true,
    };
  });
}

/**
 * Async wrapper for `createChat` that pre-executes a scripted Native Work's `renderOpening`
 * hook outside the SQLite transaction when `nativeStart` selects an opening.
 */
export async function createChatAsync(
  store: Store,
  value: unknown
): Promise<{ chat: Chat; autoTitle: boolean; created: boolean }> {
  return createChat(store, value, await prepareChatOpening(store, value));
}

export async function prepareChatOpening(
  store: Store,
  value: unknown
): Promise<RenderedNativeOpeningPayload | undefined> {
  let renderedOpening: RenderedNativeOpeningPayload | undefined;
  try {
    const body = record(value);
    if (body.nativeStart !== undefined && typeof body.botId === 'string' && body.botId.trim()) {
      const nativeStart = parseNativeStart(body.nativeStart);
      if (nativeStart.startId !== null) {
        const bot = store.product.available('content', body.botId.trim());
        if (isNativeWorkContent(bot) && bot.work.scripts?.modules.length) {
          const opening = bot.work.openings.find((o) => o.id === nativeStart.startId);
          if (opening) {
            let userName = 'User';
            const selected =
              body.persona === undefined
                ? newChatPersona(store.organization.defaults(bot.id).persona)
                : body.persona;
            if (selected && typeof selected === 'object' && !Array.isArray(selected)) {
              const p = selected as { id?: unknown; revision?: unknown };
              if (typeof p.id === 'string' && typeof p.revision === 'number') {
                try {
                  userName = store.product.stored('content', p.id).title?.trim() || 'User';
                } catch {}
              }
            }
            const controls = bot.work.controls?.length
              ? normalizeWorkValues(bot.work.controls, nativeStart.values, {
                  errorCode: 'INVALID_REQUEST',
                })
              : null;
            const rendered = await runWorkScriptRenderOpening(store, {
              content: bot,
              opening,
              mode: 'apply',
              userName,
              workControls: controls,
              workState: {},
              allowBotAssets: chatGenerationDefaults(store.db).botAssets,
            });
            renderedOpening = {
              textMd: rendered.textMd,
              ...(rendered.statePatch ? { statePatch: rendered.statePatch } : {}),
              ...(rendered.bgm !== undefined ? { bgm: rendered.bgm } : {}),
            };
          }
        }
      }
    }
  } catch {
    // Let createChat handle authoritative validation errors inside transaction.
  }
  return renderedOpening;
}
