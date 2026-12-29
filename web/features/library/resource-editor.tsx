import { tryParseJson } from '../../lib/json.js';
import { UiError } from '../../lib/ui-error.js';

import { useAction } from '../../lib/useAction.js';
import { CodeFieldEditorContext } from '../../ui/CodeField.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { SaveConflictDialog } from '../../ui/SaveConflictDialog.js';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { ResourceModel } from '../../../core/resource-editing.js';
import {
  composeEditorFocus,
  type EditorFocus,
  type EditorFocusDiagnostic,
  type EditorFocusFieldReport,
  type EditorFocusItem,
} from '../../../core/editor-focus.js';
import { EditorHelperContext, type EditorHelperOpener } from '../helper/editor-helper.js';
import {
  isNativeCreativeProgram,
  isNativeTranslationProgram,
  type PromptProgram,
} from '../../../core/native-creative-program.js';
import type { ResourceEditorSession, EditorState } from './resource-editor-session.js';
import { libraryChangedKey } from '../../lib/api.js';
import { useShortcut } from '../../lib/shortcuts.js';
import './resource-editor.css';
import { promptWorkspaceFrame, resourceFrame } from '../../lib/live-frames.js';
import { liveStream } from '../../lib/live-stream.js';
import { helperRefreshSpacing } from '../../lib/poll-delays.js';
import {
  type ActiveEditorContext,
  type EditorLocation,
  type EditorLocationItem,
  editorContextChanged,
  registerActiveEditorBridge,
  ResourceEditorLeaveWarning,
} from './active-editor-bridge.js';

export {
  type ActiveEditorContext,
  type EditorLocation,
  type EditorLocationItem,
  editorContextChanged,
  ResourceEditorLeaveWarning,
};

const sessions = new Map<symbol, ResourceEditorSession>();
type EditorCommands = {
  save: () => Promise<boolean>;
  otherDrafts: { label: string; session: ResourceEditorSession }[];
};
const saveCommands = new Map<ResourceEditorSession, RefObject<EditorCommands>>();
function otherDrafts(session: ResourceEditorSession | null) {
  return session ? (saveCommands.get(session)?.current.otherDrafts ?? []) : [];
}
let focused: symbol | null = null;
const changed = () => window.dispatchEvent(new Event(editorContextChanged));
const activeSession = () =>
  (focused ? sessions.get(focused) : null) ?? [...sessions.values()].at(-1) ?? null;
