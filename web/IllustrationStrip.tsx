import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Crop, SlidersHorizontal } from 'lucide-react';
import { toUiMessage } from './api-errors.js';

import { LoadingState } from './LoadingState.js';
import { TransientNotice } from './TransientNotice.js';
import { readingScrollport } from './theme-body-scroll.js';
import { cutsFor, type Cut } from './illustration-progress.js';
import { IllustrationUsageLine, IllustrationPlacementButton } from './IllustrationActivity.js';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DomIllustrationTarget } from './dom-anchor-resolver.js';
import type { IllustrationSlotResolution } from './risu-message-surface.js';
import {
  ILLUSTRATION_ASPECT_SIZES,
  type IllustrationAspectSizeId,
  type IllustrationDirectingMode,
} from '../core/illustration-compiler.js';
import type {
  Illustration,
  IllustrationCropRect,
  IllustrationDetail,
  IllustrationImage,
  IllustrationReferenceRole,
  IllustrationReferences,
} from '../core/illustration.js';
import type { PinnedIllustrationPlacement } from '../core/illustration-storyboard.js';
import {
  type IllustrationPresetCatalog,
  resolveEffectiveIllustrationPreset,
} from '../core/illustration-presets.js';
import { RefreshIcon, RunningIcon, StopIcon } from './ui-icons.js';
import { api } from './api.js';
import { queryKeys } from './lib/query-client.js';
import { illustrationPresetTitle } from './builtin-labels.js';
import { ActionMenu } from './ActionMenu.js';
import { DeleteButton } from './DeleteButton.js';
import { Dialog } from './Dialog.js';
import { IllustrationCropDialog } from './IllustrationCropDialog.js';
import {
  illustrationActive,
  illustrationDirectingModeLabels,
  illustrationErrorMessage,
  illustrationGeneratorLabels,
  illustrationReconcilable,
  illustrationRetryable,
  illustrationSkipped,
} from './illustration-labels.js';
import {
  ILLUSTRATION_GENERATOR_META,
  illustrationPresetSelectGroups,
} from './illustration-preset-ui.js';
import { IllustrationPresetPicker } from './features/workspace/deferred-panels.js';
import { useSourceReaderEnv } from './features/reader/SourceReaderEnvContext.js';
import './illustrations.css';
import './activity-status.css';
import { readOptionalStorage } from './optional-storage.js';
import { removeRecentStorage, storageKeys, writeRecentStorage } from './storage-keys.js';
import { useAction } from './useAction.js';

