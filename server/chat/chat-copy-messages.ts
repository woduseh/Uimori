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
import type { SourceHistoryItem } from '../../core/source-history.js';
import type { NativeRisuAuthored } from '../../core/risu-native-execution.js';
import type { Store } from '../store.js';
import { AppError } from '../app-errors.js';
import { readSceneCheckpoint } from './scene-tree.js';

export function captureCopiedMessages(
  store: Store,
  history: readonly SourceHistoryItem[]
): CopiedMessageState[] {
  const indexBySourceId = new Map(history.map((item, idx) => [item.revision, idx]));
  return history.map((item, index) => {
    const source = store.source(item.revision);
    const sceneCheckpoint = readSceneCheckpoint(store, source.chatId, source.id, {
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
    const snapshot = readStoredRunSnapshot(store, source.runId);
    const opening = isAuthoredOpening(snapshot);
    let nativeOpening:
      | { startId: string; staging?: NativeOpeningStaging; visualPresetId?: string }
      | undefined;
    if (opening && snapshot.packageStart?.mode === 'authored' && snapshot.packageStart.startId) {
      const startId = snapshot.packageStart.startId;
      let staging = snapshot.packageStart.staging
        ? structuredClone(snapshot.packageStart.staging)
        : undefined;
      let visualPresetId = snapshot.packageStart.visualPresetId;
      if (!staging || !visualPresetId) {
        try {
          const chat = store.chat(source.chatId);
          const bot = store.product.stored('content', chat.botId);
          if (isNativeWorkContent(bot)) {
            const matched = bot.work.openings.find((entry) => entry.id === startId);
            if (!staging && matched?.staging) staging = structuredClone(matched.staging);
            if (!visualPresetId && matched?.visualPresetId) {
              visualPresetId = matched.visualPresetId;
            }
          }
        } catch {}
      }
      if (
        staging ||
        visualPresetId ||
        snapshot.profile?.nativeWork ||
        snapshot.packageStart.staging
      ) {
        nativeOpening = {
          startId,
          ...(staging ? { staging } : {}),
          ...(visualPresetId ? { visualPresetId } : {}),
        };
      } else {
        try {
          const chat = store.chat(source.chatId);
          const bot = store.product.stored('content', chat.botId);
          if (isNativeWorkContent(bot)) {
            nativeOpening = { startId };
          }
        } catch {}
      }
    }
    let readScope: NarrativeReadScope | undefined;
    if (snapshot.readScope) {
      const writeParentRevision = index > 0 ? history[index - 1]!.revision : null;
      if (snapshot.readScope.mode === 'flashback') {
        const resolved = resolveFlashbackReadScope(store, source.chatId, snapshot.readScope, {
          capturedSources: snapshot.capturedSources,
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
      ...(snapshot.messageChanges ? { changes: structuredClone(snapshot.messageChanges) } : {}),
      ...(snapshot.nativeRisuAuthored && !opening
        ? { authored: structuredClone(snapshot.nativeRisuAuthored) }
        : {}),
      ...(opening ? { opening: true } : {}),
      ...(nativeOpening ? { nativeOpening } : {}),
      ...(readScope ? { readScope } : {}),
    };
  });
}

export function mapCopiedMessageTexts(
  messages: CopiedMessageState[],
  transform: (text: string) => string
): void {
  for (const state of messages) {
    for (const item of state.changes?.updated ?? [])
      item.message.text = transform(item.message.text);
    for (const message of state.authored?.messages ?? []) message.data = transform(message.data);
  }
}

export function restoreCopiedMessages(
  store: Store,
  states: readonly CopiedMessageState[],
  history: readonly SourceHistoryItem[]
): void {
  if (states.length !== history.length) throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const sources = new Map(
    states.map((state, index) => [
      state.sourceId,
      { before: state, after: store.source(history[index].revision), index },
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
    const source = store.source(history[index].revision);
    if (!source.runId) {
      if (state.opening) {
        store.db.prepare('UPDATE sources SET is_opening=1 WHERE id=?').run(source.id);
      }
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
