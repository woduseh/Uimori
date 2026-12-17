import type { RunSnapshot } from '../../core/types.js';
import {
  isSourceOnlyTranscript,
  validateSourceOnlyTranscript,
} from '../../core/authored-history.js';
import {
  mergeTurnDirections,
  validateTurnDirection,
  type NarrativeReadScope,
} from '../../core/narrative-ledger.js';
import { assertNativePresetRisuCompatibility } from '../../core/creative-preset.js';
import { RisuPromptError } from '../../core/risu-prompt.js';
import { sha256Hex } from '../../core/sha256.js';
import { ValidationError } from '../../core/validation-error.js';
import { AppError, validationAppError } from '../app-errors.js';
import type { Store } from '../store.js';
import { ChatOptionsStore } from '../chat/chat-options.js';
import { freezeLoreContext } from '../story/lore-context.js';
import { captureLogicalHistory, compileSnapshotPrompt } from '../library/prompt-snapshot.js';
import { loreSelectionPending } from '../story/lore-selection.js';
import { resolveRunVariableProfile } from '../chat/chat-variable-context.js';
import { resolveRunWorkDirection } from '../chat/work-controls.js';
import { nativeRisuPending } from '../risu/risu-native-run.js';
import { nativeRisuPresetPending } from '../risu/risu-native-preset.js';
import { storyUiThemeChoices } from '../library/themes.js';
import { resolveNarrativeContext } from '../story/narrative-context.js';
import { executionSnapshot } from './execution-snapshot.js';
import { resolveFlashbackReadScope } from './flashback-scope.js';

export type ReservationPurpose =
  | {
      purpose: 'run' | 'authored';
      runId: string;
      supersedesRunId?: string;
    }
  | { purpose: 'helper-context' }
  | {
      purpose: 'preview-main' | 'preview-translation';
      executionClock: () => NonNullable<RunSnapshot['executionClock']>;
    }
  | { purpose: 'resume-state' };

