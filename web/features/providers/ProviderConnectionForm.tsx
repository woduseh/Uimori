import type { ReactNode, RefObject, Dispatch, SetStateAction } from 'react';
import { useQuery } from '@tanstack/react-query';
import { type CodexRuntimeStatus, providerEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import type { LibraryConnection, ModelPreset, ProviderProtocol } from '../../../core/product.js';
import { PROVIDER_DEFINITIONS, providerDefinition } from '../../../core/provider-definitions.js';
import { providerLabel, providerLimitations } from '../library/builtin-labels.js';
import { ToggleRow } from '../../ui/ToggleRow.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { IconButton } from '../../ui/IconButton.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import { VertexCredentialUpload } from './VertexCredentialUpload.js';
import type { ProviderEditorState, ConnectionDraft } from './provider-editor-state.js';
import {
  isVertexInteractionsLocation,
  parseVertexEndpoint,
  vertexLocationOptions,
  vertexModelsEndpoint,
} from '../../../core/vertex-location.js';
import { vertexLocationLabel } from './vertex-location-label.js';

function vertexParts(endpoint: string) {
  const parsed = parseVertexEndpoint(endpoint);
  return {
    projectId: parsed?.projectId ?? endpoint.match(/\/projects\/([^/]+)\//u)?.[1] ?? '',
    location: parsed?.location ?? endpoint.match(/\/locations\/([^/]+)\//u)?.[1] ?? 'global',
  };
}

type Props = {
  hidden: boolean;
  testMode: boolean;
  draft: ProviderEditorState['connection'];
  connections: LibraryConnection[];
  models?: ModelPreset[];
  conflict: boolean;
  deleted: boolean;
  busy: boolean;
  saving: boolean;
  operationBusy: boolean;
  formRef: RefObject<HTMLFormElement | null>;
  onChange: Dispatch<SetStateAction<ConnectionDraft>>;
  onUploadBusy: (busy: boolean) => void;
  onSubmit: () => Promise<boolean>;
  onReload: () => void;
  onDone: () => void;
  onOpenAgents?: () => void;
  deleteAction: ReactNode;
};
export function ProviderConnectionForm({
  hidden,
  testMode,
  draft,
  connections,
  models = [],
  conflict,
  deleted,
  busy,
  saving,
  operationBusy,
  formRef,
  onChange,
  onUploadBusy,
  onSubmit,
  onReload,
  onDone,
  onOpenAgents,
  deleteAction,
}: Props) {
  const {
    value: connection,
    editing: editingConnection,

    baseline: connectionBaseline,
  } = draft;
  const codex = connection.protocol === 'codex-app-server-v1';
  const codexStatusQuery = useQuery<CodexRuntimeStatus>({
    queryKey: queryKeys.codexRuntime,
    queryFn: ({ signal }) => callEndpoint(providerEndpoints.readCodexRuntime, {}, signal),
    enabled: codex && !hidden,
    retry: 0,
  });
  const codexStatus = codexStatusQuery.data;
  const codexStatusText = codexStatusQuery.isPending
    ? 'Codex 로그인 상태를 확인하는 중이에요…'
    : codexStatusQuery.isError || !codexStatus
      ? 'Codex 로그인 상태를 확인하지 못했어요.'
      : codexStatus.authenticated && codexStatus.authMode === 'chatgpt'
        ? 'ChatGPT 구독으로 연결돼 있어요.'
        : !codexStatus.available
          ? '서버에 공식 Codex 실행기 설정이 필요해요.'
          : codexStatus.authMode === 'apikey'
            ? 'API 키 연결 대신 ChatGPT 구독 로그인이 필요해요.'
            : codexStatus.login
              ? 'ChatGPT 구독 로그인을 진행 중이에요.'
              : 'ChatGPT 구독 로그인이 필요해요.';
  const vertex = connection.protocol === 'vertex-gemini-v1';
  const { projectId: vertexProjectId, location: vertexLocation } = vertexParts(connection.endpoint);
  const deferredModelCount =
    vertex && editingConnection
      ? models.filter(
          (item) => item.connectionId === editingConnection.id && item.executionMode === 'batch'
        ).length
      : 0;
  const endpointLabel = codex
    ? 'Codex 실행 위치'
    : vertex
      ? 'Google Agent Platform 요청 주소'
      : connection.protocol === 'fixture-sse-v1'
        ? '로컬 요청 주소'
        : 'API 기본 주소';
  const savedConnection =
    editingConnection && connections.find((item) => item.id === editingConnection.id);
  const staleConnection =
    !!savedConnection && savedConnection.revision !== editingConnection?.revision;
  const reloadButton = editingConnection && (
    <button
      type="button"
      className="secondary"
      disabled={busy}
      onClick={() => {
        onReload();
      }}
    >
      {'최신 프로바이더 설정 불러오기'}
    </button>
  );
  return (
    <form
      hidden={hidden}
      ref={formRef}
      className="editor-grid provider-management-form"
      aria-label={'프로바이더 편집 양식'}
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit();
      }}
    >
      {editingConnection && (
        <h3 className="full">
          {'프로바이더 수정'}
          {JSON.stringify(connection) !== connectionBaseline && (
            <small className="provider-heading-status">{'미저장 변경'}</small>
          )}
        </h3>
      )}
      {deleted ? (
        <NoticeBanner tone="error" className="full">
          {'이 프로바이더는 다른 화면에서 삭제됐어요. 입력한 내용은 이 화면에 남아 있어요.'}
        </NoticeBanner>
      ) : conflict ? (
        <NoticeBanner tone="error" className="full" actions={reloadButton}>
          {'프로바이더가 변경됐어요. 최신 설정을 불러와 주세요.'}
        </NoticeBanner>
      ) : (
        staleConnection && (
          <div className="provider-draft-note full">
            <p>{'프로바이더가 변경됐어요.'}</p>
            {reloadButton}
          </div>
        )
      )}
      <fieldset className="editor-fields full provider-connection-fields" disabled={busy}>
        <label>
          {'프로바이더 종류'}
          <select
            aria-label={'프로바이더 프로토콜'}
            value={connection.protocol}
            onChange={(event) => {
              const protocol = event.target.value as ProviderProtocol,
                definition = providerDefinition(protocol);
              onChange({
                ...connection,
                protocol,
                endpoint: definition.endpointDefault,
                credentialRef: '',
                apiKey: undefined,
                vertexAccount: undefined,
              });
            }}
          >
            {PROVIDER_DEFINITIONS.filter(
              (item) => testMode || item.id !== 'fixture-sse-v1' || connection.protocol === item.id
            ).map((item) => (
              <option key={item.id} value={item.id}>
                {providerLabel(item.id)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {'프로바이더 이름'}
          <input
            aria-label={'프로바이더 이름'}
            required
            maxLength={160}
            value={connection.title}
            onChange={(event) => onChange({ ...connection, title: event.target.value })}
          />
        </label>
        {vertex && (
          <VertexCredentialUpload
            credentialRef={connection.credentialRef}
            account={connection.vertexAccount}
            disabled={operationBusy}
            onBusy={onUploadBusy}
            onRegistered={(value) =>
              onChange((current) => ({
                ...current,
                credentialRef: '',
                apiKey: undefined,
                vertexAccount: value,
                endpoint: vertexModelsEndpoint(
                  value.projectId,
                  vertexParts(current.endpoint).location
                ),
              }))
            }
          />
        )}
        {vertex && (
          <label className="full">
            {'Google Cloud 프로젝트 ID'}
            <input
              aria-label={'Google Cloud 프로젝트 ID'}
              placeholder="my-project"
              value={vertexProjectId}
              onChange={(event) =>
                onChange({
                  ...connection,
                  endpoint: event.target.value.trim()
                    ? vertexModelsEndpoint(event.target.value.trim(), vertexLocation)
                    : '',
                })
              }
            />
          </label>
        )}
        {vertex && (
          <label className="full">
            {'위치'}
            <select
              aria-label={'위치'}
              disabled={!vertexProjectId}
              value={vertexLocation}
              onChange={(event) =>
                onChange({
                  ...connection,
                  endpoint: vertexModelsEndpoint(vertexProjectId, event.target.value),
                })
              }
            >
              {vertexLocationOptions(vertexLocation).map((location) => (
                <option key={location} value={location}>
                  {vertexLocationLabel(location)}
                </option>
              ))}
            </select>
            {vertexProjectId && !isVertexInteractionsLocation(vertexLocation) ? (
              <small className="error">
                {'Interactions API는 global, us, eu 위치만 지원해요. 위치를 변경해 주세요.'}
              </small>
            ) : vertexProjectId && vertexLocation !== 'global' && deferredModelCount > 0 ? (
              <small className="error">
                {`이 연결을 사용하는 Deferred 모델 ${formatNumber(deferredModelCount)}개는 global 위치에서만 실행할 수 있어요.`}
              </small>
            ) : vertexProjectId && vertexLocation === 'global' ? (
              <small className="muted">
                {'실시간과 Deferred(비동기, 50% 할인) 실행을 모두 사용할 수 있어요.'}
              </small>
            ) : vertexProjectId ? (
              <small className="muted">
                {'실시간 실행만 지원해요. Deferred(50% 할인) 실행은 global 위치가 필요해요.'}
              </small>
            ) : null}
          </label>
        )}
        <label className="full">
          {endpointLabel}
          <input
            aria-label={endpointLabel}
            type="url"
            required
            readOnly={codex}
            placeholder={
              vertex
                ? 'https://aiplatform.googleapis.com/v1/projects/PROJECT_ID/locations/global/publishers/google/models'
                : connection.protocol === 'fixture-sse-v1'
                  ? 'http://127.0.0.1:포트'
                  : 'https://provider.example/v1'
            }
            value={connection.endpoint}
            onChange={(event) => onChange({ ...connection, endpoint: event.target.value })}
          />
        </label>
        {codex && (
          <NoticeBanner
            className="full"
            actions={
              onOpenAgents && (
                <button type="button" className="secondary" disabled={busy} onClick={onOpenAgents}>
                  {'에이전트와 구독에서 로그인 관리'}
                </button>
              )
            }
          >
            {codexStatusText}
          </NoticeBanner>
        )}
        {!codex && !vertex && (
          <label className="full">
            {'API 키'}
            <input
              aria-label={'API 키'}
              type="password"
              autoComplete="new-password"
              placeholder={
                connection.credentialRef
                  ? '등록됨 (변경할 때 입력)'
                  : connection.protocol === 'google-gemini-v1'
                    ? 'Google AI Studio에서 발급한 API 키'
                    : 'API 키 (인증 없는 서버는 생략)'
              }
              value={connection.apiKey ?? ''}
              onChange={(event) => onChange({ ...connection, apiKey: event.target.value })}
            />
            {connection.credentialRef && (
              <button
                type="button"
                className="ghost"
                onClick={() => onChange({ ...connection, apiKey: null, credentialRef: '' })}
              >
                {'등록한 키 삭제'}
              </button>
            )}
          </label>
        )}
        <ToggleRow
          label={'이 프로바이더 사용'}
          checked={connection.enabled}
          onChange={(enabled) => onChange({ ...connection, enabled })}
        />
        <details className="provider-definition full">
          <summary>{'연결 안내'}</summary>
          <ul>
            {providerLimitations(connection.protocol).map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </details>
      </fieldset>
      <div className="provider-actions full provider-save-actions">
        {editingConnection && deleteAction}
        <IconButton
          icon={CloseIcon}
          label={'프로바이더 편집 끝내기'}
          disabled={busy}
          onClick={() => onDone()}
        />
        <SaveButton
          label={editingConnection ? '프로바이더 변경 저장' : '프로바이더 등록'}
          text={editingConnection ? '저장' : '등록'}
          disabled={busy}
          aria-busy={saving}
        />
      </div>
    </form>
  );
}
