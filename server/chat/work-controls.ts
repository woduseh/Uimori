import type { FastifyInstance } from 'fastify';
import { chatEndpoints, type ChatWorkControls, type UpdateWorkControls } from '#contracts';
import { chatOperations } from '#contracts/operations';
import { mapJsonStrings } from '../../core/portable-media-refs.js';
import { sha256Hex } from '../../core/sha256.js';
import type { RunSnapshot } from '../../core/types.js';
import { ValidationError } from '../../core/validation-error.js';
import {
  canonicalWorkDirectionPayload,
  defaultWorkValues,
  normalizeWorkValues,
  type FrozenWorkDirection,
  type WorkField,
  type WorkValues,
} from '../../core/work-fields.js';
import { AppError, validationAppError } from '../app-errors.js';
import { independentTextMedia } from './chat-media.js';
import { registerEndpoint } from '../endpoint.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
import type { Store } from '../store.js';
import {
  ensureSceneCheckpointInTransaction,
  readSceneCheckpoint,
  resolveWorkControlsAtRevision,
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointWorkControlsInTransaction,
} from './scene-tree.js';

export function computeWorkDirectionDigest(
  fields: readonly WorkField[],
  values: WorkValues
): string {
  return sha256Hex(canonicalWorkDirectionPayload(fields, values));
}

export function resolveRunWorkDirection(
  store: Store,
  snapshot: Pick<
    RunSnapshot,
    'chatId' | 'parentRevision' | 'profile' | 'readScope' | 'capturedSources'
  >
): FrozenWorkDirection | undefined {
  const workSession = snapshot.profile?.workSession;
  if (!workSession?.fields.length) return undefined;
  const fields = workSession.fields;

  let targetRevision: string | null = snapshot.parentRevision;
  if (snapshot.readScope?.mode === 'flashback') {
    targetRevision = resolveFlashbackReadScope(store, snapshot.chatId, snapshot.readScope, {
      capturedSources: snapshot.capturedSources,
    }).readThroughRevision;
    if (targetRevision === null) {
      const values = normalizeWorkValues(fields, workSession.initialValues);
      return {
        values,
        digest: computeWorkDirectionDigest(fields, values),
      };
    }
  }

  const values = resolveWorkControlsAtRevision(store, snapshot.chatId, targetRevision, {
    profile: snapshot.profile,
  });
  if (!values) return undefined;

  return {
    values,
    digest: computeWorkDirectionDigest(fields, values),
  };
}

export function readChatWorkControls(store: Store, chatId: string): ChatWorkControls {
  const chat = store.chat(chatId);
  const profile = store.profiles.get(chatId, chat);
  const targetKey = chat.headRevision ?? ROOT_SCENE_CHECKPOINT_ID;
  const checkpoint = readSceneCheckpoint(store, chatId, targetKey, { onCorrupt: 'report' });
  const activeRun = Boolean(
    store.db
      .prepare("SELECT 1 FROM runs WHERE chat_id=? AND status IN ('queued','running') LIMIT 1")
      .get(chatId)
  );
  const workSession = profile.workSession?.fields.length ? profile.workSession : null;
  const values = workSession
    ? (resolveWorkControlsAtRevision(store, chatId, chat.headRevision, {
        profile,
        onCorrupt: 'report',
      }) ?? defaultWorkValues(workSession.fields))
    : {};

  return {
    chatId,
    headRevision: chat.headRevision,
    revision: checkpoint?.workControlsRevision ?? 0,
    workSession,
    values,
    activeRun,
  };
}

export function updateChatWorkControls(
  store: Store,
  chatId: string,
  input: Omit<UpdateWorkControls, 'chatId'>
): ChatWorkControls {
  store.transaction(() => {
    const chat = store.writableChat(chatId);
    const active = store.db
      .prepare("SELECT 1 FROM runs WHERE chat_id=? AND status IN ('queued','running') LIMIT 1")
      .get(chatId);
    if (active) throw new AppError(409, 'WORK_CONTROLS_RUN_ACTIVE');
    if (
      input.expectedHeadRevision !== undefined &&
      chat.headRevision !== input.expectedHeadRevision
    ) {
      throw new AppError(409, 'REVISION_CONFLICT');
    }

    const profile = store.profiles.get(chatId, chat);
    const workSession = profile.workSession;
    if (!workSession?.fields.length) {
      throw new AppError(400, 'WORK_CONTROLS_UNAVAILABLE');
    }

    const targetKey = chat.headRevision ?? ROOT_SCENE_CHECKPOINT_ID;
    ensureSceneCheckpointInTransaction(store, chatId, targetKey);
    const existing = readSceneCheckpoint(store, chatId, targetKey);
    const currentRevision = existing?.workControlsRevision ?? 0;
    if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
      throw new AppError(409, 'REVISION_CONFLICT');
    }

    let normalized: WorkValues;
    try {
      const promotedValues = mapJsonStrings(input.values, (text) =>
        independentTextMedia(store, text)
      );
      normalized = normalizeWorkValues(workSession.fields, promotedValues, {
        errorCode: 'INVALID_REQUEST',
      });
    } catch (error) {
      if (error instanceof ValidationError) throw validationAppError(error);
      throw error;
    }

    writeSceneCheckpointWorkControlsInTransaction(
      store,
      chatId,
      targetKey,
      normalized,
      currentRevision + 1
    );
    store.event(chatId, 'work-controls.updated', targetKey);
  });

  return readChatWorkControls(store, chatId);
}

export function workControlsRoutes(
  app: FastifyInstance,
  store: Store,
  publish: (chatId: string) => void
): void {
  registerEndpoint(
    app,
    chatEndpoints.readWorkControls,
    chatOperations.readWorkControls,
    ({ chatId }) => readChatWorkControls(store, chatId)
  );
  registerEndpoint(
    app,
    chatEndpoints.updateWorkControls,
    chatOperations.updateWorkControls,
    ({ chatId, ...input }) => {
      const result = updateChatWorkControls(store, chatId, input);
      publish(chatId);
      return result;
    }
  );
}
