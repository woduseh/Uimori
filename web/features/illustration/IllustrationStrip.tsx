import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Illustration } from '../../../core/illustration.js';
import type { PinnedIllustrationPlacement } from '../../../core/illustration-storyboard.js';
import { illustrationEndpoints } from '#contracts';
import { toUiMessage } from '../../lib/api-errors.js';
import { callEndpoint } from '../../lib/api.js';
import type { DomIllustrationTarget } from '../../lib/dom-anchor-resolver.js';
import { type Cut, cutsFor } from './illustration-progress.js';
import { readOptionalStorage } from '../../lib/optional-storage.js';
import type { IllustrationSlotResolution } from '../reader/risu-message-surface.js';
import { removeRecentStorage, storageKeys, writeRecentStorage } from '../../lib/storage-keys.js';
import { IllustrationPlacementButton } from './IllustrationActivity.js';
import { IllustrationCard } from './IllustrationCard.js';
import { type IllustrationActions, IllustrationTask } from './IllustrationTaskCard.js';
import { illustrationActive, illustrationSkipped } from './illustration-labels.js';
import './illustrations.css';
import '../../ui/activity-status.css';

const collapseKey = storageKeys.illustrationCollapsed;
function savedCollapse(id: string): boolean | undefined {
  const value = readOptionalStorage('local', collapseKey(id));
  return value === null ? undefined : value === 'true';
}

export function describeFallbackSupplement(
  fallback: readonly Pick<Cut, 'job'>[],
  {
    needsMapping,
    placementActive,
  }: {
    needsMapping: boolean;
    placementActive: boolean;
  }
) {
  const hasActive = fallback.some((cut) => illustrationActive(cut.job));
  const hasIssue = fallback.some(
    (cut) => cut.job.status !== 'completed' && !illustrationActive(cut.job)
  );
  const needsAttention = hasActive || hasIssue || needsMapping;
  const cues: string[] = [];
  if (hasActive) cues.push('생성 중');
  if (hasIssue) cues.push('확인할 작업 있음');
  if (needsMapping) {
    cues.push(placementActive ? '번역 위치 연결 중' : '번역 위치 연결 필요');
  }
  const summary = cues.length
    ? `본문 밖 삽화 ${fallback.length}컷, ${cues.join(', ')}`
    : `본문 밖 삽화 ${fallback.length}컷`;
  return { hasActive, hasIssue, needsMapping, needsAttention, summary };
}

