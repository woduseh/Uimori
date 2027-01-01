import { createHash } from 'node:crypto';
import { parseStoryUi } from '#story-ui';
import {
  applyVisibleHistory,
  projectVisibleLogicalHistory,
} from '../../core/narrative-visibility.js';
import { packageIdentityFromProfile } from '../../core/package-identity.js';
import { sceneInContext } from '../../core/scene-context.js';
import type { SourceTextRecord } from '../../core/source-blocks.js';
import { resolveTemplateVariableContext } from '../../core/template-variables.js';
import type { RunSnapshot } from '../../core/types.js';
import { isAuthoredOpening } from '../chat/authored-opening.js';
import { ChatOptionsStore } from '../chat/chat-options.js';
import { resolveRunVariableProfile } from '../chat/chat-variable-context.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
import { captureLogicalHistory } from '../library/prompt-snapshot.js';
import { resolveTranslationVisibleHistory } from '../story/narrative-context.js';
import type { Store } from '../store.js';
import {
  evaluateNativeRisuCbs,
  hasNativeRisuCbsHint,
  type NativeRisuCbsContext,
} from './risu-native-cbs.js';
import { nativeRisuContext } from './risu-native-context.js';

function maskStoryUiExact(text: string): {
  masked: string;
  restore: (evaluated: string) => string;
} {
  const uiSegments = parseStoryUi(text).filter((part) => part.kind !== 'prose');
  if (!uiSegments.length) return { masked: text, restore: (evaluated) => evaluated };
  let nonce = 0;
  let tokenPrefix: string;
  do {
    const hash = createHash('sha256')
      .update(`${text.length}:${nonce++}`)
      .digest('hex')
      .slice(0, 8)
      .toUpperCase();
    tokenPrefix = `UIMORICBSSTORYUI${hash}I`;
  } while (text.includes(tokenPrefix));
  const originals = uiSegments.map((part) => text.slice(part.start, part.end));
  let masked = text;
  for (let ordinal = uiSegments.length - 1; ordinal >= 0; ordinal--) {
    const part = uiSegments[ordinal]!;
    masked = masked.slice(0, part.start) + `${tokenPrefix}${ordinal}END` + masked.slice(part.end);
  }
  const escaped = tokenPrefix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const restorePattern = new RegExp(`${escaped}(\\d+)END`, 'gu');
  return {
    masked,
    restore: (evaluated: string) =>
      evaluated.replace(
        restorePattern,
        (token, index: string) => originals[Number(index)] ?? token
      ),
  };
}

export function fallbackTranslationCbsContext(
  snapshot: RunSnapshot
): NativeRisuCbsContext | undefined {
  const native = nativeRisuContext(snapshot);
  if (!native) return undefined;
  const firstMessage = isAuthoredOpening(snapshot);
  return {
    ...native,
    variables: { ...native.variables },
    messageIndex: firstMessage ? -1 : Math.max(0, native.messages.length - 1),
    firstMessage,
    displaying: true,
    rmVar: true,
  };
}

