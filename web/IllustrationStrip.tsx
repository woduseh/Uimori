import { toUiMessage } from './api-errors.js';

import { LoadingState } from './LoadingState.js';
import { readingScrollport } from './theme-body-scroll.js';
import { cutsFor, type Cut } from './illustration-progress.js';
import { IllustrationUsageLine, IllustrationPlacementButton } from './IllustrationActivity.js';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Illustration, IllustrationImage, IllustrationDetail } from '../core/illustration.js';
import { RefreshIcon, RunningIcon, StopIcon } from './ui-icons.js';
import { api } from './api.js';
import { illustrationPresetTitle } from './builtin-labels.js';
import { ActionMenu } from './ActionMenu.js';
import { DeleteButton } from './DeleteButton.js';
import { Dialog } from './Dialog.js';
import {
  illustrationActive,
  illustrationErrorMessage,
  illustrationGeneratorLabels,
  illustrationReconcilable,
  illustrationRetryable,
  illustrationSkipped,
} from './illustration-labels.js';
import './illustrations.css';
import './activity-status.css';
import { readOptionalStorage } from './optional-storage.js';
import { removeRecentStorage, storageKeys, writeRecentStorage } from './storage-keys.js';

type Actions = { refresh: () => Promise<void>; onError: (error: string | null) => void };
const collapseKey = storageKeys.illustrationCollapsed;
function savedCollapse(id: string): boolean | undefined {
  const value = readOptionalStorage('local', collapseKey(id));
  return value === null ? undefined : value === 'true';
}

