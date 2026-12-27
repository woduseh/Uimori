import { readerEndpoints } from '#contracts';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { storyUiEditableText } from '#story-ui/scan';
import { findOccurrenceRanges, replaceAllOccurrences } from '../../../core/bulk-replace.js';
import { validRevisionRange } from '../../../core/selection-revision.js';
import { readReaderPage } from './reader-blocks.js';
import {
  resolveSceneTranslations,
  visibleTranslationJob,
} from '../../../core/translation-display.js';
import type { Job, Source } from '../../../core/types.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { DraftStorageNotice } from '../../ui/DraftStorageNotice.js';
import { draftValue } from '../../lib/draft-recovery.js';
import { useDirtyGuard } from '../../lib/dirty-registry.js';
import { formatNumber } from '../../lib/format.js';
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
import { useShortcut } from '../../lib/shortcuts.js';
import {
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
import { sceneConflictReview } from './scene-conflict.js';
import {
  CloseIcon,
  EditIcon,
  HistoryIcon,
  SaveIcon,
  SearchIcon,
  TranslateIcon,
  UndoIcon,
} from '../../ui/ui-icons.js';
import { useSelectionRevision } from './useSelectionRevision.js';
import {
  hasUnsavedSceneTextDraft,
  parseSceneTextDraft,
  readSceneTextDraft,
  translationEditRevision,
  type ReaderMode,
  type SceneTextDraft as Draft,
} from './scene-text-draft.js';
import { SelectionRevision } from './SelectionRevision.js';
import { useSourceReaderEnv } from './SourceReaderEnvContext.js';
import { SourceVersions } from './SourceVersions.js';

export { hasUnsavedSceneTextDraft, readSceneTextDraft, translationEditRevision, type ReaderMode };

function readDraft(key: string, fallback: Draft): Draft {
  return parseSceneTextDraft(draftValue(key)) ?? fallback;
}

// Textarea offsets are UTF-16 indices, so measure wrapping at the actual editing width.
function caretTop(field: HTMLTextAreaElement, start: number) {
  const style = getComputedStyle(field);
  if (!start) return Number.parseFloat(style.paddingTop);
  const measure = field.cloneNode(false) as HTMLTextAreaElement;
  measure.removeAttribute('id');
  measure.style.cssText = 'position:absolute; visibility:hidden; height:0; min-height:0';
  measure.style.width = style.width;
  measure.value = field.value.slice(0, start);
  field.after(measure);
  const top = measure.scrollHeight;
  measure.remove();
  return top - Number.parseFloat(style.lineHeight) - Number.parseFloat(style.paddingBottom);
}

function revealOffset(field: HTMLTextAreaElement, start: number) {
  field.scrollTop = caretTop(field, start) - field.clientHeight / 3;
}

function editorPosition(field: HTMLTextAreaElement) {
  const caret = field.selectionDirection === 'backward' ? field.selectionStart : field.selectionEnd;
  const top = (caretTop(field, caret) - field.scrollTop) / field.clientHeight;
  const progress = field.scrollTop / Math.max(1, field.scrollHeight - field.clientHeight);
  return { caret, top, progress };
}

export function isSceneFindReplaceShortcut(event: {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  code?: string;
  key: string;
}): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    (event.code === 'KeyH' || event.key.toLowerCase() === 'h')
  );
}

export function resolveSceneConflictSaved(current: Source, jobs: readonly Job[], role: ReaderMode) {
  const { displayTranslation: candidateTranslation, translation } = resolveSceneTranslations(
    current,
    jobs
  );
  const currentTranslation =
    candidateTranslation?.result?.sourceRevision === current.id ? candidateTranslation : undefined;
  const revisionTranslation = translation ?? currentTranslation;
  return {
    latestSavedText:
      role === 'original'
        ? storyUiEditableText(current.text)
        : storyUiEditableText(currentTranslation?.result?.text ?? ''),
    latestRevision:
      role === 'original'
        ? (current.editRevision ?? 0)
        : Math.max(
            current.translationRevision ?? 0,
            translationEditRevision(current, revisionTranslation)
          ),
    latestSourceHash: current.hash,
  };
}

