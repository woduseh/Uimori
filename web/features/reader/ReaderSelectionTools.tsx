import { BookPlus, BookmarkPlus, Pencil, RotateCcw, Sparkles } from 'lucide-react';
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { matchingOriginalExcerpt } from '../../../core/bulk-replace.js';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import { diffText, TEXT_DIFF_LIMITS } from '../../../core/text-diff.js';
import { ApiError } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { useAction } from '../../lib/useAction.js';
import {
  clampToVisualViewport,
  getVisualViewportBounds,
  subscribeVisualViewport,
} from '../../lib/visual-viewport.js';
import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  placeBeside,
  placeDocked,
  resolveSelectionRange,
  type SceneSelection,
  sceneSelection,
  visibleArea,
} from './reader-selection.js';
import './reader-selection.css';
import { ProseHunk } from '../../ui/TextDiffView.js';
import { themeBodyScroll } from '../settings/theme-body-scroll.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { useTextareaSubmit } from '../../ui/useTextareaSubmit.js';
import {
  CheckIcon,
  CopyIcon,
  EditIcon,
  HelperIcon,
  LedgerIcon,
  RefreshIcon,
  StopIcon,
} from '../../ui/ui-icons.js';
import { SelectionNarrativePopover } from './SelectionNarrativePopover.js';
import { useFocusFallback } from '../../ui/useFocusFallback.js';
import {
  type SelectionRevisionRequest,
  type SelectionRevisionTarget,
  useSelectionRevision,
} from './useSelectionRevision.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';

export type ReaderRevisionTarget = {
  representation: 'original' | 'translation';
  text: string;
  originalText?: string;
  request: SelectionRevisionRequest;
  parts: { source: string; translation: string };
};

type PartialEditMode = 'direct' | 'ai';

const TOUCH_SETTLE_MS = 250;
const BAR_PRESS_RELEASE_MS = 500;
const pointer = { down: false, type: '' };
let pointerTracked = false;
function trackPointer() {
  if (pointerTracked) return;
  pointerTracked = true;
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (event.target instanceof Element && event.target.closest('.reader-selection-bar')) return;
      pointer.down = true;
      pointer.type = event.pointerType;
    },
    true
  );
  const release = () => {
    pointer.down = false;
  };
  document.addEventListener('pointerup', release, true);
  document.addEventListener('pointercancel', release, true);
  document.addEventListener(
    'keydown',
    () => {
      pointer.type = 'keyboard';
    },
    true
  );
}

const sameSelection = (a: SceneSelection | null, b: SceneSelection | null) =>
  a === b ||
  (!!a &&
    !!b &&
    a.text === b.text &&
    a.range.startContainer === b.range.startContainer &&
    a.range.startOffset === b.range.startOffset &&
    a.range.endContainer === b.range.endContainer &&
    a.range.endOffset === b.range.endOffset);

const composing = (event: KeyboardEvent | ReactKeyboardEvent) =>
  ('nativeEvent' in event ? event.nativeEvent.isComposing : event.isComposing) ||
  event.keyCode === 229;

function restoreSelection(range: Range) {
  if (!range.startContainer.isConnected || !range.endContainer.isConnected) return false;
  const selection = window.getSelection();
  if (!selection) return false;
  try {
    selection.setBaseAndExtent(
      range.startContainer,
      range.startOffset,
      range.endContainer,
      range.endOffset
    );
    return true;
  } catch {
    return false;
  }
}

function focusScene(body: HTMLElement | null) {
  ((body && themeBodyScroll(body)) ?? body)?.focus({ preventScroll: true });
}

type Opened = {
  range: Range;
  parts: ReaderRevisionTarget['parts'];
  translation: boolean;
  originalExcerpt: string | null;
  initialMode: PartialEditMode;
};

