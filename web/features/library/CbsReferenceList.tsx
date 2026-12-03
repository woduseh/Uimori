import type {
  CbsReferenceFinding,
  CbsReferenceIndex,
  CbsVariableReferences,
  CbsVariableUse,
} from '../../../core/cbs-references.js';
import { formatNumber } from '../../lib/format.js';
import './cbs-references.css';
import { Badge } from '../../ui/Badge.js';

export type CbsUseLocator = (use: CbsVariableUse) => string[];

function itemLabel(use: CbsVariableUse) {
  if (use.item === null) return null;
  const number = use.item + 1;
  switch (use.section) {
    case 'greetings':
      return use.item === 0 ? '기본 첫 메시지' : `대체 첫 메시지 ${formatNumber(Number(use.item))}`;
    case 'lore':
      return use.label || '이름 없는 로어';
    case 'regex':
      return use.label || `정규식 ${formatNumber(Number(number))}`;
    case 'triggers':
      return use.label || `트리거 ${formatNumber(Number(number))}`;
    default:
      return use.label || `${formatNumber(Number(number))}번`;
  }
}

function fieldLabel(use: CbsVariableUse) {
  if (use.field.startsWith('conditions.')) return '조건';
  if (use.field.startsWith('effect.')) return use.origin === 'lua' ? null : '효과';
  switch (use.field) {
    case 'description':
      return '설명';
    case 'post_history_instructions':
      return '글로벌 노트';
    case 'mes_example':
      return '대화 예시';
    case 'in':
      return '찾을 내용';
    case 'out':
      return '바꿀 내용';
    case 'text':
      return '본문';
    case 'innerFormat':
      return '감싸는 형식';
    case 'defaultText':
      return '작가 노트 기본값';
    default:
      return null;
  }
}

export function cbsUseLocator(sectionTitle: (section: string) => string): CbsUseLocator {
  return (use) =>
    [sectionTitle(use.section), itemLabel(use), fieldLabel(use)].filter(
      (part): part is string => !!part
    );
}

export const listedUses = (entry: CbsVariableReferences) =>
  entry.uses.filter((use) => use.access !== 'default' && use.access !== 'define');

export function CbsUseList({
  uses,
  locate,
  onJump,
}: {
  uses: CbsVariableUse[];
  locate: CbsUseLocator;
  onJump: (use: CbsVariableUse) => void;
}) {
  if (!uses.length) return <p className="muted cbs-use-empty">{'사용처를 찾지 못함'}</p>;
  return (
    <ul className="cbs-use-list">
      {uses.map((use, index) => (
        <li key={index}>
          <button type="button" className="cbs-use" onClick={() => onJump(use)}>
            <span className="cbs-use-location">
              {locate(use).map((part, i) => (
                <span key={i}>{part}</span>
              ))}
            </span>
            <span className="cbs-use-access">
              {use.origin === 'lua' && <Badge tone="outline">Lua</Badge>}
              {use.access === 'update' ? '변경' : use.access === 'write' ? '쓰기' : '읽기'}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function cbsFindingLabel(finding: CbsReferenceFinding): string {
  switch (finding.code) {
    case 'read-without-default':
      return '기본값 없이 읽음';
    case 'never-read':
      return finding.certain ? '읽는 곳 없음' : '읽는 곳이 없을 수 있음';
    case 'toggle-unused':
      return finding.certain ? '쓰지 않는 토글' : '쓰지 않을 수 있는 토글';
    case 'toggle-undefined':
      return '이 자료에 정의되지 않음';
  }
}

export const findingsFor = (index: CbsReferenceIndex, entry: CbsVariableReferences) =>
  index.findings.filter((item) => item.scope === entry.scope && item.name === entry.name);

export const hasDynamicNames = (index: CbsReferenceIndex) =>
  Object.values(index.dynamic).some((counts) => counts.reads || counts.writes);

export function CbsReferenceList({
  index,
  include = () => true,
  locate,
  onJump,
  onAddDefault,
  heading,
}: {
  index: CbsReferenceIndex;
  heading?: string;
  include?: (entry: CbsVariableReferences) => boolean;
  locate: CbsUseLocator;
  onJump: (use: CbsVariableUse) => void;
  onAddDefault?: (name: string) => void;
}) {
  const entries = index.variables.filter(include);
  const missing = onAddDefault
    ? index.findings
        .filter((finding) => finding.code === 'read-without-default')
        .map((finding) => finding.name)
    : [];
  const title = heading ?? '변수와 토글 사용처';
  return (
    <section className="cbs-references" aria-label={title}>
      <h3>{title}</h3>
      {missing.length > 0 && (
        <div className="cbs-missing-defaults">
          <h4>{'기본값 없이 읽는 변수'}</h4>
          <ul>
            {missing.map((name) => (
              <li key={name}>
                <code>{name}</code>
                <button
                  type="button"
                  className="ghost"
                  aria-label={`${name} 기본값 추가`}
                  onClick={() => onAddDefault?.(name)}
                >
                  {'기본값 추가'}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {entries.length === 0 ? (
        <p className="muted cbs-use-empty">{'사용처를 찾지 못함'}</p>
      ) : (
        <ul className="cbs-reference-list">
          {entries.map((entry) => (
            <li key={`${entry.scope}:${entry.name}`}>
              <CbsReferenceRow
                entry={entry}
                findings={findingsFor(index, entry)}
                locate={locate}
                onJump={onJump}
              />
            </li>
          ))}
        </ul>
      )}
      {hasDynamicNames(index) && (
        <p className="muted cbs-dynamic-note">
          {'이름을 계산해서 정하는 사용처가 있어서 일부 판단은 확실하지 않아요.'}
        </p>
      )}
    </section>
  );
}

function CbsReferenceRow({
  entry,
  findings,
  locate,
  onJump,
}: {
  entry: CbsVariableReferences;
  findings: CbsReferenceFinding[];
  locate: CbsUseLocator;
  onJump: (use: CbsVariableUse) => void;
}) {
  const scope =
    entry.toggle !== null
      ? '토글'
      : entry.scope === 'temp'
        ? '임시 변수'
        : entry.scope === 'global'
          ? '글로벌 변수'
          : null;
  return (
    <details className="cbs-reference">
      <summary>
        <span className="cbs-reference-name">
          <code>{entry.toggle ?? entry.name}</code>
          {scope && <Badge tone="outline">{scope}</Badge>}
        </span>
        <span className="cbs-reference-counts">
          <span>{`읽기 ${formatNumber(Number(entry.reads))}`}</span>
          <span>{`쓰기 ${formatNumber(Number(entry.writes))}`}</span>
        </span>
        {findings.map((finding) => (
          <span key={finding.code} className="cbs-finding" data-certain={finding.certain}>
            {cbsFindingLabel(finding)}
          </span>
        ))}
      </summary>
      <CbsUseList uses={listedUses(entry)} locate={locate} onJump={onJump} />
    </details>
  );
}
