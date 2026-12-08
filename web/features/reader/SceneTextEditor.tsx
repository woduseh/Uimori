import { chatEndpoints, readerEndpoints } from '#contracts';
import { ChevronDown, ChevronUp, Save, X } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { storyUiEditableText } from '#story-ui/scan';
import { findOccurrenceRanges, replaceAllOccurrences } from '../../../core/bulk-replace.js';
import { diffText, TEXT_DIFF_LIMITS } from '../../../core/text-diff.js';
import { displayTranslationJob, latestTranslation } from '../../../core/translation-display.js';
import type { ChatDetail, Job, Source } from '../../../core/types.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { useDirtyGuard } from '../../lib/dirty-registry.js';
import { formatNumber } from '../../lib/format.js';
import { tryParseJson } from '../../lib/json.js';
import { useShortcut } from '../../lib/shortcuts.js';
import {
  PERSISTENT_SCENE_DRAFT_MAX_CHARS,
  readPersistentDraft,
  removePersistentDraft,
  storageKeys,
  writePersistentDraft,
} from '../../lib/storage-keys.js';
import { UiError } from '../../lib/ui-error.js';
import { useAction } from '../../lib/useAction.js';
import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { SaveConflictDialog } from '../../ui/SaveConflictDialog.js';
import { TextDiffDocument, TextDiffStats, textDiffOmission } from '../../ui/TextDiffView.js';
import { SearchIcon, UndoIcon } from '../../ui/ui-icons.js';
import { themeBodyScroll } from '../settings/theme-body-scroll.js';
import { SelectionRevision } from './SelectionRevision.js';
import { useSourceReaderEnv } from './SourceReaderEnvContext.js';
import { SourceVersions } from './SourceVersions.js';

export type ReaderMode = 'original' | 'translation';

export function translationEditRevision(source: Source, translation?: Job) {
  return translation?.revision ?? source.translationRevision ?? (translation ? 1 : 0);
}

type Draft = {
  text: string;
  expectedRevision: number;
  expectedSourceHash: string;
  chatId?: string;
};

function parseDraft(raw: string | null): Draft | null {
  if (!raw) return null;
  const value = tryParseJson(raw, null) as Partial<Draft> | null;
  if (
    value &&
    typeof value.text === 'string' &&
    typeof value.expectedRevision === 'number' &&
    Number.isInteger(value.expectedRevision) &&
    typeof value.expectedSourceHash === 'string'
  ) {
    return {
      text: value.text,
      expectedRevision: value.expectedRevision,
      expectedSourceHash: value.expectedSourceHash,
      ...(typeof value.chatId === 'string' && value.chatId ? { chatId: value.chatId } : {}),
    };
  }
  return null;
}

export function readSceneTextDraft(sourceId: string, role: ReaderMode): Draft | null {
  return parseDraft(readPersistentDraft(storageKeys.textDraft(sourceId, role)));
}

export function hasUnsavedSceneTextDraft(
  sourceId: string,
  role: ReaderMode,
  savedText: string
): boolean {
  const saved = readSceneTextDraft(sourceId, role);
  return saved !== null && saved.text !== savedText;
}

function readDraft(key: string, fallback: Draft): Draft {
  return parseDraft(readPersistentDraft(key)) ?? fallback;
}

