import { UiError } from '../../lib/ui-error.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { tryParseJson } from '../../lib/json.js';
import { providerEndpoints } from '#contracts';
import { useEffect, useRef, useState } from 'react';
import { Activity as TestIcon } from 'lucide-react';
import type { ModelPreset } from '../../../core/product.js';
import type { ProviderTestStatus } from '#contracts';
import { callEndpoint, definiteRejection } from '../../lib/api.js';
import { ProviderRejectionNotice, rejectionMessage } from './provider-rejection.js';
import { providerFailureMessage } from './provider-failure.js';
import { IconButton } from '../../ui/IconButton.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import './ProviderModelTest.css';

type TestDisplay = {
  revision: number;
  pending: boolean;
  cancelled?: boolean;
  result?: ProviderTestStatus;
  error?: string;
  rejected?: boolean;
};
export function useProviderModelTests() {
  const [records, setRecords] = useState<Record<string, TestDisplay>>({});
  const controllers = useRef(new Map<string, AbortController>());
  useEffect(
    () => () => {
      for (const controller of controllers.current.values()) controller.abort();
      controllers.current.clear();
    },
    []
  );
  async function start(model: ModelPreset) {
    const { id, revision } = model;
    if (controllers.current.has(id)) return;
    function save(value: Omit<TestDisplay, 'revision'>) {
      setRecords((previous) => ({ ...previous, [id]: { ...value, revision } }));
    }
    const controller = new AbortController();
    controllers.current.set(id, controller);
    save({ pending: true });
    try {
      const result = await callEndpoint(
        providerEndpoints.startModelTest,
        { id, expectedRevision: revision },
        controller.signal
      );
      if (controller.signal.aborted) return;
      if (result.modelId !== id || result.modelRevision !== revision) {
        throw new UiError(
          '응답 테스트 이후 모델 설정이 바뀌었어요. 현재 설정으로 다시 테스트해 주세요.'
        );
      }
      save({ pending: false, result });
    } catch (error) {
      if (!controller.signal.aborted)
        save({
          pending: false,
          error: toUiMessage(error, '응답 테스트 결과를 확인하지 못했어요.'),
          rejected: definiteRejection(error),
        });
    } finally {
      if (controllers.current.get(id) === controller) {
        controllers.current.delete(id);
        if (controller.signal.aborted) save({ pending: false, cancelled: true });
      }
    }
  }
  function dismiss(model: ModelPreset) {
    const controller = controllers.current.get(model.id);
    if (controller) {
      controller.abort();
      return;
    }
    setRecords(({ [model.id]: _removed, ...rest }) => rest);
  }
  return { records, start, dismiss };
}

const statusLabel: Record<ProviderTestStatus['status'], string> = {
  completed: '응답에 성공했어요.',
  refused: '모델이 응답을 거절했어요.',
  partial: '응답이 끝까지 도착하지 않았어요.',
  error: '응답에 실패했어요.',
  cancelled: '테스트가 취소됐어요.',
  interrupted: '실행 결과를 확인하지 못했어요.',
};
function connectionTestFailure(code: string, transportCause?: string): string | undefined {
  if (code === 'ENDPOINT_NOT_APPROVED') return '프로바이더 편집에서 요청 주소를 확인해 주세요.';
  if (code === 'SERVER_STOPPING')
    return '서버가 중단되어 결과를 확인할 수 없어요. 테스트를 자동으로 다시 보내지 않아요.';
  const message = providerFailureMessage(code, transportCause);
  return message === '응답을 만들지 못했어요.' ? undefined : message;
}

type TestProps = {
  model: ModelPreset;
  records: Record<string, TestDisplay>;
  available: boolean;
  busy: boolean;
  onStart: (model: ModelPreset) => Promise<void>;
};

export function ProviderModelTestActions({ model, records, available, busy, onStart }: TestProps) {
  const record = records[model.id];
  const unavailable = available ? undefined : '모델과 프로바이더를 활성화해 주세요.';
  return (
    <button
      type="button"
      className="secondary"
      disabled={!available || busy || record?.pending}
      title={unavailable}
      aria-label={`${model.title} 응답 테스트`}
      onClick={() => {
        void onStart(model);
      }}
    >
      <TestIcon size={18} aria-hidden="true" />
      {record?.pending ? '응답 확인 중…' : '응답 테스트'}
    </button>
  );
}

function judgmentTestScore(result: ProviderTestStatus): number | null {
  if (result.status !== 'completed' || !result.text) return null;
  const parsed = tryParseJson(result.text, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const scores = (parsed as { scores?: unknown }).scores;
  if (!scores || typeof scores !== 'object' || Array.isArray(scores)) return null;
  const score = (scores as { relevant?: unknown }).relevant;
  return typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 1
    ? score
    : null;
}

export function ProviderModelTest({
  model,
  records,
  onDismiss,
}: {
  model: ModelPreset;
  records: Record<string, TestDisplay>;
  onDismiss: (model: ModelPreset) => void;
}) {
  const record = records[model.id];
  const result = record?.result;
  if (!record || (!record.pending && record.revision !== model.revision)) return null;
  const pending = record.pending;
  const judgmentScore = result ? judgmentTestScore(result) : null;
  return (
    <section
      className="provider-model-test dismissible"
      aria-label={`${model.title} 응답 테스트 결과`}
    >
      <div className="provider-model-test-content">
        {pending && <p role="status">{'응답 확인 중…'}</p>}
        {record.cancelled && <p role="status">{statusLabel.cancelled}</p>}
        {record.error && record.rejected ? (
          <div className="provider-test-result" role="alert">
            <p>{record.error}</p>
          </div>
        ) : record.error ? (
          <div className="provider-test-result" role="alert">
            <p>{'실행 결과를 확인하지 못했어요. 다시 테스트하면 새 요청이 전송돼요.'}</p>
            <details>
              <summary>{'오류 상세'}</summary>
              <p>{record.error}</p>
            </details>
          </div>
        ) : (
          result && (
            <div className="provider-test-result" role="status">
              <p>
                {judgmentScore !== null ? '판단 응답을 확인했어요.' : statusLabel[result.status]}
              </p>
              {judgmentScore !== null && (
                <p>
                  {`예제 관련성: ${formatNumber(judgmentScore * 100, {
                    minimumFractionDigits: 1,
                    maximumFractionDigits: 1,
                  })}%`}
                </p>
              )}
              {result.status !== 'completed' && (
                <>
                  {result.rejection ? (
                    <p>{rejectionMessage(result.rejection)}</p>
                  ) : result.error && connectionTestFailure(result.error, result.transportCause) ? (
                    <p>{connectionTestFailure(result.error, result.transportCause)}</p>
                  ) : null}
                  {(result.error || result.rejection) && (
                    <details>
                      <summary>{'오류 상세'}</summary>
                      {result.rejection && <ProviderRejectionNotice rejection={result.rejection} />}
                      {result.error && (
                        <p className="error">
                          {result.transportCause
                            ? `${result.error} (${result.transportCause})`
                            : result.error}
                        </p>
                      )}
                    </details>
                  )}
                </>
              )}
            </div>
          )
        )}
      </div>
      <IconButton
        icon={CloseIcon}
        label={pending ? model.title + ' 응답 테스트 취소' : model.title + ' 테스트 결과 닫기'}
        onClick={() => onDismiss(model)}
      />
    </section>
  );
}
