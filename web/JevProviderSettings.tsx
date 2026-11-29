import { tryParseJson } from './json.js';
import { formatNumber } from './format.js';

import { LoadingState } from './LoadingState.js';
import { TransientNotice } from './TransientNotice.js';
import { NoticeBanner } from './NoticeBanner.js';
import { SaveConflictDialog } from './SaveConflictDialog.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { JEV_PROVIDER_DEFINITION, type JevProviderStatus } from '../core/jev-provider.js';
import type { ProviderConnectionTest } from '../core/provider-connection-test.js';
import { providerEndpoints } from '#contracts';
import { ApiError, callEndpoint, definiteRejection } from './api.js';
import { toUiMessage } from './api-errors.js';
import { queryKeys } from './lib/query-client.js';
import { SaveButton } from './SaveButton.js';
import { ToggleRow } from './ToggleRow.js';
import { useAction } from './useAction.js';
import './JevProviderSettings.css';

type Attempt = { expectedRevision: number; idempotencyKey: string };

function testFailure(code: string | null): string {
  if (code === 'JEV_HTTP_401' || code === 'JEV_HTTP_403')
    return 'API 키와 TypeSafe 계정의 사용 권한을 확인해 주세요.';
  if (code === 'JEV_HTTP_429') return '요청 한도나 계정 잔액을 확인한 뒤 다시 테스트해 주세요.';
  if (code === 'JEV_CREDENTIAL_REQUIRED') return '먼저 JEV API 키를 저장해 주세요.';
  if (code === 'JEV_CREDENTIAL_CHANGED')
    return '연결 정보가 바뀌었어요. 현재 상태를 새로 읽고 다시 테스트해 주세요.';
  if (code === 'JEV_TIMEOUT') return '응답 시간이 초과됐어요. 처리 여부는 확인할 수 없어요.';
  if (code === 'SERVER_RESTARTED' || code === 'SERVER_STOPPING')
    return '서버가 중단되어 결과를 확인할 수 없어요. 테스트를 자동으로 다시 보내지 않아요.';
  return '판단 결과를 확인하지 못했어요. 다시 테스트해 주세요.';
}

function relevance(test: ProviderConnectionTest): number | null {
  const result = tryParseJson(test.text, null) as { scores?: { relevant?: unknown } } | null;
  const score = result?.scores?.relevant;
  return typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 1
    ? score
    : null;
}

