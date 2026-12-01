import type { RunSnapshot } from '../../core/types.js';
import {
  isSourceOnlyTranscript,
  validateSourceOnlyTranscript,
} from '../../core/authored-history.js';
import type { Store } from '../store.js';
import { ChatOptionsStore } from '../chat/chat-options.js';
import { freezeChatOverrides } from '../chat/chat-overrides.js';
import { freezeOutline, freezeOutlineFocus } from '../story/outline-store.js';
import { freezeLoreContext } from '../story/lore-context.js';
import { captureLogicalHistory, compileSnapshotPrompt } from '../library/prompt-snapshot.js';
import { loreSelectionPending } from '../story/lore-selection.js';
import { chatVariableProfile } from '../chat/chat-variable-context.js';
import { nativeRisuPending } from '../risu/risu-native-run.js';
import { nativeRisuPresetPending } from '../risu/risu-native-preset.js';
import { readChatVariables } from '../chat/chat-variables.js';
import { sceneMemos } from '../chat/scene-memos.js';
import { freezeWorldStateForPrompt } from '../story/world-state.js';
import { validateChatVariableState } from '../../core/chat-variables.js';
import { storyUiThemeChoices } from '../library/themes.js';

export type ReservationPurpose =
  | {
      purpose: 'run' | 'authored';
      runId: string;
      sceneCommandId?: string;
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

  if (reserved && base.profile) {
    new ChatOptionsStore(store).freeze(base.profile, options.runId);
    const roots =
      base.profile.chatOverrides?.roots ??
      store.product.profile(base.chatId).packageAttachments ??
      [];
    const overrides = freezeChatOverrides(store, base.profile, roots, base.parentRevision);
    if (overrides) base.profile.chatOverrides = overrides;
    else delete base.profile.chatOverrides;
  }
  if (base.profile && !translationPreview) {
    base = { ...base, profile: chatVariableProfile(store, base.chatId, base.profile) };
    if (base.replacement && base.packageStart?.mode !== 'authored') {
      const live = readChatVariables(store, base.chatId);
      const checkpoint = base.parentRevision
        ? store.db
            .prepare('SELECT body FROM chat_variable_outputs WHERE source_id=?')
            .get(base.parentRevision)
        : undefined;
      base.profile!.variableState = {
        revision: live.revision,
        values: checkpoint
          ? validateChatVariableState(JSON.parse(String(checkpoint.body))).values
          : {},
      };
    }
    if ((reserved || base.profile?.variableState) && base.profile?.packageAttachments?.length)
      base.resources = [
        ...base.resources.filter((resource) => !resource.id.startsWith('package:')),
        ...store.product
          .resources(base.chatId, base.profile)
          .filter((resource) => resource.id.startsWith('package:')),
      ];
  }

  let frozen = base;
  if (base.settings.storyUi && (options.purpose === 'run' || options.purpose === 'preview-main')) {
    const choices = storyUiThemeChoices(store, store.chat(base.chatId).botId);
    if (choices) frozen = { ...frozen, storyUiThemeChoices: choices };
  }
  if (options.purpose === 'run' && !frozen.executionPurpose) {
    const { revision, config, cards } = store.storyGuide.get(base.chatId);
    frozen = { ...frozen, storyGuide: { revision, config, ...(cards.length ? { cards } : {}) } };
  }
  if (
    store.db &&
    (options.purpose === 'run' || options.purpose === 'preview-main') &&
    !frozen.executionPurpose
  ) {
    const worldState = freezeWorldStateForPrompt(store, base.chatId);
    if (worldState) frozen = { ...frozen, worldState };
    const memosBySource = sceneMemos(store, base.chatId);
    if (memosBySource.size > 0 && frozen.history.length > 0) {
      const activeMemos = frozen.history
        .map((entry) => {
          const memo = memosBySource.get(entry.revision)?.trim();
          return memo ? { revision: entry.revision, memo } : null;
        })
        .filter((item): item is { revision: string; memo: string } => item !== null);
      if (activeMemos.length > 0) frozen = { ...frozen, sceneMemos: activeMemos };
    }
  }
  if (!authored) frozen = store.story.prepareRunInTransaction(frozen);
  if (reserved && options.sceneCommandId)
    frozen = freezeOutline(store, options.sceneCommandId, frozen);
  else if (
    (options.purpose === 'run' || options.purpose === 'preview-main') &&
    !frozen.executionPurpose
  )
    frozen = freezeOutlineFocus(store, frozen);
  frozen = { ...frozen, logicalHistory: captureLogicalHistory(store, frozen) };
  if (options.purpose === 'preview-main' || options.purpose === 'preview-translation')
    frozen = { ...frozen, executionClock: options.executionClock() };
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
