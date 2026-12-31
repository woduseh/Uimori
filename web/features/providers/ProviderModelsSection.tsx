import type { ReactNode } from 'react';
import { JEV_PROVIDER_DEFINITION } from '../../../core/jev-provider.js';
import {
  supportsBatchExecution,
  type LibraryConnection,
  type ModelPreset,
} from '../../../core/product.js';
import { asyncExecutionLabel } from './pricing-display.js';
import { parseVertexEndpoint } from '../../../core/vertex-location.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { CopyIcon, ModelIcon, PowerIcon } from '../../ui/ui-icons.js';
import {
  ProviderModelTest,
  ProviderModelTestActions,
  type useProviderModelTests,
} from './ProviderModelTest.js';
import { type ProviderDisplayOrder, versionRef } from './useProviderDisplayOrder.js';
import { EmptyState } from '../../ui/EmptyState.js';

function vertexLocationOf(
  connections: LibraryConnection[],
  connectionId: string
): string | undefined {
  const connection = connections.find((candidate) => candidate.id === connectionId);
  if (connection?.protocol !== 'vertex-gemini-v1') return undefined;
  return parseVertexEndpoint(connection.endpoint)?.location;
}

export function ProviderModelsSection({
  hidden,
  allConnections,
  modelGroups,
  filteredModelsCount,
  totalModelsCount,
  hasJev,
  jevMatches,
  busy,
  displayOrder,
  modelTests,
  modelGroupOpen,
  onToggleModelGroup,
  onOpenJev,
  onShowModel,
  onToggleStatus,
  onMoveVertexLocation,
  onClearQuery,
  renderDeleteModel,
}: {
  hidden: boolean;
  allConnections: LibraryConnection[];
  modelGroups: { connection?: LibraryConnection; models: ModelPreset[] }[];
  filteredModelsCount: number;
  totalModelsCount: number;
  hasJev: boolean;
  jevMatches: boolean;
  busy: boolean;
  displayOrder: ProviderDisplayOrder;
  modelTests: ReturnType<typeof useProviderModelTests>;
  modelGroupOpen: (groupKey: string) => boolean;
  onToggleModelGroup: (groupKey: string, open: boolean) => void;
  onOpenJev: () => void;
  onShowModel: (item: ModelPreset, copy?: boolean) => void;
  onToggleStatus: (item: ModelPreset) => void;
  onMoveVertexLocation: (item: ModelPreset, location: string) => void;
  onClearQuery: () => void;
  renderDeleteModel: (item: ModelPreset) => ReactNode;
}) {
  const { providerIds, dragAttributes, dragHandle, orderMenu } = displayOrder;

  const testAvailable = (item: ModelPreset) =>
    item.enabled !== false &&
    allConnections.some((connection) => connection.id === item.connectionId && connection.enabled);

  const jevModelRow = jevMatches ? (
    <details
      key={JEV_PROVIDER_DEFINITION.id}
      className="provider-model-group"
      open={modelGroupOpen(JEV_PROVIDER_DEFINITION.id)}
      onToggle={(event) => toggleGroup(JEV_PROVIDER_DEFINITION.id, event.currentTarget.open)}
    >
      <summary {...dragAttributes('connection', JEV_PROVIDER_DEFINITION.id)}>
        <span>
          <strong>{JEV_PROVIDER_DEFINITION.label}</strong>
          <small>{'모델 1개'}</small>
        </span>
      </summary>
      <div className="provider-model-group-list">
        <article className="provider-saved-item" aria-label={'JEV 모델'}>
          <div className="provider-item-heading">
            <button
              type="button"
              className="provider-item-open secondary"
              disabled={busy}
              aria-label={'JEV 모델 설정'}
              data-provider-id={JEV_PROVIDER_DEFINITION.id}
              onClick={onOpenJev}
            >
              <strong>{JEV_PROVIDER_DEFINITION.modelLabel}</strong>
              <span className="provider-item-subtitle">{JEV_PROVIDER_DEFINITION.modelId}</span>
            </button>
            <ActionMenu label={'JEV 모델 메뉴'}>
              <button type="button" className="secondary" disabled={busy} onClick={onOpenJev}>
                <ModelIcon size={18} aria-hidden="true" />
                {'모델 설정'}
              </button>
              {orderMenu('connection', JEV_PROVIDER_DEFINITION.id)}
            </ActionMenu>
          </div>
          <section className="provider-model-test" aria-label={'JEV 응답 테스트 설정'}>
            <div className="provider-actions">
              <button
                type="button"
                className="secondary"
                disabled={busy}
                aria-label={'JEV 응답 테스트 설정 열기'}
                onClick={onOpenJev}
              >
                {'테스트 보기'}
              </button>
            </div>
          </section>
        </article>
      </div>
    </details>
  ) : null;

  function toggleGroup(groupKey: string, open: boolean) {
    onToggleModelGroup(groupKey, open);
  }

  return (
    <section hidden={hidden} className="registered-models" aria-label={'저장한 모델 프리셋'}>
      <div className="provider-saved-list settings-group-body">
        {providerIds.map((id) => {
          if (id === JEV_PROVIDER_DEFINITION.id) return jevModelRow;
          const group = modelGroups.find(
            (value) => (value.connection?.id ?? 'missing-provider') === id
          );
          if (!group) return null;
          const groupKey = group.connection?.id ?? 'missing-provider';
          return (
            <details
              className="provider-model-group"
              key={groupKey}
              open={modelGroupOpen(groupKey)}
              onToggle={(event) => toggleGroup(groupKey, event.currentTarget.open)}
            >
              <summary
                {...(group.connection ? dragAttributes('connection', group.connection.id) : {})}
              >
                <span>
                  <strong>{group.connection?.title ?? '프로바이더 확인 필요'}</strong>
                  <small>{`모델 ${group.models.length}개`}</small>
                </span>
              </summary>
              <div className="provider-model-group-list">
                {group.models.map((item) => (
                  <article
                    className="provider-saved-item"
                    key={versionRef(item)}
                    aria-label={`${item.title} 모델`}
                    {...dragAttributes('model', item.id)}
                  >
                    <div className="provider-item-heading">
                      {dragHandle('model', item.id, group.models.length > 1)}
                      <button
                        type="button"
                        className="provider-item-open secondary"
                        disabled={busy}
                        aria-label={`${item.title} 모델 수정`}
                        data-provider-id={item.id}
                        onClick={() => onShowModel(item)}
                      >
                        <strong>{item.title}</strong>
                        {(item.title !== item.modelId ||
                          item.executionMode === 'batch' ||
                          item.enabled === false ||
                          group.connection?.enabled === false) && (
                          <span className="provider-item-subtitle ui-meta-row">
                            {[
                              item.title !== item.modelId ? item.modelId : '',
                              item.executionMode === 'batch'
                                ? supportsBatchExecution(group.connection)
                                  ? asyncExecutionLabel(group.connection?.protocol)
                                  : '실행 방식 확인 필요'
                                : '',
                              item.enabled === false
                                ? '비활성'
                                : group.connection?.enabled === false
                                  ? '프로바이더 비활성'
                                  : '',
                            ]
                              .filter(Boolean)
                              .map((value, index) => (
                                <span key={index}>{value}</span>
                              ))}
                          </span>
                        )}
                      </button>
                      <div className="provider-model-row-actions">
                        <ActionMenu label={`${item.title} 모델 메뉴`}>
                          <div className="action-menu-group">
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              aria-label={`${item.title} 모델 ${String(String(item.enabled !== false)) === 'true' ? '비활성화' : '활성화'}`}
                              onClick={() => onToggleStatus(item)}
                            >
                              <PowerIcon size={18} aria-hidden="true" />{' '}
                              {item.enabled === false ? '활성화' : '비활성화'}
                            </button>
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              aria-label={`${item.title} 모델 복제`}
                              onClick={() => onShowModel(item, true)}
                            >
                              <CopyIcon size={18} aria-hidden="true" />
                              {'복제'}
                            </button>
                          </div>
                          <div className="action-menu-group">
                            <ProviderModelTestActions
                              model={item}
                              records={modelTests.records}
                              vertexLocation={vertexLocationOf(allConnections, item.connectionId)}
                              available={testAvailable(item)}
                              busy={busy}
                              onStart={modelTests.start}
                            />
                          </div>
                          <div className="action-menu-group">{orderMenu('model', item.id)}</div>
                          <div className="action-menu-group">{renderDeleteModel(item)}</div>
                        </ActionMenu>
                      </div>
                    </div>
                    <ProviderModelTest
                      model={item}
                      records={modelTests.records}
                      vertexLocation={vertexLocationOf(allConnections, item.connectionId)}
                      available={testAvailable(item)}
                      busy={busy}
                      onStart={modelTests.start}
                      onCancel={modelTests.cancel}
                      onDismiss={modelTests.dismiss}
                      onChangeLocation={onMoveVertexLocation}
                    />
                  </article>
                ))}
              </div>
            </details>
          );
        })}
        {filteredModelsCount === 0 && !jevMatches && (totalModelsCount > 0 || hasJev) && (
          <EmptyState
            role="status"
            title={'검색 조건에 맞는 모델이 없어요.'}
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
