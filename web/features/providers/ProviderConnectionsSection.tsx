import type { ReactNode } from 'react';
import { JEV_PROVIDER_DEFINITION } from '../../../core/jev-provider.js';
import type { LibraryConnection, ProviderProtocol } from '../../../core/product.js';
import { PROVIDER_CHOICES } from '../../../core/provider-definitions.js';
import {
  isVertexInteractionsLocation,
  parseVertexEndpoint,
} from '../../../core/vertex-location.js';
import { providerLabel } from '../library/builtin-labels.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  ConnectionIcon,
  CopyIcon,
  ForwardIcon,
  ModelIcon,
  PowerIcon,
  RefreshIcon,
} from '../../ui/ui-icons.js';
import { type ProviderDisplayOrder, versionRef } from './useProviderDisplayOrder.js';
import { EmptyState } from '../../ui/EmptyState.js';

export function ProviderConnectionsSection({
  hidden,
  connections,
  modelCounts,
  totalConnections,
  hasJev,
  jevMatches,
  busy,
  testMode,
  displayOrder,
  onOpenJev,
  onShowConnection,
  onStartModelFor,
  onRefreshCatalog,
  onToggleStatus,
  onClearQuery,
  renderDeleteConnection,
}: {
  hidden: boolean;
  connections: LibraryConnection[];
  modelCounts: ReadonlyMap<string, number>;
  totalConnections: number;
  hasJev: boolean;
  jevMatches: boolean;
  busy: boolean;
  testMode: boolean;
  displayOrder: ProviderDisplayOrder;
  onOpenJev: () => void;
  onShowConnection: (item: LibraryConnection, copy?: boolean) => void;
  onStartModelFor: (item: LibraryConnection) => void;
  onRefreshCatalog: (item: LibraryConnection) => void;
  onToggleStatus: (item: LibraryConnection) => void;
  onClearQuery: () => void;
  renderDeleteConnection: (item: LibraryConnection) => ReactNode;
}) {
  const { providerIds, canReorderConnections, dragAttributes, dragHandle, orderMenu } =
    displayOrder;

  const jevConnectionRow = jevMatches ? (
    <article
      key={JEV_PROVIDER_DEFINITION.id}
      className="provider-saved-item"
      aria-label={'TypeSafe AI 프로바이더'}
      {...dragAttributes('connection', JEV_PROVIDER_DEFINITION.id)}
    >
      <div className="provider-item-heading">
        {dragHandle('connection', JEV_PROVIDER_DEFINITION.id, canReorderConnections)}
        <button
          type="button"
          className="provider-item-open secondary"
          disabled={busy}
          aria-label={'TypeSafe AI 프로바이더 수정'}
          data-provider-id={JEV_PROVIDER_DEFINITION.id}
          onClick={onOpenJev}
        >
          <strong>TypeSafe AI</strong>
          <span className="provider-item-subtitle">{'모델 1개'}</span>
        </button>
        <ActionMenu label={'TypeSafe AI 프로바이더 메뉴'}>
          <button type="button" className="secondary" disabled={busy} onClick={onOpenJev}>
            <ConnectionIcon size={18} aria-hidden="true" />
            {'연결 설정'}
          </button>
          {orderMenu('connection', JEV_PROVIDER_DEFINITION.id)}
        </ActionMenu>
      </div>
    </article>
  ) : null;

  return (
    <section hidden={hidden} aria-label={'저장한 프로바이더'}>
      <div className="connection-list provider-saved-list settings-group-body">
        {providerIds.map((id) => {
          if (id === JEV_PROVIDER_DEFINITION.id) return jevConnectionRow;
          const item = connections.find((value) => value.id === id);
          if (!item) return null;
          const vertexLocation =
            item.protocol === 'vertex-gemini-v1'
              ? parseVertexEndpoint(item.endpoint)?.location
              : undefined;
          const unsupportedVertexLocation =
            vertexLocation !== undefined && !isVertexInteractionsLocation(vertexLocation);
          const subtitleItems = [
            item.title !== providerLabel(item.protocol) ? providerLabel(item.protocol) : '',
            vertexLocation ?? '',
            `모델 ${modelCounts.get(item.id) ?? 0}개`,
            !item.enabled ? '비활성' : '',
          ].filter(Boolean);
          return (
            <article
              className="provider-saved-item"
              key={versionRef(item)}
              aria-label={`${item.title} 프로바이더`}
              {...dragAttributes('connection', item.id)}
            >
              <div className="provider-item-heading">
                {dragHandle('connection', item.id, canReorderConnections)}
                <button
                  type="button"
                  className="provider-item-open secondary"
                  disabled={busy}
                  aria-label={`${item.title} 프로바이더 수정`}
                  data-provider-id={item.id}
                  onClick={() => onShowConnection(item)}
                >
                  <strong>{item.title}</strong>
                  <span className="provider-item-subtitle ui-meta-row">
                    {subtitleItems.map((value, index) => (
                      <span key={index}>{value}</span>
                    ))}
                  </span>
                </button>
                <ActionMenu label={`${item.title} 프로바이더 메뉴`}>
                  <div className="action-menu-group">
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => onStartModelFor(item)}
                    >
                      <ModelIcon size={18} aria-hidden="true" />
                      {'이 프로바이더에 모델 추가'}
                      <span className="sr-only">{` (${item.title})`}</span>
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      aria-label={`${item.title} 모델 목록 새로고침`}
                      onClick={() => onRefreshCatalog(item)}
                    >
                      <RefreshIcon size={18} aria-hidden="true" />
                      {'모델 목록 새로고침'}
                    </button>
                  </div>
                  <div className="action-menu-group">
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      aria-label={`${item.title} 프로바이더 ${String(String(item.enabled)) === 'true' ? '비활성화' : '활성화'}`}
                      onClick={() => onToggleStatus(item)}
                    >
                      <PowerIcon size={18} aria-hidden="true" />{' '}
                      {item.enabled ? '비활성화' : '활성화'}
                    </button>
                    {(testMode || item.protocol !== 'fixture-sse-v1') && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        aria-label={`${item.title} 프로바이더 복제`}
                        onClick={() => onShowConnection(item, true)}
                      >
                        <CopyIcon size={18} aria-hidden="true" />
                        {'복제'}
                      </button>
                    )}
                    {orderMenu('connection', item.id)}
                  </div>
                  <div className="action-menu-group">{renderDeleteConnection(item)}</div>
                </ActionMenu>
              </div>
              {unsupportedVertexLocation && (
                <NoticeBanner tone="error" className="provider-item-notice">
                  {`현재 위치(${vertexLocation})는 Interactions API를 지원하지 않아요. global, us, eu 중 하나로 변경해 주세요.`}
                </NoticeBanner>
              )}
              {item.catalogError && (
                <NoticeBanner tone="error" className="provider-item-notice">
                  {'모델 목록 조회 실패, 마지막 저장 목록을 유지해요.'}
                </NoticeBanner>
              )}
            </article>
          );
        })}

        {connections.length === 0 && !jevMatches && (totalConnections > 0 || hasJev) && (
          <EmptyState
            role="status"
            title={'검색 조건에 맞는 프로바이더가 없어요.'}
            actions={
              <button type="button" className="secondary" onClick={onClearQuery}>
                {'검색 지우기'}
              </button>
            }
          />
        )}
      </div>
    </section>
  );
}

