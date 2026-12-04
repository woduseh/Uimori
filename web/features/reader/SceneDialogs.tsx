import { GitFork } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import type { RequestImage } from '../../../core/request-images.js';
import type { Job, Source } from '../../../core/types.js';
import { writeOptionalStorage } from '../../lib/optional-storage.js';
import { deferredPanel } from '../../ui/deferredPanel.js';
import { Dialog } from '../../ui/Dialog.js';
import { RefreshIcon } from '../../ui/ui-icons.js';
import { StoredRequestImages } from '../story/RequestImages.js';
import type { SceneIllustrationDialogProps } from './SceneIllustrationDialog.js';
import { JobCard } from './SceneJobWidgets.js';

export function SceneRewriteDialog({
  open,
  pending,
  requestImages,
  rewriteText,
  rewriteKey,
  rewriteNotKept,
  actionError,
  onCheckRequest,
  retryCanReplace,
  retryDisabled,
  onChangeText,
  onRewrite,
  onClose,
}: {
  open: boolean;
  pending: string;
  requestImages?: RequestImage[];
  rewriteText: string;
  rewriteKey: string;
  rewriteNotKept: boolean;
  actionError: string | null;
  onCheckRequest?: () => Promise<boolean>;
  retryCanReplace: boolean;
  retryDisabled?: boolean;
  onChangeText: (value: string, notKept: boolean) => void;
  onRewrite: (mode: 'replace' | 'copy') => void;
  onClose: () => void;
}) {
  const rewriteInput = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (open) rewriteInput.current?.focus({ preventScroll: true });
  }, [open]);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      title={'다시 쓰기'}
      className="source-retry-dialog"
    >
      <StoredRequestImages images={requestImages} />
      <label>
        {'생성에 사용할 요청'}
        <textarea
          ref={rewriteInput}
          aria-label={'다시 쓸 요청'}
          rows={6}
          maxLength={REQUEST_TEXT_MAX_CHARS}
          value={rewriteText}
          disabled={!!pending || !!onCheckRequest}
          onChange={(event) => {
            onChangeText(
              event.target.value,
              !writeOptionalStorage('session', rewriteKey, event.target.value)
            );
          }}
        />
      </label>
      <div className="form-actions">
        <button type="button" className="secondary" disabled={!!pending} onClick={onClose}>
          {'닫기'}
        </button>
        {onCheckRequest ? (
          <button
            type="button"
            className="primary"
            disabled={!!pending}
            onClick={() => onRewrite('copy')}
          >
            {'이전 요청 확인'}
          </button>
        ) : (
          <>
            <button
              type="button"
              className={retryCanReplace ? 'secondary' : 'primary'}
              disabled={
                !!pending || retryDisabled || (!rewriteText.trim() && !requestImages?.length)
              }
              onClick={() => onRewrite('copy')}
            >
              <GitFork size={18} aria-hidden="true" />
              {'새 채팅에서 다시 요청'}
            </button>
            <button
              type="button"
              className={retryCanReplace ? 'primary' : 'secondary'}
              disabled={
                !!pending ||
                retryDisabled ||
                !retryCanReplace ||
                (!rewriteText.trim() && !requestImages?.length)
              }
              onClick={() => onRewrite('replace')}
            >
              <RefreshIcon size={18} aria-hidden="true" />
              {'다시 쓰기'}
            </button>
          </>
        )}
      </div>
      {rewriteNotKept && (
        <p className="error" role="alert">
          {'입력한 초안을 브라우저에 보관하지 못했어요. 이 화면을 닫지 말아 주세요.'}
        </p>
      )}
      {actionError && (
        <p className="error" role="alert">
          {actionError}
        </p>
      )}
    </Dialog>
  );
}

const DeferredSceneIllustrationDialog = deferredPanel<SceneIllustrationDialogProps>(
  '삽화 생성',
  async () => ({
    default: (await import('./SceneIllustrationDialog.js')).SceneIllustrationDialog,
  }),
  (content, props) =>
    props.open ? (
      <Dialog
        open
        className="illustration-request-dialog"
        onClose={() => {
          if (props.pending !== 'illustrate') props.onClose();
        }}
        title={'삽화 생성'}
      >
        {content}
      </Dialog>
    ) : null
);

export function SceneIllustrationDialog(props: SceneIllustrationDialogProps) {
  if (!props.open) return null;
  return <DeferredSceneIllustrationDialog {...props} />;
}

export function SceneInfoDialog({
  open,
  hasActivityNode,
  source,
  displayJobs,
  refresh,
  onReportActionError,
  onClose,
}: {
  open: boolean;
  hasActivityNode: boolean;
  source: Source;
  displayJobs: Job[];
  refresh: () => Promise<void>;
  onReportActionError: (error: string | null) => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={hasActivityNode ? '원문 연결 정보' : '작업 상세'}
      className="source-info-dialog"
    >
      {open && (
        <>
          {!hasActivityNode && (
            <div className="derived">
              {displayJobs.map((job) => (
                <JobCard
                  key={job.id}
                  job={job}
                  refresh={refresh}
                  onError={onReportActionError}
                  hideText={job.kind === 'translation'}
                />
              ))}
            </div>
          )}
          <div className="inspector">
            <dl>
              <dt>{'수정 번호'}</dt>
              <dd>{source.id}</dd>
              <dt>{'이전 수정 번호'}</dt>
              <dd>{source.parentRevision || '시작'}</dd>
              <dt>SHA-256</dt>
              <dd>{source.hash}</dd>
            </dl>
            <details>
              <summary>{'현재 원문'}</summary>
              <pre data-testid="source-raw">{source.text}</pre>
            </details>
          </div>
        </>
      )}
    </Dialog>
  );
}