export function ReaderSelectionTools({
  body,
  chatId,
  botId,
  sourceId,
  enabled,
  revision: target,
  onAskHelper,
  onRegisterLore,
  onBookmark,
  onApply,
}: {
  body: RefObject<HTMLElement | null>;
  chatId: string;
  botId?: string;
  sourceId: string;
  enabled: boolean;
  revision: ReaderRevisionTarget | null;
  onAskHelper?: (text: string) => void;
  onRegisterLore?: (text: string) => void;
  onBookmark: () => void;
  onApply: (request: SelectionRevisionTarget, text: string) => Promise<void>;
}) {
  const [selected, setSelected] = useState<SceneSelection | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [narrativeOpen, setNarrativeOpen] = useState<{ range: Range; quote: string } | null>(null);
  const [narrativeNotice, setNarrativeNotice] = useState<{ key: number; message: string } | null>(
    null
  );
  const [copied, setCopied] = useState(0);
  const [copyFailed, setCopyFailed] = useState(false);
  const identity = target
    ? `${target.representation}:${target.parts.source}:${target.parts.translation}`
    : null;
  const revision = useSelectionRevision({ chatId, sourceId, identity });
  const focusBar = useRef(false);
  const current = useRef<SceneSelection | null>(null);
  const [touch, setTouch] = useState(false);
  const barPress = useRef(false);
  useEffect(() => {
    if (!enabled) {
      current.current = null;
      setSelected(null);
      return;
    }
    trackPointer();
    let frame = 0;
    let settle = 0;
    const read = () => {
      if (barPress.current) return;
      const node = body.current;
      const next = node && !pointer.down ? sceneSelection(node) : null;
      if (sameSelection(current.current, next)) return;
      current.current = next;
      setTouch(pointer.type === 'touch');
      setSelected(next);
      setDismissed(false);
      setCopyFailed(false);
    };
    const evaluate = () => {
      cancelAnimationFrame(frame);
      clearTimeout(settle);
      if (pointer.type === 'touch') settle = window.setTimeout(read, TOUCH_SETTLE_MS);
      else frame = requestAnimationFrame(read);
    };
    evaluate();
    document.addEventListener('selectionchange', evaluate);
    document.addEventListener('pointerup', evaluate);
    document.addEventListener('pointercancel', evaluate);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(settle);
      document.removeEventListener('selectionchange', evaluate);
      document.removeEventListener('pointerup', evaluate);
      document.removeEventListener('pointercancel', evaluate);
    };
  }, [enabled, body]);
  const targetText = target?.text ?? null;
  const match = useMemo(
    () =>
      selected && !selected.inStoryUi && targetText !== null
        ? resolveSelectionRange(targetText, selected.text, selected.context)
        : null,
    [selected, targetText]
  );
  const barVisible = !!selected && !dismissed && !opened && !narrativeOpen && enabled;
  useEffect(() => {
    if (!barVisible || !selected || !body.current) return;
    const node = body.current;
    let frame = 0;
    const check = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const next = sceneSelection(node);
        if (sameSelection(current.current, next)) return;
        current.current = next;
        setSelected(next);
        setCopyFailed(false);
      });
    };
    const observer = new MutationObserver(check);
    observer.observe(node, { childList: true, subtree: true, characterData: true });
    const root = selected.range.startContainer.getRootNode();
    if (root instanceof ShadowRoot)
      observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [barVisible, selected, body]);
  const bar = useRef<HTMLDivElement>(null);
  const [barPosition, setBarPosition] = useState<{ top: number; left: number } | null>(null);
  const popover = useRef<HTMLDivElement>(null);
  const [popoverPosition, setPopoverPosition] = useState<{ top: number; left: number } | null>(
    null
  );
  useLayoutEffect(() => {
    if (!barVisible && !opened && !narrativeOpen) return;
    let frame = 0;
    const place = () => {
      const node = body.current;
      if (!node) return;
      const area = visibleArea(node);
      const viewport = getVisualViewportBounds(node.ownerDocument?.defaultView);
      const activeRange = opened?.range ?? narrativeOpen?.range;
      if (activeRange && popover.current) {
        const size = popover.current.getBoundingClientRect();
        const next = placeBeside(activeRange, area, size, 'below');
        setPopoverPosition((previous) => {
          const fallback = previous ?? {
            top: Math.max(viewport.top + 8, viewport.bottom - size.height - 16),
            left: Math.max(viewport.left + 8, viewport.left + (viewport.width - size.width) / 2),
          };
          const value = next ?? fallback;
          const clamped = clampToVisualViewport(value, size, viewport, 8);
          return previous?.top === clamped.top && previous.left === clamped.left
            ? previous
            : clamped;
        });
      } else if (selected && bar.current) {
        const size = bar.current.getBoundingClientRect();
        const next = touch
          ? placeDocked(selected.range, area, size)
          : placeBeside(selected.range, area, size, 'above');
        const clamped = next ? clampToVisualViewport(next, size, viewport, 8) : null;
        setBarPosition((previous) =>
          previous?.top === clamped?.top && previous?.left === clamped?.left ? previous : clamped
        );
      }
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    place();
    document.addEventListener('scroll', schedule, true);
    const unsubscribeViewport = subscribeVisualViewport(
      schedule,
      body.current?.ownerDocument?.defaultView
    );
    const observer = new ResizeObserver(schedule);
    if (popover.current) observer.observe(popover.current);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('scroll', schedule, true);
      unsubscribeViewport();
      observer.disconnect();
    };
  }, [barVisible, opened, narrativeOpen, selected, body, touch]);
  useLayoutEffect(() => {
    if (!barVisible || !barPosition || !focusBar.current) return;
    focusBar.current = false;
    bar.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
  }, [barVisible, barPosition]);
  function closePopover(returnToBar: boolean) {
    const range = opened?.range ?? narrativeOpen?.range;
    revision.close();
    setOpened(null);
    setNarrativeOpen(null);
    setPopoverPosition(null);
    if (returnToBar && range && restoreSelection(range)) focusBar.current = true;
  }
  const handleClosePopover = useEffectEvent(closePopover);
  const applying = useRef(false);
  useEffect(() => {
    if (!barVisible && !opened && !narrativeOpen) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || composing(event)) return;
      const active = document.activeElement;
      if (event.key === 'Escape') {
        if (active instanceof Element && active.closest('dialog[open]')) return;
        event.preventDefault();
        event.stopPropagation();
        if (opened || narrativeOpen) {
          if (!applying.current) handleClosePopover(true);
          return;
        }
        const inBar = !!active && !!bar.current?.contains(active);
        setDismissed(true);
        if (inBar) focusScene(body.current);
        return;
      }
      if (
        event.key === 'Tab' &&
        !event.shiftKey &&
        !opened &&
        !narrativeOpen &&
        barPosition &&
        !bar.current?.contains(active) &&
        (!active ||
          active === document.body ||
          (body.current?.contains(active) &&
            !active.matches('input, textarea, select, [contenteditable]')))
      ) {
        event.preventDefault();
        bar.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', keydown, true);
    return () => document.removeEventListener('keydown', keydown, true);
  }, [barVisible, opened, narrativeOpen, barPosition, body]);
  useEffect(() => {
    if (!enabled && (opened || narrativeOpen)) handleClosePopover(false);
  }, [enabled, opened, narrativeOpen]);
  function liveSelection() {
    const next = body.current ? sceneSelection(body.current) : null;
    if (sameSelection(selected, next)) return next;
    if (!next && selected && barPress.current && restoreSelection(selected.range)) return selected;
    current.current = next;
    setSelected(next);
    return null;
  }
  function openEditorPopover(initialMode: PartialEditMode) {
    if (!selected || !target || !match || !liveSelection()) return;
    revision.open({
      ...target.request,
      draft: target.text,
      start: match.start,
      end: match.end,
    });
    const originalExcerpt =
      target.representation === 'translation' && target.originalText
        ? matchingOriginalExcerpt(target.text, match.start, match.end, target.originalText)
        : null;
    setOpened({
      range: selected.range.cloneRange(),
      parts: target.parts,
      translation: target.representation === 'translation',
      originalExcerpt,
      initialMode,
    });
  }
  const toolbarKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const step = event.key === 'ArrowRight' ? 1 : -1;
    buttons[(index + step + buttons.length) % buttons.length].focus();
  };
  return (
    <>
      {copied > 0 && <TransientNotice key={copied} content={'복사했어요.'} />}
      {narrativeNotice && (
        <TransientNotice
          key={`narrative:${narrativeNotice.key}`}
          content={narrativeNotice.message}
        />
      )}
      {barVisible &&
        selected &&
        createPortal(
          <div
            ref={bar}
            role="toolbar"
            aria-label={'선택한 글'}
            className="reader-selection-bar"
            data-placed={barPosition ? 'true' : 'false'}
            inert={!barPosition}
            style={barPosition ?? undefined}
            onPointerDownCapture={() => {
              barPress.current = true;
            }}
            onPointerDown={(event) => {
              event.preventDefault();
              barPress.current = true;
            }}
            onPointerUp={() => {
              window.setTimeout(() => {
                barPress.current = false;
              }, BAR_PRESS_RELEASE_MS);
            }}
            onPointerCancel={() => {
              barPress.current = false;
            }}
            onClick={() => {
              barPress.current = false;
            }}
            onMouseDown={(event) => event.preventDefault()}
            onKeyDown={toolbarKeys}
          >
            {match && (
              <>
                <button
                  type="button"
                  data-testid="selection-direct-edit"
                  onClick={() => openEditorPopover('direct')}
                >
                  <Pencil size={16} aria-hidden="true" />
                  {'직접 고치기'}
                </button>
                <button type="button" onClick={() => openEditorPopover('ai')}>
                  <Sparkles size={16} aria-hidden="true" />
                  {'다듬기'}
                </button>
              </>
            )}
            {onAskHelper && (
              <button
                type="button"
                onClick={() => {
                  const live = liveSelection();
                  if (!live) return;
                  onAskHelper(live.text.trim());
                  setDismissed(true);
                }}
              >
                <HelperIcon size={16} aria-hidden="true" />
                {'도우미에게 물어보기'}
              </button>
            )}
            {onRegisterLore && (
              <button
                type="button"
                data-testid="selection-register-lore"
                onClick={() => {
                  const live = liveSelection();
                  if (!live) return;
                  onRegisterLore(live.text.trim());
                  setDismissed(true);
                }}
              >
                <BookPlus size={16} aria-hidden="true" />
                {'로어로 등록'}
              </button>
            )}
            <button
              type="button"
              data-testid="selection-narrative-record"
              onClick={() => {
                const live = liveSelection() ?? selected;
                if (!live || !live.text.trim()) return;
                setNarrativeOpen({
                  range: live.range.cloneRange(),
                  quote: live.text.trim(),
                });
              }}
            >
              <LedgerIcon size={16} aria-hidden="true" />
              {'서사 기록'}
            </button>
            <button
              type="button"
              onClick={() => {
                if (!liveSelection()) return;
                onBookmark();
                setDismissed(true);
              }}
            >
              <BookmarkPlus size={16} aria-hidden="true" />
              {'책갈피'}
            </button>
            <button
              type="button"
              onClick={() => {
                const live = liveSelection();
                if (!live) return;
                void (async () => {
                  try {
                    if (!navigator.clipboard) throw new Error('Clipboard unavailable');
                    await navigator.clipboard.writeText(live.text);
                    setCopyFailed(false);
                    setCopied((n) => n + 1);
                    setDismissed(true);
                  } catch {
                    setCopyFailed(true);
                  }
                })();
              }}
            >
              <CopyIcon size={16} aria-hidden="true" />
              {'복사'}
            </button>
            {copyFailed && (
              <span className="reader-selection-copy-error" role="alert">
                {'선택한 글을 복사하지 못했어요. 브라우저의 클립보드 권한을 확인해 주세요.'}
              </span>
            )}
          </div>,
          document.body
        )}
      {opened &&
        revision.captured &&
        createPortal(
          <RevisionPopover
            ref={popover}
            position={popoverPosition}
            revision={revision}
            opened={opened}
            current={target}
            onClose={() => closePopover(true)}
            onApply={async (text) => {
              applying.current = true;
              try {
                await onApply(revision.captured!, text);
              } finally {
                applying.current = false;
              }
              closePopover(false);
              focusScene(body.current);
            }}
          />,
          document.body
        )}
      {narrativeOpen &&
        createPortal(
          <SelectionNarrativePopover
            ref={popover}
            position={popoverPosition}
            chatId={chatId}
            botId={botId}
            sourceId={sourceId}
            quote={narrativeOpen.quote}
            onClose={() => closePopover(true)}
            onSaved={(message) => {
              setNarrativeNotice((prev) => ({ key: (prev?.key ?? 0) + 1, message }));
              setDismissed(true);
              closePopover(false);
              focusScene(body.current);
            }}
          />,
          document.body
        )}
    </>
  );
}