function SceneConflictActions({
  draftText,
  canOverwrite,
  onKeep,
  onAcceptSaved,
  onOverwrite,
}: {
  draftText: string;
  canOverwrite: boolean;
  onKeep: () => void;
  onAcceptSaved: () => Promise<void>;
  onOverwrite: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<'idle' | 'saved' | 'overwrite'>('idle');
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const working = busy !== 'idle';
  return (
    <>
      {copyStatus === 'error' && (
        <span className="error" role="alert">
          {'클립보드 복사에 실패했어요.'}
        </span>
      )}
      <button type="button" className="ghost" disabled={working} onClick={onKeep}>
        {'현재 입력 유지'}
      </button>
      <button
        type="button"
        className="secondary"
        disabled={working}
        onClick={() => {
          if (!navigator.clipboard?.writeText) {
            setCopyStatus('error');
            return;
          }
          void navigator.clipboard
            .writeText(draftText)
            .then(() => setCopyStatus('copied'))
            .catch(() => setCopyStatus('error'));
        }}
      >
        {copyStatus === 'copied' ? '초안 복사됨' : '내 초안 복사'}
      </button>
      <button
        type="button"
        className="secondary"
        disabled={working}
        onClick={() => {
          setBusy('saved');
          void onAcceptSaved().finally(() => setBusy('idle'));
        }}
      >
        {busy === 'saved' ? '불러오는 중…' : '저장본 불러오기'}
      </button>
      <button
        type="button"
        className="primary"
        disabled={working || !canOverwrite}
        onClick={() => {
          setBusy('overwrite');
          void onOverwrite().finally(() => setBusy('idle'));
        }}
      >
        {busy === 'overwrite' ? '덮어쓰는 중…' : '내 초안으로 덮어쓰기'}
      </button>
    </>
  );
}

export function SceneTextEditor({
  role,
  source,
  translation,
  onCancel,
  onSaved,
}: {
  role: ReaderMode;
  source: Source;
  translation?: Job;
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const { onOpenChatBulkReplace } = useSourceReaderEnv();
  const textareaId = useId();
  const key = storageKeys.textDraft(source.id, role);
  const displayed = displayTranslationJob(source, translation);
  const savedText =
    role === 'original'
      ? storyUiEditableText(source.text)
      : storyUiEditableText(displayed?.result?.text ?? '');
  const translationTextHash = displayed?.translationLayout?.textHash;
  const revision =
    role === 'original' ? (source.editRevision ?? 0) : translationEditRevision(source, translation);
  const [draft, setDraft] = useState(() =>
    readDraft(key, {
      text: savedText,
      expectedRevision: revision,
      expectedSourceHash: source.hash,
      chatId: source.chatId,
    })
  );
  const saveAction = useAction({
    fallbackError: '저장하지 못했어요.',
    onError: (_message, cause) => {
      if (cause instanceof ApiError && cause.status === 409) setConflictOpen(true);
    },
  });
  const saving = saveAction.busy;
  const error = saveAction.error;
  const [conflictOpen, setConflictOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(true);
  const [protectMarkup, setProtectMarkup] = useState(true);
  const [replaceStatus, setReplaceStatus] = useState<string | null>(null);
  const [activeMatchIndex, setActiveMatchIndex] = useState(-1);
  const [lastReplaceUndo, setLastReplaceUndo] = useState<{
    previousText: string;
    replacedText: string;
  } | null>(null);
  const draftVersion = useRef(0);
  const [selection, setSelection] = useState({ start: 0, end: 0, version: 0 });
  const [draftNotKept, setDraftNotKept] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  useShortcut('editor.save', () => saveButton.current?.click(), { scope: form });
  useLayoutEffect(() => {
    const field = input.current;
    field?.focus({ preventScroll: true });
    const formNode = field?.form;
    const reader = formNode?.closest<HTMLElement>('[data-reader-scrollport], .reader-scrollport');
    if (!formNode || !reader) return;
    // https://drafts.csswg.org/cssom-view/#scroll-a-target-into-view (2026-11-20): scrolling a target
    // into view scrolls every ancestor scrolling box, innermost to outermost.
    // https://drafts.csswg.org/css-overflow-3/#valdef-overflow-hidden (2026-11-20): an
    // overflow: hidden box must still be scrollable programmatically.
    const body = themeBodyScroll(formNode);
    if (body)
      body.scrollTop += formNode.getBoundingClientRect().top - body.getBoundingClientRect().top;
    reader.scrollTop +=
      formNode.getBoundingClientRect().top - reader.getBoundingClientRect().top - 12;
  }, []);
  const appliedSelection = useRef<{ start: number; end: number } | null>(null);
  useLayoutEffect(() => {
    const range = appliedSelection.current;
    appliedSelection.current = null;
    if (!range) return;
    input.current?.focus({ preventScroll: true });
    input.current?.setSelectionRange(range.start, range.end);
  });
  const title = role === 'original' ? '원문' : '번역';
  const conflict = draft.expectedSourceHash !== source.hash || draft.expectedRevision !== revision;
  const dirty = draft.text !== savedText || conflict;
  useDirtyGuard(`scene-editor:${source.id}:${role}`, dirty);
  const pendingPersist = useRef<{ payload: Draft; timer: ReturnType<typeof setTimeout> } | null>(
    null
  );
  const flushPersist = useCallback(() => {
    const queued = pendingPersist.current;
    if (!queued) return;
    clearTimeout(queued.timer);
    pendingPersist.current = null;
    setDraftNotKept(
      !writePersistentDraft(key, JSON.stringify(queued.payload), PERSISTENT_SCENE_DRAFT_MAX_CHARS)
    );
  }, [key]);
  useEffect(() => {
    const onHidden = () => {
      if (document.hidden) flushPersist();
    };
    window.addEventListener('pagehide', flushPersist);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.removeEventListener('pagehide', flushPersist);
      document.removeEventListener('visibilitychange', onHidden);
      flushPersist();
    };
  }, [flushPersist]);
  const clear = () => {
    if (pendingPersist.current) {
      clearTimeout(pendingPersist.current.timer);
      pendingPersist.current = null;
    }
    removePersistentDraft(key);
    setDraftNotKept(false);
  };
  const persist = (next: Draft) => {
    draftVersion.current++;
    const payload: Draft = { ...next, chatId: source.chatId };
    setDraft(payload);
    if (payload.text === savedText && !conflict) {
      clear();
      return;
    }
    if (pendingPersist.current) clearTimeout(pendingPersist.current.timer);
    const timer = setTimeout(() => {
      if (pendingPersist.current?.timer !== timer) return;
      pendingPersist.current = null;
      setDraftNotKept(
        !writePersistentDraft(key, JSON.stringify(payload), PERSISTENT_SCENE_DRAFT_MAX_CHARS)
      );
    }, 250);
    pendingPersist.current = { payload, timer };
  };
  const selectedSnippet = () => {
    const field = input.current;
    const start = field ? field.selectionStart : selection.start;
    const end = field ? field.selectionEnd : selection.end;
    if (end <= start) return '';
    return draft.text.slice(start, end);
  };
  const openFindReplace = () => {
    const picked = selectedSnippet();
    if (picked) setFindText(picked);
    setReplaceStatus(null);
    setActiveMatchIndex(-1);
    setReplaceOpen(true);
    queueMicrotask(() => {
      findInput.current?.focus({ preventScroll: true });
      findInput.current?.select();
    });
  };
  const toggleFindReplace = () => {
    if (replaceOpen) {
      setReplaceOpen(false);
      input.current?.focus({ preventScroll: true });
      return;
    }
    openFindReplace();
  };
  const matchRanges = useMemo(() => {
    if (!replaceOpen || !findText) return [];
    return findOccurrenceRanges(draft.text, findText, caseSensitive, protectMarkup);
  }, [replaceOpen, draft.text, findText, caseSensitive, protectMarkup]);
  const currentMatchIndex =
    activeMatchIndex >= 0 && activeMatchIndex < matchRanges.length ? activeMatchIndex : -1;
  const revealMatchInTextarea = (range: { start: number; end: number }, focusField: boolean) => {
    const field = input.current;
    if (!field) return;
    if (focusField) field.focus({ preventScroll: true });
    field.setSelectionRange(range.start, range.end);
    setSelection((previous) => ({
      start: range.start,
      end: range.end,
      version: previous.version + 1,
    }));
    if (field.scrollHeight > field.clientHeight) {
      const before = draft.text.slice(0, range.start);
      const totalLines = Math.max(1, draft.text.split('\n').length);
      const lineIndex = before.split('\n').length - 1;
      const estimatedTop = (lineIndex / totalLines) * field.scrollHeight - field.clientHeight / 3;
      field.scrollTop = Math.max(0, estimatedTop);
    }
  };
  const stepMatch = (direction: 1 | -1, focusField: boolean) => {
    if (!matchRanges.length) return;
    const nextIndex =
      currentMatchIndex < 0
        ? direction > 0
          ? 0
          : matchRanges.length - 1
        : (currentMatchIndex + direction + matchRanges.length) % matchRanges.length;
    setActiveMatchIndex(nextIndex);
    setReplaceStatus(null);
    revealMatchInTextarea(matchRanges[nextIndex]!, focusField);
  };
  const applyFindReplace = () => {
    if (saving || !findText || matchRanges.length === 0) return;
    const previousText = draft.text;
    const { text: nextText, count } = replaceAllOccurrences(
      draft.text,
      findText,
      replaceText,
      caseSensitive,
      protectMarkup
    );
    if (count === 0) return;
    persist({ ...draft, text: nextText });
    setLastReplaceUndo({ previousText, replacedText: nextText });
    setActiveMatchIndex(-1);
    setReplaceStatus(`${formatNumber(count)}곳을 바꿨어요.`);
  };
  const canUndoReplace = !!lastReplaceUndo && draft.text === lastReplaceUndo.replacedText;
  const undoLastReplace = () => {
    if (!canUndoReplace || !lastReplaceUndo) return;
    persist({ ...draft, text: lastReplaceUndo.previousText });
    setLastReplaceUndo(null);
    setReplaceStatus('직전 일괄 바꾸기를 되돌렸어요.');
  };
  const saveDraft = (payload: Draft) =>
    saveAction.run(async () => {
      if (role === 'original') {
        await callEndpoint(readerEndpoints.editSourceText, {
          sourceId: source.id,
          text: payload.text,
          expectedRevision: payload.expectedRevision,
        });
      } else {
        await callEndpoint(readerEndpoints.editSourceTranslation, {
          sourceId: source.id,
          text: payload.text,
          expectedRevision: payload.expectedRevision,
          expectedSourceHash: payload.expectedSourceHash,
        });
      }
      clear();
      setConflictOpen(false);
      await onSaved();
    });
  const cancel = () => {
    if (saveAction.isRunning()) return;
    clear();
    onCancel();
  };
  const requestCancel = () => {
    if (saveAction.isRunning()) return;
    if (draft.text === savedText) cancel();
    else setDiscardOpen(true);
  };
  return (
    <form
      ref={form}
      className="source-text-editor"
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest('dialog')) return;
        if (
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === 'h'
        ) {
          event.preventDefault();
          event.stopPropagation();
          openFindReplace();
          return;
        }
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229)
          return;
        event.preventDefault();
        event.stopPropagation();
        if (replaceOpen) {
          setReplaceOpen(false);
          input.current?.focus({ preventScroll: true });
          return;
        }
        requestCancel();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (saveAction.isRunning()) return;
        if (conflict) {
          setConflictOpen(true);
          return;
        }
        void saveDraft(draft);
      }}
    >
      <div className="source-text-editor-head">
        <label htmlFor={textareaId}>{role === 'original' ? '원문 수정' : '번역 수정'}</label>
        <button
          type="button"
          className="secondary scene-find-replace-toggle"
          aria-expanded={replaceOpen}
          disabled={saving}
          onClick={toggleFindReplace}
        >
          <SearchIcon size={16} aria-hidden="true" />
          {'찾아 바꾸기'}
        </button>
      </div>
      {replaceOpen && (
        <section
          className="scene-find-replace"
          aria-label={'현재 장면 찾아 바꾸기'}
          data-testid="scene-find-replace"
        >
          <div className="scene-find-replace-inputs">
            <div className="scene-find-input-group">
              <input
                ref={findInput}
                type="text"
                aria-label={'찾을 표현'}
                placeholder={'찾을 표현 입력'}
                value={findText}
                disabled={saving}
                onChange={(event) => {
                  setFindText(event.target.value);
                  setActiveMatchIndex(-1);
                  setReplaceStatus(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    stepMatch(event.shiftKey ? -1 : 1, false);
                  }
                }}
              />
              <div className="scene-find-stepper" role="group" aria-label={'일치 위치 이동'}>
                <button
                  type="button"
                  className="ghost scene-find-step-btn"
                  aria-label={'이전 일치 찾기'}
                  title={'이전 일치 (Shift+Enter)'}
                  disabled={saving || matchRanges.length === 0}
                  onClick={() => stepMatch(-1, true)}
                >
                  <ChevronUp size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="ghost scene-find-step-btn"
                  aria-label={'다음 일치 찾기'}
                  title={'다음 일치 (Enter)'}
                  disabled={saving || matchRanges.length === 0}
                  onClick={() => stepMatch(1, true)}
                >
                  <ChevronDown size={16} aria-hidden="true" />
                </button>
              </div>
            </div>
            <input
              type="text"
              aria-label={'바꿀 표현'}
              placeholder={'바꿀 표현 입력'}
              value={replaceText}
              disabled={saving}
              onChange={(event) => {
                setReplaceText(event.target.value);
                setReplaceStatus(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  applyFindReplace();
                }
              }}
            />
          </div>
          <div className="scene-find-replace-options">
            <label className="check">
              <SelectionCheckbox
                checked={protectMarkup}
                disabled={saving}
                onChange={(event) => {
                  setProtectMarkup(event.target.checked);
                  setActiveMatchIndex(-1);
                }}
              />
              <span>{'HTML, CBS, 스토리 UI 보호'}</span>
            </label>
            <label className="check">
              <SelectionCheckbox
                checked={caseSensitive}
                disabled={saving}
                onChange={(event) => {
                  setCaseSensitive(event.target.checked);
                  setActiveMatchIndex(-1);
                }}
              />
              <span>{'대소문자 구분'}</span>
            </label>
          </div>
          <div className="scene-find-replace-footer">
            <span className="muted scene-find-replace-status" role="status">
              {replaceStatus ??
                (findText
                  ? matchRanges.length > 0
                    ? currentMatchIndex >= 0
                      ? `${formatNumber(currentMatchIndex + 1)} / ${formatNumber(matchRanges.length)}곳`
                      : `${formatNumber(matchRanges.length)}곳 일치`
                    : '일치하는 표현이 없어요.'
                  : '현재 편집 초안에서 일치 위치를 찾고 한꺼번에 바꿔요.')}
            </span>
            <div className="scene-find-replace-actions">
              <button
                type="button"
                className="secondary"
                disabled={saving || !findText || matchRanges.length === 0}
                onClick={applyFindReplace}
              >
                {'모두 바꾸기'}
              </button>
              {canUndoReplace && (
                <button
                  type="button"
                  className="secondary"
                  disabled={saving}
                  onClick={undoLastReplace}
                >
                  <UndoIcon size={14} aria-hidden="true" />
                  {'바꾸기 되돌리기'}
                </button>
              )}
              {onOpenChatBulkReplace && (
                <button
                  type="button"
                  className="ghost"
                  disabled={saving}
                  onClick={() =>
                    onOpenChatBulkReplace({
                      find: findText,
                      replace: replaceText,
                      kind: role,
                      caseSensitive,
                      protectMarkup,
                    })
                  }
                >
                  {'채팅 전체 일괄 찾아 바꾸기'}
                </button>
              )}
            </div>
          </div>
        </section>
      )}
      <textarea
        id={textareaId}
        ref={input}
        aria-label={`${title} 수정 내용`}
        rows={12}
        maxLength={2000000}
        value={draft.text}
        disabled={saving}
        onChange={(event) => persist({ ...draft, text: event.target.value })}
        onSelect={(event) => {
          const { selectionStart: start, selectionEnd: end } = event.currentTarget;
          setSelection((previous) =>
            previous.start === start && previous.end === end
              ? previous
              : { start, end, version: previous.version + 1 }
          );
        }}
      />
      <SourceVersions
        sourceId={source.id}
        role={role}
        revision={draft.expectedRevision}
        draft={draft.text}
        disabled={saving || conflict}
        onApply={(text) => persist({ ...draft, text })}
      />
      {(role === 'original' || !!translationTextHash) && (
        <SelectionRevision
          sourceId={source.id}
          chatId={source.chatId}
          target={role === 'translation' ? 'translation' : 'source'}
          expectedTextHash={role === 'translation' ? translationTextHash : undefined}
          text={draft.text}
          draftVersion={draftVersion.current}
          selection={selection}
          expectedRevision={draft.expectedRevision}
          expectedSourceHash={draft.expectedSourceHash}
          disabled={saving || conflict}
          onApply={(text, start, end) => {
            appliedSelection.current = { start, end };
            persist({ ...draft, text });
          }}
        />
      )}
      {conflict && (
        <div role="alert" className="error">
          <p>{'편집 중 저장된 내용이 바뀌었어요.'}</p>
          <button
            type="button"
            className="secondary"
            disabled={saving}
            onClick={() => setConflictOpen(true)}
          >
            {'저장 충돌 확인'}
          </button>
        </div>
      )}
      <div className="form-actions source-edit-actions">
        <IconButton
          icon={X}
          label={'편집 취소'}
          className="secondary"
          disabled={saving}
          onClick={requestCancel}
        />
        <IconButton
          ref={saveButton}
          icon={Save}
          className="primary"
          label={saving ? '저장 중…' : `${title} 저장`}
          type="submit"
          disabled={saving || !draft.text.trim()}
        />
      </div>
      <ConfirmDialog
        open={discardOpen}
        title={'편집 취소'}
        body={'저장하지 않은 편집 내용을 버릴까요?'}
        action={'초안 버리고 닫기'}
        onCancel={() => {
          setDiscardOpen(false);
          input.current?.focus({ preventScroll: true });
        }}
        onConfirm={() => {
          setDiscardOpen(false);
          cancel();
        }}
      />
      <SaveConflictDialog
        open={conflictOpen}
        title={`${title} 저장 충돌`}
        onClose={() => setConflictOpen(false)}
        readSaved={async () => {
          const detail = (await callEndpoint(chatEndpoints.readChat, {
            chatId: source.chatId,
          })) as unknown as ChatDetail;
          const current = detail.sources.find((item) => item.id === source.id);
          if (!current) throw new UiError('현재 장면을 찾지 못했어요.');
          const currentTranslation = displayTranslationJob(
            current,
            latestTranslation(current, detail.jobs)
          );
          const latestSavedText =
            role === 'original'
              ? storyUiEditableText(current.text)
              : storyUiEditableText(currentTranslation?.result?.text ?? '');
          const latestRevision =
            role === 'original'
              ? (current.editRevision ?? 0)
              : translationEditRevision(current, currentTranslation);
          const latestSourceHash = current.hash;
          const snapshotDraft = draft;
          const diff = diffText(latestSavedText, snapshotDraft.text, 'prose', TEXT_DIFF_LIMITS);
          const shownDiff = 'omitted' in diff ? null : diff;
          const omitted = textDiffOmission(diff);
          const identical = shownDiff !== null && shownDiff.hunks.length === 0;

          return {
            content: (
              <>
                <div className="saved-conflict-diff-head">
                  <p className="muted">
                    {identical
                      ? '저장본과 내 초안의 내용이 같아요.'
                      : '저장본과 내 초안의 차이예요. 삭제 표시는 저장본, 추가 표시는 내 초안이에요.'}
                  </p>
                  {shownDiff && <TextDiffStats diff={shownDiff} />}
                </div>
                {omitted ? (
                  <>
                    <p className="muted">{omitted}</p>
                    <p className="source-saved-review-text">
                      {latestSavedText || '저장된 번역 없음'}
                    </p>
                  </>
                ) : shownDiff && !identical ? (
                  <TextDiffDocument
                    diff={shownDiff}
                    before={latestSavedText}
                    after={snapshotDraft.text}
                    layout="unified"
                  />
                ) : null}
              </>
            ),
            actions: (
              <SceneConflictActions
                draftText={snapshotDraft.text}
                canOverwrite={Boolean(snapshotDraft.text.trim())}
                onKeep={() => setConflictOpen(false)}
                onAcceptSaved={async () => {
                  await saveAction.run(async () => {
                    clear();
                    setConflictOpen(false);
                    await onSaved();
                  });
                }}
                onOverwrite={async () => {
                  await saveDraft({
                    ...snapshotDraft,
                    expectedRevision: latestRevision,
                    expectedSourceHash: latestSourceHash,
                  });
                }}
              />
            ),
          };
        }}
      />
      {draftNotKept && (
        <p className="error" role="alert">
          {
            '초안이 길거나 저장 공간이 부족해 현재 탭에만 임시 보관했어요. 앱을 완전히 닫기 전에 저장해 주세요.'
          }
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
