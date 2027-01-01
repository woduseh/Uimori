import { GitFork } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import type { RequestImage } from '../../../core/request-images.js';
import type { Job, Source } from '../../../core/types.js';
import { readOptionalStorage, writeOptionalStorage } from '../../lib/optional-storage.js';
import { Dialog } from '../../ui/Dialog.js';
import { RefreshIcon } from '../../ui/ui-icons.js';
import { StoredRequestImages } from '../story/RequestImages.js';
import { CopyTextButton } from '../story/TaskHistory.js';
import { JobCard } from './SceneJobWidgets.js';

export function SceneRewriteDialog({
  open,
  pending,
  requestImages,
  initialRequest,
  rewriteKey,
  actionError,
  onCheckRequest,
  retryCanReplace,
  retryDisabled,
  onRewrite,
  onClose,
}: {
  open: boolean;
  pending: string;
  requestImages?: RequestImage[];
  initialRequest: string;
  rewriteKey: string;
  actionError: string | null;
  onCheckRequest?: () => Promise<boolean>;
  retryCanReplace: boolean;
  retryDisabled?: boolean;
  onRewrite: (mode: 'replace' | 'copy', text: string) => void;
  onClose: () => void;
}) {
  const [initialText] = useState(
    () => readOptionalStorage('session', rewriteKey) ?? initialRequest
  );
  const [blank, setBlank] = useState(() => !initialText.trim());
  const [rewriteNotKept, setRewriteNotKept] = useState(false);
  const rewriteInput = useRef<HTMLTextAreaElement>(null);
  const disabled = !!pending || retryDisabled || (blank && !requestImages?.length);
  const submit = (mode: 'replace' | 'copy') =>
    onRewrite(mode, rewriteInput.current?.value ?? initialText);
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
        {'다시 쓸 요청'}
        <textarea
          ref={rewriteInput}
          rows={6}
          maxLength={REQUEST_TEXT_MAX_CHARS}
          defaultValue={initialText}
          disabled={!!pending || !!onCheckRequest}
          onChange={(event) => {
            const text = event.target.value;
            setBlank(!text.trim());
            setRewriteNotKept(!writeOptionalStorage('session', rewriteKey, text));
          }}
        />
      </label>
      <div className="form-actions">
        <button
          type="button"
          className={onCheckRequest ? 'secondary' : 'secondary rewrite-optional-close'}
          disabled={!!pending}
          onClick={onClose}
        >
          {'닫기'}
        </button>
        {onCheckRequest ? (
          <button
            type="button"
            className="primary"
            disabled={!!pending}
            onClick={() => submit('copy')}
          >
            {'이전 요청 확인'}
          </button>
        ) : (
          <>
            <button
              type="button"
              className={retryCanReplace ? 'secondary' : 'primary'}
              disabled={disabled}
              onClick={() => submit('copy')}
            >
              <GitFork size={18} aria-hidden="true" />
              {'새 채팅에서 다시 요청'}
            </button>
            <button
              type="button"
              className={retryCanReplace ? 'primary' : 'secondary'}
              disabled={disabled || !retryCanReplace}
              onClick={() => submit('replace')}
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
          <div className="inspector source-info-inspector">
            <div className="source-info-raw-head">
              <strong>{'현재 원문'}</strong>
              <CopyTextButton
                text={() => source.text}
                label="원문 복사"
                copiedLabel="원문 복사됨"
                onFailure={() => onReportActionError('원문을 복사하지 못했어요.')}
              />
            </div>
            <pre data-testid="source-raw">{source.text}</pre>
            <details className="source-info-ids">
              <summary>{'연결 식별자 (ID, SHA-256)'}</summary>
              <dl>
                <dt>{'수정 번호'}</dt>
                <dd>{source.id}</dd>
                <dt>{'이전 수정 번호'}</dt>
                <dd>{source.parentRevision || '시작'}</dd>
                <dt>SHA-256</dt>
                <dd>{source.hash}</dd>
              </dl>
            </details>
          </div>
        </>
      )}
    </Dialog>
  );
}