export function useIllustrationLayout({
  sourceId,
  sourceHash,
  contentHash,
  illustrations,
  mode,
  translationHash,
  anchors,
  canInline,
  inlineAnchors,
  nativeMode = false,
  nativeResolution,
  plainExcerptResolution,
  defaultCollapsed = false,
  refresh,
  onError,
}: IllustrationActions & {
  sourceId: string;
  sourceHash: string;
  contentHash: string;
  illustrations: Illustration[];
  mode: 'original' | 'translation';
  translationHash?: string;
  anchors: string[];
  canInline: boolean;
  inlineAnchors?: string[];
  nativeMode?: boolean;
  nativeResolution?: IllustrationSlotResolution;
  plainExcerptResolution?: IllustrationSlotResolution;
  defaultCollapsed?: boolean;
}) {
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  const pinScopeKey = `${sourceId}:${sourceHash}:${mode}:${contentHash}`;
  const [pinningState, setPinningState] = useState<{
    scope: string;
    targetId: string;
    revision: number;
    label: string;
  } | null>(null);
  const pinningCut = pinningState?.scope === pinScopeKey ? pinningState : null;
  const setPinningCut = useCallback(
    (next: { targetId: string; revision: number; label: string } | null) =>
      setPinningState(next ? { ...next, scope: pinScopeKey } : null),
    [pinScopeKey]
  );
  const [pinBusy, setPinBusy] = useState(false);
  const [supplementState, setSupplementState] = useState<{
    scope: string;
    open: boolean;
  } | null>(null);
  const items = useMemo(
    () => illustrations.filter((item) => item.sourceRevision === sourceId),
    [illustrations, sourceId]
  );

  useEffect(() => {
    if (!pinningCut) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPinningState(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pinningCut]);

  const cuts = useMemo(() => cutsFor(items, sourceHash), [items, sourceHash]);
  const collapsed = useCallback(
    (id: string) => choices[id] ?? savedCollapse(id) ?? defaultCollapsed,
    [choices, defaultCollapsed]
  );
  const persistCollapse = useCallback(
    (id: string, value: boolean) => {
      if (value === defaultCollapsed) removeRecentStorage(collapseKey(id));
      else writeRecentStorage(collapseKey(id), String(value));
    },
    [defaultCollapsed]
  );
  const setCollapsed = useCallback(
    (id: string, value: boolean, persist = true) => {
      setChoices((old) => ({ ...old, [id]: value }));
      if (persist) persistCollapse(id, value);
    },
    [persistCollapse]
  );
  const hero = useMemo(() => cuts.find((cut) => !cut.stale && cut.job.display?.hero), [cuts]);
  const activePin = useCallback(
    (cut: Cut): PinnedIllustrationPlacement | undefined => {
      const pinned = cut.job.display?.pinned?.[mode];
      return pinned && contentHash && pinned.contentHash === contentHash ? pinned : undefined;
    },
    [mode, contentHash]
  );
  const candidateAnchor = useCallback(
    (cut: Cut) => {
      if (cut.stale || cut === hero || !cut.job.target) return null;
      return mode === 'original'
        ? cut.job.target.endAnchor
        : cut.job.display?.translation?.textHash === translationHash
          ? (cut.job.display?.translation?.afterAnchor ?? null)
          : null;
    },
    [hero, mode, translationHash]
  );
  const nativeTargets = useMemo<DomIllustrationTarget[]>(() => {
    if (!nativeMode || !canInline) return [];
    const list: DomIllustrationTarget[] = [];
    for (const cut of cuts) {
      if (cut.stale || cut === hero || !cut.job.target) continue;
      const pinned = cut.job.display?.pinned?.[mode];
      const validPin =
        pinned && contentHash && pinned.contentHash === contentHash ? pinned : undefined;
      const anchor =
        mode === 'original'
          ? cut.job.target.endAnchor
          : cut.job.display?.translation?.textHash === translationHash
            ? (cut.job.display?.translation?.afterAnchor ?? null)
            : null;
      if (!anchor && !validPin) continue;
      list.push({
        key: cut.key,
        anchor: anchor ?? cut.job.target.endAnchor,
        ...(mode === 'original' && cut.job.target.endExcerpt
          ? { endExcerpt: cut.job.target.endExcerpt }
          : {}),
        ...(validPin?.endExcerpt ? { pinnedExcerpt: validPin.endExcerpt } : {}),
        ...(validPin?.boundaryIndex !== undefined
          ? { pinnedBoundaryIndex: validPin.boundaryIndex }
          : {}),
      });
    }
    return list;
  }, [nativeMode, canInline, cuts, hero, mode, translationHash, contentHash]);
  const plainExcerptTargets = useMemo<DomIllustrationTarget[]>(() => {
    if (nativeMode || !canInline) return [];
    const list: DomIllustrationTarget[] = [];
    for (const cut of cuts) {
      if (cut.stale || cut === hero || !cut.job.target) continue;
      const pinned = cut.job.display?.pinned?.[mode];
      const validPin =
        pinned && contentHash && pinned.contentHash === contentHash ? pinned : undefined;
      if (validPin) continue;
      if (mode === 'original' && cut.job.target.endExcerpt) {
        list.push({
          key: cut.key,
          anchor: cut.job.target.endAnchor,
          endExcerpt: cut.job.target.endExcerpt,
        });
      }
    }
    return list;
  }, [nativeMode, canInline, cuts, hero, mode, contentHash]);
  const after = useCallback(
    (cut: Cut) => {
      if (!canInline || cut.stale || cut === hero || !cut.job.target) return null;
      if (nativeMode) {
        if (nativeResolution?.[cut.key]?.status !== 'placed') return null;
        return candidateAnchor(cut) ?? cut.job.target.endAnchor;
      }
      const pinned = activePin(cut);
      if (pinned?.blockAnchor) {
        return anchors.includes(pinned.blockAnchor) &&
          (!inlineAnchors || inlineAnchors.includes(pinned.blockAnchor))
          ? pinned.blockAnchor
          : null;
      }
      if (mode === 'original' && cut.job.target.endExcerpt) {
        if (plainExcerptResolution?.[cut.key]?.status === 'placed') return null;
      }
      const anchor = candidateAnchor(cut);
      if (!anchor) return null;
      return anchors.includes(anchor) && (!inlineAnchors || inlineAnchors.includes(anchor))
        ? anchor
        : null;
    },
    [
      canInline,
      hero,
      nativeMode,
      nativeResolution,
      candidateAnchor,
      activePin,
      anchors,
      inlineAnchors,
      mode,
      plainExcerptResolution,
    ]
  );
  const placedViaPlainExcerpt = useCallback(
    (cut: Cut) =>
      !nativeMode &&
      canInline &&
      !cut.stale &&
      cut !== hero &&
      !activePin(cut) &&
      mode === 'original' &&
      !!cut.job.target?.endExcerpt &&
      plainExcerptResolution?.[cut.key]?.status === 'placed',
    [nativeMode, canInline, hero, activePin, mode, plainExcerptResolution]
  );
  const isPlaced = useCallback(
    (cut: Cut) => Boolean(after(cut) || placedViaPlainExcerpt(cut)),
    [after, placedViaPlainExcerpt]
  );
  const placementActive = items.some(
    (item) =>
      item.sourceHash === sourceHash && item.task === 'placement' && illustrationActive(item)
  );
  const needsMapping = useCallback(
    (cut: Cut) =>
      mode === 'translation' &&
      !cut.stale &&
      !!cut.job.target &&
      cut !== hero &&
      !activePin(cut) &&
      (cut.job.display?.translation?.textHash !== translationHash ||
        !cut.job.display?.translation?.afterAnchor),
    [mode, hero, activePin, translationHash]
  );
  const placementNote = useCallback(
    (cut: Cut) => {
      if (cut === hero || isPlaced(cut)) return undefined;
      if (cut.stale) return '원문이 수정되어 생성 당시 위치와 달라졌어요.';
      if (!cut.job.target) return '문단 위치 정보가 없는 기존 삽화예요.';
      if (needsMapping(cut))
        return placementActive
          ? '번역문에 삽화 위치를 연결하고 있어요.'
          : '번역문에서 이 장면의 위치를 찾지 못했어요. 위치만 다시 연결할 수 있어요.';
      if (nativeMode) {
        const status = nativeResolution?.[cut.key];
        if (status?.status === 'failed') {
          if (status.reason === 'hidden-in-dom')
            return '현재 화면에서 숨겨지거나 접힌 구간이라 본문 밖에 표시했어요.';
          if (status.reason === 'unsafe-layout')
            return '이 구간의 표와 가로 카드 레이아웃을 해치지 않기 위해 본문 밖에 표시했어요.';
          return '표시 변환으로 이 구간의 본문이 달라져 문단 위치를 연결하지 못했어요.';
        }
      }
      return '이 구간의 표시용 HTML 또는 본문 변환 때문에 문단 위치를 연결하지 못했어요.';
    },
    [hero, isPlaced, needsMapping, placementActive, nativeMode, nativeResolution]
  );
  const startPinning = useCallback(
    (cut: Cut) => {
      if (cut.stale || !cut.job.target || !cut.job.display || !contentHash) return;
      const label = cut.job.target.focus || cut.picture?.images[0]?.caption || '선택한 삽화';
      setPinningCut({
        targetId: cut.job.target.id,
        revision: cut.job.display.revision,
        label: label.length > 40 ? `${label.slice(0, 38)}…` : label,
      });
    },
    [contentHash, setPinningCut]
  );
  const commitPin = useCallback(
    async (
      placement: Omit<PinnedIllustrationPlacement, 'contentHash'> | null,
      override?: { targetId: string; revision: number }
    ) => {
      const target = override ?? pinningCut;
      if (!target || pinBusy || (!contentHash && placement !== null)) return;
      setPinBusy(true);
      try {
        await callEndpoint(illustrationEndpoints.updateSourcePresentation, {
          id: sourceId,
          expectedSourceHash: sourceHash,
          expectedRevision: target.revision,
          pin: {
            targetId: target.targetId,
            mode,
            placement: placement ? { contentHash, ...placement } : null,
          },
        });
        setPinningCut(null);
        await refresh();
      } catch (error) {
        onError(toUiMessage(error, '삽화 위치를 저장하지 못했어요.'));
      } finally {
        setPinBusy(false);
      }
    },
    [pinningCut, pinBusy, contentHash, sourceId, sourceHash, mode, setPinningCut, refresh, onError]
  );
  const canPinCut = useCallback(
    (cut: Cut) => canInline && !cut.stale && !!cut.job.target && !!cut.job.display && !!contentHash,
    [canInline, contentHash]
  );
  const renderCut = useCallback(
    (cut: Cut) => (
      <IllustrationCard
        key={cut.key}
        cut={cut}
        placementNote={placementNote(cut)}
        hero={cut === hero}
        placed={isPlaced(cut)}
        pinned={!!activePin(cut)}
        canPin={canPinCut(cut)}
        pinBusy={pinBusy}
        onStartPin={() => startPinning(cut)}
        onClearPin={() => {
          if (!cut.job.target || !cut.job.display) return;
          void commitPin(null, {
            targetId: cut.job.target.id,
            revision: cut.job.display.revision,
          });
        }}
        collapsed={collapsed(cut.key)}
        onCollapse={(value, persist) => setCollapsed(cut.key, value, persist)}
        refresh={refresh}
        onError={onError}
      />
    ),
    [
      placementNote,
      hero,
      isPlaced,
      activePin,
      canPinCut,
      pinBusy,
      startPinning,
      commitPin,
      collapsed,
      setCollapsed,
      refresh,
      onError,
    ]
  );
  const inline = useCallback(
    (anchor: string) => {
      const matches = cuts.filter((cut) => after(cut) === anchor);
      return matches.length ? (
        <section
          className="illustrations"
          data-testid="illustrations"
          data-placement="inline"
          data-after-anchor={anchor}
          aria-label={'이 순간의 삽화'}
        >
          {matches.map(renderCut)}
        </section>
      ) : null;
    },
    [cuts, after, renderCut]
  );
  const inlineByKey = useCallback(
    (key: string) => {
      const cut = cuts.find((item) => item.key === key);
      const anchor = cut
        ? (after(cut) ?? (placedViaPlainExcerpt(cut) ? (cut.job.target?.endAnchor ?? null) : null))
        : null;
      return cut && anchor ? (
        <section
          className="illustrations"
          data-testid="illustrations"
          data-placement="inline"
          data-after-anchor={anchor}
          aria-label={'이 순간의 삽화'}
        >
          {renderCut(cut)}
        </section>
      ) : null;
    },
    [cuts, after, placedViaPlainExcerpt, renderCut]
  );
  const fallback = cuts.filter((cut) => cut !== hero && !isPlaced(cut));
  const fallbackNeedsMapping = fallback.some(needsMapping);
  const supplement = describeFallbackSupplement(fallback, {
    needsMapping: fallbackNeedsMapping,
    placementActive,
  });
  const supplementOverride = supplementState?.scope === pinScopeKey ? supplementState.open : null;
  const supplementOpen = supplementOverride ?? supplement.needsAttention;
  const prevFallbackAttentionRef = useRef({
    scope: pinScopeKey,
    needsAttention: supplement.needsAttention,
  });
  useEffect(() => {
    const prev = prevFallbackAttentionRef.current;
    prevFallbackAttentionRef.current = {
      scope: pinScopeKey,
      needsAttention: supplement.needsAttention,
    };
    if (prev.scope === pinScopeKey && !prev.needsAttention && supplement.needsAttention) {
      setSupplementState((current) =>
        current?.scope === pinScopeKey && !current.open ? null : current
      );
    }
  }, [pinScopeKey, supplement.needsAttention]);
  const lastPlacement = items.findLast((item) => item.task === 'placement');
  const tasks = items.filter(
    (item) =>
      item.sourceHash === sourceHash &&
      item.task !== 'render' &&
      (item.status !== 'completed' || illustrationSkipped(item)) &&
      (item.task !== 'placement' || item === lastPlacement)
  );
  const allCollapsed = cuts.length > 0 && cuts.every((cut) => collapsed(cut.key));
  return {
    nativeTargets,
    plainExcerptTargets,
    pinMode: pinningCut !== null,
    commitPin,
    cancelPin: () => setPinningCut(null),
    header:
      items.length || pinningCut ? (
        <>
          {pinningCut && (
            <div
              className="illustration-pin-banner"
              role="region"
              aria-label={'삽화 위치 지정'}
              data-testid="illustration-pin-banner"
            >
              <p>{`‘${pinningCut.label}’ 삽화를 놓을 문단 사이를 선택해 주세요.`}</p>
              <button
                type="button"
                className="secondary"
                disabled={pinBusy}
                onClick={() => setPinningCut(null)}
              >
                {'취소'}
              </button>
            </div>
          )}
          {cuts.length > 1 && (
            <div className="illustration-toolbar" aria-label={'이 응답의 삽화'}>
              <span>{`삽화 ${cuts.length}컷`}</span>
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  const value = !allCollapsed;
                  setChoices((old) => ({
                    ...old,
                    ...Object.fromEntries(cuts.map((cut) => [cut.key, value])),
                  }));
                  for (const cut of cuts) persistCollapse(cut.key, value);
                  if (!value && fallback.length > 0) {
                    setSupplementState({ scope: pinScopeKey, open: true });
                  }
                }}
              >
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
              {renderCut(hero)}
            </section>
          )}
        </>
      ) : null,
    inline,
    inlineByKey,
    footer: fallback.length ? (
      <details
        className="illustration-supplement"
        data-testid="illustration-supplement"
        open={supplementOpen}
        onToggle={(event) => {
          const nextOpen = event.currentTarget.open;
          if (nextOpen === supplementOpen) return;
          setSupplementState({ scope: pinScopeKey, open: nextOpen });
        }}
      >
        <summary>{supplement.summary}</summary>
        {fallbackNeedsMapping && (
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
          {fallback.map(renderCut)}
        </section>
      </details>
    ) : null,
  };
}
