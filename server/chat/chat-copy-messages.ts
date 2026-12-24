import { isAuthoredOpening } from './authored-opening.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
import { readStoredRunSnapshot } from '../execution/run-projections.js';
import type { CopiedMessageState, ScriptReplay } from '../../core/chat-backup.js';
import { isNativeWorkContent } from '../../core/content-model.js';
import type { MessageChanges } from '../../core/message-changes.js';
import {
  validateNarrativeReadScope,
  type NarrativeReadScope,
} from '../../core/narrative-ledger.js';
import type { NativeOpeningStaging } from '../../core/native-work.js';
import { mapJsonStrings } from '../../core/portable-media-refs.js';
import { WORK_STATE_MAX_JSON_BYTES } from '../../core/work-state-actions.js';
import type { SourceHistoryItem } from '../../core/source-history.js';
import type { NativeRisuAuthored } from '../../core/risu-native-execution.js';
import type { RunSnapshot } from '../../core/types.js';
import type { Chat, Source, Store } from '../store.js';
import { AppError } from '../app-errors.js';
import { HttpError } from '../request-validation.js';
import { readSceneCheckpoint, type SceneStateCheckpoint } from './scene-tree.js';

export type CapturedRunFields = {
  id: string;
  request: string;
  requestImages?: RunSnapshot['requestImages'];
  packageStart?: RunSnapshot['packageStart'];
  readScope?: RunSnapshot['readScope'];
  messageChanges?: RunSnapshot['messageChanges'];
  nativeRisuAuthored?: RunSnapshot['nativeRisuAuthored'];
  hasNativeWork: boolean;
};

export function readChatRunCaptureFields(
  store: Store,
  chatId: string
): Map<string, CapturedRunFields> {
  const rows = store
    .stmt(
      `SELECT id,
        request,
        json_extract(snapshot, '$.requestImages') AS requestImages,
        json_extract(snapshot, '$.packageStart') AS packageStart,
        json_extract(snapshot, '$.readScope') AS readScope,
        json_extract(snapshot, '$.messageChanges') AS messageChanges,
        json_extract(snapshot, '$.nativeRisuAuthored') AS nativeRisuAuthored,
        json_extract(snapshot, '$.profile.nativeWork') AS profileNativeWork
       FROM runs
       WHERE chat_id = ?`
    )
    .all(chatId) as {
    id: string;
    request: string;
    requestImages: string | null;
    packageStart: string | null;
    readScope: string | null;
    messageChanges: string | null;
    nativeRisuAuthored: string | null;
    profileNativeWork: unknown;
  }[];
  const byId = new Map<string, CapturedRunFields>();
  for (const row of rows) {
    byId.set(String(row.id), {
      id: String(row.id),
      request: String(row.request),
      ...(typeof row.requestImages === 'string'
        ? { requestImages: JSON.parse(row.requestImages) as RunSnapshot['requestImages'] }
        : {}),
      ...(typeof row.packageStart === 'string'
        ? { packageStart: JSON.parse(row.packageStart) as RunSnapshot['packageStart'] }
        : {}),
      ...(typeof row.readScope === 'string'
        ? { readScope: JSON.parse(row.readScope) as RunSnapshot['readScope'] }
        : {}),
      ...(typeof row.messageChanges === 'string'
        ? { messageChanges: JSON.parse(row.messageChanges) as RunSnapshot['messageChanges'] }
        : {}),
      ...(typeof row.nativeRisuAuthored === 'string'
        ? {
            nativeRisuAuthored: JSON.parse(
              row.nativeRisuAuthored
            ) as RunSnapshot['nativeRisuAuthored'],
          }
        : {}),
      hasNativeWork:
        row.profileNativeWork !== null &&
        row.profileNativeWork !== undefined &&
        row.profileNativeWork !== 0 &&
        row.profileNativeWork !== '',
    });
  }
  return byId;
}

export type CaptureCopiedMessagesContext = {
  chat?: Chat;
  sourcesById?: ReadonlyMap<string, Source>;
  getCheckpoint?: (checkpointId: string) => SceneStateCheckpoint | undefined;
  runFieldsById?: ReadonlyMap<string, CapturedRunFields>;
};

