import { formatNumber } from './format.js';
import { toUiMessage } from './api-errors.js';

import { useRef, useState } from 'react';
import type { Usage } from '../core/types.js';
import type { Illustration, IllustrationUsageReport } from '../core/illustration.js';
import { api, labels } from './api.js';
import { illustrationProgress, illustrationTaskNames } from './illustration-progress.js';
import './illustrations.css';

export function IllustrationUsageLine({ usage }: { usage: Usage }) {
  return (
    <p className="illustration-usage">
      {`모델 요청 ${formatNumber(usage.modelCalls)}회, 입력 ${usage.inputTokens == null ? '미확인' : formatNumber(usage.inputTokens)} / 출력 ${usage.outputTokens == null ? '미확인' : formatNumber(usage.outputTokens)} 토큰`}
    </p>
  );
}

export function IllustrationPlacementButton({
  sourceId,
  sourceHash,
  pending,
  refresh,
  onError,
}: {
  sourceId: string;
  sourceHash: string;
  pending: boolean;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
}) {
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="secondary"
      disabled={pending || busy}
      title={'그림은 그대로 두고 번역문 위치만 다시 계산해요.'}
      onClick={async () => {
        if (locked.current) return;
        locked.current = true;
        setBusy(true);
        try {
          await api(`/sources/${sourceId}/illustration-placement`, {
            expectedSourceHash: sourceHash,
          });
          await refresh();
        } catch (cause) {
          onError(toUiMessage(cause));
        } finally {
          locked.current = false;
          setBusy(false);
        }
      }}
    >
      {pending || busy ? '번역 위치 연결 중…' : '번역 위치 다시 연결'}
    </button>
  );
}

export function IllustrationPhases({
  items,
  sourceId,
  sourceHash,
  refresh,
  onError,
}: {
  items: Illustration[];
  sourceId: string;
  sourceHash: string;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
}) {
  const progress = illustrationProgress(items);
  return (
    <>
      <dl className="illustration-phases">
        {progress.phases.map((phase) => (
          <div key={phase.task}>
            <dt>{illustrationTaskNames[phase.task]}</dt>
            <dd className="ui-meta-row">
              <span>
                {phase.task === 'placement' && phase.status === 'completed' && progress.unresolved
                  ? '일부 미지정'
                  : (labels[phase.status] ?? phase.status)}
              </span>
              {phase.detail && <span>{phase.detail}</span>}
            </dd>
          </div>
        ))}
      </dl>
      {progress.unresolved > 0 && (
        <IllustrationPlacementButton
          sourceId={sourceId}
          sourceHash={sourceHash}
          pending={items.some(
            (item) => item.task === 'placement' && ['queued', 'running'].includes(item.status)
          )}
          refresh={refresh}
          onError={onError}
        />
      )}
    </>
  );
}

export function IllustrationUsageReportView({
  report,
  items,
}: {
  report: IllustrationUsageReport;
  items: Illustration[];
}) {
  const progress = illustrationProgress(items);
  return (
    <>
      <IllustrationUsageLine usage={report.total} />
      <dl className="illustration-phases">
        {progress.phases.map(({ task }) => (
          <div key={task}>
            <dt>{illustrationTaskNames[task]}</dt>
            <dd>
              <IllustrationUsageLine usage={report.stages[task]} />
            </dd>
          </div>
        ))}
      </dl>
      <small className="illustration-usage-note">
        {
          '삽화 작업의 누적 사용량이에요. 다시 그리기와 위치 재연결, 사전 판단도 포함해요. ComfyUI 그림 생성은 모델 토큰에 포함하지 않아요.'
        }
      </small>
    </>
  );
}
