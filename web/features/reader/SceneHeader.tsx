import { readerEndpoints } from '#contracts';
import { type ReactNode, useEffect, useState } from 'react';
import { ExpandIcon, MemoIcon, PreviousIcon, ResetIcon } from '../../ui/ui-icons.js';
import type { ReaderRun, SceneBranchInfo } from '../../../core/types.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { callEndpoint } from '../../lib/api.js';
import { ContextSummaryStatus } from '../story/ContextSummaryStatus.js';
import { formatNumber } from '../../lib/format.js';
import type { ReaderMode } from './SceneTextEditor.js';
import type { SceneRepresentationControlState } from './scene-representation.js';
import { SceneRepresentationControl } from './SceneRepresentationControl.js';

export type SceneHeaderSlots = {
  leading: ReactNode;
  badges: ReactNode;
  renderHeader: (lead: ReactNode) => ReactNode;
};

export function SceneHeader({
  sourceId,
  leading,
  badges,
  activity,
  representationControl,
  branchInfo,
  latest,
  editorOpen,
  pending,
  retryDisabled,
  memo,
  contextSummary,
  onSelectBranch,
  onAction,
  onViewTranslation,
  onSwitchMode,
  onRefresh,
  onError,
}: {
  sourceId: string;
  leading: ReactNode;
  badges: ReactNode;
  activity?: (slots: SceneHeaderSlots) => ReactNode;
  representationControl: SceneRepresentationControlState;
  branchInfo?: SceneBranchInfo;
  latest?: boolean;
  editorOpen: boolean;
  pending: string;
  retryDisabled?: boolean;
  memo: string;
  contextSummary?: ReaderRun['contextSummary'];
  onSelectBranch?: (headRevision: string, focusSourceId?: string) => Promise<void>;
  onAction: (name: string, operation: () => Promise<unknown>) => Promise<void>;
  onViewTranslation: () => void;
  onSwitchMode: (next: ReaderMode) => void;
  onRefresh: () => Promise<void>;
  onError: (error: string | null) => void;
}) {
  const [memoEditing, setMemoEditing] = useState(false);
  const [memoDraft, setMemoDraft] = useState(memo);
  const [memoSaving, setMemoSaving] = useState(false);

  useEffect(() => {
    if (!memoEditing) setMemoDraft(memo);
  }, [memo, memoEditing]);

  async function saveMemo() {
    if (memoSaving) return;
    setMemoSaving(true);
    try {
      await callEndpoint(readerEndpoints.saveSourceMemo, {
        sourceId,
        memo: memoDraft,
      });
      setMemoEditing(false);
      await onRefresh();
    } catch (error) {
      onError(toUiMessage(error, '장면 메모를 저장하지 못했어요.'));
    } finally {
      setMemoSaving(false);
    }
  }

  const tools = (
    <div className="scene-header-tools">
      {branchInfo && branchInfo.total > 1 && onSelectBranch && (
        <div
          className="scene-branch-switcher"
          data-testid="scene-branch-switcher"
          role="group"
          aria-label={'장면 갈림길 전환'}
        >
          <button
            type="button"
            className="ghost"
            aria-label={'이전 갈림길'}
            disabled={!branchInfo.prevHeadRevision || editorOpen || !!pending || retryDisabled}
            onClick={() => {
              if (branchInfo.prevHeadRevision) {
                void onAction('branch', () =>
                  onSelectBranch(
                    branchInfo.prevHeadRevision!,
                    branchInfo.prevSiblingId ?? undefined
                  )
                );
              }
            }}
          >
            <PreviousIcon size={14} aria-hidden="true" />
          </button>
          <span className="scene-branch-count">
            {`${formatNumber(branchInfo.index)} / ${formatNumber(branchInfo.total)}`}
          </span>
          <button
            type="button"
            className="ghost"
            aria-label={'다음 갈림길'}
            disabled={!branchInfo.nextHeadRevision || editorOpen || !!pending || retryDisabled}
            onClick={() => {
              if (branchInfo.nextHeadRevision) {
                void onAction('branch', () =>
                  onSelectBranch(
                    branchInfo.nextHeadRevision!,
                    branchInfo.nextSiblingId ?? undefined
                  )
                );
              }
            }}
          >
            <ExpandIcon size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {latest && branchInfo?.latestChildHeadRevision && onSelectBranch && (
        <button
          type="button"
          className="ghost scene-branch-restore"
          data-testid="scene-branch-restore"
          disabled={editorOpen || !!pending || retryDisabled}
          onClick={() => {
            void onAction('branch', () =>
              onSelectBranch(
                branchInfo.latestChildHeadRevision!,
                branchInfo.latestChildId ?? undefined
              )
            );
          }}
        >
          <ResetIcon size={14} aria-hidden="true" />
          <span>{'원래 전개로 돌아가기'}</span>
        </button>
      )}
      <button
        type="button"
        className={`ghost scene-memo-trigger${memo ? ' has-memo' : ''}`}
        aria-label={memo ? '메모' : '메모 추가'}
        aria-expanded={memoEditing}
        title={memo || '메모 추가'}
        onClick={() => {
          setMemoDraft(memo);
          setMemoEditing((open) => !open);
        }}
      >
        <MemoIcon size={14} aria-hidden="true" />
        <span>{memo ? '메모' : '메모 추가'}</span>
      </button>
      <SceneRepresentationControl
        control={representationControl}
        onSelectTranslation={onViewTranslation}
        onSelectOriginal={() => onSwitchMode('original')}
      />
    </div>
  );
  const memoEditor = memoEditing ? (
    <form
      className="scene-memo-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void saveMemo();
      }}
    >
      <textarea
        rows={3}
        autoFocus
        aria-label={'장면 빠른 메모'}
        placeholder={
          '이 장면에 남길 복선이나 메모를 입력하세요 (비우고 저장하면 삭제, Ctrl+Enter 저장)'
        }
        maxLength={16000}
        value={memoDraft}
        disabled={memoSaving}
        onChange={(event) => setMemoDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setMemoEditing(false);
            return;
          }
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            event.preventDefault();
            void saveMemo();
          }
        }}
      />
      <div className="scene-memo-editor-actions">
        <button type="submit" className="secondary" disabled={memoSaving}>
          {memoSaving ? '저장 중…' : '저장'}
        </button>
        <button
          type="button"
          className="ghost"
          disabled={memoSaving}
          onClick={() => setMemoEditing(false)}
        >
          {'취소'}
        </button>
      </div>
    </form>
  ) : null;
  const renderHeader = (lead: ReactNode) => (
    <>
      <div className="scene-header-row">
        <div className="scene-header-lead">{lead}</div>
        {tools}
      </div>
      {memoEditor}
    </>
  );
  const activityNode = activity?.({ leading, badges, renderHeader }) || null;

  return (
    <>
      <div className="scene-header">
        {activityNode ??
          renderHeader(
            <>
              {leading}
              {badges}
            </>
          )}
      </div>
      {!memoEditing && memo && (
        <button
          type="button"
          className="scene-memo-pill"
          onClick={() => {
            setMemoDraft(memo);
            setMemoEditing(true);
          }}
        >
          <MemoIcon size={14} aria-hidden="true" />
          <span>{memo}</span>
        </button>
      )}
      {!activityNode && <ContextSummaryStatus summary={contextSummary} />}
    </>
  );
}