export function captureCopiedMessages(
  store: Store,
  history: readonly SourceHistoryItem[],
  context?: CaptureCopiedMessagesContext
): CopiedMessageState[] {
  if (history.length === 0) return [];
  const indexBySourceId = new Map(history.map((item, idx) => [item.revision, idx]));
  const sourcesById =
    context?.sourcesById ??
    new Map(store.sourcesBatch(history.map((item) => item.revision)).map((s) => [s.id, s]));
  const firstChatId = context?.chat?.id ?? sourcesById.get(history[0]!.revision)?.chatId;
  const runFieldsById =
    context?.runFieldsById ??
    (firstChatId ? readChatRunCaptureFields(store, firstChatId) : undefined);

  let cachedBotLoaded = false;
  let cachedBot: ReturnType<Store['product']['stored']> | undefined;
  const getBot = (chatId: string) => {
    if (cachedBotLoaded) return cachedBot;
    cachedBotLoaded = true;
    try {
      const chat = context?.chat?.id === chatId ? context.chat : store.chat(chatId);
      cachedBot = store.product.stored('content', chat.botId);
    } catch {
      cachedBot = undefined;
    }
    return cachedBot;
  };

  return history.map((item, index) => {
    const source = sourcesById.get(item.revision) ?? store.source(item.revision);
    const sceneCheckpoint = context?.getCheckpoint
      ? context.getCheckpoint(source.id)
      : readSceneCheckpoint(store, source.chatId, source.id, {
          onCorrupt: 'report',
        });
    const receipt = sceneCheckpoint?.scriptReceipt;
    // Only carry replay inputs/outputs. Diagnostics and local revision numbers stay in this DB.
    const scriptReplay: ScriptReplay | undefined = receipt
      ? {
          baseWorkState: receipt.baseWorkState,
          baseWorkControls: receipt.baseWorkControls,
          appliedWorkState: receipt.appliedWorkState,
          appliedWorkControls: receipt.appliedWorkControls,
          writebackApplied: receipt.writebackApplied,
        }
      : undefined;
    const common: CopiedMessageState = {
      sourceId: source.id,
      sourceHash: source.hash,
      ...(sceneCheckpoint?.workControls !== undefined
        ? {
            workControls: sceneCheckpoint.workControls,
            ...(sceneCheckpoint.workControlsRevision ? { workControlsOverridden: true } : {}),
          }
        : {}),
      ...(sceneCheckpoint?.workState !== undefined
        ? {
            workState: sceneCheckpoint.workState,
            ...(!sceneCheckpoint.workStateRevision ? { workStateInherited: true } : {}),
          }
        : {}),
      ...(scriptReplay ? { scriptReplay } : {}),
    };
    if (!source.runId) {
      return { ...common, ...(source.isOpening ? { opening: true } : {}) };
    }
    const runFields = runFieldsById?.get(source.runId);
    if (!runFields) throw new HttpError(404, 'Run not found');
    const opening = isAuthoredOpening({
      packageStart: runFields.packageStart,
      nativeRisuAuthored: runFields.nativeRisuAuthored,
    });
    let nativeOpening:
      | { startId: string; staging?: NativeOpeningStaging; visualPresetId?: string }
      | undefined;
    if (opening && runFields.packageStart?.mode === 'authored' && runFields.packageStart.startId) {
      const startId = runFields.packageStart.startId;
      let staging = runFields.packageStart.staging
        ? structuredClone(runFields.packageStart.staging)
        : undefined;
      let visualPresetId = runFields.packageStart.visualPresetId;
      if (!staging || !visualPresetId) {
        const bot = getBot(source.chatId);
        if (bot && isNativeWorkContent(bot)) {
          const matched = bot.work.openings.find((entry) => entry.id === startId);
          if (!staging && matched?.staging) staging = structuredClone(matched.staging);
          if (!visualPresetId && matched?.visualPresetId) {
            visualPresetId = matched.visualPresetId;
          }
        }
      }
      if (staging || visualPresetId || runFields.hasNativeWork || runFields.packageStart.staging) {
        nativeOpening = {
          startId,
          ...(staging ? { staging } : {}),
          ...(visualPresetId ? { visualPresetId } : {}),
        };
      } else {
        const bot = getBot(source.chatId);
        if (bot && isNativeWorkContent(bot)) {
          nativeOpening = { startId };
        }
      }
    }
    let readScope: NarrativeReadScope | undefined;
    if (runFields.readScope) {
      const writeParentRevision = index > 0 ? history[index - 1]!.revision : null;
      if (runFields.readScope.mode === 'flashback') {
        const capturedRow = store
          .stmt(
            "SELECT json_extract(snapshot, '$.capturedSources') AS capturedSources FROM runs WHERE id=?"
          )
          .get(source.runId) as { capturedSources: string | null } | undefined;
        const capturedSources =
          typeof capturedRow?.capturedSources === 'string'
            ? (JSON.parse(capturedRow.capturedSources) as string[])
            : undefined;
        const resolved = resolveFlashbackReadScope(store, source.chatId, runFields.readScope, {
          capturedSources,
        });
        let readThroughRevision: string | null = null;
        if (resolved.readThroughRevision !== null) {
          const anchorIdx = indexBySourceId.get(resolved.readThroughRevision);
          if (anchorIdx !== undefined && anchorIdx < index) {
            readThroughRevision = resolved.readThroughRevision;
          } else {
            for (let i = resolved.history.length - 1; i >= 0; i--) {
              const rev = resolved.history[i]!.revision;
              const revIdx = indexBySourceId.get(rev);
              if (revIdx !== undefined && revIdx < index) {
                readThroughRevision = rev;
                break;
              }
            }
          }
        }
        readScope = {
          mode: 'flashback',
          writeParentRevision,
          readThroughRevision,
        };
      } else {
        readScope = {
          mode: 'present',
          writeParentRevision,
          readThroughRevision: writeParentRevision,
        };
      }
    }
    return {
      ...common,
      ...(runFields.messageChanges ? { changes: structuredClone(runFields.messageChanges) } : {}),
      ...(runFields.nativeRisuAuthored && !opening
        ? { authored: structuredClone(runFields.nativeRisuAuthored) }
        : {}),
      ...(opening ? { opening: true } : {}),
      ...(nativeOpening ? { nativeOpening } : {}),
      ...(readScope ? { readScope } : {}),
    };
  });
}