function RevisionPopover({
  ref,
  position,
  revision,
  opened,
  current,
  onClose,
  onApply,
}: {
  ref: RefObject<HTMLDivElement | null>;
  position: { top: number; left: number } | null;
  revision: ReturnType<typeof useSelectionRevision>;
  opened: Opened;
  current: ReaderRevisionTarget | null;
  onClose: () => void;
  onApply: (text: string) => Promise<void>;
}) {
  const captured = revision.captured!;
  const { proposal, busy, stale } = revision;
  const selectedText = captured.draft.slice(captured.start, captured.end);
  const [editMode, setEditMode] = useState<PartialEditMode>(opened.initialMode);
  const [directText, setDirectText] = useState(selectedText);
  const [instruction, setInstruction] = useState('');
  const saveAction = useAction({ fallbackError: '저장하지 못했어요.' });
  const { busy: saving, error: saveError } = saveAction;
  const [conflicted, setConflicted] = useState(false);
  const directField = useRef<HTMLTextAreaElement>(null);
  const aiField = useRef<HTMLTextAreaElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const applyButton = useRef<HTMLButtonElement>(null);
  const diffRegion = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const placed = !!position;

  useLayoutEffect(() => {
    if (!placed) return;
    if (editMode === 'direct') {
      const node = directField.current;
      if (node) {
        node.focus({ preventScroll: true });
        node.setSelectionRange(node.value.length, node.value.length);
      }
    } else {
      aiField.current?.focus({ preventScroll: true });
    }
  }, [placed, editMode]);

  const rememberFocus = useFocusFallback(
    () =>
      editMode === 'direct'
        ? [directField.current, applyButton.current, closeButton.current]
        : busy
          ? [cancelButton.current]
          : [applyButton.current, diffRegion.current, aiField.current, closeButton.current],
    `${editMode}:${busy}:${proposal !== null}:${saving}:${conflicted}`
  );

  const directChanged = directText !== selectedText;
  const directNextFullText =
    captured.draft.slice(0, captured.start) + directText + captured.draft.slice(captured.end);
  const canSaveDirect =
    directChanged && directNextFullText.trim().length > 0 && !stale && !conflicted && !saving;

  const directDiff = useMemo(
    () =>
      !directChanged
        ? null
        : diffText(selectedText, directText, 'prose', {
            ...TEXT_DIFF_LIMITS,
            context: selectedText.length + directText.length,
          }),
    [selectedText, directText, directChanged]
  );

  const aiDiff = useMemo(
    () =>
      proposal === null
        ? null
        : diffText(selectedText, proposal, 'prose', {
            ...TEXT_DIFF_LIMITS,
            context: selectedText.length + proposal.length,
          }),
    [selectedText, proposal]
  );

  const staleNotice = stale
    ? !current || current.parts.source !== opened.parts.source
      ? '그사이 원문이 바뀌어서 변경을 저장할 수 없어요.'
      : '그사이 번역이 바뀌어서 변경을 저장할 수 없어요.'
    : conflicted
      ? '그사이 저장본이 바뀌어서 저장하지 않았어요.'
      : '';

  async function saveReplacement(nextFullText: string) {
    if (!revision.isCurrent()) return;
    await saveAction.run(async () => {
      setConflicted(false);
      try {
        await onApply(nextFullText);
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 409) setConflicted(true);
        else saveAction.fail(toUiMessage(cause, '저장하지 못했어요.'));
      }
    });
  }

  async function applyAi() {
    if (proposal === null) return;
    await saveReplacement(
      captured.draft.slice(0, captured.start) + proposal + captured.draft.slice(captured.end)
    );
  }

  async function applyDirect(overrideText?: string) {
    const text = overrideText ?? directText;
    if (overrideText !== undefined && overrideText !== directText) {
      setDirectText(overrideText);
      setConflicted(false);
      saveAction.reset();
    }
    if (text === selectedText || stale || conflicted || saving) return;
    const nextFullText =
      captured.draft.slice(0, captured.start) + text + captured.draft.slice(captured.end);
    if (!nextFullText.trim().length) return;
    await saveReplacement(nextFullText);
  }

  const directSubmit = useTextareaSubmit({
    ref: directField,
    disabled: saving || stale,
    onSubmit: (value) => {
      void applyDirect(value);
    },
  });

  const directRows = Math.min(8, Math.max(3, selectedText.split('\n').length + 1));

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={editMode === 'direct' ? '선택한 글 직접 고치기' : '선택한 글 다듬기'}
      className="reader-revision-popover"
      data-keyboard-overlay
      data-placed={position ? 'true' : 'false'}
      style={position ?? undefined}
      onFocus={rememberFocus}
    >
      <div className="reader-revision-header">
        <SegmentedControl
          label={'부분 편집 방식'}
          size="compact"
          value={editMode}
          options={[
            { value: 'direct', label: '직접 고치기', icon: Pencil, disabled: busy || saving },
            { value: 'ai', label: 'AI 다듬기', icon: Sparkles, disabled: saving },
          ]}
          onChange={(next) => {
            setEditMode(next);
            saveAction.reset();
          }}
        />
        {editMode === 'direct' && (
          <span className="reader-revision-shortcut">{'Ctrl+Enter 저장'}</span>
        )}
      </div>

      {editMode === 'direct' ? (
        <>
          {opened.translation && opened.originalExcerpt && (
            <details className="reader-revision-source" open>
              <summary>{'원문 대조'}</summary>
              <p>{opened.originalExcerpt}</p>
            </details>
          )}
          <label>
            {'선택한 구절 직접 수정'}
            <textarea
              ref={directField}
              aria-label={'선택한 구절 직접 수정'}
              rows={directRows}
              maxLength={2000000}
              value={directText}
              disabled={saving || stale}
              onChange={(event) => {
                setDirectText(event.target.value);
                setConflicted(false);
                saveAction.reset();
              }}
              {...directSubmit}
            />
          </label>
          {directChanged && directDiff && 'hunks' in directDiff && directDiff.hunks.length > 0 && (
            <div
              ref={diffRegion}
              className="reader-revision-diff"
              role="region"
              aria-label={'변경 미리보기'}
              tabIndex={0}
              data-testid="reader-direct-edit-diff"
            >
              {directDiff.hunks.map((hunk) => (
                <ProseHunk key={`${hunk.beforeOffset}:${hunk.afterOffset}`} hunk={hunk} />
              ))}
            </div>
          )}
          {opened.translation && (
            <p className="reader-revision-note">
              {
                '저장하면 번역을 바로 반영해요. 진행 중인 재번역은 취소되고, 번역에 맞춘 삽화 배치는 다시 해야 해요.'
              }
            </p>
          )}
          {staleNotice && <NoticeBanner>{staleNotice}</NoticeBanner>}
          {saveError && <NoticeBanner tone="error">{saveError}</NoticeBanner>}
          <div className="reader-revision-actions">
            <button
              ref={closeButton}
              type="button"
              className="secondary"
              disabled={saving}
              onClick={onClose}
            >
              {'닫기'}
            </button>
            {directChanged && (
              <button
                type="button"
                className="secondary"
                disabled={saving}
                onClick={() => {
                  setDirectText(selectedText);
                  setConflicted(false);
                  saveAction.reset();
                  directField.current?.focus({ preventScroll: true });
                }}
              >
                <RotateCcw size={16} aria-hidden="true" />
                {'원래대로'}
              </button>
            )}
            <button
              ref={applyButton}
              type="button"
              className="primary"
              disabled={!canSaveDirect}
              aria-busy={saving}
              onClick={() => void applyDirect()}
            >
              <CheckIcon size={16} aria-hidden="true" />
              {saving ? '저장 중…' : '저장'}
            </button>
          </div>
        </>
      ) : (
        <>
          <label>
            {'다듬을 방향'}
            <textarea
              ref={aiField}
              rows={2}
              maxLength={REQUEST_TEXT_MAX_CHARS}
              value={instruction}
              disabled={busy || saving}
              placeholder={'뜻은 유지하고, 감정을 직접 설명하는 문장만 줄여줘.'}
              onChange={(event) => {
                setInstruction(event.target.value);
                revision.clearProposal();
                setConflicted(false);
              }}
            />
          </label>
          <label className="check">
            <SelectionCheckbox
              checked={revision.context === 'nearby'}
              disabled={busy || saving}
              onChange={(event) =>
                revision.chooseContext(event.target.checked ? 'nearby' : 'scene')
              }
            />
            {'앞뒤 문단만 문맥으로 보내기'}
          </label>
          {proposal !== null && aiDiff && (
            <div
              ref={diffRegion}
              className="reader-revision-diff"
              role="region"
              aria-label={'선택한 글과 제안 비교'}
              tabIndex={0}
              data-testid="reader-revision-proposal"
            >
              {'hunks' in aiDiff && aiDiff.hunks.length ? (
                aiDiff.hunks.map((hunk) => (
                  <ProseHunk key={`${hunk.beforeOffset}:${hunk.afterOffset}`} hunk={hunk} />
                ))
              ) : (
                <p className="helper-diff-prose">{proposal}</p>
              )}
            </div>
          )}
          {proposal !== null && opened.translation && (
            <p className="reader-revision-note">
              {
                '적용하면 번역을 바로 저장해요. 진행 중인 재번역은 취소되고, 번역에 맞춘 삽화 배치는 다시 해야 해요.'
              }
            </p>
          )}
          {staleNotice && <NoticeBanner>{staleNotice}</NoticeBanner>}
          {(revision.error || saveError) && (
            <NoticeBanner tone="error">{revision.error ?? saveError}</NoticeBanner>
          )}
          {busy && <LoadingState presentation="inline" label={'선택한 구절을 다듬고 있어요…'} />}
          <div className="reader-revision-actions">
            <button
              ref={closeButton}
              type="button"
              className="secondary"
              disabled={saving}
              onClick={onClose}
            >
              {'닫기'}
            </button>
            {busy ? (
              <button
                ref={cancelButton}
                type="button"
                className="secondary"
                onClick={revision.cancel}
              >
                <StopIcon size={16} aria-hidden="true" />
                {'퇴고 요청 취소'}
              </button>
            ) : proposal !== null ? (
              <>
                <IconButton
                  label={'다시 제안 받기'}
                  icon={RefreshIcon}
                  className="secondary"
                  disabled={saving || stale || !instruction.trim()}
                  onClick={() => void revision.requestProposal(instruction)}
                />
                <button
                  ref={applyButton}
                  type="button"
                  className="primary"
                  disabled={saving || stale || conflicted}
                  aria-busy={saving}
                  onClick={() => void applyAi()}
                >
                  <CheckIcon size={16} aria-hidden="true" />
                  {saving ? '저장 중…' : '적용'}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={stale || !instruction.trim()}
                onClick={() => void revision.requestProposal(instruction)}
              >
                <EditIcon size={16} aria-hidden="true" />
                {'제안 받기'}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
