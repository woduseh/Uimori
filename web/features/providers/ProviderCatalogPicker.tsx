import { useState } from 'react';
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import type { ConnectionCatalogState } from './connection-catalog.js';
import { CheckIcon, SearchIcon } from '../../ui/ui-icons.js';
import type { Connection } from '../../../core/product.js';
import { supportedModels } from '../../../core/model-capabilities.js';

type CatalogModel = Connection['catalog'][number];
export function ProviderCatalogPicker({
  connection,
  selectedId,
  busy,
  catalogState,
  onChoose,
  onRefresh,
}: {
  connection: Connection | undefined;
  selectedId: string;
  busy: boolean;
  catalogState: ConnectionCatalogState;
  onChoose: (model: CatalogModel) => void;
  onRefresh: (connection: Connection) => void;
}) {
  const [query, setQuery] = useState(''),
    [limit, setLimit] = useState(24);
  if (!connection) return null;
  const local: CatalogModel[] = supportedModels(connection.protocol).map((item) => ({
    id: item.id,
    name: item.name,
    capabilities: {},
    priceRevision: null,
  }));
  const catalog = [
    ...new Map([...local, ...connection.catalog].map((item) => [item.id, item])).values(),
  ];
  const needle = query.trim().toLocaleLowerCase(),
    models = catalog.filter(
      (item) => !needle || `${item.name} ${item.id}`.toLocaleLowerCase().includes(needle)
    );
  return (
    <section className="provider-catalog full" aria-label={'저장된 모델 목록에서 선택'}>
      {connection.catalogError && (
        <NoticeBanner tone="error">
          {'모델 목록 조회에 실패했어요. 마지막 저장 목록은 유지돼요.'}
        </NoticeBanner>
      )}
      <details className="provider-catalog-disclosure">
        <summary>{'모델 목록에서 선택'}</summary>
        <div className="provider-section-heading">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => onRefresh(connection)}
          >
            {'모델 목록 새로고침'}
          </button>
        </div>
        {(catalogState.loading || catalogState.error) && (
          <LoadingState
            presentation="inline"
            loading={catalogState.loading}
            error={catalogState.error}
            onRetry={catalogState.retry}
          />
        )}
        {catalog.length > 0 ? (
          <>
            <label className="provider-search">
              <SearchIcon size={16} aria-hidden="true" />
              <input
                type="search"
                aria-label={'모델 목록 검색'}
                placeholder={'모델 이름 또는 ID'}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setLimit(24);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !isImeCompositionEvent(event))
                    event.preventDefault();
                }}
              />
            </label>
            <div className="provider-catalog-grid">
              {models.slice(0, limit).map((item) => (
                <button
                  type="button"
                  className={`secondary provider-catalog-choice ${selectedId === item.id ? 'selected' : ''}`}
                  key={item.id}
                  aria-pressed={selectedId === item.id}
                  disabled={busy}
                  onClick={() => onChoose(item)}
                >
                  <strong>{item.name}</strong>
                  {item.name !== item.id && <small>{item.id}</small>}

                  {selectedId === item.id && <CheckIcon size={16} aria-hidden="true" />}
                </button>
              ))}
            </div>
            {!models.length && (
              <p className="muted">{'검색 결과가 없어요. 모델 ID를 직접 입력할 수 있어요.'}</p>
            )}
            {models.length > limit && (
              <button
                type="button"
                className="secondary"
                onClick={() => setLimit((value) => value + 24)}
              >
                {`모델 더 보기: ${limit} / ${models.length}`}
              </button>
            )}
          </>
        ) : (
          !catalogState.loading &&
          !catalogState.error && (
            <p className="muted">
              {'저장된 목록이 없어요. 목록을 새로고침하거나 모델 ID를 직접 입력해 주세요.'}
            </p>
          )
        )}
      </details>
    </section>
  );
}