export function SceneTextEditor({
  role,
  start,
  source,
  translation,
  translationOutdated = false,
  onCancel,
  onSaved,
}: {
  role: ReaderMode;
  start: number;
  source: Source;
  translation?: Job;
  translationOutdated?: boolean;
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const { onOpenChatBulkReplace } = useSourceReaderEnv();
  const textareaId = useId();
  const key = storageKeys.textDraft(source.id, role);
  const candidate = visibleTranslationJob(source, translation ? [translation] : []);
  const displayed = candidate?.result?.sourceRevision === source.id ? candidate : undefined;
  const original = useMemo(() => storyUiEditableText(source.text), [source.text]);
  const translated = useMemo(
    () => storyUiEditableText(displayed?.result?.text ?? ''),
    [displayed?.result?.text]
  );
  const savedText = role === 'original' ? original : translated;
  const reference = role === 'original' ? translated : original;
  const referenceTitle = role === 'original' ? '번역' : '원문';
  const translationTextHash = displayed?.translationLayout?.textHash;
  const revision =
    role === 'original'
      ? (source.editRevision ?? 0)
      : Math.max(source.translationRevision ?? 0, translationEditRevision(source, displayed));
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
  const [showReplacement, setShowReplacement] = useState(false);
  const [panel, setPanel] = useState<'reference' | 'versions' | null>(null);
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
  const input = useRef<HTMLTextAreaElement>(null);
  const referenceField = useRef<HTMLTextAreaElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  useShortcut('editor.save', () => saveButton.current?.click(), { scope: form });
  const [initialOffset] = useState(() => (draft.text === savedText ? start : 0));
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(initialOffset, initialOffset);
    revealOffset(field, initialOffset);
  }, [initialOffset]);
  const appliedSelection = useRef<{ start: number; end: number } | null>(null);
  const pendingPosition = useRef<ReturnType<typeof editorPosition> | null>(null);
  const togglePanel = (next: typeof panel) => {
    if (input.current) pendingPosition.current = editorPosition(input.current);
    setPanel(panel === next ? null : next);
  };
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    const position = pendingPosition.current;
    pendingPosition.current = null;
    if (position) {
      const { caret, top, progress } = position;
      field.scrollTop =
        top >= 0 && top < 1
          ? caretTop(field, caret) - top * field.clientHeight
          : progress * (field.scrollHeight - field.clientHeight);
      const side = referenceField.current;
      if (side) {
        const originalBlocks = source.blocks;
        const translatedBlocks = displayed?.translationLayout?.blocks;
        const aligned =
          originalBlocks?.length &&
          originalBlocks.length === translatedBlocks?.length &&
          draft.text === savedText &&
          original === source.text &&
          translated === displayed?.result?.text;
        const active = role === 'original' ? originalBlocks : translatedBlocks;
        const opposite = role === 'original' ? translatedBlocks : originalBlocks;
        const index =
          aligned && top >= 0 && top < 1
            ? active?.findLastIndex((block) => block.start <= caret)
            : undefined;
        const target = index !== undefined ? opposite?.[index] : undefined;
        side.scrollTop = target
          ? caretTop(side, target.start) - top * side.clientHeight
          : progress * (side.scrollHeight - side.clientHeight);
      }
    }
    const range = appliedSelection.current;
    appliedSelection.current = null;
    if (!range) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(range.start, range.end);
    revealOffset(field, range.start);
  });
  const title = role === 'original' ? '원문' : '번역';
  const conflict = draft.expectedSourceHash !== source.hash || draft.expectedRevision !== revision;
  const dirty = draft.text !== savedText || conflict;
  const revisionTool = useSelectionRevision({
    chatId: source.chatId,
    sourceId: source.id,
    identity:
      saving || conflict
        ? null
        : `${draftVersion.current}:${selection.version}:${draft.expectedRevision}:${source.hash}`,
  });
  const openRevision = () => {
    const range = {
      draft: draft.text,
      start: selection.start,
      end: selection.end,
      expectedSourceHash: draft.expectedSourceHash,
      expectedRevision: draft.expectedRevision,
    };
    if (role === 'original') revisionTool.open({ ...range, target: 'source' });
    else if (translationTextHash)
      revisionTool.open({ ...range, target: 'translation', expectedTextHash: translationTextHash });
    togglePanel(null);
  };
  const closeRevision = () => {
    togglePanel(null);
    revisionTool.close();
    input.current?.focus({ preventScroll: true });
  };
  const hasAside =
    !!revisionTool.captured || panel === 'versions' || (panel === 'reference' && !!reference);
  useDirtyGuard(`scene-editor:${source.id}:${role}`, dirty);
  const pendingPersist = useRef<{ payload: Draft; timer: ReturnType<typeof setTimeout> } | null>(
    null
  );
  const flushPersist = useCallback(() => {
    const queued = pendingPersist.current;
    if (!queued) return;
    clearTimeout(queued.timer);
    pendingPersist.current = null;
    writePersistentDraft(key, JSON.stringify(queued.payload));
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
      writePersistentDraft(key, JSON.stringify(payload));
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
  const openFindReplace = (withReplacement = false) => {
    const picked = selectedSnippet();
    if (picked) setFindText(picked);
    setReplaceStatus(null);
    setActiveMatchIndex(-1);
    setShowReplacement(withReplacement);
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
  const matchCount = formatNumber(matchRanges.length);
  const findStatus =
    replaceStatus ??
    (findText
      ? currentMatchIndex >= 0
        ? `${formatNumber(currentMatchIndex + 1)} / ${matchCount}`
        : `${matchCount}곳 일치`
      : '');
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
    revealOffset(field, range.start);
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
    setReplaceStatus(`${formatNumber(count)}곳 변경`);
  };
  const canUndoReplace = !!lastReplaceUndo && draft.text === lastReplaceUndo.replacedText;
  const undoLastReplace = () => {
    if (!canUndoReplace || !lastReplaceUndo) return;
    persist({ ...draft, text: lastReplaceUndo.previousText });
    setLastReplaceUndo(null);
    setReplaceStatus('되돌렸어요');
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
        if (isSceneFindReplaceShortcut(event)) {
          event.preventDefault();
          event.stopPropagation();
          openFindReplace(true);
          return;
        }
        if (event.key !== 'Escape' || isImeCompositionEvent(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (replaceOpen) {
          setReplaceOpen(false);
          input.current?.focus({ preventScroll: true });
          return;
        }
        if (revisionTool.captured) return closeRevision();
        if (panel) {
          togglePanel(null);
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
        <div className="scene-editor-title">
          <label htmlFor={textareaId}>{`${title} 수정`}</label>
          <span className="muted" role="status">
            {saving ? '저장 중…' : conflict ? '저장 충돌' : dirty ? '미저장' : ''}
          </span>
        </div>
        <div className="scene-editor-tools">
          <IconButton
            icon={SearchIcon}
            size={18}
            label={'찾아 바꾸기'}
            text={'찾아 바꾸기'}
            className="ghost"
            aria-expanded={replaceOpen}
            disabled={saving}
            onClick={toggleFindReplace}
          />
          {reference && (
            <IconButton
              icon={TranslateIcon}
              size={18}
              label={`${referenceTitle} 대조`}
              text={`${referenceTitle} 대조`}
              className="ghost"
              aria-pressed={panel === 'reference'}
              disabled={!!revisionTool.captured}
              onClick={() => togglePanel('reference')}
            />
          )}
          <IconButton
            icon={HistoryIcon}
            size={18}
            label={'저장본 비교'}
            text={'저장본 비교'}
            className="ghost"
            aria-pressed={panel === 'versions'}
            disabled={!!revisionTool.captured}
            onClick={() => togglePanel('versions')}
          />
          {(role === 'original' || !!translationTextHash) && (
            <IconButton
              icon={EditIcon}
              size={18}
              label={'선택 구절 퇴고'}
              text={'선택 구절 퇴고'}
              className="ghost"
              aria-pressed={!!revisionTool.captured}
              disabled={
                saving ||
                conflict ||
                (!revisionTool.captured &&
                  !validRevisionRange(draft.text, selection.start, selection.end))
              }
              onClick={revisionTool.captured ? closeRevision : openRevision}
            />
          )}
        </div>
        <div className="source-edit-actions">
          <IconButton
            icon={CloseIcon}
            label={'편집 취소'}
            className="ghost"
            disabled={saving}
            onClick={requestCancel}
          />
          <IconButton
            ref={saveButton}
            icon={SaveIcon}
            size={18}
            className="primary"
            label={saving ? '저장 중…' : `${title} 저장`}
            text={'저장'}
            type="submit"
            disabled={saving || !draft.text.trim()}
          />
        </div>
      </div>
      <DraftStorageNotice draftKey={key} />
      {role === 'translation' && translationOutdated && displayed && (
        <div
          className="scene-editor-outdated-notice"
          role="status"
          data-testid="scene-editor-outdated-notice"
        >
          <span>
            {
              '원문이 수정되어 이전 번역과 일부 다를 수 있어요. 저장하면 현재 원문 기준 번역으로 반영돼요.'
            }
          </span>
        </div>
      )}
      {replaceOpen && (
        <section
          className="scene-find-replace"
          aria-label={'현재 장면 찾아 바꾸기'}
          data-testid="scene-find-replace"
          data-replacing={showReplacement || undefined}
        >
          <div className="scene-find-replace-inputs">
            <div className="scene-find-input-group">
              <input
                ref={findInput}
                type="text"
                aria-label={'찾을 표현'}
                placeholder={'찾을 표현'}
                value={findText}
                disabled={saving}
                onChange={(event) => {
                  setFindText(event.target.value);
                  setActiveMatchIndex(-1);
                  setReplaceStatus(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !isImeCompositionEvent(event)) {
                    event.preventDefault();
                    stepMatch(event.shiftKey ? -1 : 1, false);
                  }
                }}
              />
              <span className="muted scene-find-count" role="status">
                {findStatus}
              </span>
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
              <button
                type="button"
                className="secondary scene-replace-toggle"
                aria-expanded={showReplacement}
                onClick={() => {
                  if (input.current) pendingPosition.current = editorPosition(input.current);
                  setShowReplacement(!showReplacement);
                }}
              >
                {showReplacement ? '접기' : '바꾸기'}
              </button>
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
                if (event.key === 'Enter' && !isImeCompositionEvent(event)) {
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
                  setReplaceStatus(null);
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
                  setReplaceStatus(null);
                  setActiveMatchIndex(-1);
                }}
              />
              <span>{'대소문자 구분'}</span>
            </label>
          </div>
          <div className="scene-find-replace-footer">
            <span className="muted scene-find-replace-status" role="status">
              {findStatus}
            </span>
            <div className="scene-find-replace-actions">
              <button
                type="button"
                className="secondary"
                disabled={saving || !findText || matchRanges.length === 0}
                onClick={applyFindReplace}
              >
                {'이 장면 모두 바꾸기'}
              </button>
              {canUndoReplace && (
                <button
                  type="button"
                  className="secondary"
                  disabled={saving}
                  onClick={undoLastReplace}
                  aria-label={'바꾸기 되돌리기'}
                >
                  <UndoIcon size={16} aria-hidden="true" />
                  <span>{'되돌리기'}</span>
                </button>
              )}
              {onOpenChatBulkReplace && (
                <button
                  type="button"
                  className="ghost"
                  aria-label={'채팅 전체 일괄 찾아 바꾸기'}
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
                  {'채팅 전체'}
                  <span>{' 일괄 찾아 바꾸기'}</span>
                </button>
              )}
            </div>
          </div>
        </section>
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
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="scene-editor-body" data-comparing={hasAside || undefined}>
        <textarea
          id={textareaId}
          className="scene-editor-page"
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
        {panel === 'reference' && reference && (
          <section className="scene-editor-reference" aria-label={`${referenceTitle} 대조`}>
            <h3>
              <span>{referenceTitle}</span>
              <span className="scene-editor-reference-note">
                {role === 'original' && translationOutdated ? '이전 번역, 읽기 전용' : '읽기 전용'}
              </span>
            </h3>
            <textarea
              readOnly
              ref={referenceField}
              aria-label={`${referenceTitle} 대조 내용`}
              value={reference}
            />
          </section>
        )}
        <SourceVersions
          open={panel === 'versions'}
          sourceId={source.id}
          role={role}
          revision={draft.expectedRevision}
          draft={draft.text}
          disabled={saving || conflict}
          onApply={(text) => persist({ ...draft, text })}
        />
        <SelectionRevision
          revision={revisionTool}
          onClose={closeRevision}
          onApply={(text, start, end) => {
            appliedSelection.current = { start, end };
            persist({ ...draft, text });
          }}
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
          const detail = await readReaderPage({ chatId: source.chatId, source: source.id });
          const current = detail.sources.find((item) => item.id === source.id);
          if (!current) throw new UiError('현재 장면을 찾지 못했어요.');
          const { latestSavedText, latestRevision, latestSourceHash } = resolveSceneConflictSaved(
            current,
            detail.jobs,
            role
          );
          const snapshotDraft = draft;
          return sceneConflictReview(
            latestSavedText,
            {
              draftText: snapshotDraft.text,
              canOverwrite: Boolean(snapshotDraft.text.trim()),
              onKeep: () => setConflictOpen(false),
              onAcceptSaved: async () => {
                await saveAction.run(async () => {
                  clear();
                  setConflictOpen(false);
                  await onSaved();
                });
              },
              onOverwrite: async () => {
                await saveDraft({
                  ...snapshotDraft,
                  expectedRevision: latestRevision,
                  expectedSourceHash: latestSourceHash,
                });
              },
            },
            '저장된 번역 없음'
          );
        }}
      />
    </form>
  );
}
