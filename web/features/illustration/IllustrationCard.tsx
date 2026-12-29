import { illustrationEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';
import { type ComponentProps, useLayoutEffect, useRef, useState } from 'react';
import type { Cut } from './illustration-progress.js';
import { appQueryClient, queryKeys } from '../../lib/query-client.js';
import { readingScrollport } from '../settings/theme-body-scroll.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { deferredPanel } from '../../ui/deferredPanel.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { Dialog } from '../../ui/Dialog.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { RunningIcon } from '../../ui/ui-icons.js';
import { useSourceReaderEnv } from '../reader/SourceReaderEnvContext.js';
import type {
  IllustrationDetailDialog as IllustrationDetailDialogPanel,
  IllustrationPresetPreviewAssignDialog as IllustrationPresetPreviewAssignDialogPanel,
  IllustrationPromoteDialog as IllustrationPromoteDialogPanel,
  IllustrationRedrawDialog as IllustrationRedrawDialogPanel,
} from './IllustrationCardDialogs.js';
import {
  type IllustrationActions,
  IllustrationFigure,
  TaskButtons,
  useIllustrationAction,
} from './IllustrationTaskCard.js';
import {
  illustrationActive,
  illustrationErrorMessage,
  illustrationSkipped,
} from './illustration-labels.js';

let cardDialogsModule: Promise<typeof import('./IllustrationCardDialogs.js')> | null = null;

function loadIllustrationCardDialogs() {
  if (!cardDialogsModule) {
    cardDialogsModule = import('./IllustrationCardDialogs.js').catch((error) => {
      cardDialogsModule = null;
      throw error;
    });
  }
  return cardDialogsModule;
}

const IllustrationRedrawDialog = deferredPanel<
  ComponentProps<typeof IllustrationRedrawDialogPanel>
>(
  '현재 설정으로 다시 그리기',
  async () => ({
    default: (await loadIllustrationCardDialogs()).IllustrationRedrawDialog,
  }),
  (content, props) => (
    <Dialog
      open
      title={'현재 설정으로 다시 그리기'}
      onClose={() => {
        if (!props.busy) props.onClose();
      }}
    >
      {content}
    </Dialog>
  )
);

const IllustrationPromoteDialog = deferredPanel<
  ComponentProps<typeof IllustrationPromoteDialogPanel>
>(
  '레퍼런스로 승격',
  async () => ({
    default: (await loadIllustrationCardDialogs()).IllustrationPromoteDialog,
  }),
  (content, props) => (
    <Dialog
      open
      title={'레퍼런스로 승격'}
      onClose={props.onClose}
      className="illustration-promote-dialog"
    >
      {content}
    </Dialog>
  )
);

const IllustrationDetailDialog = deferredPanel<
  ComponentProps<typeof IllustrationDetailDialogPanel>
>(
  '삽화 생성 상세',
  async () => ({
    default: (await loadIllustrationCardDialogs()).IllustrationDetailDialog,
  }),
  (content, props) => (
    <Dialog open title={'삽화 생성 상세'} onClose={props.onClose} className="source-info-dialog">
      {content}
    </Dialog>
  )
);

const IllustrationPresetPreviewAssignDialog = deferredPanel<
  ComponentProps<typeof IllustrationPresetPreviewAssignDialogPanel>
>(
  '프리셋 미리보기로 등록',
  async () => ({
    default: (await loadIllustrationCardDialogs()).IllustrationPresetPreviewAssignDialog,
  }),
  (content, props) => (
    <Dialog open title={'프리셋 미리보기로 등록'} onClose={props.onClose}>
      {content}
    </Dialog>
  )
);

function preloadIllustrationCardDialogs() {
  IllustrationRedrawDialog.preload();
  IllustrationPromoteDialog.preload();
  IllustrationPresetPreviewAssignDialog.preload();
  IllustrationDetailDialog.preload();
}

function illustrationDownloadExtension(mime: string): string {
  const normalized = mime.toLowerCase();
  if (normalized.includes('webp')) return 'webp';
  if (normalized.includes('jpeg') || normalized.includes('jpg')) return 'jpg';
  return 'png';
}

function triggerIllustrationDownload(url: string, filename: string) {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
}

export function IllustrationCard({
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
}: IllustrationActions & {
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
  const { botId } = useSourceReaderEnv();
  const active = illustrationActive(job);
  const [redrawOpen, setRedrawOpen] = useState(false);
  const [changeRequest, setChangeRequest] = useState('');
  const redrawOpener = useRef<HTMLElement | null>(null);
  const openRedraw = (opener: HTMLElement) => {
    redrawOpener.current = opener;
    setRedrawOpen(true);
  };
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [previewAssignOpen, setPreviewAssignOpen] = useState(false);
  const [promoteNotice, setPromoteNotice] = useState<string | null>(null);
  const { busy, act } = useIllustrationAction({ refresh, onError });
  const element = useRef<HTMLElement>(null);
  const toggleButtonRef = useRef<HTMLButtonElement>(null);
  const restoreToggleFocusRef = useRef<boolean | null>(null);
  const [ready, setReady] = useState(!!picture?.images.length);
  const [detailTarget, setDetailTarget] = useState<'job' | 'picture' | null>(null);
  const detailJob = detailTarget === 'picture' && picture ? picture : job;
  const summaryText = job.target?.focus || picture?.images[0]?.caption;

  useLayoutEffect(() => {
    if (restoreToggleFocusRef.current !== collapsed) return;
    restoreToggleFocusRef.current = null;
    toggleButtonRef.current?.focus({ preventScroll: true });
  }, [collapsed]);

  const handleToggleCollapse = (nextCollapsed: boolean, currentTarget: HTMLButtonElement) => {
    restoreToggleFocusRef.current = document.activeElement === currentTarget ? nextCollapsed : null;
    onCollapse(nextCollapsed);
  };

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
        {collapsed ? (
          <button
            ref={toggleButtonRef}
            type="button"
            className="illustration-expand-toggle quiet"
            aria-expanded={false}
            aria-controls={imagesId}
            onClick={(event) => handleToggleCollapse(false, event.currentTarget)}
          >
            <span className="illustration-title">
              {hero && <strong>{'대표 삽화'}</strong>}
              {stale && <small>{'수정 전 원문의 삽화'}</small>}
              {summaryText && <span className="illustration-summary">{summaryText}</span>}
            </span>
            <span className="illustration-expand-label">{'펼치기'}</span>
          </button>
        ) : (
          <span className="illustration-title">
            {hero && <strong>{'대표 삽화'}</strong>}
            {stale && <small>{'수정 전 원문의 삽화'}</small>}
          </span>
        )}
        <div className="illustration-actions">
          {!collapsed && picture && (
            <button
              type="button"
              className="quiet"
              onMouseEnter={preloadIllustrationCardDialogs}
              onFocus={preloadIllustrationCardDialogs}
              onClick={() => setDetailTarget('picture')}
            >
              {'프롬프트'}
            </button>
          )}
          {!collapsed && (
            <button
              ref={toggleButtonRef}
              type="button"
              className="quiet"
              aria-expanded={true}
              aria-controls={imagesId}
              onClick={(event) => handleToggleCollapse(true, event.currentTarget)}
            >
              {'접기'}
            </button>
          )}
          <ActionMenu label={'삽화 작업 메뉴'} placement="bottom">
            {!stale && job.target && (
              <div className="action-menu-group">
                {!stale && job.target && job.display && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy || pinBusy}
                    onClick={() =>
                      void act(() =>
                        callEndpoint(illustrationEndpoints.updateSourcePresentation, {
                          id: job.sourceRevision,
                          expectedSourceHash: job.sourceHash,
                          expectedRevision: job.display!.revision,
                          heroTargetId: hero ? null : job.target!.id,
                        })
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
                    onMouseEnter={preloadIllustrationCardDialogs}
                    onFocus={preloadIllustrationCardDialogs}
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
              {collapsed && picture && (
                <button
                  type="button"
                  className="secondary"
                  onMouseEnter={preloadIllustrationCardDialogs}
                  onFocus={preloadIllustrationCardDialogs}
                  onClick={() => setDetailTarget('picture')}
                >
                  {'프롬프트'}
                </button>
              )}
              {picture?.images.length && !active ? (
                <>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onMouseEnter={preloadIllustrationCardDialogs}
                    onFocus={preloadIllustrationCardDialogs}
                    onClick={() => setPromoteOpen(true)}
                  >
                    {'레퍼런스로 승격'}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onMouseEnter={preloadIllustrationCardDialogs}
                    onFocus={preloadIllustrationCardDialogs}
                    onClick={() => setPreviewAssignOpen(true)}
                  >
                    {'프리셋 미리보기로 등록'}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => {
                      const primary = picture.images[0];
                      if (!primary) return;
                      triggerIllustrationDownload(
                        primary.url,
                        `uimori-illustration-${primary.id.slice(0, 8)}.${illustrationDownloadExtension(primary.mime)}`
                      );
                    }}
                  >
                    {'원본 다운로드'}
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className="secondary"
                onMouseEnter={preloadIllustrationCardDialogs}
                onFocus={preloadIllustrationCardDialogs}
                onClick={() => setDetailTarget('job')}
              >
                {'생성 상세'}
              </button>
            </div>
            {!active && (
              <div className="action-menu-group">
                <DeleteButton
                  endpoint={illustrationEndpoints.deleteIllustration}
                  params={{ id: job.id, expectedImageIds: cut.imageIds }}
                  title={job.target?.focus || picture?.images[0]?.caption || '이 삽화'}
                  label={'삽화 삭제'}
                  description={
                    (cut.imageCount ?? picture?.images.length ?? 0) > 1
                      ? `같은 컷의 모든 버전(${formatNumber(cut.imageCount ?? picture?.images.length ?? 0)}점)과 생성 기록을 영구 삭제해요.`
                      : '이 컷의 그림과 생성 기록을 삭제해요.'
                  }
                  disabled={busy}
                  onDeleted={async () => {
                    void appQueryClient.invalidateQueries({
                      queryKey: queryKeys.illustrationGalleryPrefix,
                    });
                    await refresh();
                  }}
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
                : job.diagnostic?.stage === 'prompt'
                  ? '이 순간의 그림 설명을 준비하고 있어요.'
                  : job.diagnostic?.stage === 'store'
                    ? '완성된 그림을 저장하고 있어요.'
                    : job.diagnostic?.stage === 'reconcile'
                      ? '생성된 결과를 확인하고 있어요.'
                      : '이 순간을 그리고 있어요.'
              : illustrationErrorMessage(job.error, job.diagnostic)}
          </p>
          <TaskButtons job={job} busy={busy} act={act} />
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
        <IllustrationRedrawDialog
          job={job}
          picture={picture}
          botId={botId}
          busy={busy}
          act={act}
          changeRequest={changeRequest}
          onChangeRequest={setChangeRequest}
          openerRef={redrawOpener}
          onClose={() => setRedrawOpen(false)}
        />
      )}
      {promoteOpen && (
        <IllustrationPromoteDialog
          chatId={job.chatId}
          picture={picture}
          onClose={() => setPromoteOpen(false)}
          onPromoted={(notice) => {
            setPromoteOpen(false);
            setPromoteNotice(notice);
          }}
        />
      )}
      {previewAssignOpen && picture && (
        <IllustrationPresetPreviewAssignDialog
          chatId={job.chatId}
          botId={botId}
          picture={picture}
          onClose={() => setPreviewAssignOpen(false)}
          onAssigned={(notice) => {
            setPreviewAssignOpen(false);
            setPromoteNotice(notice);
          }}
        />
      )}
      {detailTarget !== null && (
        <IllustrationDetailDialog detailJob={detailJob} onClose={() => setDetailTarget(null)} />
      )}
    </article>
  );
}
