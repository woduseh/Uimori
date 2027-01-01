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
  pending: boolean;
  idempotencyKey: string;
  result?: ProviderTestStatus;
  error?: string;
  rejected?: boolean;
};
export const testKey = (model: Pick<ModelPreset, 'id' | 'revision'>) =>
  `${model.id}@${model.revision}`;
function pause(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 1000);
    signal.addEventListener('abort', abort, { once: true });
  });
}

export function useProviderModelTests() {
  const [records, setRecords] = useState<Record<string, TestDisplay>>({});
  const current = useRef(records),
    controllers = useRef(new Map<string, AbortController>());
  useEffect(
    () => () => {
      for (const controller of controllers.current.values()) controller.abort();
      controllers.current.clear();
    },
    []
  );
  function save(key: string, value: TestDisplay) {
    current.current = { ...current.current, [key]: value };
    setRecords(current.current);
  }
  async function start(model: ModelPreset) {
    const key = testKey(model);
    if (controllers.current.has(key)) return;
    const previous = current.current[key],
      controller = new AbortController();
    controllers.current.set(key, controller);
    const recovery = previous?.error !== undefined && !previous.rejected;
    const idempotencyKey = recovery ? previous.idempotencyKey : crypto.randomUUID();
    let result = recovery ? previous.result : undefined;
    save(key, { pending: true, idempotencyKey, ...(result ? { result } : {}) });
    const active = () => !controller.signal.aborted && controllers.current.get(key) === controller;
    try {
      result = result
        ? await callEndpoint(
            providerEndpoints.readProviderTest,
            { id: result.id },
            controller.signal
          )
        : await callEndpoint(
            providerEndpoints.startModelTest,
            { id: model.id, expectedRevision: model.revision, idempotencyKey },
            controller.signal
          );
      while (active()) {
        if (result.modelId !== model.id || result.modelRevision !== model.revision) {
          result = undefined;
          throw new UiError(
            '응답 테스트 이후 모델 설정이 바뀌었어요. 현재 설정으로 다시 테스트해 주세요.'
          );
        }
        save(key, { pending: result.status === 'running', idempotencyKey, result });
        if (result.status !== 'running') return;
        await pause(controller.signal);
        if (!active()) return;
        result = await callEndpoint(
          providerEndpoints.readProviderTest,
          { id: result.id },
          controller.signal
        );
      }
    } catch (error) {
      if (active())
        save(key, {
          pending: false,
          idempotencyKey,
          ...(result ? { result } : {}),
          error: toUiMessage(error, '응답 테스트 상태를 확인하지 못했어요.'),
          ...(!result && definiteRejection(error) ? { rejected: true } : {}),
        });
    } finally {
      if (controllers.current.get(key) === controller) controllers.current.delete(key);
    }
  }
  function dismiss(model: ModelPreset) {
    const own = testKey(model);
    current.current = Object.fromEntries(
      Object.entries(current.current).filter(([key, record]) => record.pending || key !== own)
    );
    setRecords(current.current);
  }
  return { records, start, dismiss };
}

const statusLabel: Record<ProviderTestStatus['status'], string> = {
  running: '응답 확인 중…',
  completed: '응답에 성공했어요.',
  refused: '모델이 응답을 거절했어요.',
  partial: '응답이 끝까지 도착하지 않았어요.',
  error: '응답에 실패했어요.',
  cancelled: '테스트가 취소됐어요.',
  interrupted: '실행 결과를 확인하지 못했어요.',
};
function connectionTestFailure(code: string, transportCause?: string): string | undefined {
  if (code === 'ENDPOINT_NOT_APPROVED') return '프로바이더 편집에서 요청 주소를 확인해 주세요.';
  if (code === 'SERVER_RESTARTED' || code === 'SERVER_STOPPING')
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
  const record = records[testKey(model)];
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
      {record?.pending
        ? '응답 확인 중…'
        : record?.error && !record.rejected
          ? '테스트 상태 다시 확인'
          : '응답 테스트'}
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
  const record = records[testKey(model)];
  const result = record?.result;
  if (!record) return null;
  const pending = record.pending;
  const judgmentScore = result ? judgmentTestScore(result) : null;
  return (
    <section
      className="provider-model-test dismissible"
      aria-label={`${model.title} 응답 테스트 결과`}
    >
      <div className="provider-model-test-content">
        {record.pending && !result && <p role="status">{'응답 확인 중…'}</p>}
        {record.error && record.rejected ? (
          <div className="provider-test-result" role="alert">
            <p>{record.error}</p>
          </div>
        ) : record.error ? (
          <div className="provider-test-result" role="alert">
            <p>{'실행 결과를 확인하지 못했어요. 상태를 다시 확인해 주세요.'}</p>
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
              {result.status !== 'completed' && result.status !== 'running' && (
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
        label={`${model.title} 테스트 결과 닫기`}
        disabled={pending}
        onClick={() => onDismiss(model)}
      />
    </section>
  );
}
