import { formatNumber } from '../../lib/format.js';
import { usageCompact } from '../../lib/usage-display.js';
import type { LoreContextSnapshot } from '../../../core/lore-context.js';
import './lore-context.css';

const reasons = (): Record<string, string> => ({
  disabled: '참고 로어 유지 안 함',
  'new-scene': '새 장면 시작에 맞춰 이전 유지 로어 정리',
  'source-or-canon-changed': '원문이나 확정 설정 변경',
  'provided-as-pinned': '고정 자료에 포함되어 중복 제외',
  'resource-scope-or-revision-changed': '자료 범위나 내용 변경',
  'retention-budget': '유지 한도에 맞춰 오래된 항목 정리',
});

export function LoreContextDiagnostics({
  snapshot,
  reset = false,
  label = '유지 중인 참고 로어',
  hideHeading = false,
}: {
  snapshot?: LoreContextSnapshot;
  reset?: boolean;
  label?: string;
  hideHeading?: boolean;
}) {
  if (!snapshot) return <p className="muted">{'이 실행에는 유지 중인 참고 로어가 없어요.'}</p>;
  const retainedEntries = Number(snapshot.stats.retainedEntries);
  const retainedTokens = Number(snapshot.stats.retainedTokens);
  const droppedEntries = Number(snapshot.stats.droppedEntries);

  return (
    <section className="lore-context-result" aria-label={label}>
      {!hideHeading && <h4>{label}</h4>}
      <p
        className="lore-context-summary"
        title={
          retainedEntries > 0
            ? `유지 ${formatNumber(retainedEntries)} / 최대 ${formatNumber(Number(snapshot.policy.maxRetainedEntries))}건, 약 ${formatNumber(retainedTokens)} / ${formatNumber(Number(snapshot.policy.maxRetainedTokens))}토큰`
            : undefined
        }
      >
        {retainedEntries === 0
          ? '유지 중인 참고 로어가 없어요.'
          : `유지 중인 로어 ${formatNumber(retainedEntries)}건, 약 ${usageCompact(retainedTokens)}토큰`}
        {droppedEntries > 0 && ` (정리 ${formatNumber(droppedEntries)}건)`}
      </p>
      {reset && <p className="muted">{'이 요청에서 이전 유지 로어를 비우도록 선택했어요.'}</p>}
      {snapshot.stats.reasons.length > 0 && (
        <ul className="lore-context-reasons">
          {snapshot.stats.reasons.map((reason) => (
            <li key={reason}>{reasons()[reason] ?? reason}</li>
          ))}
        </ul>
      )}
      {!!snapshot.entries.length && (
        <ol className="lore-context-entries">
          {snapshot.entries.map((entry, index) => (
            <li key={`${entry.id}:${entry.revision}:${entry.start}:${entry.end}:${index}`}>
              <details>
                <summary className="lore-context-entry-summary">
                  <span className="lore-context-entry-title">{entry.title || entry.id}</span>
                  <span className="lore-context-entry-meta">
                    {`${formatNumber(Number(entry.text.length))}자`}
                  </span>
                </summary>
                <pre>{entry.text}</pre>
              </details>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