function promoteBoundedWorkState(
  state: Record<string, unknown>,
  transform: (text: string) => string
): Record<string, unknown> {
  const promoted = mapJsonStrings(state, transform);
  if (promoted === state) return state;
  return Buffer.byteLength(JSON.stringify(promoted), 'utf8') <= WORK_STATE_MAX_JSON_BYTES
    ? promoted
    : state;
}

export function mapCopiedMessageTexts(
  messages: CopiedMessageState[],
  transform: (text: string) => string
): void {
  for (const state of messages) {
    for (const item of state.changes?.updated ?? [])
      item.message.text = transform(item.message.text);
    for (const message of state.authored?.messages ?? []) message.data = transform(message.data);
    if (state.workState !== undefined) {
      state.workState = promoteBoundedWorkState(state.workState, transform);
    }
    if (state.scriptReplay !== undefined) {
      state.scriptReplay = {
        ...state.scriptReplay,
        ...(state.scriptReplay.baseWorkState
          ? { baseWorkState: promoteBoundedWorkState(state.scriptReplay.baseWorkState, transform) }
          : {}),
        ...(state.scriptReplay.appliedWorkState
          ? {
              appliedWorkState: promoteBoundedWorkState(
                state.scriptReplay.appliedWorkState,
                transform
              ),
            }
          : {}),
      };
    }
  }
}

