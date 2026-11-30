import type {
  HelperContextReference,
  HelperEditor,
  HelperReferencePointer,
  HelperResourceRef,
  HelperSelection,
  HelperTaskResultsView,
} from '../../../core/helper.js';
import type { OutlineTarget } from '../../../core/outline.js';
import type { ActiveEditorContext, CapturedEditorContext } from '../../active-editor-bridge.js';
import type { FrozenHelperAttachments } from '../../helper-attachment-draft.js';
import type { HelperConfirmationGrant } from '../../HelperConfirmations.js';
import { referenceKey } from '../../helper-mentions.js';
import { readHelperDraftStorage } from '../../helper-recovery.js';
import { tryParseJson } from '../../json.js';

export type HelperOutbox = Omit<Partial<FrozenHelperAttachments>, 'draftRevision'> & {
  retryOf?: string;
  resume?: true;
  requestKey: string;
  text: string;
  scope: string;
  targetConversationId: string;
  editor?: HelperEditor;
  selection?: HelperSelection;
  outline?: OutlineTarget;
  references?: HelperReferencePointer[];
  confirmations?: string[];
  declinedConfirmations?: string[];
};

export type SelectedOutline = {
  target: OutlineTarget;
  title: string;
  request: string;
};

export type HelperPersonaDraft = {
  text: string;
  revision: number;
};

export type HelperScopeState = {
  draft?: string;
  outbox?: HelperOutbox | null;
  unpersisted?: boolean;
  hydrated?: boolean;
  recoveryReadFailed?: boolean;
  selection?: HelperSelection | null;
  outline?: SelectedOutline | null;
  error?: string | null;
  modelRequired?: boolean;
  busy?: boolean;
  grants?: HelperConfirmationGrant[];
  mentionRefs?: HelperContextReference[];
  editorAsk?: string;
  detachedFocus?: string;
  persona?: HelperPersonaDraft;
  hasFrozenEditor?: boolean;
  frozenEditor?: CapturedEditorContext | null;
  hasFrozenResource?: boolean;
  frozenResource?: HelperResourceRef | null;
};

export type HelperPanelDialog =
  | { kind: 'none' }
  | { kind: 'settings'; scopeKey: string; saving: boolean; confirmDiscard: boolean }
  | { kind: 'model-picker' }
  | { kind: 'outbox-decision'; outbox: HelperOutbox };

export type HelperPanelState = {
  scopes: Record<string, HelperScopeState>;
  dialog: HelperPanelDialog;
  editor: ActiveEditorContext | null;
  latestUsage: { taskId: string; usage: HelperTaskResultsView['usage'] } | null;
  savedModel: { id: string | undefined; revision: number } | null;
  saveNotice: string | null;
  openTaskActivities: Record<string, boolean>;
  composerFocusRequest: number;
};

export const EMPTY_SCOPE_STATE: Readonly<HelperScopeState> = Object.freeze({});
export const EMPTY_GRANTS: readonly HelperConfirmationGrant[] = Object.freeze([]);
export const EMPTY_MENTION_REFS: readonly HelperContextReference[] = Object.freeze([]);

export function createInitialHelperPanelState(): HelperPanelState {
  return {
    scopes: {},
    dialog: { kind: 'none' },
    editor: null,
    latestUsage: null,
    savedModel: null,
    saveNotice: null,
    openTaskActivities: {},
    composerFocusRequest: 0,
  };
}

export function getScopeState(state: HelperPanelState, scopeKey: string): HelperScopeState {
  return state.scopes[scopeKey] ?? EMPTY_SCOPE_STATE;
}

export function parseHelperOutbox(scope: string, raw: string | null): HelperOutbox | null {
  const value = tryParseJson(raw, null) as HelperOutbox | null;
  return value &&
    value.scope === scope &&
    typeof value.requestKey === 'string' &&
    typeof value.text === 'string' &&
    typeof value.targetConversationId === 'string'
    ? value
    : null;
}

export function readStoredSelection(scope: string): HelperSelection | null {
  if (!scope) return null;
  const value = tryParseJson(
    readHelperDraftStorage('selection', scope),
    null
  ) as HelperSelection | null;
  return value &&
    typeof value.sourceId === 'string' &&
    typeof value.sourceHash === 'string' &&
    typeof value.text === 'string'
    ? value
    : null;
}