export function freezeReservationSnapshot(
  store: Store,
  base: RunSnapshot,
  options: ReservationPurpose
): RunSnapshot {
  if (options.purpose === 'resume-state')
    return nativeRisuPending(base) || nativeRisuPresetPending(base) || loreSelectionPending(base)
      ? base
      : compileSnapshotPrompt(freezeLoreContext(store, base));

  const reserved = options.purpose === 'run' || options.purpose === 'authored';
  const authored = options.purpose === 'authored';
  const helper = options.purpose === 'helper-context';
  const translationPreview = options.purpose === 'preview-translation';
  if (
    reserved &&
    authored !==
      (base.packageStart?.mode === 'authored' ||
        base.transcriptImport !== undefined ||
        base.nativeRisuAuthored !== undefined)
  )
    throw new Error('RESERVATION_AUTHORSHIP_MISMATCH');

  if (base.nativeRisuAuthored) return base;

  if (authored && isSourceOnlyTranscript(base)) {
    validateSourceOnlyTranscript(base);
    return base;
  }

  // Resolve NarrativeReadScope (flashback time anchor) BEFORE variables, Story Notes,
  // captureLogicalHistory, narrative ledger replay, lore retention, Story Guide, and compaction.
  if (
    store.narrativeLedger &&
    !authored &&
    !translationPreview &&
    !base.executionPurpose &&
    (options.purpose === 'run' ||
      options.purpose === 'preview-main' ||
      options.purpose === 'helper-context')
  ) {
    let inlineDirection: RunSnapshot['turnDirection'];
    if (base.turnDirection !== undefined) {
      try {
        inlineDirection = validateTurnDirection(base.turnDirection);
      } catch (error) {
        if (error instanceof ValidationError) throw validationAppError(error);
        throw error;
      }
    }
    const stagedDirection = store.narrativeLedger.peekTurnFrame(
      base.chatId,
      base.parentRevision
    ).activeDirection;
    const mergedDirection = mergeTurnDirections(stagedDirection, inlineDirection);
    const timeAnchor = mergedDirection?.timeAnchor ?? null;
    if (timeAnchor) {
      const anchorIndex = base.history.findIndex((entry) => entry.revision === timeAnchor.sourceId);
      const anchorScene = anchorIndex >= 0 ? base.history[anchorIndex] : undefined;
      const actualHash = anchorScene
        ? (anchorScene.contentHash ?? sha256Hex(anchorScene.text))
        : null;
      if (anchorIndex < 0 || actualHash !== timeAnchor.sourceHash) {
        throw new AppError(409, 'NARRATIVE_TIME_ANCHOR_STALE');
      }
      const readScope: NarrativeReadScope = {
        writeParentRevision: base.parentRevision,
        readThroughRevision: timeAnchor.sourceId,
        mode: 'flashback',
      };
      base = {
        ...base,
        readScope,
        history: base.history.slice(0, anchorIndex + 1),
      };
    } else if (base.readScope?.mode === 'flashback' && mergedDirection?.timeAnchor !== null) {
      const resolved = resolveFlashbackReadScope(store, base.chatId, base.readScope, {
        capturedSources: base.capturedSources,
      });
      const anchorIndex =
        resolved.readThroughRevision === null
          ? -1
          : base.history.findIndex((entry) => entry.revision === resolved.readThroughRevision);
      const effectiveReadThrough = anchorIndex >= 0 ? resolved.readThroughRevision : null;
      base = {
        ...base,
        readScope: {
          writeParentRevision: base.parentRevision,
          readThroughRevision: effectiveReadThrough,
          mode: 'flashback',
        },
        history: anchorIndex >= 0 ? base.history.slice(0, anchorIndex + 1) : [],
      };
    }
  }

  if (reserved && base.profile) {
    new ChatOptionsStore(store).freeze(base.profile, options.runId);
  }
  if (base.profile && !translationPreview) {
    base = { ...base, profile: resolveRunVariableProfile(store, base, base.profile) };
    if ((reserved || base.profile?.variableState) && base.profile?.packageAttachments?.length)
      base.resources = [
        ...base.resources.filter((resource) => !resource.id.startsWith('package:')),
        ...store.product
          .resources(base.chatId, base.profile)
          .filter((resource) => resource.id.startsWith('package:')),
      ];
  }
  if (
    !authored &&
    !translationPreview &&
    !base.executionPurpose &&
    base.profile?.workSession?.fields.length
  ) {
    const workDirection = resolveRunWorkDirection(store, base);
    if (workDirection) base = { ...base, workDirection };
  }

  let frozen = base;
  if (base.settings.storyUi && (options.purpose === 'run' || options.purpose === 'preview-main')) {
    const choices = storyUiThemeChoices(
      store,
      store.chat(base.chatId).botId,
      base.settings.storyUiStyle,
      base.profile?.nativeWork?.work.presentation?.storyUi
    );
    if (choices) frozen = { ...frozen, storyUiThemeChoices: choices };
  }
  if (options.purpose === 'run' && !frozen.executionPurpose) {
    const { revision, config, cards } = store.storyGuide.get(base.chatId);
    frozen = { ...frozen, storyGuide: { revision, config, ...(cards.length ? { cards } : {}) } };
  }
  if (!authored) frozen = store.story.prepareRunInTransaction(frozen);
  frozen = { ...frozen, logicalHistory: captureLogicalHistory(store, frozen) };
  if (
    store.narrativeLedger &&
    (options.purpose === 'run' ||
      options.purpose === 'preview-main' ||
      options.purpose === 'preview-translation' ||
      options.purpose === 'helper-context') &&
    !frozen.executionPurpose
  ) {
    const { turnDirection: inlineDirection, ...withoutTurnDirection } = frozen;
    const isTranslationPreview = options.purpose === 'preview-translation';
    const resolvedNarrative = resolveNarrativeContext(store, withoutTurnDirection, {
      consumeDirection: options.purpose === 'run',
      ...(!isTranslationPreview && inlineDirection !== undefined ? { inlineDirection } : {}),
      audience: isTranslationPreview ? 'translator' : 'writer',
    });
    frozen = resolvedNarrative
      ? {
          ...withoutTurnDirection,
          narrative: resolvedNarrative.narrative,
          ...(!isTranslationPreview
            ? { narrativeReceipt: resolvedNarrative.narrativeReceipt }
            : {}),
        }
      : withoutTurnDirection;
  }
  if (options.purpose === 'preview-main' || options.purpose === 'preview-translation')
    frozen = { ...frozen, executionClock: options.executionClock() };
  if (!translationPreview && !authored && !helper && frozen.profile?.promptPresets?.main) {
    try {
      assertNativePresetRisuCompatibility(frozen, frozen.profile.promptPresets.main.program);
    } catch (error) {
      if (
        error instanceof RisuPromptError &&
        error.code === 'NATIVE_PRESET_RISU_HOOK_INCOMPATIBLE'
      ) {
        throw new AppError(400, 'NATIVE_PRESET_RISU_HOOK_INCOMPATIBLE');
      }
      throw error;
    }
  }
  if (
    options.purpose === 'run' &&
    (nativeRisuPending(frozen) || nativeRisuPresetPending(frozen) || loreSelectionPending(frozen))
  ) {
    const { contextBase } = store.context.prepareRun(frozen);
    return { ...frozen, contextBase };
  }
  if (!translationPreview) frozen = freezeLoreContext(store, frozen);

  if (helper) {
    const prepared = store.context.prepareRun(frozen);
    const previous = store.context.previous(prepared);
    if (previous && prepared.contextPlan)
      prepared.contextPlan = {
        ...prepared.contextPlan,
        compacted: previous.compacted,
        summary: previous.summary,
        recentSourceRevisions: prepared.history
          .slice(previous.compacted.length)
          .map((source) => source.revision),
      };
    return prepared;
  }
  return reserved
    ? compileSnapshotPrompt(authored ? frozen : store.context.prepareRun(frozen))
    : frozen;
}

export function restorePartialAcceptSnapshot(store: Store, snapshot: RunSnapshot): RunSnapshot {
  const restored = executionSnapshot(store, snapshot);
  const profile =
    restored.profile && !restored.nativeRisuExecution
      ? resolveRunVariableProfile(store, restored, restored.profile)
      : restored.profile;
  const withProfile: RunSnapshot = profile ? { ...restored, profile } : restored;
  return withProfile.logicalHistory
    ? withProfile
    : { ...withProfile, logicalHistory: captureLogicalHistory(store, withProfile) };
}