export function buildTranslationNativeCbsContext(
  store: Store,
  source: Pick<SourceTextRecord, 'id' | 'chatId'>,
  stored: RunSnapshot
): NativeRisuCbsContext | undefined {
  const { settled, ...saved } = stored;
  const isFlashback = stored.readScope?.mode === 'flashback';
  const resolvedFlashback = isFlashback
    ? resolveFlashbackReadScope(store, source.chatId, stored.readScope!, {
        capturedSources: stored.capturedSources,
      })
    : undefined;
  const effectiveReadScope = resolvedFlashback ? resolvedFlashback.readScope : stored.readScope;
  const snapshotHead = resolvedFlashback
    ? resolvedFlashback.readThroughRevision
    : stored.parentRevision;
  const baseProfile = settled
    ? stored.profile
      ? store.profiles.snapshotReadOnly(source.chatId, 'inspect', snapshotHead)
      : undefined
    : stored.profile;
  if (!baseProfile) return undefined;
  const profile = resolveRunVariableProfile(
    store,
    {
      chatId: source.chatId,
      parentRevision: stored.parentRevision,
      replacement: stored.replacement,
      packageStart: stored.packageStart,
      readScope: effectiveReadScope,
    },
    {
      ...baseProfile,
      ...(baseProfile.promptControls ? { promptControls: { ...baseProfile.promptControls } } : {}),
    }
  );
  try {
    new ChatOptionsStore(store).freeze(profile);
  } catch {}
  const authorNote = store.profiles.get(source.chatId).authorNote;
  if (authorNote === undefined) delete profile.authorNote;
  else profile.authorNote = authorNote;
  let history: RunSnapshot['history'];
  let parentRevision: string | null;
  if (resolvedFlashback) {
    const anchorHistory = resolvedFlashback.history;
    const targetHistory = store.history(source.id);
    const targetEntry = targetHistory.find((entry) => entry.revision === source.id);
    history =
      targetEntry && !anchorHistory.some((entry) => entry.revision === targetEntry.revision)
        ? [...anchorHistory, targetEntry]
        : anchorHistory;
    parentRevision = targetEntry ? targetEntry.revision : resolvedFlashback.readThroughRevision;
  } else {
    const chat = store.chat(source.chatId);
    const headHistory = store.history(chat.headRevision);
    const inHead = headHistory.some((entry) => entry.revision === source.id);
    history = inHead ? headHistory : store.history(source.id);
    parentRevision = inHead ? chat.headRevision : source.id;
  }
  const historyForCapture = history.map((entry) =>
    entry.revision === source.id && !sceneInContext(entry)
      ? {
          ...entry,
          sceneContext: {
            revision: entry.sceneContext?.revision ?? 1,
            requestText: entry.sceneContext?.requestText ?? null,
            requestEnabled: entry.sceneContext?.requestEnabled ?? true,
            sceneEnabled: true,
          },
        }
      : entry
  );
  const rawLogicalHistory = captureLogicalHistory(store, {
    history: historyForCapture,
  } as RunSnapshot);
  const visibleHistory = resolveTranslationVisibleHistory(history, source.id);
  const projectedHistory = visibleHistory
    ? applyVisibleHistory(historyForCapture, visibleHistory)
    : historyForCapture;
  const liveSnapshot: RunSnapshot = {
    ...(settled ? saved : stored),
    profile,
    history: projectedHistory,
    parentRevision,
    ...(stored.narrative && visibleHistory
      ? {
          narrative: {
            ...stored.narrative,
            visibleHistory,
          },
        }
      : {}),
  };
  delete liveSnapshot.nativeRisuExecution;
  const logicalHistory = visibleHistory
    ? projectVisibleLogicalHistory(
        {
          narrative: {
            visibleHistory,
          },
        } as unknown as RunSnapshot,
        rawLogicalHistory
      )
    : rawLogicalHistory;
  liveSnapshot.logicalHistory = logicalHistory;
  const native =
    nativeRisuContext(liveSnapshot) ??
    (() => {
      const identity = packageIdentityFromProfile(liveSnapshot.profile!);
      return {
        native: {
          version: 1 as const,
          card: {},
          assets: [],
          sourceHash: '',
        },
        variables: resolveTemplateVariableContext(liveSnapshot.profile).variables ?? {},
        globalVariables: {},
        messages: logicalHistory
          .filter((entry) => entry.sourceKind !== 'authored-start')
          .map((entry) => ({
            id: entry.id,
            role: entry.role === 'user' ? ('user' as const) : ('char' as const),
            data: entry.text,
          })),
        charName: identity.bot.name,
        userName: identity.user.name,
        persona: '',
        authorNote: liveSnapshot.profile?.authorNote ?? '',
        now: liveSnapshot.executionClock ? Date.parse(liveSnapshot.executionClock.iso) : 0,
      };
    })();
  const firstMessage = isAuthoredOpening(stored);
  let messageIndex = -1;
  if (!firstMessage) {
    const nonOpening = logicalHistory
      .filter((entry) => entry.sourceKind !== 'authored-start')
      .map((entry, index) => ({ ...entry, index }));
    const matches = nonOpening.filter(
      (entry) =>
        entry.sourceRevision === source.id &&
        entry.id !== `request:${source.id}` &&
        !(stored.nativeRisuAuthored && entry.role === 'user')
    );
    const primary =
      matches.find((entry) =>
        stored.nativeRisuAuthored ? entry.role === 'assistant' : entry.id === `source:${source.id}`
      ) ?? matches[0];
    messageIndex = primary ? primary.index : Math.max(0, native.messages.length - 1);
  }
  return {
    ...native,
    variables: { ...native.variables },
    messageIndex,
    firstMessage,
    displaying: true,
    rmVar: true,
  };
}

export async function evaluateTranslationSourceCbs(
  text: string,
  context: NativeRisuCbsContext | undefined,
  signal?: AbortSignal
): Promise<string> {
  if (!context || !hasNativeRisuCbsHint(text)) return text;
  const { masked, restore } = maskStoryUiExact(text);
  if (!hasNativeRisuCbsHint(masked)) return text;
  const { text: evaluated } = await evaluateNativeRisuCbs(
    {
      text: masked,
      role: 'assistant',
      context: {
        ...context,
        variables: { ...context.variables },
        displaying: true,
        rmVar: true,
      },
    },
    signal
  );
  const restored = restore(evaluated);
  return restored.trim() ? restored : text;
}
