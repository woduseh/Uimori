import { useQuery } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { formatNumber } from '../../lib/format.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { CloseIcon, EditIcon, HistoryIcon } from '../../ui/ui-icons.js';
import { ChangeReview } from './ChangeReview.js';
import {
  canRevert,
  changeTarget,
  reviewSections,
  type ChangeTarget,
  type ReviewCard,
} from './change-review.js';
import {
  changedValuePaths,
  editorFieldChanges,
  normalizeRevertedEditorModel,
  revertEditorChange,
} from './editor-values.js';
import { queryKeys } from '../../lib/query-client.js';
import type { ResourceModel } from '../../../core/resource-editing.js';
import type { ResourceEditorCommands } from './resource-editor.js';
import type { ResourceEditorSession } from './resource-editor-session.js';
import type { ChangedSection, StudioSection } from './studio-sections.js';
import { useAction } from '../../lib/useAction.js';

export type EditorChangeSave = {
  run: () => Promise<boolean>;
  label: string;
  disabled: boolean;
  error: string | null;
};

const sectionsKey = (sections: readonly ChangedSection<string>[]) =>
  sections
    .map((section) => `${section.id}:${section.pending}:${section.title}:${section.summary ?? ''}`)
    .join('|');

function useLatest<T>(value: T) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

export function EditorChanges<K extends string>({
  commands,
  changes,
  current,
  subject,
  sectionOf,
  save,
  onReveal,
}: {
  commands: ResourceEditorCommands;
  changes: readonly ChangedSection<K>[];
  current: ResourceModel;
  subject: string;
  sectionOf: (path: string) => K;
  save: EditorChangeSave;
  onReveal: (target: ChangeTarget<K>) => void;
}) {
  const [open, setOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [undo, setUndo] = useState<{
    previous: ResourceModel;
    next: ResourceModel;
    name: string;
  } | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const titleField = useRef<HTMLElement | null>(null);
  const reveal = useRef<ChangeTarget<K> | null>(null);
  const { state, session } = commands.value;
  const base = state.document.baseModel;
  const placer = useLatest(sectionOf);
  const shown = useRef({ key: '', changes });
  const key = sectionsKey(changes);
  if (shown.current.key !== key) shown.current = { key, changes };
  const stableChanges = shown.current.changes;
  const sections = useMemo(
    () =>
      open ? reviewSections(stableChanges, editorFieldChanges(base, current), placer.current) : [],
    [open, base, current, stableChanges, placer]
  );
  const label = `바뀐 영역 ${formatNumber(Number(changes.length))}곳`;
  const close = () => {
    setOpen(false);
    setDiscardOpen(false);
    setUndo(null);
  };
  const discard = async () => {
    const ok = await commands.discard();
    setDiscardOpen(false);
    if (ok) close();
  };
  const revert = (card: ReviewCard<K>) => {
    const previous = session.snapshot().local.model;
    const reverted = [card.change, ...card.related].reduce(
      (model, change) => revertEditorChange(model, base, change),
      previous
    );
    const next = normalizeRevertedEditorModel(reverted);
    session.setModel(next);
    setUndo({ previous, next: session.snapshot().local.model, name: card.name });
  };
  const undoShown = !!undo && current === undo.next;
  return (
    <>
      {commands.canDiscard && (
        <button
          ref={opener}
          type="button"
          className="ghost resource-editor-changes"
          aria-haspopup="dialog"
          onClick={(event) => {
            titleField.current =
              event.currentTarget
                .closest('.editor-studio')
                ?.querySelector<HTMLElement>('.editor-title-field input') ?? null;
            commands.clearError();
            setAttempted(false);
            setOpen(true);
          }}
        >
          <EditIcon size={18} aria-hidden="true" />
          <span className="resource-editor-changes-label">{label}</span>
          <span className="resource-editor-changes-count" aria-hidden="true">
            {formatNumber(changes.length)}
          </span>
        </button>
      )}
      <ChangeReview
        open={open}
        onClose={close}
        onAfterClose={() => {
          const target = reveal.current;
          reveal.current = null;
          if (target) onReveal(target);
          else (opener.current ?? titleField.current)?.focus();
        }}
        subject={subject}
        sections={commands.canDiscard || undoShown ? sections : []}
        notice={
          undoShown && (
            <div className="change-review-undo" role="status">
              <span>{`${undo.name} 변경을 되돌렸어요.`}</span>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  session.setModel(undo.previous);
                  setUndo(null);
                }}
              >
                {'되돌리기 취소'}
              </button>
            </div>
          )
        }
        onJump={(card) => {
          reveal.current = changeTarget(card);
          close();
        }}
        onJumpSection={(section) => {
          reveal.current = { section, item: null, field: null, offset: null };
          close();
        }}
        onRevert={revert}
        revertable={canRevert}
        error={
          (commands.error || (attempted && save.error)) && (
            <p className="error change-review-error" role="alert">
              {commands.error ?? save.error}
            </p>
          )
        }
        actions={
          <>
            <button
              type="button"
              className="secondary change-review-discard"
              disabled={commands.busy || !commands.canDiscard}
              onClick={() => setDiscardOpen(true)}
            >
              <CloseIcon size={18} aria-hidden="true" />
              {'모든 편집 취소'}
            </button>
            <button type="button" className="secondary" onClick={close}>
              {'닫기'}
            </button>
            <SaveButton
              type="button"
              className="primary"
              label={save.label}
              text={'저장'}
              disabled={save.disabled || !commands.canDiscard}
              aria-busy={commands.busy}
              onClick={async () => {
                commands.clearError();
                setAttempted(true);
                if (await save.run()) close();
              }}
            />
          </>
        }
      />
      <ConfirmDialog
        open={discardOpen}
        title={'편집 취소'}
        body={'저장하지 않은 편집 내용과 복구본을 버리고 마지막 저장본으로 되돌릴까요?'}
        action={'초안 버리고 되돌리기'}
        busy={commands.busy}
        onCancel={() => setDiscardOpen(false)}
        onConfirm={discard}
      />
    </>
  );
}