export function ProviderTemplatePicker({
  busy,
  testMode,
  onOpenJev,
  onStartProvider,
}: {
  busy: boolean;
  testMode: boolean;
  onOpenJev: () => void;
  onStartProvider: (protocol: ProviderProtocol) => void;
}) {
  return (
    <section className="provider-selection" aria-label={'프로바이더 선택'}>
      <div className="provider-template-grid">
        {PROVIDER_CHOICES.filter((item) => item.id !== 'fixture-sse-v1').map((item) => (
          <button
            type="button"
            className="secondary provider-template"
            key={item.id}
            disabled={busy}
            onClick={() => (item.kind === 'judgment' ? onOpenJev() : onStartProvider(item.id))}
          >
            <span className="provider-template-icon">
              <ConnectionIcon size={20} />
            </span>
            <strong>{item.kind === 'judgment' ? item.label : providerLabel(item.id)}</strong>
            <small>
              {item.kind === 'judgment'
                ? '서버 API 키 인증'
                : item.id === 'codex-app-server-v1'
                  ? '개인 ChatGPT 구독, 서버 실행'
                  : item.id === 'vertex-gemini-v1'
                    ? 'Gemini, 서비스 계정 인증'
                    : item.id === 'google-gemini-v1'
                      ? 'Gemini, AI Studio API 키 인증'
                      : item.id === 'openai-chat-v1'
                        ? '호환 API 또는 로컬 서버'
                        : '서버 API 키 인증'}
            </small>
            <ForwardIcon size={16} />
          </button>
        ))}
      </div>
      {testMode && (
        <details className="provider-test-template">
          <summary>{'개발 및 검사용 프로바이더'}</summary>
          <button
            type="button"
            className="secondary"
            onClick={() => onStartProvider('fixture-sse-v1')}
          >
            {'로컬 fixture로 설정'}
          </button>
        </details>
      )}
    </section>
  );
}