const conflictReviewEvent = 'uimori-resource-conflict-review';
export function requestResourceConflictReview(session: ResourceEditorSession) {
  if (session.snapshot().conflict && !session.snapshot().creationPending)
    window.dispatchEvent(new CustomEvent(conflictReviewEvent, { detail: session }));
}
export type EditorHelperTarget = {
  section: string;
  item?: EditorFocusItem;
  field?: EditorFocusFieldReport;
  diagnostic?: EditorFocusDiagnostic;
  withSelection?: boolean;
};
const locations = new WeakMap<ResourceEditorSession, EditorLocation>();
const fieldReports = new WeakMap<ResourceEditorSession, EditorFocusFieldReport>();
const pinnedFocus = new WeakMap<ResourceEditorSession, EditorFocus>();
const pendingReports = new WeakMap<ResourceEditorSession, () => void>();
function targetFocus(session: ResourceEditorSession, target: EditorHelperTarget) {
  const location = locations.get(session);
  const live = fieldReports.get(session);
  const shown = location?.section === target.section ? location.item : undefined;
  const candidate = target.item ?? shown;
  const report =
    target.field ??
    (live?.section === target.section && live.item === (candidate?.index ?? null)
      ? live
      : undefined);
  const item =
    target.item ??
    (candidate && (!report || report.item === candidate.index) ? candidate : undefined);
  return composeEditorFocus(
    target.section,
    item,
    report,
    target.withSelection ?? true,
    target.diagnostic
  );
}
function editorFocus(session: ResourceEditorSession): EditorFocus | undefined {
  const location = locations.get(session);
  const focus =
    pinnedFocus.get(session) ??
    (location ? targetFocus(session, { section: location.section }) : undefined);
  if (!focus) return undefined;
  return location?.unsavedSections?.length
    ? { ...focus, unsavedSections: location.unsavedSections }
    : focus;
}
function context(session: ResourceEditorSession | null): ActiveEditorContext | null {
  const state = session?.snapshot();
  if (!session || !state?.ready) return null;
  const location = locations.get(session);
  const focus = editorFocus(session);
  return {
    ...(location ? { location } : {}),
    ...(focus ? { focus } : {}),
    kind: session.options.kind,
    targetId: state.document.targetId,
    revision: state.document.baseRevision,
    title: 'title' in state.local.model ? state.local.model.title : '기본 프롬프트',
    editorKey: session.editorKey,
    dirty: state.dirty,
    model: state.local.model,
  };
}
export const getActiveEditorContext = () => context(activeSession());
export function captureActiveEditorContext():
  | (NonNullable<ReturnType<ResourceEditorSession['captureForHelper']>> & { focus?: EditorFocus })
  | null {
  const session = activeSession();
  const captured = session?.captureForHelper();
  if (!session || !captured) return null;
  const focus = editorFocus(session);
  return focus ? { ...captured, focus } : captured;
}
function askEditorHelper(
  session: ResourceEditorSession,
  open: EditorHelperOpener,
  target: EditorHelperTarget
) {
  pendingReports.get(session)?.();
  const focus = targetFocus(session, target);
  pinnedFocus.set(session, focus);
  changed();
  open(editorFocus(session) ?? focus);
}
export async function discardActiveEditor(editorKey?: string) {
  const session = editorKey
    ? [...sessions.values()].find((item) => item.editorKey === editorKey)
    : activeSession();
  if (!session) return;
  for (const draft of otherDrafts(session)) {
    if (!(await draft.session.recoverySaved()))
      throw new UiError(
        `${draft.label} 초안을 기기에 보관하지 못했어요. 해당 초안을 열어 저장해 주세요.`
      );
  }
  if (!(await session.discard())) throw new UiError('편집 내용이 바뀌었어요. 다시 확인해 주세요.');
}
export function useEditorSaveCommand(
  session: ResourceEditorSession,
  save: EditorCommands['save'],
  otherDrafts: EditorCommands['otherDrafts'] = []
) {
  const current = useRef({ save, otherDrafts });
  current.current = { save, otherDrafts };
  useEffect(() => {
    saveCommands.set(session, current);
    return () => {
      saveCommands.delete(session);
    };
  }, [session]);
}
export const saveActiveEditor = () => {
  const session = activeSession();
  if (session?.snapshot().conflict && !session.snapshot().creationPending) {
    requestResourceConflictReview(session);
    return Promise.resolve(false);
  }
  return (session && saveCommands.get(session)?.current.save()) || Promise.resolve(false);
};

registerActiveEditorBridge({
  getContext: getActiveEditorContext,
  captureContext: captureActiveEditorContext,
  discard: discardActiveEditor,
  save: saveActiveEditor,
  otherDrafts: () =>
    otherDrafts(activeSession())
      .map((draft) => draft.label)
      .join(', '),
  hasLeaveWarning: () => {
    const state = activeSession()?.snapshot();
    return Boolean(state?.dirty && state.recovery === 'failed');
  },
});

type ResourceEditorValue = {
  session: ResourceEditorSession;
  state: EditorState;
  activate: () => void;
};

