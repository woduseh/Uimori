import type { VisibilityAudience } from '../../core/narrative-visibility.js';
import type { RunSnapshot } from '../../core/types.js';
import { readVariableCheckpointState } from '../chat/scene-tree.js';
import type { Store } from '../store.js';
import { resolveNarrativeContext } from '../story/narrative-context.js';
import { resolveFlashbackReadScope } from './flashback-scope.js';

export function settleSnapshot(snapshot: RunSnapshot): RunSnapshot {
  const profile = snapshot.profile;
  return {
    settled: true,
    mainJudgmentEnabled: snapshot.mainJudgmentEnabled,
    mainJudgmentThreshold: snapshot.mainJudgmentThreshold,
    displayModelTitle: snapshot.profile?.models.main?.title ?? snapshot.displayModelTitle,
    ...(snapshot.storyGuide?.config.enabled
      ? {
          storyGuideReceipt: {
            ...(snapshot.storyGuide.brief ? { brief: snapshot.storyGuide.brief } : {}),
            ...(snapshot.storyGuide.error ? { error: snapshot.storyGuide.error } : {}),
          },
        }
      : snapshot.storyGuideReceipt
        ? { storyGuideReceipt: snapshot.storyGuideReceipt }
        : {}),
    ...(snapshot.narrativeReceipt ? { narrativeReceipt: snapshot.narrativeReceipt } : {}),
    ...(snapshot.visualReceipt
      ? { visualReceipt: snapshot.visualReceipt }
      : snapshot.narrative?.visualScene
        ? {
            visualReceipt: {
              version: 1 as const,
              initial: snapshot.narrative.visualScene.initial,
              beats: [],
              initialOutfitByEntity: snapshot.narrative.visualScene.activeOutfitByEntity,
              activeOutfitByEntity: snapshot.narrative.visualScene.activeOutfitByEntity,
            },
          }
        : {}),
    ...(snapshot.readScope ? { readScope: snapshot.readScope } : {}),
    ...(snapshot.workDirection ? { workDirection: snapshot.workDirection } : {}),
    chatId: snapshot.chatId,
    parentRevision: snapshot.parentRevision,
    ...(snapshot.replacement ? { replacement: snapshot.replacement } : {}),
    request: snapshot.request,
    ...(snapshot.storyUiAction ? { storyUiAction: snapshot.storyUiAction } : {}),
    ...(snapshot.requestImages?.length ? { requestImages: snapshot.requestImages } : {}),
    settingsRevision: snapshot.settingsRevision,
    settings: snapshot.settings,
    history: [],
    resources: [],
    ...(snapshot.executionClock ? { executionClock: snapshot.executionClock } : {}),
    ...(snapshot.transcriptImport ? { transcriptImport: snapshot.transcriptImport } : {}),
    ...(snapshot.packageStart ? { packageStart: snapshot.packageStart } : {}),
    ...(snapshot.nativeRisuAuthored ? { nativeRisuAuthored: snapshot.nativeRisuAuthored } : {}),
    ...(profile
      ? {
          profile: {
            chatId: profile.chatId,
            revision: profile.revision,
            routes: profile.routes,
            pinned: profile.pinned,
            packageAttachments: profile.packageAttachments,
            loreContext: profile.loreContext,
            models: {},
          },
        }
      : {}),
  };
}

export function releaseEndedSnapshot(snapshot: RunSnapshot): RunSnapshot {
  return {
    ...settleSnapshot(snapshot),
    ...(snapshot.history.length
      ? { capturedSources: snapshot.history.map((source) => source.revision) }
      : {}),
    ...(snapshot.mainJudgment ? { mainJudgment: snapshot.mainJudgment } : {}),
    ...(snapshot.pendingWriterWriteback
      ? { pendingWriterWriteback: snapshot.pendingWriterWriteback }
      : {}),
    ...(snapshot.contextBase ? { contextBase: snapshot.contextBase } : {}),
    ...(snapshot.contextPlan ? { contextPlan: snapshot.contextPlan } : {}),
    ...(snapshot.loreContextReset ? { loreContextReset: true } : {}),
    ...(snapshot.invalidatedBySceneDeletion ? { invalidatedBySceneDeletion: true } : {}),
  };
}

export function executionSnapshot(
  store: Store,
  snapshot: RunSnapshot,
  options: { narrativeAudience?: VisibilityAudience } = {}
): RunSnapshot {
  if (!snapshot.settled) return snapshot;
  const { settled: _settled, ...saved } = snapshot;
  const isFlashback = snapshot.readScope?.mode === 'flashback';
  const resolvedFlashback = isFlashback
    ? resolveFlashbackReadScope(store, snapshot.chatId, snapshot.readScope!, {
        capturedSources: snapshot.capturedSources,
      })
    : undefined;
  const historyHead = resolvedFlashback
    ? resolvedFlashback.readThroughRevision
    : snapshot.parentRevision;
  const baseProfile = store.product.snapshot(snapshot.chatId, 'inspect', historyHead);
  const profile = isFlashback
    ? {
        ...baseProfile,
        variableState: readVariableCheckpointState(store, snapshot.chatId, historyHead),
      }
    : baseProfile;
  const restored: RunSnapshot = {
    ...saved,
    ...(resolvedFlashback ? { readScope: resolvedFlashback.readScope } : {}),
    profile,
    history: resolvedFlashback ? resolvedFlashback.history : store.history(historyHead),
    resources: store.product.resources(snapshot.chatId, profile),
  };
  const story = store.story.prepare(restored);
  const withStory = story ? { ...restored, story } : restored;
  const resolvedNarrative = store.narrativeLedger
    ? resolveNarrativeContext(store, withStory, {
        consumeDirection: false,
        audience: options.narrativeAudience ?? 'translator',
      })
    : undefined;
  return resolvedNarrative ? { ...withStory, narrative: resolvedNarrative.narrative } : withStory;
}