export function JevProviderSettings({
  active,
  view,
  onConnectionOpen,
  onDirtyChange,
  onBusyChange,
  onStatusChange,
  onSaveHandlerChange,
}: {
  active: boolean;
  view: 'connection' | 'model';
  onConnectionOpen: () => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
  onStatusChange?: (status: JevProviderStatus) => void;
}) {
  const queryClient = useQueryClient();
  const [apiKey, setApiKey] = useState('');
  const [operationKind, setOperationKind] = useState<'save' | 'delete' | 'test' | 'settings'>(
    'save'
  );
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saveConflict, setSaveConflict] = useState(false);
  const [test, setTest] = useState<ProviderConnectionTest | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const attemptRef = useRef<Attempt | null>(null);
  const action = useAction();
  const operation = action.busy ? operationKind : null;
  const mutationError = action.error;
  const { reset: resetAction } = action;

  const jevQuery = useQuery({
    queryKey: queryKeys.jev,
    queryFn: ({ signal }) => callEndpoint(providerEndpoints.readJev, {}, signal),
    enabled: active,
    retry: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const status = jevQuery.data ?? null;
  const loading = active && jevQuery.isFetching;
  const error = mutationError ?? (jevQuery.isError ? '연결 상태를 불러오지 못했어요.' : null);

  const acceptTest = useCallback(
    (result: ProviderConnectionTest) => {
      queryClient.setQueryData(queryKeys.connectionTest(result.id), result);
      setTest(result);
      setTestError(null);
      if (result.status !== 'running') {
        attemptRef.current = null;
        setAttempt(null);
      }
    },
    [queryClient]
  );

  const testPollingEnabled = Boolean(test && test.status === 'running' && !testError);
  const testPollQuery = useQuery({
    queryKey: queryKeys.connectionTest(test?.id ?? ''),
    queryFn: ({ signal }) =>
      callEndpoint(providerEndpoints.readConnectionTest, { id: test!.id }, signal),
    enabled: testPollingEnabled,
    refetchInterval: 1000,
    refetchOnWindowFocus: false,
    retry: 0,
    staleTime: 1000,
  });

  const polling = testPollingEnabled;
  const busy = loading || operation !== null || polling;
  const unresolved = !!attempt || test?.status === 'running';
  const score = test ? relevance(test) : null;

  useEffect(
    () => onDirtyChange(apiKey.length > 0 || busy || unresolved),
    [apiKey, busy, unresolved, onDirtyChange]
  );
  useEffect(() => onBusyChange(busy), [busy, onBusyChange]);
  useEffect(() => {
    if (status) onStatusChange?.(status);
  }, [status, onStatusChange]);

  const syncedAtRef = useRef(0);
  useEffect(() => {
    if (!active || !jevQuery.data || jevQuery.dataUpdatedAt === syncedAtRef.current) return;
    syncedAtRef.current = jevQuery.dataUpdatedAt;
    resetAction();
    setSettingsError(null);
    setConflict(false);
    if (!attemptRef.current) {
      if (jevQuery.data.latestTest) {
        queryClient.setQueryData(
          queryKeys.connectionTest(jevQuery.data.latestTest.id),
          jevQuery.data.latestTest
        );
      }
      setTest(jevQuery.data.latestTest);
      setTestError(null);
    }
  }, [active, jevQuery.data, jevQuery.dataUpdatedAt, queryClient, resetAction]);

  useEffect(() => {
    const polled = testPollQuery.data;
    if (polled && polled !== test) acceptTest(polled);
  }, [testPollQuery.data, test, acceptTest]);

  useEffect(() => {
    if (!testPollingEnabled || !testPollQuery.isError) return;
    setTestError('테스트 결과를 불러오지 못했어요. 상태 확인으로 기존 요청을 이어 확인해 주세요.');
  }, [testPollingEnabled, testPollQuery.isError]);

  const refreshStatus = () => {
    resetAction();
    setSettingsError(null);
    setConflict(false);
    void jevQuery.refetch();
  };

  async function save(remove = false) {
    if (
      !status ||
      action.isRunning() ||
      busy ||
      unresolved ||
      conflict ||
      (!remove && !apiKey.trim())
    )
      return false;
    setOperationKind(remove ? 'delete' : 'save');
    const ok = await action.run(
      async () => {
        setMessage(null);
        const next = remove
          ? await callEndpoint(providerEndpoints.deleteJevKey, {
              expectedRevision: status.revision,
            })
          : await callEndpoint(providerEndpoints.saveJevKey, {
              expectedRevision: status.revision,
              apiKey,
            });
        if (!action.isMounted()) return false;
        queryClient.setQueryData(queryKeys.jev, next);
        setApiKey('');
        setTest(next.latestTest);
        setMessage(remove ? '저장한 키를 삭제했어요.' : '키를 저장했어요.');
        return true;
      },
      {
        formatError: (caught) =>
          caught instanceof ApiError && caught.code === 'REVISION_CONFLICT'
            ? '다른 화면에서 연결 정보가 바뀌었어요. 새로고침한 뒤 다시 저장해 주세요. 입력한 키는 유지돼요.'
            : definiteRejection(caught)
              ? toUiMessage(
                  caught,
                  '연결 정보 변경을 확인하지 못했어요. 새로고침으로 저장 상태를 확인해 주세요. 입력한 키는 유지돼요.'
                )
              : '연결 정보 변경을 확인하지 못했어요. 새로고침으로 저장 상태를 확인해 주세요. 입력한 키는 유지돼요.',
        onError: (_shown, caught) => {
          if (caught instanceof ApiError && caught.code === 'REVISION_CONFLICT') {
            setConflict(true);
            setSaveConflict(true);
          }
        },
      }
    );
    return ok === true;
  }

  useSettingsSaveHandler(onSaveHandlerChange, save);

  async function changeSettings(
    change: Partial<Pick<JevProviderStatus['settings'], 'images' | 'longContext'>>
  ) {
    if (!status || action.isRunning() || busy || settingsError) return;
    setOperationKind('settings');
    await action.run(async () => {
      setMessage(null);
      try {
        const next = await callEndpoint(providerEndpoints.updateJevSettings, {
          expectedRevision: status.settings.revision,
          images: status.settings.images,
          longContext: status.settings.longContext,
          ...change,
        });
        if (!action.isMounted()) return;
        queryClient.setQueryData(queryKeys.jev, next);
        setMessage('판단 설정을 저장했어요.');
      } catch (caught) {
        if (action.isMounted())
          setSettingsError(
            caught instanceof ApiError && caught.code === 'REVISION_CONFLICT'
              ? '다른 화면에서 판단 설정이 바뀌었어요. 연결을 새로고침한 뒤 다시 바꿔 주세요.'
              : definiteRejection(caught)
                ? toUiMessage(
                    caught,
                    '판단 설정의 저장 결과를 확인하지 못했어요. 연결을 새로고침해 주세요.'
                  )
                : '판단 설정의 저장 결과를 확인하지 못했어요. 연결을 새로고침해 주세요.'
          );
      }
    });
  }

  async function startTest() {
    if (!status || action.isRunning() || busy || apiKey || conflict) return;
    setOperationKind('test');
    const previous = attemptRef.current;
    const next = previous ?? {
      expectedRevision: status.revision,
      idempotencyKey: crypto.randomUUID(),
    };
    attemptRef.current = next;
    setAttempt(next);
    await action.run(async () => {
      setTestError(null);
      setMessage(null);
      try {
        const result =
          test?.status === 'running'
            ? await callEndpoint(providerEndpoints.readConnectionTest, { id: test.id })
            : await callEndpoint(providerEndpoints.startJevTest, next);
        if (action.isMounted()) acceptTest(result);
      } catch (caught) {
        if (!action.isMounted()) return;
        if (definiteRejection(caught)) {
          attemptRef.current = null;
          setAttempt(null);
          const revisionConflict =
            caught instanceof ApiError && caught.code === 'REVISION_CONFLICT';
          if (revisionConflict) setConflict(true);
          action.fail(
            revisionConflict
              ? '연결 정보가 바뀌었어요. 새로고침한 뒤 다시 테스트해 주세요.'
              : caught instanceof ApiError && caught.code === 'CONNECTION_TEST_RUNNING'
                ? toUiMessage(
                    caught,
                    '테스트 요청을 시작하지 못했어요. API 키와 연결 상태를 확인해 주세요.'
                  )
                : '테스트 요청을 시작하지 못했어요. API 키와 연결 상태를 확인해 주세요.'
          );
        } else {
          setTestError('테스트 결과를 확인하지 못했어요. ‘테스트 상태 확인’을 눌러 주세요.');
        }
      }
    });
  }

  return (
    <section
      hidden={!active}
      className="jev-provider-settings provider-management-form"
      aria-label={view === 'connection' ? 'TypeSafe AI 프로바이더 설정' : 'JEV 모델 설정'}
    >
      <SaveConflictDialog
        open={saveConflict}
        title={'TypeSafe AI 저장 내용 확인'}
        onClose={() => setSaveConflict(false)}
        readSaved={async () => {
          const value = await callEndpoint(providerEndpoints.readJev);
          return () => [
            {
              label: '연결 키',
              value: value.configured ? '설정됨' : '없음',
            },
            { label: '모델', value: value.modelId },
            { label: '주소', value: value.endpoint },
          ];
        }}
      />
      <div className="provider-section-heading">
        <h3>
          {view === 'connection'
            ? JEV_PROVIDER_DEFINITION.label
            : JEV_PROVIDER_DEFINITION.modelLabel}
        </h3>
      </div>
      {loading && (
        <LoadingState
          presentation={status ? 'inline' : 'placeholder'}
          label={'연결 상태를 불러오는 중이에요…'}
        />
      )}
      {status && (
        <>
          <form
            hidden={view !== 'connection'}
            className="editor-grid provider-management-form"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <fieldset className="editor-fields provider-connection-fields full">
              <label>
                {`${String(String(status.configured)) === 'true' ? 'JEV API 키 교체' : 'JEV API 키'}`}
                <input
                  type="password"
                  aria-label={'JEV API 키'}
                  autoComplete="new-password"
                  spellCheck={false}
                  value={apiKey}
                  disabled={busy || unresolved}
                  onChange={(event) => {
                    setApiKey(event.target.value);
                    setMessage(null);
                  }}
                />
                <small className="ui-meta-row">
                  <span>
                    {status.credentialSource === 'saved' ? 'Uimori에 저장한 키' : '등록되지 않음'}
                  </span>
                </small>
              </label>
              <div className="jev-provider-links">
                <a href="https://console.typesafe.ai" target="_blank" rel="noreferrer">
                  {'TypeSafe에서 API 키 발급'}
                </a>
              </div>
            </fieldset>
            <div className="provider-actions full provider-save-actions">
              {status.hasSavedKey && (
                <button
                  type="button"
                  className="secondary provider-delete-key"
                  disabled={busy || unresolved || !!apiKey || conflict}
                  onClick={() => void save(true)}
                >
                  {'저장한 JEV 키 삭제'}
                </button>
              )}
              <small className="provider-save-status">
                {apiKey
                  ? '아직 저장하지 않은 키가 있어요.'
                  : status.configured
                    ? '연결 키가 설정되어 있어요.'
                    : '키를 저장하면 JEV 모델이 등록돼요.'}
              </small>
              {apiKey && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy || unresolved}
                  onClick={() => setApiKey('')}
                >
                  {'입력 지우기'}
                </button>
              )}
              <SaveButton
                label={'JEV API 키 저장'}
                aria-busy={operation === 'save'}
                disabled={!apiKey.trim() || busy || unresolved || conflict}
              />
            </div>
          </form>
          {view === 'model' && (
            <div className="jev-provider-model">
              <dl className="jev-provider-details">
                <div>
                  <dt>{'프로바이더'}</dt>
                  <dd>{JEV_PROVIDER_DEFINITION.label}</dd>
                </div>
                <div>
                  <dt>{'모델 ID'}</dt>
                  <dd>{status.modelId}</dd>
                </div>
              </dl>
              <div className="jev-judgment-settings">
                <div className="jev-settings-rows">
                  <ToggleRow
                    label={'이미지를 보고 선택'}
                    checked={status.settings.images}
                    disabled={busy || !!settingsError}
                    onChange={(images) => void changeSettings({ images })}
                  />
                  <ToggleRow
                    label={'긴 컨텍스트'}
                    description={'기본 전체 64k / 질문별 32k → 확장 262k 토큰'}
                    checked={status.settings.longContext}
                    disabled={busy || !!settingsError}
                    onChange={(longContext) => void changeSettings({ longContext })}
                  />
                </div>
                {operation === 'settings' && (
                  <LoadingState presentation="inline" label={'판단 설정 저장 중…'} />
                )}
                {settingsError && (
                  <NoticeBanner tone="error">
                    {settingsError}{' '}
                    <button
                      type="button"
                      className="link-button"
                      disabled={busy}
                      onClick={refreshStatus}
                    >
                      {'연결 상태 새로고침'}
                    </button>
                  </NoticeBanner>
                )}
              </div>
              <div className="provider-actions">
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={onConnectionOpen}
                >
                  {'프로바이더 설정'}
                </button>
                <a
                  href="https://typesafe.ai/blog/introducing-system-one-models-and-jev"
                  target="_blank"
                  rel="noreferrer"
                >
                  {'JEV 안내'}
                </a>
              </div>
            </div>
          )}
          <section
            hidden={view !== 'model'}
            className="jev-provider-test provider-model-test"
            aria-label={'JEV 연결 테스트'}
          >
            <h4>{'판단 응답 테스트'}</h4>
            <div className="provider-actions">
              <button
                type="button"
                className="secondary"
                disabled={!status.configured || busy || !!apiKey || conflict}
                onClick={() => void startTest()}
              >
                {operation === 'test' || polling
                  ? '응답 확인 중…'
                  : unresolved || testError
                    ? '테스트 상태 확인'
                    : 'JEV 연결 테스트'}
              </button>
            </div>
            {apiKey && <small>{'입력한 키를 저장하거나 지운 뒤 테스트해 주세요.'}</small>}
            {testError && <NoticeBanner tone="error">{testError}</NoticeBanner>}
            {test && (
              <div role="status" className="jev-test-result provider-test-result">
                {test.modelRevision !== status.revision && (
                  <p>{'이전 연결 정보로 실행한 테스트 결과예요.'}</p>
                )}
                <strong>
                  {test.status === 'running'
                    ? '판단을 기다리고 있어요…'
                    : test.status === 'completed'
                      ? '판단 응답을 확인했어요.'
                      : '연결 테스트를 완료하지 못했어요.'}
                </strong>
                {test.status !== 'running' && test.status !== 'completed' && (
                  <p>{testFailure(test.error)}</p>
                )}
                {test.status === 'completed' && score !== null && (
                  <p>
                    {`예제 관련성: ${formatNumber(score * 100, {
                      minimumFractionDigits: 1,
                      maximumFractionDigits: 1,
                    })}%`}
                  </p>
                )}
                <dl className="jev-provider-details">
                  {test.latencyMs !== null && (
                    <div>
                      <dt>{'응답 시간'}</dt>
                      <dd>
                        {`${formatNumber(test.latencyMs / 1000, {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        })}초`}
                      </dd>
                    </div>
                  )}
                  {test.usage.inputTokens !== null && (
                    <div>
                      <dt>{'입력 토큰'}</dt>
                      <dd>{formatNumber(test.usage.inputTokens)}</dd>
                    </div>
                  )}
                  {test.usage.outputTokens !== null && (
                    <div>
                      <dt>{'출력 토큰'}</dt>
                      <dd>{formatNumber(test.usage.outputTokens)}</dd>
                    </div>
                  )}
                  {test.usage.costUsd !== null && (
                    <div>
                      <dt>{'프로바이더 보고 비용'}</dt>
                      <dd>
                        $
                        {formatNumber(test.usage.costUsd, {
                          minimumFractionDigits: 6,
                          maximumFractionDigits: 6,
                        })}
                      </dd>
                    </div>
                  )}
                </dl>
              </div>
            )}
          </section>
        </>
      )}
      {error && (
        <NoticeBanner
          tone="error"
          actions={
            <button type="button" className="secondary" disabled={busy} onClick={refreshStatus}>
              {'연결 상태 새로고침'}
            </button>
          }
        >
          {error}
        </NoticeBanner>
      )}
      <TransientNotice content={message} />
    </section>
  );
}