export function useResourceEditor<Model extends ResourceModel>(session: ResourceEditorSession) {
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  const token = useMemo(() => Symbol(session.editorKey), [session]);
  useEffect(() => {
    sessions.set(token, session);
    focused = token;
    changed();
    let model = session.snapshot().local.model;
    const unsubscribe = session.subscribe(() => {
      const current = session.snapshot().local.model;
      if (current !== model) {
        pinnedFocus.delete(session);
        fieldReports.delete(session);
        model = current;
      }
      changed();
    });
    const reopening = session.snapshot().ready;
    void session
      .open()
      .then(() => {
        if (reopening) return session.refresh();
      })
      .catch(() => {});
    const refresh = () => void session.refresh().catch(() => {});
    const storage = (event: StorageEvent) => {
      if (event.key === libraryChangedKey) refresh();
    };
    const workspace = session.options.kind === 'prompt-workspace';
    let disposed = false;
    let deferred = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let lastRefreshAt = Number.NEGATIVE_INFINITY;
    const runRefresh = () => {
      refreshTimer = undefined;
      if (disposed) return;
      if (document.hidden) {
        deferred = true;
        return;
      }
      deferred = false;
      lastRefreshAt = Date.now();
      refresh();
    };
    const scheduleRefresh = () => {
      if (disposed || refreshTimer) return;
      const wait = lastRefreshAt + helperRefreshSpacing - Date.now();
      if (wait > 0) refreshTimer = setTimeout(runRefresh, wait);
      else runRefresh();
    };
    const unsubscribeLive = liveStream().subscribe(
      (frame) => resourceFrame(frame) || (workspace && promptWorkspaceFrame(frame)),
      (signal) => {
        if (signal !== 'visible' || deferred || liveStream().state() !== 'open') scheduleRefresh();
      }
    );
    window.addEventListener('focus', refresh);
    window.addEventListener('uimori-resource-saved', refresh);
    window.addEventListener('storage', storage);
    return () => {
      disposed = true;
      clearTimeout(refreshTimer);
      unsubscribeLive();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('uimori-resource-saved', refresh);
      window.removeEventListener('storage', storage);
      sessions.delete(token);
      unsubscribe();
      if (focused === token) focused = null;
      session.dispose();
      changed();
    };
  }, [session, token]);
  const activate = useCallback(() => {
    focused = token;
    changed();
  }, [token]);
  const setModel = useCallback<Dispatch<SetStateAction<Model>>>(
    (action) =>
      session.setModel((current) =>
        typeof action === 'function' ? action(current as Model) : action
      ),
    [session]
  );
  return { session, state, activate, model: state.local.model as Model, setModel };
}

const EditorContextValue = createContext<ResourceEditorValue | null>(null);
function savedResourceSections(model: ResourceModel) {
  const promptText = (program: PromptProgram) => {
    if (isNativeCreativeProgram(program)) {
      return [
        program.constitution.welcomeMd,
        program.constitution.creativePrinciplesMd,
        program.constitution.modeContractMd,
        program.constitution.characterCraftMd,
        program.constitution.proseCraftMd,
        program.direction.readerPreferencesMd,
        program.direction.responseStyleMd,
        program.direction.handoffMd,
      ]
        .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
        .join('\n\n');
    }
    if (isNativeTranslationProgram(program)) {
      return [
        program.constitution.welcomeMd,
        program.constitution.principlesMd,
        program.constitution.proseCraftMd,
        program.constitution.contractMd,
        program.direction.handoffMd,
      ]
        .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
        .join('\n\n');
    }
    const blocks = program.nativeRisuPreset.preset.promptTemplate;
    return Array.isArray(blocks)
      ? blocks
          .flatMap((block) => {
            if (!block || typeof block !== 'object' || typeof block.text !== 'string') return [];
            return [block.text];
          })
          .join('\n\n')
      : '';
  };
  if ('program' in model) return [{ title: model.title, text: promptText(model.program) }];
  if ('main' in model && 'translation' in model)
    return [
      { title: `창작: ${model.main.title}`, text: promptText(model.main.program) },
      { title: `번역: ${model.translation.title}`, text: promptText(model.translation.program) },
    ];
  if ('work' in model)
    return [
      {
        title: model.title,
        text: [model.description, model.work.premiseMd, model.work.worldMd]
          .filter(Boolean)
          .join('\n\n'),
      },
    ];
  if ('persona' in model || 'module' in model) {
    const persona = 'persona' in model ? model.persona : undefined;
    const documents = 'module' in model ? model.module.documents : (model.persona.documents ?? []);
    return [
      {
        title: model.title,
        text: [model.description, persona?.profileMd].filter(Boolean).join('\n\n'),
      },
      ...(persona?.note ? [{ title: '구분 메모', text: persona.note }] : []),
      ...documents.map((document) => ({ title: document.title, text: document.textMd })),
    ];
  }
  if ('text' in model)
    return [
      {
        title: model.title,
        text: [model.description, model.text || model.package.body].filter(Boolean).join('\n\n'),
      },
    ];
  return [];
}