const sameModel = (model: ResourceModel) => model;

type PreviousVersion =
  | { status: 'loading' }
  | { status: 'failed'; error: string }
  | { status: 'none' }
  | ({ status: 'ready' } & NonNullable<Awaited<ReturnType<ResourceEditorSession['readPrevious']>>>);

const graphLabels = {
  entities: '인물과 항목',
  relations: '관계',
  voiceSeeds: '말투 예문',
  epistemics: '비밀과 인식',
};

export function PreviousVersionAction<K extends string>({
  commands,
  subject,
  sections: changedSections,
  sectionOf,
  authored = sameModel,
  graphSection,
  onGraphRestored,
}: {
  commands: ResourceEditorCommands;
  subject: string;
  sections: (paths: readonly string[]) => readonly ChangedSection<K>[];
  sectionOf: (path: string) => K;
  authored?: (model: ResourceModel) => ResourceModel;
  graphSection?: StudioSection<K>;
  onGraphRestored?: () => Promise<void>;
}) {
  const { session, state } = commands.value;
  const [open, setOpen] = useState(false);
  const restoreAction = useAction();
  const { busy, error, reset: resetRestore } = restoreAction;
  const revision = state.document.baseRevision ?? 0;
  const previousQuery = useQuery({
    queryKey: queryKeys.resourcePrevious(subject, state.document.targetId ?? '', revision),
    enabled: open && Boolean(state.document.targetId) && revision > 1,
    queryFn: () => session.readPrevious(),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const previous: PreviousVersion =
    revision <= 1
      ? { status: 'none' }
      : previousQuery.isPending
        ? { status: 'loading' }
        : previousQuery.isError
          ? { status: 'failed', error: toUiMessage(previousQuery.error) }
          : previousQuery.data
            ? { status: 'ready', ...previousQuery.data }
            : { status: 'none' };
  const load = () => {
    resetRestore();
    void previousQuery.refetch();
  };
  const stale = previous.status === 'ready' && previous.savedRevision !== revision;
  const unavailable = commands.busy || commands.canDiscard;
  const graphChanges = previous.status === 'ready' && !stale ? previous.graphChanges : undefined;
  const baseModel = state.document.baseModel;
  const latest = useLatest({ changedSections, sectionOf });
  const compared = useMemo(() => {
    if (!open || previous.status !== 'ready' || stale) return null;
    const before = authored(previous.model);
    const after = authored(baseModel);
    const { changedSections: place, sectionOf: owner } = latest.current;
    return reviewSections(
      place(changedValuePaths(before, after)),
      editorFieldChanges(before, after),
      owner
    );
  }, [open, previous, stale, baseModel, authored, latest]);
  if (!state.document.targetId) return null;
  const sections = [...(compared ?? [])];
  const graphSnapshot = previous.status === 'ready' ? previous.graphSnapshot : undefined;
  let scope = '';
  if (graphSnapshot === 'unavailable')
    scope = '구형 저장본이라 현재 인물과 세계는 그대로 유지돼요. ';
  else if (graphChanges?.length && graphSnapshot === 'empty')
    scope = '이전 저장본에는 인물과 세계가 비어 있어 복원하면 현재 항목이 모두 지워져요. ';
  else if (graphChanges?.length && compared?.length) scope = '인물과 세계도 함께 복원돼요. ';
  if (previous.status === 'ready' && previous.removesGraphReferences)
    scope += '사라지는 인물이나 비밀은 연결된 채팅의 다음 턴 공개 허용에서도 빠져요. ';
  if (graphSection && graphChanges?.length) {
    sections.push({
      ...graphSection,
      pending: false,
      cards: [],
      summary: `${graphChanges.map((key) => graphLabels[key]).join(', ')} 변경을 이전 저장본으로 되돌려요.`,
    });
  }
  const close = () => {
    if (!restoreAction.isRunning()) setOpen(false);
  };
  const status =
    previous.status === 'loading' || previous.status === 'failed' ? (
      <LoadingState
        presentation="inline"
        label={'이전 저장본을 불러오는 중이에요…'}
        error={previous.status === 'failed' ? previous.error : null}
        onRetry={load}
      />
    ) : previous.status === 'none' ? (
      <p>
        {'이전 저장본이 없어요. 한 번 더 저장하면 그 전 내용을 여기서 비교하고 복원할 수 있어요.'}
      </p>
    ) : stale ? (
      <p role="alert">{'이전 저장본을 남긴 뒤 자료가 따로 변경돼서 복원할 수 없어요.'}</p>
    ) : !sections.length ? (
      <p>{'이전 저장본과 내용이 같아요.'}</p>
    ) : undefined;
  return (
    <div className="action-menu-group">
      <button
        type="button"
        aria-haspopup="dialog"
        disabled={unavailable}
        onClick={() => {
          resetRestore();
          setOpen(true);
        }}
      >
        <HistoryIcon size={18} aria-hidden="true" />
        {'이전 저장본과 비교'}
      </button>
      <ChangeReview
        open={open}
        onClose={close}
        title={'이전 저장본과 비교'}
        subject={subject}
        sections={sections}
        status={status}
        help={`이전 저장본에서 지금까지 바뀐 내용이에요. ${scope}복원하면 지금 저장본으로 다시 돌아올 수 없어요.`}
        error={
          error && (
            <p className="error change-review-error" role="alert">
              {error}
            </p>
          )
        }
        actions={
          <>
            <button type="button" className="secondary" disabled={busy} onClick={close}>
              {'닫기'}
            </button>
            {previous.status === 'ready' && (
              <button
                type="button"
                className="primary"
                disabled={busy || stale || !sections.length || unavailable}
                aria-busy={busy}
                onClick={() => {
                  void restoreAction.run(async () => {
                    await commands.restore();
                    if (graphChanges?.length) await onGraphRestored?.();
                    setOpen(false);
                  });
                }}
              >
                <HistoryIcon size={18} aria-hidden="true" />
                {'이전 저장본으로 복원'}
              </button>
            )}
          </>
        }
      />
    </div>
  );
}

export function RestoredVersionNotice({ commands }: { commands: ResourceEditorCommands }) {
  if (!commands.restored) return null;
  return (
    <NoticeBanner
      className="editor-restored-notice"
      actions={
        <IconButton
          className="ghost"
          label={'이전 저장본으로 복원했어요. 닫기'}
          icon={CloseIcon}
          onClick={commands.dismissRestored}
        />
      }
    >
      <p>{'이전 저장본으로 복원했어요.'}</p>
      {commands.restoredGraphNotUndone && (
        <p className="muted">
          {'작품 문서만 이전 저장본으로 되돌렸어요. 인물과 세계 항목은 그대로 유지돼요.'}
        </p>
      )}
    </NoticeBanner>
  );
}
