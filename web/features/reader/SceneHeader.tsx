import type { ReactNode } from 'react';
import type { ReaderRun, SceneBranchInfo } from '../../../core/types.js';
import { formatNumber } from '../../lib/format.js';
import { ExpandIcon, PreviousIcon, ResetIcon } from '../../ui/ui-icons.js';
import { ContextSummaryStatus } from '../story/ContextSummaryStatus.js';
import type { ReaderMode } from './scene-text-draft.js';
import { SceneRepresentationControl } from './SceneRepresentationControl.js';
import type { SceneRepresentationControlState } from './scene-representation.js';

export type SceneHeaderSlots = {
  leading: ReactNode;
  badges: ReactNode;
  renderHeader: (lead: ReactNode) => ReactNode;
};

export function SceneHeader({
  leading,
  badges,
  activity,
  representationControl,
  branchInfo,
  latest,
  editorOpen,
  pending,
  retryDisabled,
  contextSummary,
  onSelectBranch,
  onAction,
  onViewTranslation,
  onSwitchMode,
}: {
  leading: ReactNode;
  badges: ReactNode;
  activity?: (slots: SceneHeaderSlots) => ReactNode;
  representationControl: SceneRepresentationControlState;
  branchInfo?: SceneBranchInfo;
  latest?: boolean;
  editorOpen: boolean;
  pending: string;
  retryDisabled?: boolean;
  contextSummary?: ReaderRun['contextSummary'];
  onSelectBranch?: (headRevision: string, focusSourceId?: string) => Promise<void>;
  onAction: (name: string, operation: () => Promise<unknown>) => Promise<void>;
  onViewTranslation: () => void;
  onSwitchMode: (next: ReaderMode) => void;
}) {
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
      <SceneRepresentationControl
        control={representationControl}
        onSelectTranslation={onViewTranslation}
        onSelectOriginal={() => onSwitchMode('original')}
      />
    </div>
  );
  const renderHeader = (lead: ReactNode) => (
    <div className="scene-header-row">
      <div className="scene-header-lead">{lead}</div>
      {tools}
    </div>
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
      {!activityNode && <ContextSummaryStatus summary={contextSummary} />}
    </>
  );
}