function SavedResourcePreview({ model }: { model: ResourceModel }) {
  const sections = savedResourceSections(model);
  return (
    <section aria-label={'제목과 본문 미리보기'} className="resource-saved-preview">
      <h3>{'제목과 본문 미리보기'}</h3>
      {sections.map((section, index) => (
        <section key={index}>
          <h4>{section.title}</h4>
          {section.text.trim() ? (
            <p>{section.text}</p>
          ) : index > 0 || sections.length === 1 || 'main' in model ? (
            <p className="muted">{'저장된 본문이 없어요.'}</p>
          ) : null}
        </section>
      ))}
    </section>
  );
}
function CodeFieldBridgeProvider({ children }: { children: ReactNode }) {
  const ask = useEditorHelperAsk();
  const field = usePublishedEditorField();
  const bridge = useMemo(() => ({ ask, field }), [ask, field]);
  return <CodeFieldEditorContext value={bridge}>{children}</CodeFieldEditorContext>;
}
export function ResourceEditorProvider({
  value,
  saveButton,
  children,
}: {
  value: ResourceEditorValue;
  saveButton?: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const [reviewOpen, setReviewOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useShortcut('editor.save', () => saveButton?.current?.click(), {
    scope: root,
    active: !!saveButton,
  });
  const openHelper = useContext(EditorHelperContext);
  useShortcut(
    'editor.askHelper',
    () => {
      const location = locations.get(value.session);
      if (!openHelper || !location) return false;
      value.activate();
      askEditorHelper(value.session, openHelper, { section: location.section });
    },
    { scope: root, active: !!openHelper }
  );
  useEffect(() => {
    const review = (event: Event) => {
      if ((event as CustomEvent<ResourceEditorSession>).detail === value.session)
        setReviewOpen(true);
    };
    window.addEventListener(conflictReviewEvent, review);
    return () => window.removeEventListener(conflictReviewEvent, review);
  }, [value.session]);
  return (
    <EditorContextValue value={value}>
      <CodeFieldBridgeProvider>
        <div ref={root} className="resource-editor" onFocusCapture={value.activate}>
          {children}
          <SaveConflictDialog
            open={reviewOpen}
            title={'변경된 저장본 확인'}
            onClose={() => setReviewOpen(false)}
            readSaved={async () => {
              const saved = await value.session.readSaved();
              return () => ({
                content: saved ? (
                  <>
                    <SavedResourcePreview model={saved.model} />
                    <p className="muted">
                      {
                        '입력한 내용을 남기려면 먼저 복사해 두세요. ‘편집 취소’를 누르면 현재 입력을 버리고 최신 저장본을 불러와요.'
                      }
                    </p>
                  </>
                ) : (
                  <p>{'저장된 자료가 없어요.'}</p>
                ),
              });
            }}
          />
        </div>
      </CodeFieldBridgeProvider>
    </EditorContextValue>
  );
}

export function useBufferedEditorState<T>(
  path: string,
  initial: T | (() => T),
  options?: { syncPristineInitial?: boolean }
): [T, Dispatch<SetStateAction<T>>] {
  const editor = useContext(EditorContextValue);
  const initialValue = typeof initial === 'function' ? (initial as () => T)() : initial;
  const signature = JSON.stringify(initialValue);
  const restore = editor?.state.restoreVersion ?? 0;
  const [standalone, setStandalone] = useState<T>(() => initialValue);
  const raw = editor?.state.local.rawFields[path];
  let value = editor ? initialValue : standalone;
  if (raw !== undefined)
    value = (typeof initialValue === 'string' ? raw : tryParseJson(raw, value)) as T;
  const current = useRef(value);
  current.current = value;
  const latest = useRef({ editor, initialValue, signature });
  latest.current = { editor, initialValue, signature };
  const previous = useRef({ path, restore, signature });
  useEffect(() => {
    const old = previous.current;
    previous.current = { path, restore, signature };
    if (
      !options?.syncPristineInitial ||
      old.path !== path ||
      old.restore !== restore ||
      old.signature === signature
    )
      return;
    const serialized = JSON.stringify(current.current);
    if (serialized !== old.signature && serialized !== signature) return;
    if (latest.current.editor) latest.current.editor.session.setField(path, undefined);
    else setStandalone(latest.current.initialValue);
  }, [path, restore, signature, options?.syncPristineInitial]);
  const update = useCallback<Dispatch<SetStateAction<T>>>(
    (action) => {
      const next =
        typeof action === 'function' ? (action as (old: T) => T)(current.current) : action;
      if (
        Object.is(next, current.current) ||
        JSON.stringify(next) === JSON.stringify(current.current)
      )
        return;
      current.current = next;
      const owner = latest.current;
      if (owner.editor)
        owner.editor.session.setField(
          path,
          JSON.stringify(next) === owner.signature
            ? undefined
            : typeof next === 'string'
              ? next
              : JSON.stringify(next)
        );
      else setStandalone(next);
    },
    [path]
  );
  return [value, update];
}

export function useEditorSavePreparation(
  path: string,
  prepare: (model: ResourceModel) => ResourceModel
) {
  const session = useContext(EditorContextValue)?.session;
  const latest = useRef(prepare);
  latest.current = prepare;
  useEffect(() => session?.prepareOnSave(path, (model) => latest.current(model)), [session, path]);
}
export function usePublishedEditorLocation(location: EditorLocation) {
  const session = useContext(EditorContextValue)?.session;
  useEffect(() => {
    if (!session) return;
    const previous = locations.get(session);
    locations.set(session, location);
    if (previous && (previous.section !== location.section || previous.item !== location.item)) {
      pinnedFocus.delete(session);
      fieldReports.delete(session);
    }
    changed();
  }, [session, location]);
}
export function usePublishedEditorField() {
  const session = useContext(EditorContextValue)?.session;
  return useMemo(
    () => ({
      publish: (report: EditorFocusFieldReport) => {
        if (!session) return;
        fieldReports.set(session, report);
        pinnedFocus.delete(session);
        changed();
      },
      pending: (flush: (() => void) | null) => {
        if (!session) return;
        if (flush) pendingReports.set(session, flush);
        else pendingReports.delete(session);
      },
    }),
    [session]
  );
}
export function useEditorHelperAsk() {
  const value = useContext(EditorContextValue);
  const open = useContext(EditorHelperContext);
  const session = value?.session;
  const activate = value?.activate;
  return useMemo(
    () =>
      session && activate && open
        ? (target: EditorHelperTarget) => {
            activate();
            askEditorHelper(session, open, target);
          }
        : null,
    [session, activate, open]
  );
}
export function useUnappliedEditorField(path: string, pending: boolean) {
  const session = useContext(EditorContextValue)?.session;
  useEffect(() => {
    session?.pendingField(path, pending);
  }, [session, path, pending]);
}

export function ResourceEditorStatus({
  value,
  hideSyncError = false,
  showUnsaved = true,
}: {
  value: ResourceEditorValue;
  hideSyncError?: boolean;
  showUnsaved?: boolean;
}) {
  const { state, session } = value;
  return (
    <div
      className={`resource-editor-status${!state.ready ? ' resource-editor-status-loading' : ''}`}
    >
      {!state.ready ? (
        <LoadingState
          presentation="region"
          loading={!state.error}
          error={state.error}
          label={'자료를 불러오는 중이에요…'}
          onRetry={() => void session.open().catch(() => {})}
        />
      ) : (
        <span role="status">
          {state.saving
            ? '저장 중…'
            : state.dirty
              ? showUnsaved
                ? '미저장 변경'
                : ''
              : state.document.targetId
                ? ''
                : '등록 전'}
        </span>
      )}
      {state.creationPending && !state.saving && (
        <small role="alert">
          {'이전 자료 생성 요청의 결과가 불분명해요. 먼저 저장을 다시 시도해 주세요.'}
        </small>
      )}
      {state.recovery === 'failed' && (
        <small role="alert">{'복구용 입력을 보관하지 못했어요. 닫기 전에 저장해 주세요.'}</small>
      )}
      {state.conflict && (
        <small role="alert">
          {'저장된 자료가 변경됐어요. 현재 입력은 유지돼요.'}{' '}
          {!state.creationPending && (
            <button
              type="button"
              className="ghost"
              onClick={() => requestResourceConflictReview(session)}
            >
              {'저장본 확인'}
            </button>
          )}
        </small>
      )}
      {state.ready && !hideSyncError && state.error && <small role="alert">{state.error}</small>}
    </div>
  );
}
export function useResourceEditorCommands(
  value: ResourceEditorValue,
  options?: { discardExtraDraft?: () => void; busy: boolean }
) {
  const discardAction = useAction();
  const { session, state } = value;
  const dirty = state.dirty || !!options?.discardExtraDraft;
  const [restoredRevision, setRestoredRevision] = useState<{
    session: ResourceEditorSession;
    revision: number;
    graphNotUndone: boolean;
  } | null>(null);
  useEffect(() => {
    if (dirty) setRestoredRevision(null);
  }, [dirty]);
  const isRestored =
    restoredRevision?.session === session &&
    !dirty &&
    state.document.baseRevision === restoredRevision.revision;
  return {
    value,
    error: discardAction.error,
    clearError: discardAction.reset,
    busy: state.saving || !!options?.busy || discardAction.busy,
    canDiscard: dirty,
    discard: async () => {
      const ok = await discardAction.run(async () => {
        // A failed or superseded document reload must leave graph drafts intact.
        if (state.dirty && !(await session.discard())) return false;
        options?.discardExtraDraft?.();
        return true;
      });
      return ok === true;
    },
    restored: isRestored,
    restoredGraphNotUndone: isRestored && Boolean(restoredRevision?.graphNotUndone),
    restore: async () => {
      discardAction.reset();
      setRestoredRevision(null);
      const revision = await session.undo();
      setRestoredRevision({
        session,
        revision,
        graphNotUndone: session.lastUndoGraphNotUndone,
      });
    },
    dismissRestored: () => setRestoredRevision(null),
  };
}
export type ResourceEditorCommands = ReturnType<typeof useResourceEditorCommands>;

export function ResourceEditorActions({
  value,
  commands,
  hideSyncError = false,
  changes,
}: {
  value: ResourceEditorValue;
  commands?: ResourceEditorCommands;
  hideSyncError?: boolean;
  changes?: ReactNode;
}) {
  const own = useResourceEditorCommands(value);
  const { error, canDiscard, discard, busy } = commands ?? own;
  const [discardOpen, setDiscardOpen] = useState(false);
  return (
    <div className="resource-editor-actions">
      <ResourceEditorStatus value={value} hideSyncError={hideSyncError} showUnsaved={!changes} />
      {changes}
      {canDiscard && (
        <>
          <button
            type="button"
            className="ghost resource-editor-discard"
            disabled={busy}
            onClick={() => setDiscardOpen(true)}
          >
            {'편집 취소'}
          </button>
          <ConfirmDialog
            open={discardOpen}
            title={'편집 취소'}
            body={'저장하지 않은 편집 내용과 복구본을 버리고 마지막 저장본으로 되돌릴까요?'}
            action={'초안 버리고 되돌리기'}
            busy={busy}
            onCancel={() => setDiscardOpen(false)}
            onConfirm={async () => {
              await discard();
              setDiscardOpen(false);
            }}
          />
        </>
      )}
      {error && <small role="alert">{error}</small>}
    </div>
  );
}