export function readStoredOutline(scope: string): SelectedOutline | null {
  if (!scope) return null;
  const value = tryParseJson(
    readHelperDraftStorage('outline', scope),
    null
  ) as SelectedOutline | null;
  return value &&
    ['compose', 'review'].includes(value.target?.purpose) &&
    typeof value.title === 'string'
    ? value
    : null;
}

export const HELPER_SELECTION_DEFAULT_REQUEST = '선택한 원문을 검토해 주세요.';

export type HelperPanelAction =
  | { type: 'SYNC_PANEL_CONTEXT'; open: boolean; scopeKey: string }
  | { type: 'HYDRATE_OUTBOX_SUCCESS'; scopeKey: string; outbox: HelperOutbox | null }
  | { type: 'HYDRATE_OUTBOX_FAILED'; scopeKey: string }
  | { type: 'SET_DRAFT'; scopeKey: string; text: string }
  | { type: 'SET_SELECTION'; scopeKey: string; selection: HelperSelection | null }
  | { type: 'SET_OUTLINE'; scopeKey: string; outline: SelectedOutline | null }
  | { type: 'SET_ERROR'; scopeKey: string; error: string | null; modelRequired?: boolean }
  | { type: 'SET_BUSY'; scopeKey: string; busy: boolean }
  | { type: 'SET_OUTBOX'; scopeKey: string; outbox: HelperOutbox | null }
  | { type: 'SET_UNPERSISTED'; scopeKey: string; unpersisted: boolean }
  | { type: 'PREPARE_SEND'; scopeKey: string; outbox: HelperOutbox }
  | {
      type: 'SEND_ACCEPTED';
      scopeKey: string;
      request: HelperOutbox;
      sentText: string;
      clearDraftIfSame: boolean;
      currentStoredDraft: string;
      currentStoredSelection: HelperSelection | null;
      currentStoredOutline: SelectedOutline | null;
    }
  | {
      type: 'SEND_FAILED';
      scopeKey: string;
      clearOutbox: boolean;
      error: string;
      modelRequired: boolean;
    }
  | { type: 'ADD_GRANT'; scopeKey: string; grant: HelperConfirmationGrant }
  | { type: 'REMOVE_GRANT'; scopeKey: string; grantId: string }
  | { type: 'ADD_MENTION_REF'; scopeKey: string; ref: HelperContextReference; maxRefs: number }
  | { type: 'REMOVE_MENTION_REF'; scopeKey: string; key: string }
  | {
      type: 'SET_FROZEN_CONTEXT';
      scopeKey: string;
      editor?: CapturedEditorContext | null;
      resource?: HelperResourceRef | null;
      preserveExisting?: boolean;
    }
  | { type: 'SET_EDITOR_ASK'; scopeKey: string; focusKey: string }
  | { type: 'DETACH_FOCUS'; scopeKey: string; focusKey: string }
  | { type: 'REQUEST_COMPOSER_FOCUS' }
  | { type: 'SET_EDITOR_CONTEXT'; editor: ActiveEditorContext | null }
  | { type: 'SET_PERSONA'; scopeKey: string; persona: HelperPersonaDraft }
  | { type: 'CLEAR_PERSONA'; scopeKey: string }
  | { type: 'OPEN_SETTINGS'; scopeKey: string }
  | { type: 'REQUEST_DISCARD_SETTINGS' }
  | { type: 'CANCEL_DISCARD_SETTINGS' }
  | { type: 'SET_SAVING_PERSONA'; saving: boolean }
  | { type: 'OPEN_MODEL_PICKER' }
  | { type: 'OPEN_OUTBOX_DECISION'; outbox: HelperOutbox }
  | { type: 'CLOSE_DIALOG' }
  | { type: 'SET_TASK_ACTIVITY_OPEN'; taskId: string; open: boolean }
  | { type: 'SET_LATEST_USAGE'; taskId: string; usage: HelperTaskResultsView['usage'] }
  | { type: 'SET_SAVED_MODEL'; id: string | undefined; revision: number }
  | { type: 'SET_SAVE_NOTICE'; notice: string | null };

