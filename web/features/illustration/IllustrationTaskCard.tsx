import { illustrationEndpoints } from '#contracts';
import { useState } from 'react';
import type { Illustration, IllustrationImage } from '../../../core/illustration.js';
import { callEndpoint } from '../../lib/api.js';
import { appQueryClient, queryKeys } from '../../lib/query-client.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { Dialog } from '../../ui/Dialog.js';
import { RefreshIcon, RunningIcon, StopIcon } from '../../ui/ui-icons.js';
import { useAction } from '../../lib/useAction.js';
import {
  illustrationActive,
  illustrationErrorMessage,
  illustrationReconcilable,
  illustrationRetryable,
  illustrationSkipped,
} from './illustration-labels.js';

export type IllustrationActions = {
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
};

export type IllustrationActionFn = (
  perform: () => Promise<unknown>,
  onAccepted?: () => void,
  onRejected?: (error: string | null) => void
) => Promise<void>;

export function useIllustrationAction({ refresh, onError }: IllustrationActions) {
  const action = useAction();
  const act: IllustrationActionFn = async (perform, onAccepted, onRejected) => {
    let accepted = false;
    await action.run(
      async () => {
        try {
          await perform();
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

export function TaskButtons({
  job,
  busy,
  act,
  onRedraw,
}: {
  job: Illustration;
  busy: boolean;
  act: IllustrationActionFn;
  onRedraw?: (opener: HTMLButtonElement) => void;
}) {
  return (
    <div className="illustration-actions">
      {illustrationActive(job) && (
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() =>
            void act(() => callEndpoint(illustrationEndpoints.cancelIllustration, { id: job.id }))
          }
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
          onClick={() =>
            void act(() =>
              callEndpoint(illustrationEndpoints.reconcileIllustration, { id: job.id })
            )
          }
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
          onClick={() =>
            void act(() => callEndpoint(illustrationEndpoints.retryIllustration, { id: job.id }))
          }
          title={'새 요청이 전송되며 사용량이 추가될 수 있어요.'}
        >
          <RefreshIcon size={16} aria-hidden="true" />
          {'다시 요청'}
        </button>
      )}
    </div>
  );
}

export function IllustrationTask({
  job,
  refresh,
  onError,
}: IllustrationActions & { job: Illustration }) {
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
            : illustrationErrorMessage(job.error, job.diagnostic)}
      </p>
      <TaskButtons job={job} busy={busy} act={act} />
      {!active && (
        <DeleteButton
          endpoint={illustrationEndpoints.deleteIllustration}
          params={{ id: job.id }}
          title={'이 삽화 작업 기록'}
          label={'작업 기록 삭제'}
          description={'이 작업 기록을 삭제해요.'}
          iconOnly
          onDeleted={async () => {
            void appQueryClient.invalidateQueries({
              queryKey: queryKeys.illustrationGalleryPrefix,
            });
            await refresh();
          }}
          onError={onError}
        />
      )}
    </div>
  );
}

export function IllustrationFigure({ image, focus }: { image: IllustrationImage; focus?: string }) {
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