export function useIllustrationLayout({
  sourceId,
  sourceHash,
  illustrations,
  mode,
  translationHash,
  anchors,
  canInline,
  inlineAnchors,
  defaultCollapsed = false,
  refresh,
  onError,
}: Actions & {
  sourceId: string;
  sourceHash: string;
  illustrations: Illustration[];
  mode: 'original' | 'translation';
  translationHash?: string;
  anchors: string[];
  canInline: boolean;
  inlineAnchors?: string[];
  defaultCollapsed?: boolean;
}) {
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  const items = illustrations.filter((item) => item.sourceRevision === sourceId);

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
  const after = (cut: Cut) => {
    if (!canInline || cut.stale || cut === hero || !cut.job.target) return null;
    const anchor =
      mode === 'original'
        ? cut.job.target.endAnchor
        : cut.job.display?.translation?.textHash === translationHash
          ? cut.job.display?.translation?.afterAnchor
          : null;
    return anchor && anchors.includes(anchor) && (!inlineAnchors || inlineAnchors.includes(anchor))
      ? anchor
      : null;
  };
  const placementActive = items.some(
    (item) =>
      item.sourceHash === sourceHash && item.task === 'placement' && illustrationActive(item)
  );
  const needsMapping = (cut: Cut) =>
    mode === 'translation' &&
    !cut.stale &&
    !!cut.job.target &&
    cut !== hero &&
    (cut.job.display?.translation?.textHash !== translationHash ||
      !cut.job.display?.translation?.afterAnchor);
  const placementNote = (cut: Cut) => {
    if (cut === hero || after(cut)) return undefined;
    if (cut.stale) return '원문이 수정되어 생성 당시 위치와 달라졌어요.';
    if (!cut.job.target) return '문단 위치 정보가 없는 기존 삽화예요.';
    if (needsMapping(cut))
      return placementActive
        ? '번역문에 삽화 위치를 연결하고 있어요.'
        : '번역문에서 이 장면의 위치를 찾지 못했어요. 위치만 다시 연결할 수 있어요.';
    return '이 구간의 표시용 HTML 또는 본문 변환 때문에 문단 위치를 연결하지 못했어요.';
  };
  const renderCut = (cut: Cut) => (
    <IllustrationCard
      key={cut.key}
      cut={cut}
      placementNote={placementNote(cut)}
      hero={cut === hero}
      collapsed={collapsed(cut.key)}
      onCollapse={(value, persist) => setCollapsed(cut.key, value, persist)}
      refresh={refresh}
      onError={onError}
    />
  );
  const fallback = cuts.filter((cut) => cut !== hero && !after(cut));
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
    header: items.length ? (
      <>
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
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const act = async (
    path: string,
    body: unknown = {},
    method = 'POST',
    onAccepted?: () => void,
    onRejected?: (error: string | null) => void
  ) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    let accepted = false;
    try {
      await api(path, body, method);
      accepted = true;
      onAccepted?.();
      await refresh();
    } catch (cause) {
      (accepted ? onError : (onRejected ?? onError))(toUiMessage(cause));
      await refresh().catch(() => undefined);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  return { busy, act };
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
    </>
  );
}
function IllustrationCard({
  cut,
  placementNote,
  hero,
  collapsed,
  onCollapse,
  refresh,
  onError,
}: Actions & {
  cut: Cut;
  placementNote?: string;
  hero: boolean;
  collapsed: boolean;
  onCollapse: (value: boolean, persist?: boolean) => void;
}) {
  const { job, picture, stale } = cut;
  const active = illustrationActive(job);
  const [redrawOpen, setRedrawOpen] = useState(false);
  const [changeRequest, setChangeRequest] = useState('');
  const [redrawError, setRedrawError] = useState<string | null>(null);
  const redrawOpener = useRef<HTMLElement | null>(null);
  const openRedraw = (opener: HTMLElement) => {
    redrawOpener.current = opener;
    setRedrawError(null);
    setRedrawOpen(true);
  };
  const { busy, act } = useIllustrationAction({ refresh, onError });
  const element = useRef<HTMLElement>(null);
  const [ready, setReady] = useState(!!picture?.images.length);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detail, setDetail] = useState<IllustrationDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh usage when this same job progresses or settles.
  useEffect(() => {
    if (!detailOpen) return;
    let current = true;
    setDetail(null);
    setDetailError(null);
    void api<IllustrationDetail>(`/illustrations/${job.id}`)
      .then((value) => {
        if (current) setDetail(value);
      })
      .catch((error: unknown) => {
        if (current) setDetailError(toUiMessage(error));
      });
    return () => {
      current = false;
    };
  }, [detailOpen, job.id, job.status, job.updatedAt]);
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
          <button
            type="button"
            className="quiet"
            aria-expanded={!collapsed}
            aria-controls={imagesId}
            onClick={() => onCollapse(!collapsed)}
          >
            {collapsed ? '펼치기' : '접기'}
          </button>
          <ActionMenu label={'삽화 작업 메뉴'} placement="top">
            {!stale && job.target && (
              <div className="action-menu-group">
                {!stale && job.target && job.display && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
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
              <button type="button" className="secondary" onClick={() => setDetailOpen(true)}>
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
      {placementNote && <p className="illustration-placement-note">{placementNote}</p>}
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
      <Dialog
        open={redrawOpen}
        onClose={() => {
          if (!busy) setRedrawOpen(false);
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
            onChange={(event) => setChangeRequest(event.target.value)}
          />
        </label>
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
            disabled={busy}
            onClick={() =>
              void act(
                `/illustrations/${picture?.id ?? job.id}/regenerate`,
                { changeRequest: changeRequest.trim() || undefined },
                'POST',
                () => {
                  setRedrawOpen(false);
                  setChangeRequest('');
                },
                setRedrawError
              )
            }
          >
            {busy ? '예약 중…' : '현재 설정으로 다시 그리기'}
          </button>
        </div>
      </Dialog>
      <Dialog
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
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
            {detail.diagnostic?.prompt && (
              <>
                <h4>
                  {detail.generator === 'codex' ? '프롬프트 모델이 작성한 초안' : '그림 설명'}
                </h4>
                <pre>{detail.diagnostic.prompt.prompt}</pre>
                {detail.diagnostic.prompt.negativePrompt && (
                  <pre>{detail.diagnostic.prompt.negativePrompt}</pre>
                )}
                {!!detail.diagnostic.prompt.characters?.length && (
                  <>
                    <h4>{'인물별 캡션'}</h4>
                    {detail.diagnostic.prompt.characters.map((character, index) => (
                      <pre key={`${index}:${character.prompt}`}>
                        {[
                          character.position
                            ? `${character.prompt}  (${character.position.x}, ${character.position.y})`
                            : character.prompt,
                          character.negativePrompt && `− ${character.negativePrompt}`,
                        ]
                          .filter(Boolean)
                          .join('\n')}
                      </pre>
                    ))}
                  </>
                )}
              </>
            )}
            {detail.diagnostic?.revisedPrompt && (
              <>
                <h4>{'Codex가 반환한 수정 프롬프트'}</h4>
                <pre>{detail.diagnostic.revisedPrompt}</pre>
              </>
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
    </article>
  );
}