function updateScope(
  state: HelperPanelState,
  scopeKey: string,
  updater: (current: HelperScopeState) => HelperScopeState
): HelperPanelState {
  const previous = state.scopes[scopeKey] ?? EMPTY_SCOPE_STATE;
  const next = updater(previous);
  if (next === previous) return state;
  return {
    ...state,
    scopes: {
      ...state.scopes,
      [scopeKey]: next,
    },
  };
}

export function helperPanelReducer(
  state: HelperPanelState,
  action: HelperPanelAction
): HelperPanelState {
  switch (action.type) {
    case 'SYNC_PANEL_CONTEXT': {
      const { open, scopeKey } = action;
      if (!open) {
        if (state.dialog.kind === 'none') return state;
        return { ...state, dialog: { kind: 'none' } };
      }
      if (state.dialog.kind === 'settings' && state.dialog.scopeKey !== scopeKey) {
        return { ...state, dialog: { kind: 'none' } };
      }
      if (state.dialog.kind === 'outbox-decision' && state.dialog.outbox.scope !== scopeKey) {
        return { ...state, dialog: { kind: 'none' } };
      }
      return state;
    }

    case 'HYDRATE_OUTBOX_SUCCESS':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        outbox: scope.outbox === undefined ? action.outbox : scope.outbox,
        hydrated: true,
        recoveryReadFailed: false,
      }));

    case 'HYDRATE_OUTBOX_FAILED':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        recoveryReadFailed: true,
      }));

    case 'SET_DRAFT':
      return updateScope(state, action.scopeKey, (scope) =>
        scope.draft === action.text ? scope : { ...scope, draft: action.text }
      );

    case 'SET_SELECTION':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        selection: action.selection,
      }));

    case 'SET_OUTLINE':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        outline: action.outline,
      }));

    case 'SET_ERROR':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        error: action.error,
        modelRequired: action.modelRequired ?? false,
      }));

    case 'SET_BUSY':
      return updateScope(state, action.scopeKey, (scope) =>
        scope.busy === action.busy ? scope : { ...scope, busy: action.busy }
      );

    case 'SET_OUTBOX':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        outbox: action.outbox,
      }));

    case 'SET_UNPERSISTED':
      return updateScope(state, action.scopeKey, (scope) =>
        scope.unpersisted === action.unpersisted
          ? scope
          : { ...scope, unpersisted: action.unpersisted }
      );

    case 'PREPARE_SEND':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        outbox: action.outbox,
        editorAsk: '',
      }));

    case 'SEND_ACCEPTED':
      return updateScope(state, action.scopeKey, (scope) => {
        const nextGrants = action.request.confirmations?.length
          ? (scope.grants ?? []).filter(
              (grant) => !action.request.confirmations?.includes(grant.id)
            )
          : scope.grants;
        const nextRefs = action.request.references?.length
          ? (scope.mentionRefs ?? []).filter(
              (ref) =>
                !action.request.references?.some((sent) => referenceKey(sent) === referenceKey(ref))
            )
          : scope.mentionRefs;
        const existingDraft = scope.draft ?? action.currentStoredDraft;
        const shouldClearDraft =
          !action.request.retryOf && action.clearDraftIfSame && existingDraft === action.sentText;
        const existingSelection =
          scope.selection === undefined ? action.currentStoredSelection : scope.selection;
        const shouldClearSelection =
          JSON.stringify(existingSelection ?? null) ===
          JSON.stringify(action.request.selection ?? null);
        const existingOutline =
          scope.outline === undefined ? action.currentStoredOutline : scope.outline;
        const shouldClearOutline =
          JSON.stringify(existingOutline?.target ?? null) ===
          JSON.stringify(action.request.outline ?? null);
        return {
          ...scope,
          outbox: null,
          unpersisted: false,
          grants: nextGrants,
          mentionRefs: nextRefs,
          ...(shouldClearDraft ? { draft: '' } : {}),
          ...(shouldClearSelection ? { selection: null } : {}),
          ...(shouldClearOutline ? { outline: null } : {}),
        };
      });

    case 'SEND_FAILED':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        ...(action.clearOutbox ? { outbox: null } : {}),
        error: action.error,
        modelRequired: action.modelRequired,
      }));

    case 'ADD_GRANT':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        grants: [
          ...(scope.grants ?? []).filter((item) => item.id !== action.grant.id),
          action.grant,
        ],
      }));

    case 'REMOVE_GRANT':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        grants: (scope.grants ?? []).filter((item) => item.id !== action.grantId),
      }));

    case 'ADD_MENTION_REF':
      return updateScope(state, action.scopeKey, (scope) => {
        const current = scope.mentionRefs ?? [];
        if (current.some((entry) => referenceKey(entry) === referenceKey(action.ref))) return scope;
        if (current.length >= action.maxRefs) return scope;
        return { ...scope, mentionRefs: [...current, action.ref] };
      });

    case 'REMOVE_MENTION_REF':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        mentionRefs: (scope.mentionRefs ?? []).filter((item) => referenceKey(item) !== action.key),
      }));

    case 'SET_FROZEN_CONTEXT':
      return updateScope(state, action.scopeKey, (scope) => {
        let next = scope;
        if (action.editor !== undefined && !(action.preserveExisting && scope.hasFrozenEditor)) {
          next = { ...next, hasFrozenEditor: true, frozenEditor: action.editor };
        }
        if (
          action.resource !== undefined &&
          !(action.preserveExisting && scope.hasFrozenResource)
        ) {
          next = { ...next, hasFrozenResource: true, frozenResource: action.resource };
        }
        return next;
      });

    case 'SET_EDITOR_ASK':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        editorAsk: action.focusKey,
      }));

    case 'DETACH_FOCUS':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        detachedFocus: action.focusKey,
      }));

    case 'REQUEST_COMPOSER_FOCUS':
      return { ...state, composerFocusRequest: state.composerFocusRequest + 1 };

    case 'SET_EDITOR_CONTEXT':
      return { ...state, editor: action.editor };

    case 'SET_PERSONA':
      return updateScope(state, action.scopeKey, (scope) => ({
        ...scope,
        persona: action.persona,
      }));

    case 'CLEAR_PERSONA':
      return updateScope(state, action.scopeKey, (scope) => {
        if (!scope.persona) return scope;
        const { persona: _removed, ...rest } = scope;
        return rest;
      });

    case 'OPEN_SETTINGS':
      if (!action.scopeKey) return state;
      return {
        ...state,
        dialog: {
          kind: 'settings',
          scopeKey: action.scopeKey,
          saving: false,
          confirmDiscard: false,
        },
      };

    case 'REQUEST_DISCARD_SETTINGS':
      if (state.dialog.kind !== 'settings' || state.dialog.saving) return state;
      return {
        ...state,
        dialog: { ...state.dialog, confirmDiscard: true },
      };

    case 'CANCEL_DISCARD_SETTINGS':
      if (state.dialog.kind !== 'settings' || !state.dialog.confirmDiscard) return state;
      return {
        ...state,
        dialog: { ...state.dialog, confirmDiscard: false },
      };

    case 'SET_SAVING_PERSONA':
      if (state.dialog.kind !== 'settings') return state;
      return {
        ...state,
        dialog: { ...state.dialog, saving: action.saving },
      };

    case 'OPEN_MODEL_PICKER':
      return { ...state, dialog: { kind: 'model-picker' } };

    case 'OPEN_OUTBOX_DECISION':
      return { ...state, dialog: { kind: 'outbox-decision', outbox: action.outbox } };

    case 'CLOSE_DIALOG':
      if (state.dialog.kind === 'none') return state;
      return { ...state, dialog: { kind: 'none' } };

    case 'SET_TASK_ACTIVITY_OPEN':
      if (state.openTaskActivities[action.taskId] === action.open) return state;
      return {
        ...state,
        openTaskActivities: { ...state.openTaskActivities, [action.taskId]: action.open },
      };

    case 'SET_LATEST_USAGE':
      return { ...state, latestUsage: { taskId: action.taskId, usage: action.usage } };

    case 'SET_SAVED_MODEL':
      if (state.savedModel && state.savedModel.revision > action.revision) return state;
      return { ...state, savedModel: { id: action.id, revision: action.revision } };

    case 'SET_SAVE_NOTICE':
      return { ...state, saveNotice: action.notice };
  }
}
