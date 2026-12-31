import type { ReactNode } from 'react';
import type { Illustration } from '../../../core/illustration.js';
import { IllustrationPlacementButton } from './IllustrationActivity.js';
import { type IllustrationActions, IllustrationTask } from './IllustrationTaskCard.js';

export function renderInlineIllustrations(anchor: string, children: ReactNode) {
  return (
    <section
      className="illustrations"
      data-testid="illustrations"
      data-placement="inline"
      data-after-anchor={anchor}
      aria-label={'이 순간의 삽화'}
    >
      {children}
    </section>
  );
}

export function renderIllustrationHeader({
  pinningLabel,
  pinBusy,
  onCancelPin,
  cutCount,
  allCollapsed,
  onToggleAll,
  tasks,
  hero,
  refresh,
  onError,
}: IllustrationActions & {
  pinningLabel?: string;
  pinBusy: boolean;
  onCancelPin: () => void;
  cutCount: number;
  allCollapsed: boolean;
  onToggleAll: () => void;
  tasks: Illustration[];
  hero: ReactNode;
}) {
  return (
    <>
      {pinningLabel !== undefined && (
        <div
          className="illustration-pin-banner"
          role="region"
          aria-label={'삽화 위치 지정'}
          data-testid="illustration-pin-banner"
        >
          <p>{`‘${pinningLabel}’ 삽화를 놓을 문단 사이를 선택해 주세요.`}</p>
          <button type="button" className="secondary" disabled={pinBusy} onClick={onCancelPin}>
            {'취소'}
          </button>
        </div>
      )}
      {cutCount > 1 && (
        <div className="illustration-toolbar" aria-label={'이 응답의 삽화'}>
          <span>{`삽화 ${cutCount}컷`}</span>
          <button type="button" className="quiet" onClick={onToggleAll}>
            {allCollapsed ? '모두 펼치기' : '모두 접기'}
          </button>
        </div>
      )}
      {tasks.map((job) => (
        <IllustrationTask key={job.id} job={job} refresh={refresh} onError={onError} />
      ))}
      {hero && (
        <section
          className="illustrations illustration-hero"
          data-testid="illustrations"
          data-placement="hero"
          aria-label={'대표 삽화'}
        >
          {hero}
        </section>
      )}
    </>
  );
}

export function renderIllustrationSupplement({
  sourceId,
  sourceHash,
  supplementOpen,
  onOpenChange,
  summary,
  needsMapping,
  placementActive,
  children,
  refresh,
  onError,
}: IllustrationActions & {
  sourceId: string;
  sourceHash: string;
  supplementOpen: boolean;
  onOpenChange: (open: boolean) => void;
  summary: string;
  needsMapping: boolean;
  placementActive: boolean;
  children: ReactNode;
}) {
  return (
    <details
      className="illustration-supplement"
      data-testid="illustration-supplement"
      open={supplementOpen}
      onToggle={(event) => {
        const nextOpen = event.currentTarget.open;
        if (nextOpen === supplementOpen) return;
        onOpenChange(nextOpen);
      }}
    >
      <summary>{summary}</summary>
      {needsMapping && (
        <IllustrationPlacementButton
          sourceId={sourceId}
          sourceHash={sourceHash}
          pending={placementActive}
          refresh={refresh}
          onError={onError}
        />
      )}
      <section
        className="illustrations"
        data-testid="illustrations"
        data-placement="supplement"
        aria-label={'본문 밖 삽화'}
      >
        {children}
      </section>
    </details>
  );
}