export function restoreCopiedMessages(
  store: Store,
  states: readonly CopiedMessageState[],
  history: readonly SourceHistoryItem[]
): void {
  if (states.length !== history.length) throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const restoredSources = store.sourcesBatch(history.map((item) => item.revision));
  const sources = new Map(
    states.map((state, index) => [
      state.sourceId,
      { before: state, after: restoredSources[index]!, index },
    ])
  );
  const mapId = (id: string): string =>
    id.replace(/^(source|request|native):([^:]+)(.*)$/u, (raw, kind, sourceId, suffix) => {
      const mapped = sources.get(sourceId);
      return mapped
        ? mapped.before.opening && !mapped.before.authored && kind === 'source'
          ? `native:${mapped.after.id}:0`
          : `${kind}:${mapped.after.id}${suffix}`
        : raw;
    });
  for (const [index, state] of states.entries()) {
    const source = restoredSources[index]!;
    if (state.opening) {
      store.stmt('UPDATE sources SET is_opening=1 WHERE id=?').run(source.id);
    }
    if (!source.runId) continue;
    if (
      !state.changes &&
      !state.authored &&
      !state.opening &&
      !state.nativeOpening &&
      state.readScope === undefined
    ) {
      continue;
    }
    const snapshot = readStoredRunSnapshot(store, source.runId);
    if (state.changes) {
      const changes: MessageChanges = {
        removed: state.changes.removed.map(mapId),
        ...(state.changes.order ? { order: state.changes.order.map(mapId) } : {}),
        updated: state.changes.updated.map((item) => {
          const original = item.message;
          const mapped = original.sourceRevision ? sources.get(original.sourceRevision) : undefined;
          const nextMsg = {
            ...original,
            id: mapId(original.id),
            ...(mapped
              ? {
                  sourceRevision: mapped.after.id,
                  sourceHash: mapped.after.hash,
                }
              : {}),
          };
          if (mapped) {
            if (mapped.after.runId) nextMsg.runId = mapped.after.runId;
            else delete nextMsg.runId;
          }
          return {
            message: nextMsg,
            ...(item.expectedSourceHash
              ? {
                  expectedSourceHash:
                    mapped && mapped.before.sourceHash === item.expectedSourceHash
                      ? mapped.after.hash
                      : item.expectedSourceHash,
                }
              : {}),
          };
        }),
      };
      snapshot.messageChanges = changes;
    }
    if (state.authored) {
      const imageIndexes = new Set<number>();
      for (const message of state.authored.messages) {
        if (message.requestImageIndexes === undefined) continue;
        if (
          message.role !== 'user' ||
          !Array.isArray(message.requestImageIndexes) ||
          message.requestImageIndexes.some((index) => {
            if (
              !Number.isSafeInteger(index) ||
              index < 0 ||
              !snapshot.requestImages?.[index] ||
              imageIndexes.has(index)
            )
              return true;
            imageIndexes.add(index);
            return false;
          })
        )
          throw new AppError(400, 'CHAT_BACKUP_INVALID');
      }
      if (imageIndexes.size !== (snapshot.requestImages?.length ?? 0))
        throw new AppError(400, 'CHAT_BACKUP_INVALID');
      snapshot.nativeRisuAuthored = {
        version: 1,
        action: 'copied-messages',
        messages: state.authored.messages.map((message) => ({
          ...message,
          ...(message.id ? { id: mapId(message.id) } : {}),
        })),
        ...(state.authored.greeting ? { greeting: true } : {}),
      } satisfies NativeRisuAuthored;
    } else if (state.opening) {
      snapshot.nativeRisuAuthored = {
        version: 1,
        action: 'copied-opening',
        greeting: true,
        messages: [{ role: 'char', data: source.text }],
      };
      if (state.nativeOpening) {
        if (
          typeof state.nativeOpening !== 'object' ||
          typeof state.nativeOpening.startId !== 'string' ||
          !state.nativeOpening.startId.trim()
        )
          throw new AppError(400, 'CHAT_BACKUP_INVALID');
        const chat = store.chat(source.chatId);
        const botAttachment = snapshot.profile?.packageAttachments?.find(
          (item) => item.role === 'bot'
        );
        const botId = botAttachment?.id ?? chat.botId;
        const botRevision =
          botAttachment?.revision ??
          (() => {
            try {
              return store.product.available('content', botId).revision;
            } catch {
              return 1;
            }
          })();
        snapshot.packageStart = {
          packageId: botId,
          packageRevision: botRevision,
          startId: state.nativeOpening.startId,
          mode: 'authored',
          title: '도입문',
          text: source.text,
          ...(state.nativeOpening.staging
            ? { staging: structuredClone(state.nativeOpening.staging) }
            : {}),
          ...(state.nativeOpening.visualPresetId
            ? { visualPresetId: state.nativeOpening.visualPresetId }
            : {}),
        };
      }
    }
    if (state.readScope !== undefined) {
      let validated: NarrativeReadScope;
      try {
        validated = validateNarrativeReadScope(state.readScope);
      } catch {
        throw new AppError(400, 'CHAT_BACKUP_INVALID');
      }
      let mappedWriteParent: string | null;
      if (validated.writeParentRevision === null) {
        if (index !== 0) throw new AppError(400, 'CHAT_BACKUP_INVALID');
        mappedWriteParent = null;
      } else {
        const mapped = sources.get(validated.writeParentRevision);
        if (!mapped || mapped.index >= index) throw new AppError(400, 'CHAT_BACKUP_INVALID');
        mappedWriteParent = mapped.after.id;
      }
      let mappedReadThrough: string | null;
      if (validated.readThroughRevision === null) {
        mappedReadThrough = null;
      } else {
        const mapped = sources.get(validated.readThroughRevision);
        if (!mapped || mapped.index >= index) throw new AppError(400, 'CHAT_BACKUP_INVALID');
        mappedReadThrough = mapped.after.id;
      }
      snapshot.readScope = {
        mode: validated.mode,
        writeParentRevision: mappedWriteParent,
        readThroughRevision: mappedReadThrough,
      };
    }
    if (state.changes || state.authored || state.opening || state.nativeOpening || state.readScope)
      store.db
        .prepare('UPDATE runs SET snapshot=? WHERE id=?')
        .run(JSON.stringify(snapshot), source.runId);
  }
}
