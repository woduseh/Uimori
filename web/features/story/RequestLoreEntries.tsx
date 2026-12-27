import type { RequestLore } from '../../../core/request-lore.js';
import { formatNumber } from '../../lib/format.js';
import './lore-context.css';

export const partialLoreNote = '스크립트나 프롬프트가 바꾼 로어는 포함 여부가 불확실해요.';

const viaLabels = {
  pinned: '고정 자료',
  selected: '자동 선택',
  retained: '이전 요청 포함',
  'tool-result': '도구 조회',
} as const;
const deliveryLabels = {
  full: '전문',
  excerpt: '읽은 구간',
  summary: '요약만',
  unverified: '포함 여부 미확인',
} as const;

export function RequestLoreEntries({ entries }: { entries: RequestLore['entries'] }) {
  const groups = new Map<string, RequestLore['entries']>();
  for (const entry of entries) {
    const key = `${entry.via}:${entry.delivery}`;
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  return (
    <div className="request-lore-groups">
      {[...groups].map(([key, items]) => {
        const { via, delivery } = items[0];
        return (
          <section className="request-lore-group" key={key}>
            <h5 className="request-lore-group-heading">
              <span>{viaLabels[via]}</span>
              <span>{deliveryLabels[delivery]}</span>
              <span className="request-lore-count">{formatNumber(items.length)}</span>
            </h5>
            <ul className="scene-receipt-lore request-lore-entries">
              {items.map((entry, index) => (
                <li key={`${entry.id}:${index}`}>
                  <details>
                    <summary>
                      {entry.title || entry.id}
                      {entry.source &&
                        entries.some(
                          (other) =>
                            other !== entry &&
                            other.title === entry.title &&
                            other.source?.contentId !== entry.source?.contentId
                        ) && (
                          <small className="request-lore-source-name">
                            {entry.source.sourceName || entry.source.contentId}
                          </small>
                        )}
                    </summary>
                    <dl className="request-lore-identity">
                      {entry.source && (
                        <>
                          <dt>{'출처'}</dt>
                          <dd>{entry.source.sourceName || entry.source.contentId}</dd>
                        </>
                      )}
                      <dt>{'기록 ID'}</dt>
                      <dd>{entry.id}</dd>
                      {entry.source && (
                        <>
                          <dt>{'자료 ID'}</dt>
                          <dd>{entry.source.contentId}</dd>
                          {entry.source.entryId && (
                            <>
                              <dt>{'항목 ID'}</dt>
                              <dd>{entry.source.entryId}</dd>
                            </>
                          )}
                        </>
                      )}
                    </dl>
                  </details>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