type Actions = { refresh: () => Promise<void>; onError: (error: string | null) => void };
const collapseKey = storageKeys.illustrationCollapsed;
function savedCollapse(id: string): boolean | undefined {
  const value = readOptionalStorage('local', collapseKey(id));
  return value === null ? undefined : value === 'true';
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
}: Actions & {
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
  const setPinningCut = (next: { targetId: string; revision: number; label: string } | null) =>
    setPinningState(next ? { ...next, scope: pinScopeKey } : null);
  const [pinBusy, setPinBusy] = useState(false);
  const items = illustrations.filter((item) => item.sourceRevision === sourceId);

  useEffect(() => {
    if (!pinningCut) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPinningState(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pinningCut]);

  const cuts = cutsFor(items, sourceHash);
  const collapsed = (id: string) => choices[id] ?? savedCollapse(id) ?? defaultCollapsed;
  const persistCollapse = (id: string, value: boolean) => {
    if (value === defaultCollapsed) removeRecentStorage(collapseKey(id));
    else writeRecentStorage(collapseKey(id), String(value));
  };
  const setCollapsed = (id: string, value: boolean, persist = true) => {
    setChoices((old) => ({ ...old, [id]: value }));
    if (persist) persistCollapse(id, value);
  };
  const hero = cuts.find((cut) => !cut.stale && cut.job.display?.hero);
  const activePin = (cut: Cut): PinnedIllustrationPlacement | undefined => {
    const pinned = cut.job.display?.pinned?.[mode];
    return pinned && contentHash && pinned.contentHash === contentHash ? pinned : undefined;
  };
  const candidateAnchor = (cut: Cut) => {
    if (cut.stale || cut === hero || !cut.job.target) return null;
    return mode === 'original'
      ? cut.job.target.endAnchor
      : cut.job.display?.translation?.textHash === translationHash
        ? (cut.job.display?.translation?.afterAnchor ?? null)
        : null;
  };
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
  const after = (cut: Cut) => {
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
  };
  const placedViaPlainExcerpt = (cut: Cut) =>
    !nativeMode &&
    canInline &&
    !cut.stale &&
    cut !== hero &&
    !activePin(cut) &&
    mode === 'original' &&
    !!cut.job.target?.endExcerpt &&
    plainExcerptResolution?.[cut.key]?.status === 'placed';
  const isPlaced = (cut: Cut) => Boolean(after(cut) || placedViaPlainExcerpt(cut));
  const placementActive = items.some(
    (item) =>
      item.sourceHash === sourceHash && item.task === 'placement' && illustrationActive(item)
  );
  const needsMapping = (cut: Cut) =>
    mode === 'translation' &&
    !cut.stale &&
    !!cut.job.target &&
    cut !== hero &&
    !activePin(cut) &&
    (cut.job.display?.translation?.textHash !== translationHash ||
      !cut.job.display?.translation?.afterAnchor);
  const placementNote = (cut: Cut) => {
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
          return '이 구간의 표·가로 카드 레이아웃을 해치지 않기 위해 본문 밖에 표시했어요.';
        return '표시 변환으로 이 구간의 본문이 달라져 문단 위치를 연결하지 못했어요.';
      }
    }
    return '이 구간의 표시용 HTML 또는 본문 변환 때문에 문단 위치를 연결하지 못했어요.';
  };
  const startPinning = (cut: Cut) => {
    if (cut.stale || !cut.job.target || !cut.job.display || !contentHash) return;
    const label = cut.job.target.focus || cut.picture?.images[0]?.caption || '선택한 삽화';
    setPinningCut({
      targetId: cut.job.target.id,
      revision: cut.job.display.revision,
      label: label.length > 40 ? `${label.slice(0, 38)}…` : label,
    });
  };
  const commitPin = async (
    placement: Omit<PinnedIllustrationPlacement, 'contentHash'> | null,
    override?: { targetId: string; revision: number }
  ) => {
    const target = override ?? pinningCut;
    if (!target || pinBusy || (!contentHash && placement !== null)) return;
    setPinBusy(true);
    try {
      await api(
        `/sources/${sourceId}/illustration-presentation`,
        {
          expectedSourceHash: sourceHash,
          expectedRevision: target.revision,
          pin: {
            targetId: target.targetId,
            mode,
            placement: placement ? { contentHash, ...placement } : null,
          },
        },
        'PATCH'
      );
      setPinningCut(null);
      await refresh();
    } catch (error) {
      onError(toUiMessage(error, '삽화 위치를 저장하지 못했어요.'));
    } finally {
      setPinBusy(false);
    }
  };
  const canPinCut = (cut: Cut) =>
    canInline && !cut.stale && !!cut.job.target && !!cut.job.display && !!contentHash;
  const renderCut = (cut: Cut) => (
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
  );
  const fallback = cuts.filter((cut) => cut !== hero && !isPlaced(cut));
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
    inline: (anchor: string) => {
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
    inlineByKey: (key: string) => {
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
    footer: fallback.length ? (
      <details className="illustration-supplement" data-testid="illustration-supplement">
        <summary>
          {`본문 밖 삽화 ${fallback.length}컷${String(fallback.some((cut) => ['failed', 'interrupted'].includes(cut.job.status))) === 'true' ? ', 확인할 작업 있음' : ''}`}
        </summary>
        {fallback.some(needsMapping) && (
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

function useIllustrationAction({ refresh, onError }: Actions) {
  const action = useAction();
  const act = async (
    path: string,
    body: unknown = {},
    method = 'POST',
    onAccepted?: () => void,
    onRejected?: (error: string | null) => void
  ) => {
    let accepted = false;
    await action.run(
      async () => {
        try {
          await api(path, body, method);
          accepted = true;
          onAccepted?.();
          await refresh();
        } catch (cause) {
          await refresh().catch(() => undefined);
          throw cause;
        }
      },
      {
        onError: (message) => {
          (accepted ? onError : (onRejected ?? onError))(message);
        },
      }
    );
  };
  return { busy: action.busy, act };
}
function TaskButtons({
  job,
  busy,
  act,
  onRedraw,
}: {
  job: Illustration;
  busy: boolean;
  act: (path: string) => Promise<void>;
  onRedraw?: (opener: HTMLButtonElement) => void;
}) {
  return (
    <div className="illustration-actions">
      {illustrationActive(job) && (
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => void act(`/illustrations/${job.id}/cancel`)}
        >
          <StopIcon size={16} aria-hidden="true" />
          {'취소'}
        </button>
      )}
      {illustrationReconcilable(job) && (
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => void act(`/illustrations/${job.id}/reconcile`)}
          title={'이미 접수된 결과만 읽어요. 새로 그리지 않아요.'}
        >
          {'결과 확인'}
        </button>
      )}
      {job.error === 'ILLUSTRATION_CODEX_CONTENT_BLOCKED' && job.target && onRedraw && (
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={(event) => onRedraw(event.currentTarget)}
        >
          {'현재 프리셋으로 다시 그리기'}
        </button>
      )}
      {illustrationRetryable(job) && (
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => void act(`/illustrations/${job.id}/retry`)}
          title={'새 요청이 전송되며 사용량이 추가될 수 있어요.'}
        >
          <RefreshIcon size={16} aria-hidden="true" />
          {'다시 요청'}
        </button>
      )}
    </div>
  );
}
function IllustrationTask({ job, refresh, onError }: Actions & { job: Illustration }) {
  const { busy, act } = useIllustrationAction({ refresh, onError });
  const active = illustrationActive(job);
  return (
    <div
      className="illustration-task"
      data-testid="illustration-task"
      data-task={job.task}
      data-status={job.status}
    >
      <p role={active ? 'status' : 'alert'}>
        {active && <RunningIcon size={16} aria-hidden="true" className="activity-spinner" />}
        {illustrationSkipped(job)
          ? `삽화 생략: ${job.diagnostic?.skipped ?? ''}`
          : active
            ? job.status === 'queued'
              ? job.task === 'placement'
                ? '번역 위치 연결을 기다리고 있어요.'
                : '그릴 장면을 고를 차례를 기다리고 있어요.'
              : job.task === 'placement'
                ? '번역문 속 삽화 위치를 연결하고 있어요.'
                : '그릴 장면을 고르고 있어요.'
            : illustrationErrorMessage(job.error)}
      </p>
      <TaskButtons job={job} busy={busy} act={act} />
      {!active && (
        <DeleteButton
          path={`/illustrations/${job.id}`}
          title={'이 삽화 작업 기록'}
          label={'작업 기록 삭제'}
          description={'이 작업 기록을 삭제해요.'}
          iconOnly
          onDeleted={refresh}
          onError={onError}
        />
      )}
    </div>
  );
}
function IllustrationFigure({ image, focus }: { image: IllustrationImage; focus?: string }) {
  const [expanded, setExpanded] = useState(false);
  const caption = image.caption || focus;
  return (
    <>
      <figure>
        <button
          type="button"
          className="illustration-preview-trigger"
          title={'삽화 크게 보기'}
          aria-label={'삽화 크게 보기'}
          onClick={() => setExpanded(true)}
        >
          <img
            src={image.url}
            alt={caption || '장면 삽화'}
            width={image.width}
            height={image.height}
            loading="lazy"
          />
        </button>
        {caption && <figcaption>{caption}</figcaption>}
      </figure>
      {expanded && (
        <Dialog
          open={expanded}
          onClose={() => setExpanded(false)}
          title={'삽화 크게 보기'}
          className="illustration-lightbox"
          wide
        >
          <figure>
            <img
              src={image.url}
              alt={caption || '장면 삽화'}
              width={image.width}
              height={image.height}
            />
            {caption && <figcaption>{caption}</figcaption>}
          </figure>
        </Dialog>
      )}
    </>
  );
}
function InspectorBlock({ title, text, note }: { title: string; text: string; note?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <div className="illustration-inspector-head">
        <h4>{title}</h4>
        <button
          type="button"
          className="secondary illustration-inspector-copy"
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? '복사됨' : '복사'}
        </button>
      </div>
      <pre>{note ? `${text}\n${note}` : text}</pre>
    </>
  );
}
const IMG2IMG_TIERS = [
  { strength: 0.35, label: '미세 교정 (0.35)' },
  { strength: 0.55, label: '표정·복장 (0.55)' },
  { strength: 0.72, label: '구도 유지 (0.72)' },
] as const;

function IllustrationCard({
  cut,
  placementNote,
  hero,
  placed,
  pinned,
  canPin,
  pinBusy,
  onStartPin,
  onClearPin,
  collapsed,
  onCollapse,
  refresh,
  onError,
}: Actions & {
  cut: Cut;
  placementNote?: string;
  hero: boolean;
  placed: boolean;
  pinned: boolean;
  canPin: boolean;
  pinBusy: boolean;
  onStartPin: () => void;
  onClearPin: () => void;
  collapsed: boolean;
  onCollapse: (value: boolean, persist?: boolean) => void;
}) {
  const { job, picture, stale } = cut;
  const queryClient = useQueryClient();
  const { botId } = useSourceReaderEnv();
  const active = illustrationActive(job);
  const [redrawOpen, setRedrawOpen] = useState(false);
  const [changeRequest, setChangeRequest] = useState('');
  const [keepSeed, setKeepSeed] = useState(false);
  const [aspectOverride, setAspectOverride] = useState<'' | IllustrationAspectSizeId>('');
  const [presetId, setPresetId] = useState('');
  const [presetPickerOpen, setPresetPickerOpen] = useState(false);
  useEffect(() => {
    if (!redrawOpen) setPresetPickerOpen(false);
  }, [redrawOpen]);
  const [directingMode, setDirectingMode] = useState<'' | IllustrationDirectingMode>('');
  const [reusePrompt, setReusePrompt] = useState(false);
  const [useImg2Img, setUseImg2Img] = useState(false);
  const [img2imgStrength, setImg2ImgStrength] = useState<number>(0.55);
  const [redrawError, setRedrawError] = useState<string | null>(null);
  const redrawOpener = useRef<HTMLElement | null>(null);
  const openRedraw = (opener: HTMLElement) => {
    redrawOpener.current = opener;
    setRedrawError(null);
    setKeepSeed(false);
    setAspectOverride('');
    setPresetId('');
    setDirectingMode('');
    setReusePrompt(false);
    setUseImg2Img(false);
    setImg2ImgStrength(0.55);
    setRedrawOpen(true);
  };
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [promoteRole, setPromoteRole] = useState<IllustrationReferenceRole>('character');
  const [promoteProfileId, setPromoteProfileId] = useState('');
  const [promoteOutfitValue, setPromoteOutfitValue] = useState('');
  const [promoteCrop, setPromoteCrop] = useState<IllustrationCropRect | undefined>(undefined);
  const [promoteCropOpen, setPromoteCropOpen] = useState(false);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [promoteNotice, setPromoteNotice] = useState<string | null>(null);
  const promoteAction = useAction();
  const openPromote = () => {
    setPromoteError(null);
    setPromoteRole('character');
    setPromoteProfileId('');
    setPromoteOutfitValue('');
    setPromoteCrop(undefined);
    setPromoteOpen(true);
  };
  const { busy, act } = useIllustrationAction({ refresh, onError });
  const element = useRef<HTMLElement>(null);
  const [ready, setReady] = useState(!!picture?.images.length);
  const [detailTarget, setDetailTarget] = useState<'job' | 'picture' | null>(null);
  const detailOpen = detailTarget !== null;
  const detailJob = detailTarget === 'picture' && picture ? picture : job;
  useLayoutEffect(() => {
    if (ready || !picture?.images.length) return;
    const node = element.current;
    const scrollport = readingScrollport(node);
    if (
      node &&
      scrollport &&
      node.getBoundingClientRect().bottom < scrollport.getBoundingClientRect().top
    )
      onCollapse(true, false);
    setReady(true);
  }, [ready, picture?.images.length, onCollapse]);
  const detailQuery = useQuery<IllustrationDetail>({
    queryKey: queryKeys.illustrationDetail(
      detailJob.id,
      `${detailJob.status}:${detailJob.updatedAt}`
    ),
    queryFn: ({ signal }) =>
      api<IllustrationDetail>(`/illustrations/${detailJob.id}`, undefined, 'GET', signal),
    enabled: detailOpen,
  });
  const presetsQuery = useQuery<IllustrationPresetCatalog>({
    queryKey: queryKeys.illustrationPresets,
    queryFn: ({ signal }) =>
      api<IllustrationPresetCatalog>('/illustration-presets', undefined, 'GET', signal),
    enabled: redrawOpen,
  });
  const promoteReferencesQuery = useQuery<IllustrationReferences>({
    queryKey: queryKeys.illustrationReferences(job.chatId),
    queryFn: ({ signal }) =>
      api<IllustrationReferences>(
        `/chats/${encodeURIComponent(job.chatId)}/illustration-references`,
        undefined,
        'GET',
        signal
      ),
    enabled: promoteOpen,
  });
  const presetScope = { chatId: job.chatId, botId };
  const effectivePreset = presetsQuery.data
    ? resolveEffectiveIllustrationPreset(presetsQuery.data, presetScope)
    : null;
  const selectedPresetValid =
    !presetId ||
    !presetsQuery.data ||
    presetsQuery.data.presets.some((item) => item.id === presetId);
  useEffect(() => {
    if (!selectedPresetValid) setPresetId('');
  }, [selectedPresetValid]);
  const effectivePresetId = selectedPresetValid ? presetId : '';
  const targetPreset = effectivePresetId
    ? presetsQuery.data?.presets.find((item) => item.id === effectivePresetId)
    : effectivePreset?.preset;
  const targetGenerator = targetPreset?.generator ?? picture?.generator ?? job.generator;
  const canImg2Img = !!picture?.images.length && targetGenerator === 'novelai';
  const promoteProfiles = promoteReferencesQuery.data?.characterProfiles ?? [];
  const promoteOutfitOptions = promoteProfiles.flatMap((profile) =>
    (profile.outfits ?? []).map((slot) => ({
      value: `${profile.id}::${slot.id}`,
      label: `${profile.name} · ${slot.label}`,
    }))
  );
  const currentPresetOptionLabel = effectivePreset?.preset
    ? `현재 적용: ${illustrationPresetTitle(effectivePreset.preset)} (${ILLUSTRATION_GENERATOR_META[effectivePreset.preset.generator].shortLabel})`
    : presetsQuery.data
      ? '적용된 기본 프리셋 없음 (선택 필요)'
      : '현재 적용 프리셋';
  const missingEffectivePreset =
    !!presetsQuery.data && !effectivePreset?.preset && !effectivePresetId;
  const detail = detailOpen ? (detailQuery.data ?? null) : null;
  const detailError = detailOpen && detailQuery.error ? toUiMessage(detailQuery.error) : null;
  const currentSeed =
    picture?.diagnostic?.compiled?.seed ??
    picture?.diagnostic?.novelai?.seed ??
    job.diagnostic?.compiled?.seed ??
    job.diagnostic?.novelai?.seed;
  const imagesId = `illustration-images-${cut.key}`;
  return (
    <article
      ref={element}
      className={`illustration illustration-cut${collapsed ? ' is-collapsed' : ''}`}
      data-testid="illustration"
      data-illustration-id={job.id}
      data-target-id={cut.key}
      data-status={job.status}
    >
      <div className="illustration-head">
        <span className="illustration-title">
          {hero && <strong>{'대표 삽화'}</strong>}
          {stale && <small>{'수정 전 원문의 삽화'}</small>}
          {collapsed && <span>{job.target?.focus || picture?.images[0]?.caption}</span>}
        </span>
        <div className="illustration-actions">
          {picture && (
            <button type="button" className="quiet" onClick={() => setDetailTarget('picture')}>
              {'프롬프트'}
            </button>
          )}
          <button
            type="button"
            className="quiet"
            aria-expanded={!collapsed}
            aria-controls={imagesId}
            onClick={() => onCollapse(!collapsed)}
          >
            {collapsed ? '펼치기' : '접기'}
          </button>
          <ActionMenu label={'삽화 작업 메뉴'} placement="bottom" viewport>
            {!stale && job.target && (
              <div className="action-menu-group">
                {!stale && job.target && job.display && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy || pinBusy}
                    onClick={() =>
                      void act(
                        `/sources/${job.sourceRevision}/illustration-presentation`,
                        {
                          expectedSourceHash: job.sourceHash,
                          expectedRevision: job.display!.revision,
                          heroTargetId: hero ? null : job.target!.id,
                        },
                        'PATCH'
                      )
                    }
                  >
                    {hero ? '본문 위치로 보내기' : '대표 삽화로 지정'}
                  </button>
                )}
                {canPin && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy || pinBusy}
                    onClick={(event) => {
                      const menu = event.currentTarget.closest('details');
                      if (menu) menu.open = false;
                      onStartPin();
                    }}
                  >
                    {placed || hero ? '문단 위치 옮기기' : '본문 위치 지정'}
                  </button>
                )}
                {canPin && pinned && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy || pinBusy}
                    onClick={(event) => {
                      const menu = event.currentTarget.closest('details');
                      if (menu) menu.open = false;
                      onClearPin();
                    }}
                  >
                    {'자동 위치로 되돌리기'}
                  </button>
                )}
                {!stale && job.target && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy || active}
                    onClick={(event) =>
                      openRedraw(
                        event.currentTarget.closest('details')?.querySelector('summary') ??
                          event.currentTarget
                      )
                    }
                  >
                    {'현재 설정으로 다시 그리기'}
                  </button>
                )}
              </div>
            )}
            <div className="action-menu-group">
              {picture?.images.length && !active ? (
                <button type="button" className="secondary" disabled={busy} onClick={openPromote}>
                  {'레퍼런스로 승격'}
                </button>
              ) : null}
              <button type="button" className="secondary" onClick={() => setDetailTarget('job')}>
                {'생성 상세'}
              </button>
            </div>
            {!active && (
              <div className="action-menu-group">
                <DeleteButton
                  path={`/illustrations/${job.id}`}
                  title={job.target?.focus || picture?.images[0]?.caption || '이 삽화'}
                  label={'삽화 삭제'}
                  description={'이 컷의 그림과 생성 기록을 삭제해요.'}
                  disabled={busy}
                  onDeleted={refresh}
                  onError={onError}
                />
              </div>
            )}
          </ActionMenu>
        </div>
      </div>
      {placementNote && (
        <div className="illustration-placement-row">
          <p className="illustration-placement-note">{placementNote}</p>
          {canPin && !hero && !placed && (
            <button
              type="button"
              className="secondary"
              disabled={busy || pinBusy}
              onClick={onStartPin}
            >
              {'본문 위치 지정'}
            </button>
          )}
        </div>
      )}
      {(active || job.status !== 'completed') && (
        <div className="illustration-state">
          <p
            className={active ? 'illustration-progress' : 'error'}
            role={active ? 'status' : 'alert'}
          >
            {active && <RunningIcon size={16} aria-hidden="true" className="activity-spinner" />}
            {active
              ? job.status === 'queued'
                ? '그릴 차례를 기다리고 있어요.'
                : job.diagnostic?.stage === 'content-check'
                  ? '이미지 요청을 확인하고 있어요.'
                  : job.diagnostic?.stage === 'prompt'
                    ? '이 순간의 그림 설명을 준비하고 있어요.'
                    : job.diagnostic?.stage === 'store'
                      ? '완성된 그림을 저장하고 있어요.'
                      : job.diagnostic?.stage === 'reconcile'
                        ? '생성된 결과를 확인하고 있어요.'
                        : '이 순간을 그리고 있어요.'
              : illustrationErrorMessage(job.error)}
          </p>
          <TaskButtons job={job} busy={busy} act={act} onRedraw={openRedraw} />
        </div>
      )}
      {illustrationSkipped(job) && (
        <p className="muted">{`삽화 생략: ${job.diagnostic?.skipped ?? ''}`}</p>
      )}
      <div id={imagesId} hidden={collapsed}>
        {picture && ready && (
          <div className="illustration-images">
            <IllustrationFigure image={picture.images[0]} focus={job.target?.focus} />
          </div>
        )}
        <TransientNotice content={promoteNotice} />
        {picture && ready && picture.images.length > 1 && (
          <details className="illustration-variations">
            <summary>{`같은 순간의 다른 결과 ${picture.images.length - 1}장`}</summary>
            <div className="illustration-images">
              {picture.images.slice(1).map((image) => (
                <IllustrationFigure key={image.id} image={image} focus={job.target?.focus} />
              ))}
            </div>
          </details>
        )}
      </div>
      {redrawOpen && (
        <Dialog
          open={redrawOpen}
          onClose={() => {
            if (!busy) {
              setRedrawOpen(false);
              queueMicrotask(() => redrawOpener.current?.focus());
            }
          }}
          onAfterClose={() => redrawOpener.current?.focus()}
          title={'현재 설정으로 다시 그리기'}
        >
          <label>
            {'변경 요청 (선택)'}
            <textarea
              rows={3}
              maxLength={8000}
              value={changeRequest}
              disabled={busy}
              onChange={(event) => {
                const next = event.target.value;
                setChangeRequest(next);
                if (next.trim()) setReusePrompt(false);
              }}
            />
          </label>
          <fieldset className="illustration-reroll-options" disabled={busy}>
            <label>
              {'비율 변경'}
              <select
                aria-label={'리롤 비율 변경'}
                value={aspectOverride}
                onChange={(event) => {
                  const next = event.target.value as '' | IllustrationAspectSizeId;
                  setAspectOverride(next);
                  if (next && !changeRequest.trim()) setReusePrompt(true);
                }}
              >
                <option value="">{'원래 비율 유지'}</option>
                {ILLUSTRATION_ASPECT_SIZES.map((size) => (
                  <option key={size.id} value={size.id}>
                    {size.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="illustration-reroll-field">
              <span>{'화풍 프리셋'}</span>
              <div className="illustration-preset-select-row">
                <select
                  aria-label={'리롤 화풍 프리셋'}
                  value={effectivePresetId}
                  onChange={(event) => {
                    const next = event.target.value;
                    setPresetId(next);
                    if (next && !changeRequest.trim()) setReusePrompt(true);
                  }}
                >
                  <option value="">{currentPresetOptionLabel}</option>
                  {illustrationPresetSelectGroups(presetsQuery.data).map((group) => (
                    <optgroup key={group.key} label={group.label}>
                      {group.presets.map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          {`${illustrationPresetTitle(preset)} (${ILLUSTRATION_GENERATOR_META[preset.generator].shortLabel})`}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                <button
                  type="button"
                  className="secondary illustration-preset-browse-btn"
                  aria-label={'리롤 화풍 프리셋 찾아보기'}
                  title={'폴더와 종류별로 프리셋 찾아보기'}
                  disabled={busy}
                  onPointerEnter={() => IllustrationPresetPicker.preload()}
                  onClick={() => setPresetPickerOpen(true)}
                >
                  <SlidersHorizontal size={15} aria-hidden="true" />
                </button>
              </div>
              {missingEffectivePreset && (
                <p className="illustration-preset-missing-note">
                  {'적용된 기본 프리셋이 없어요. 다시 그릴 프리셋을 골라 주세요.'}
                </p>
              )}
            </div>
            <label>
              {'연출 모드'}
              <select
                aria-label={'리롤 연출 모드'}
                value={directingMode}
                onChange={(event) =>
                  setDirectingMode(event.target.value as '' | IllustrationDirectingMode)
                }
              >
                <option value="">{'현재/프리셋 기본'}</option>
                <option value="standard">{'표준 (Standard)'}</option>
                <option value="pov">{'1인칭 시점 (POV)'}</option>
                <option value="ensemble">{'군상·다인물 (Ensemble)'}</option>
                <option value="comic">{'만화·말풍선 (Comic)'}</option>
              </select>
            </label>
          </fieldset>
          <div className="illustration-reroll-checks">
            <label className="illustration-reroll-check">
              <input
                type="checkbox"
                aria-label={'시드 고정'}
                checked={keepSeed}
                disabled={busy || currentSeed === undefined}
                onChange={(event) => {
                  setKeepSeed(event.target.checked);
                  if (event.target.checked && !changeRequest.trim()) setReusePrompt(true);
                }}
              />
              <span>
                {currentSeed !== undefined ? `시드 고정 (${currentSeed})` : '시드 고정 (시드 없음)'}
              </span>
            </label>
            <label className="illustration-reroll-check">
              <input
                type="checkbox"
                aria-label={'프롬프트 재사용'}
                checked={reusePrompt && !changeRequest.trim()}
                disabled={busy || !!changeRequest.trim()}
                onChange={(event) => setReusePrompt(event.target.checked)}
              />
              <span>{'프롬프트 재사용 (AI 재작성 생략)'}</span>
            </label>
            {canImg2Img && (
              <label className="illustration-reroll-check">
                <input
                  type="checkbox"
                  aria-label={'현재 구도 유지 (img2img)'}
                  checked={useImg2Img}
                  disabled={busy}
                  onChange={(event) => setUseImg2Img(event.target.checked)}
                />
                <span>{'현재 구도 유지 (img2img)'}</span>
              </label>
            )}
          </div>
          {canImg2Img && useImg2Img && (
            <div className="illustration-img2img-panel">
              <div
                className="illustration-img2img-tiers"
                role="group"
                aria-label={'구도 변화 강도'}
              >
                {IMG2IMG_TIERS.map((tier) => (
                  <button
                    key={tier.strength}
                    type="button"
                    className={img2imgStrength === tier.strength ? 'primary' : 'secondary'}
                    aria-pressed={img2imgStrength === tier.strength}
                    disabled={busy}
                    onClick={() => setImg2ImgStrength(tier.strength)}
                  >
                    {tier.label}
                  </button>
                ))}
              </div>
              <p className="illustration-img2img-note">
                {'낮을수록 원본 그림에 가깝고, 높을수록 구도만 남기고 새로 그려요.'}
              </p>
            </div>
          )}
          {redrawError && (
            <p className="error" role="alert">
              {redrawError}
            </p>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => setRedrawOpen(false)}
            >
              {'닫기'}
            </button>
            <button
              type="button"
              disabled={busy || missingEffectivePreset}
              onClick={() => {
                const trimmedChange = changeRequest.trim();
                const body = {
                  ...(trimmedChange ? { changeRequest: trimmedChange } : {}),
                  ...(keepSeed ? { keepSeed: true } : {}),
                  ...(aspectOverride ? { aspectOverride } : {}),
                  ...(effectivePresetId ? { presetId: effectivePresetId } : {}),
                  ...(directingMode ? { directingMode } : {}),
                  ...(!trimmedChange && reusePrompt ? { reusePrompt: true } : {}),
                  ...(canImg2Img && useImg2Img ? { img2imgStrength } : {}),
                };
                void act(
                  `/illustrations/${picture?.id ?? job.id}/regenerate`,
                  body,
                  'POST',
                  () => {
                    setRedrawOpen(false);
                    setChangeRequest('');
                    setKeepSeed(false);
                    setAspectOverride('');
                    setPresetId('');
                    setDirectingMode('');
                    setReusePrompt(false);
                    setUseImg2Img(false);
                    setImg2ImgStrength(0.55);
                  },
                  setRedrawError
                );
              }}
            >
              {busy ? '예약 중…' : '현재 설정으로 다시 그리기'}
            </button>
          </div>
        </Dialog>
      )}
      {promoteOpen && (
        <Dialog
          open={promoteOpen}
          onClose={() => {
            if (!promoteAction.busy) setPromoteOpen(false);
          }}
          title={'레퍼런스로 승격'}
          className="illustration-promote-dialog"
        >
          {picture?.images[0] && (
            <div className="illustration-promote-preview">
              <img src={picture.images[0].url} alt={picture.images[0].caption || '승격할 삽화'} />
              <div className="illustration-promote-preview-actions">
                <button
                  type="button"
                  className={promoteCrop ? 'primary' : 'secondary'}
                  disabled={promoteAction.busy}
                  onClick={() => setPromoteCropOpen(true)}
                >
                  <Crop size={15} aria-hidden="true" />
                  {promoteCrop ? '크롭됨 (영역 변경)' : '영역 크롭 (선택)'}
                </button>
                <p className="illustration-promote-note">
                  {'이 컷을 채팅 참고 이미지로 등록해 다음 생성에서 일관성을 유지해요.'}
                </p>
              </div>
            </div>
          )}
          <div className="illustration-promote-roles" role="group" aria-label={'승격할 참고 역할'}>
            {(
              [
                { value: 'character', label: '캐릭터 디자인' },
                { value: 'outfit', label: '의상 (V5)' },
                { value: 'style', label: '그림체' },
              ] as const
            ).map((item) => (
              <button
                key={item.value}
                type="button"
                className={promoteRole === item.value ? 'primary' : 'secondary'}
                aria-pressed={promoteRole === item.value}
                disabled={promoteAction.busy}
                onClick={() => setPromoteRole(item.value)}
              >
                {item.label}
              </button>
            ))}
          </div>
          {promoteRole === 'character' && promoteProfiles.length > 0 && (
            <label className="illustration-promote-field">
              {'연결할 인물 (선택)'}
              <select
                aria-label={'연결할 인물'}
                value={promoteProfileId}
                disabled={promoteAction.busy}
                onChange={(event) => setPromoteProfileId(event.target.value)}
              >
                <option value="">{'일반 캐릭터 레퍼런스로만 추가'}</option>
                {promoteProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {promoteRole === 'outfit' && promoteOutfitOptions.length > 0 && (
            <label className="illustration-promote-field">
              {'연결할 의상 슬롯 (선택)'}
              <select
                aria-label={'연결할 의상 슬롯'}
                value={promoteOutfitValue}
                disabled={promoteAction.busy}
                onChange={(event) => setPromoteOutfitValue(event.target.value)}
              >
                <option value="">{'일반 의상 레퍼런스로만 추가'}</option>
                {promoteOutfitOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {promoteError && (
            <p className="error" role="alert">
              {promoteError}
            </p>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={promoteAction.busy}
              onClick={() => setPromoteOpen(false)}
            >
              {'닫기'}
            </button>
            <button
              type="button"
              className="primary"
              disabled={promoteAction.busy || !picture?.images[0]}
              onClick={() => {
                if (!picture?.images[0]) return;
                const [outfitProfileId, outfitId] =
                  promoteRole === 'outfit' && promoteOutfitValue
                    ? promoteOutfitValue.split('::')
                    : [];
                const targetProfileId =
                  promoteRole === 'character'
                    ? promoteProfileId || undefined
                    : outfitProfileId || undefined;
                void promoteAction.run(
                  async () => {
                    setPromoteError(null);
                    await api(
                      `/illustrations/${picture.id}/promote-reference`,
                      {
                        imageId: picture.images[0].id,
                        role: promoteRole,
                        ...(targetProfileId ? { profileId: targetProfileId } : {}),
                        ...(outfitId ? { outfitId } : {}),
                        ...(promoteCrop ? { crop: promoteCrop } : {}),
                      },
                      'POST'
                    );
                    await queryClient.invalidateQueries({
                      queryKey: queryKeys.illustrationReferences(job.chatId),
                    });
                    setPromoteOpen(false);
                    setPromoteNotice('이 컷을 삽화 참고 이미지로 승격했어요.');
                  },
                  { onError: setPromoteError }
                );
              }}
            >
              {promoteAction.busy ? '승격 중…' : '레퍼런스로 승격'}
            </button>
          </div>
        </Dialog>
      )}
      {promoteCropOpen && picture?.images[0] && (
        <IllustrationCropDialog
          open={promoteCropOpen}
          imageUrl={picture.images[0].url}
          imageTitle={picture.images[0].caption || '생성 삽화'}
          initialCrop={promoteCrop}
          onApply={setPromoteCrop}
          onClose={() => setPromoteCropOpen(false)}
        />
      )}
      {presetPickerOpen && (
        <IllustrationPresetPicker
          open={presetPickerOpen}
          mode="pick"
          title={'리롤 화풍 프리셋 선택'}
          scope={presetScope}
          selectedPresetId={effectivePresetId}
          onPick={(nextId) => {
            setPresetId(nextId);
            if (nextId && !changeRequest.trim()) setReusePrompt(true);
          }}
          onClose={() => setPresetPickerOpen(false)}
        />
      )}
      {detailOpen && (
        <Dialog
          open={detailOpen}
          onClose={() => setDetailTarget(null)}
          title={'삽화 생성 상세'}
          className="source-info-dialog"
        >
          {detailError ? (
            <LoadingState presentation="inline" loading={false} error={detailError} />
          ) : detail ? (
            <div className="illustration-diagnostic">
              <p>
                {`${illustrationGeneratorLabels[detail.generator] ?? '가져온 삽화'}, ${String(detail.origin) === 'automatic' ? '자동' : '직접 요청'}, ${detail.attempt}번째 시도`}
              </p>
              {detail.diagnostic?.compiled && (
                <div className="illustration-inspector-meta" aria-label={'컴파일 요약'}>
                  {detail.diagnostic.compiled.model && (
                    <span className="illustration-inspector-chip">
                      {detail.diagnostic.compiled.model}
                    </span>
                  )}
                  {detail.diagnostic.compiled.width && detail.diagnostic.compiled.height && (
                    <span className="illustration-inspector-chip">
                      {`${detail.diagnostic.compiled.width}×${detail.diagnostic.compiled.height}`}
                    </span>
                  )}
                  <span className="illustration-inspector-chip">
                    {`연출: ${illustrationDirectingModeLabels[detail.diagnostic.compiled.directingMode]}`}
                  </span>
                  {detail.diagnostic.compiled.seed !== undefined && (
                    <span className="illustration-inspector-chip">
                      {`시드 ${detail.diagnostic.compiled.seed}`}
                    </span>
                  )}
                  {detail.diagnostic.compiled.seed2 !== undefined &&
                    detail.diagnostic.compiled.seed2 !== detail.diagnostic.compiled.seed && (
                      <span className="illustration-inspector-chip">
                        {`시드2 ${detail.diagnostic.compiled.seed2}`}
                      </span>
                    )}
                  {detail.diagnostic.compiled.references ? (
                    <span className="illustration-inspector-chip">
                      {`참조 ${detail.diagnostic.compiled.references}장`}
                    </span>
                  ) : null}
                  {detail.diagnostic.compiled.reusedPrompt && (
                    <span className="illustration-inspector-chip">{'프롬프트 재사용'}</span>
                  )}
                  {detail.diagnostic.compiled.img2imgStrength !== undefined && (
                    <span className="illustration-inspector-chip">
                      {`구도 유지 (${detail.diagnostic.compiled.img2imgStrength})`}
                    </span>
                  )}
                </div>
              )}
              {detail.error && <p>{`오류 코드: ${detail.error}`}</p>}
              {detail.modelTitle && (
                <p className="ui-meta-row">
                  <span>{detail.generator === 'codex' ? '모델' : '프롬프트 모델'}</span>
                  <span>{detail.modelTitle}</span>
                </p>
              )}
              {detail.usage && <IllustrationUsageLine usage={detail.usage} />}
              {detail.preset && (
                <p>
                  {`프리셋: ${illustrationPresetTitle(detail.preset)}, 수정 번호 ${detail.preset.revision}`}
                </p>
              )}
              {detail.diagnostic?.contentCheck && (
                <p>
                  {`사전 판단, ${
                    detail.diagnostic.contentCheck.status === 'blocked'
                      ? '차단됨 (Codex 이미지 요청 미전송)'
                      : detail.diagnostic.contentCheck.status === 'allowed'
                        ? '통과'
                        : '미확인 (프로바이더가 판단)'
                  }${
                    detail.diagnostic.contentCheck.code
                      ? ` (${detail.diagnostic.contentCheck.code})`
                      : ''
                  }`}
                </p>
              )}
              {detail.diagnostic?.codex?.unavailableReason && (
                <p>{`Codex 응답: ${detail.diagnostic.codex.unavailableReason}`}</p>
              )}
              {(detail.diagnostic?.compiled || detail.diagnostic?.prompt) && (
                <>
                  <InspectorBlock
                    title={
                      detail.generator === 'codex'
                        ? '프롬프트 모델이 작성한 초안'
                        : '최종 긍정 프롬프트'
                    }
                    text={
                      detail.diagnostic.compiled?.prompt ?? detail.diagnostic.prompt?.prompt ?? ''
                    }
                  />
                  {(detail.diagnostic.compiled?.negativePrompt ||
                    detail.diagnostic.prompt?.negativePrompt) && (
                    <InspectorBlock
                      title={'최종 네거티브'}
                      text={
                        detail.diagnostic.compiled?.negativePrompt ||
                        detail.diagnostic.prompt?.negativePrompt ||
                        ''
                      }
                    />
                  )}
                  {!!(
                    detail.diagnostic.compiled?.characters?.length ??
                    detail.diagnostic.prompt?.characters?.length
                  ) && (
                    <>
                      {(
                        detail.diagnostic.compiled?.characters ??
                        detail.diagnostic.prompt?.characters ??
                        []
                      ).map((character, index) => (
                        <InspectorBlock
                          key={`${index}:${character.prompt}`}
                          title={
                            character.position
                              ? character.position === 'auto'
                                ? `인물 ${index + 1} · 자동 배치`
                                : `인물 ${index + 1} · (${character.position.x}, ${character.position.y})`
                              : `인물 ${index + 1}`
                          }
                          text={character.prompt}
                          note={
                            character.negativePrompt ? `− ${character.negativePrompt}` : undefined
                          }
                        />
                      ))}
                    </>
                  )}
                </>
              )}
              {detail.diagnostic?.revisedPrompt && (
                <InspectorBlock
                  title={'Codex가 반환한 수정 프롬프트'}
                  text={detail.diagnostic.revisedPrompt}
                />
              )}
              {detail.diagnostic?.comfyui && (
                <pre>{JSON.stringify(detail.diagnostic.comfyui, null, 2)}</pre>
              )}
              {detail.diagnostic?.novelai && (
                <pre>{JSON.stringify(detail.diagnostic.novelai, null, 2)}</pre>
              )}
              {!!detail.diagnostic?.retries.length && (
                <p>{`자동 및 수동 재요청 ${detail.diagnostic.retries.length}회`}</p>
              )}
              {!detail.diagnostic && <p>{'저장된 추가 생성 정보가 없어요.'}</p>}
            </div>
          ) : (
            <LoadingState presentation="inline" label={'생성 정보를 불러오는 중이에요…'} />
          )}
        </Dialog>
      )}
    </article>
  );
}
