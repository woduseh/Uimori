import { UiError } from '../../lib/ui-error.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { providerEndpoints } from '#contracts';
import { useEffect, useId, useRef, useState } from 'react';
import { Activity as TestIcon, Globe as LocationIcon } from 'lucide-react';
import type { ModelPreset } from '../../../core/product.js';
import type { ProviderConnectionTest } from '#contracts';
import { callEndpoint, definiteRejection } from '../../lib/api.js';
import { ProviderRejectionNotice, rejectionMessage } from './provider-rejection.js';
import { providerFailureKey } from './provider-failure.js';
import {
  VERTEX_LOCATION_CHOICES,
  isVertexInteractionsLocation,
} from '../../../core/vertex-location.js';
import { vertexLocationLabel } from './vertex-location-label.js';
import { IconButton } from '../../ui/IconButton.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import './ProviderModelTest.css';

type TestDisplay = {
  pending: boolean;
  idempotencyKey: string;
  result?: ProviderConnectionTest;
  error?: string;
  rejected?: boolean;
  cancelled?: boolean;
};
export const testKey = (model: Pick<ModelPreset, 'id' | 'revision'>, location?: string) =>
  `${model.id}@${model.revision}${location === undefined ? '' : `#${location}`}`;
function shownLocations(model: ModelPreset, records: Record<string, TestDisplay>): string[] {
  const prefix = `${testKey(model)}#`,
    locations: string[] = [...VERTEX_LOCATION_CHOICES];
  for (const key of Object.keys(records))
    if (key.startsWith(prefix) && !locations.includes(key.slice(prefix.length)))
      locations.push(key.slice(prefix.length));
  return locations;
}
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
  async function start(model: ModelPreset, location?: string) {
    const key = testKey(model, location);
    if (controllers.current.has(key)) return;
    const previous = current.current[key],
      controller = new AbortController();
    controllers.current.set(key, controller);
    const recovery =
      (previous?.error !== undefined && !previous.rejected) || previous?.cancelled === true;
    const idempotencyKey = recovery ? previous.idempotencyKey : crypto.randomUUID();
    let result = recovery ? previous.result : undefined;
    save(key, { pending: true, idempotencyKey, ...(result ? { result } : {}) });
    const active = () => !controller.signal.aborted && controllers.current.get(key) === controller;
    try {
      result = result
        ? await callEndpoint(
            providerEndpoints.readConnectionTest,
            { id: result.id },
            controller.signal
          )
        : await callEndpoint(
            providerEndpoints.startModelTest,
            { id: model.id, expectedRevision: model.revision, idempotencyKey, location },
            controller.signal
          );
      while (active()) {
        if (
          result.modelId !== model.id ||
          result.modelRevision !== model.revision ||
          result.location !== location
        ) {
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
          providerEndpoints.readConnectionTest,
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
  function cancel(model: ModelPreset) {
    const prefix = `${testKey(model)}#`;
    for (const [key, controller] of controllers.current) {
      if (!key.startsWith(prefix)) continue;
      controller.abort();
      controllers.current.delete(key);
      const { result, idempotencyKey } = current.current[key];
      save(key, { pending: false, idempotencyKey, ...(result ? { result } : {}), cancelled: true });
    }
  }
  function dismiss(model: ModelPreset) {
    const own = testKey(model);
    current.current = Object.fromEntries(
      Object.entries(current.current).filter(
        ([key, record]) => record.pending || !(key === own || key.startsWith(`${own}#`))
      )
    );
    setRecords(current.current);
  }
  return { records, start, cancel, dismiss };
}

const statusLabel: Record<ProviderConnectionTest['status'], string> = {
  get running() {
    return '응답 확인 중…';
  },
  get completed() {
    return '응답에 성공했어요.';
  },
  get refused() {
    return '모델이 응답을 거절했어요.';
  },
  get partial() {
    return '응답이 끝까지 도착하지 않았어요.';
  },
  get error() {
    return '응답에 실패했어요.';
  },
  get cancelled() {
    return '테스트가 취소됐어요.';
  },
  get interrupted() {
    return '실행 결과를 확인하지 못했어요.';
  },
};
function responded(record: TestDisplay | undefined): record is TestDisplay & {
  result: ProviderConnectionTest & { latencyMs: number };
} {
  return (
    !!record &&
    !record.pending &&
    !record.cancelled &&
    record.error === undefined &&
    record.result?.status === 'completed' &&
    record.result.latencyMs !== null
  );
}
function locationOutcome(record: TestDisplay | undefined): string {
  const result = record?.result;
  if (record?.pending) return '응답 확인 중…';
  if (record?.cancelled) return '확인을 취소했어요';
  if (result?.status === 'running') return '응답 확인 중…';
  if (record?.rejected && record.error) return record.error;
  if (record?.error || !result) return '실행 결과를 확인하지 못했어요.';
  if (result.status === 'completed' && result.latencyMs !== null)
    return `${(result.latencyMs / 1000).toFixed(1)}초`;
  if (result.error === 'HTTP_404') return '이 위치에서는 제공하지 않아요';
  if (result.error === 'HTTP_429') return '요청이 몰려 거절됐어요 (429)';
  if (result.error === 'HTTP_503') return '일시적으로 사용할 수 없어요 (503)';
  if (result.error === 'TIMEOUT') return '25초 안에 응답하지 않았어요';
  return (
    (result.error && connectionTestFailure(result.error, result.transportCause)) ||
    statusLabel[result.status]
  );
}
function connectionTestFailure(code: string, transportCause?: string): string | undefined {
  if (code === 'ENDPOINT_NOT_APPROVED') return '프로바이더 편집에서 요청 주소를 확인해 주세요.';
  if (code === 'SERVER_RESTARTED' || code === 'SERVER_STOPPING')
    return '서버가 중단되어 결과를 확인할 수 없어요. 테스트를 자동으로 다시 보내지 않아요.';
  const key = providerFailureKey(code, transportCause);
  return key === '응답을 만들지 못했어요.' ? undefined : key;
}

function LocationResults({
  model,
  records,
  current,
  disabled,
  onRetry,
  onCancel,
  onChangeLocation,
}: {
  model: ModelPreset;
  records: Record<string, TestDisplay>;
  current: string;
  disabled: boolean;
  onRetry: (location: string) => void;
  onCancel: () => void;
  onChangeLocation: (location: string) => void;
}) {
  const list = useRef<HTMLUListElement>(null),
    requested = useRef<string | null>(null);
  useEffect(() => {
    if (requested.current !== current) return;
    requested.current = null;
    if (!list.current?.contains(document.activeElement)) list.current?.focus();
  }, [current]);
  const rows = shownLocations(model, records).map((location) => ({
    location,
    record: records[testKey(model, location)],
  }));
  if (!rows.some((row) => row.record)) return null;
  const unsupportedCurrent = !isVertexInteractionsLocation(current);
  const timed = rows.flatMap(({ location, record }) =>
    responded(record) ? [{ location, latencyMs: record.result.latencyMs }] : []
  );
  const fastest = timed.length
    ? timed.reduce((best, row) => (row.latencyMs < best.latencyMs ? row : best)).location
    : undefined;
  const pending = rows.some(({ record }) => record?.pending);
  return (
    <>
      {unsupportedCurrent && (
        <p className="muted">
          {`현재 위치(${vertexLocationLabel(current)})는 Interactions API를 지원하지 않아 지원 위치 3곳만 비교해요.`}
        </p>
      )}
      <ul
        ref={list}
        tabIndex={-1}
        className="provider-location-results"
        aria-label={`${model.title} 위치별 응답`}
      >
        {rows.map(({ location, record }) => {
          const label = vertexLocationLabel(location);
          const retry =
            !!record &&
            !record.pending &&
            !responded(record) &&
            (record.cancelled || record.error !== undefined || record.result?.error !== 'HTTP_404');
          return (
            <li key={location}>
              <span className="provider-location-name">
                {label}
                {location === current && <small>{'현재 위치'}</small>}
                {location === fastest && <small>{'가장 빠름'}</small>}
              </span>
              <span className="provider-location-outcome">
                {locationOutcome(record)}
                {responded(record) && location !== current && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={disabled}
                    aria-label={`이 위치로 변경: ${label}`}
                    onClick={() => {
                      requested.current = location;
                      onChangeLocation(location);
                    }}
                  >
                    {'이 위치로 변경'}
                  </button>
                )}
                {retry && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={disabled}
                    aria-label={`${label} 다시 시도`}
                    onClick={() => onRetry(location)}
                  >
                    {'다시 시도'}
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      {pending && (
        <div className="provider-location-actions">
          <button
            type="button"
            className="secondary"
            aria-label={`${model.title} 위치별 응답 비교 취소`}
            onClick={onCancel}
          >
            {'취소'}
          </button>
        </div>
      )}
    </>
  );
}

type TestProps = {
  model: ModelPreset;
  records: Record<string, TestDisplay>;
  vertexLocation?: string;
  available: boolean;
  busy: boolean;
  onStart: (model: ModelPreset, location?: string) => Promise<void>;
};

export function ProviderModelTestActions({
  model,
  records,
  vertexLocation,
  available,
  busy,
  onStart,
}: TestProps) {
  const costId = useId();
  const record = records[testKey(model)];
  const locations = vertexLocation === undefined ? [] : [...VERTEX_LOCATION_CHOICES];
  const comparing = locations.some((location) => records[testKey(model, location)]?.pending);
  const unavailable = available ? undefined : '모델과 프로바이더를 활성화해 주세요.';
  return (
    <>
      <button
        type="button"
        className="secondary"
        disabled={!available || busy || record?.pending}
        title={unavailable}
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
        <span className="sr-only">{` (${model.title})`}</span>
      </button>
      {vertexLocation !== undefined && (
        <button
          type="button"
          className="secondary"
          disabled={!available || busy || comparing}
          title={unavailable}
          aria-label={comparing ? '응답 확인 중…' : '위치별 응답 비교'}
          aria-describedby={costId}
          onClick={() => {
            for (const location of locations) void onStart(model, location);
          }}
        >
          <LocationIcon size={18} aria-hidden="true" />
          <span className="provider-menu-item-text">
            {comparing ? '응답 확인 중…' : '위치별 응답 비교'}
            <small id={costId}>{`${locations.length}개 위치에 짧은 요청을 하나씩 보내요.`}</small>
          </span>
        </button>
      )}
    </>
  );
}

export function ProviderModelTest({
  model,
  records,
  vertexLocation,
  available,
  busy,
  onStart,
  onCancel,
  onDismiss,
  onChangeLocation,
}: TestProps & {
  onCancel: (model: ModelPreset) => void;
  onDismiss: (model: ModelPreset) => void;
  onChangeLocation: (model: ModelPreset, location: string) => void;
}) {
  const record = records[testKey(model)];
  const result = record?.result;
  const locations = vertexLocation === undefined ? [] : shownLocations(model, records);
  const compared = locations.some((location) => records[testKey(model, location)]);
  if (!record && !compared) return null;
  const pending =
    record?.pending || locations.some((location) => records[testKey(model, location)]?.pending);
  return (
    <section
      className="provider-model-test dismissible"
      aria-label={`${model.title} 응답 테스트 결과`}
    >
      <div className="provider-model-test-content">
        {record?.pending && !result && <p role="status">{'응답 확인 중…'}</p>}
        {record?.error && record.rejected ? (
          <div className="provider-test-result" role="alert">
            <p>{record.error}</p>
          </div>
        ) : record?.error ? (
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
              <p>{statusLabel[result.status]}</p>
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
        {compared && vertexLocation !== undefined && (
          <LocationResults
            model={model}
            records={records}
            current={vertexLocation}
            disabled={!available || busy}
            onRetry={(location) => {
              void onStart(model, location);
            }}
            onCancel={() => onCancel(model)}
            onChangeLocation={(location) => onChangeLocation(model, location)}
          />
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
