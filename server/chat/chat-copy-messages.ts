import { isAuthoredOpening } from './authored-opening.js';
import { readStoredRunSnapshot } from '../execution/run-projections.js';
import type { CopiedMessageState } from '../../core/chat-backup.js';
import { isNativeWorkContent } from '../../core/content-model.js';
import type { MessageChanges } from '../../core/message-changes.js';
import type { NativeOpeningStaging } from '../../core/native-work.js';
import type { SourceHistoryItem } from '../../core/source-history.js';
import type { NativeRisuAuthored } from '../../core/risu-native-execution.js';
import type { Store } from '../store.js';
import { AppError } from '../app-errors.js';

export function captureCopiedMessages(
  store: Store,
  history: readonly SourceHistoryItem[]
): CopiedMessageState[] {
  return history.map((item) => {
    const source = store.source(item.revision);
    const snapshot = readStoredRunSnapshot(store, source.runId);
    const opening = isAuthoredOpening(snapshot);
    let nativeOpening: { startId: string; staging?: NativeOpeningStaging } | undefined;
    if (opening && snapshot.packageStart?.mode === 'authored' && snapshot.packageStart.startId) {
      const startId = snapshot.packageStart.startId;
      let staging = snapshot.packageStart.staging
        ? structuredClone(snapshot.packageStart.staging)
        : undefined;
      if (!staging) {
        try {
          const chat = store.chat(source.chatId);
          const bot = store.product.stored('content', chat.botId);
          if (isNativeWorkContent(bot)) {
            const matched = bot.work.openings.find((entry) => entry.id === startId);
            if (matched?.staging) staging = structuredClone(matched.staging);
          }
        } catch {}
      }
      if (staging || snapshot.profile?.nativeWork || snapshot.packageStart.staging) {
        nativeOpening = { startId, ...(staging ? { staging } : {}) };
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
    return {
      sourceId: source.id,
      sourceHash: source.hash,
      ...(snapshot.messageChanges ? { changes: structuredClone(snapshot.messageChanges) } : {}),
      ...(snapshot.nativeRisuAuthored && !opening
        ? { authored: structuredClone(snapshot.nativeRisuAuthored) }
        : {}),
      ...(opening ? { opening: true } : {}),
      ...(nativeOpening ? { nativeOpening } : {}),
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
      { before: state, after: store.source(history[index].revision) },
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
    const snapshot = readStoredRunSnapshot(store, source.runId);
    if (state.changes) {
      const changes: MessageChanges = {
        removed: state.changes.removed.map(mapId),
        ...(state.changes.order ? { order: state.changes.order.map(mapId) } : {}),
        updated: state.changes.updated.map((item) => {
          const original = item.message;
          const mapped = original.sourceRevision ? sources.get(original.sourceRevision) : undefined;
          return {
            message: {
              ...original,
              id: mapId(original.id),
              ...(mapped
                ? {
                    sourceRevision: mapped.after.id,
                    sourceHash: mapped.after.hash,
                    runId: mapped.after.runId,
                  }
                : {}),
            },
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
        };
      }
    }
    if (state.changes || state.authored || state.opening || state.nativeOpening)
      store.db
        .prepare('UPDATE runs SET snapshot=? WHERE id=?')
        .run(JSON.stringify(snapshot), source.runId);
  }
}
