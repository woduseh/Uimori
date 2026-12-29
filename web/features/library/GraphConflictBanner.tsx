import { Badge } from '../../ui/Badge.js';

export type ConflictFieldEntry = {
  field: string;
  label: string;
  localDisplay: string;
  serverDisplay: string;
  selected: 'local' | 'server';
};

export type GraphRowConflict<T> = {
  conflictingFields: string[];
  local: T;
  latest: T;
  choices: Record<string, 'local' | 'server'>;
};

export function GraphRowConflictBanner<T extends object>({
  conflict,
  setConflict,
  busy,
  labels,
  format,
  onChange,
  onSave,
}: {
  conflict: GraphRowConflict<T>;
  setConflict: (value: GraphRowConflict<T> | null) => void;
  busy: boolean;
  labels: Record<keyof T, string>;
  format: (field: keyof T, row: T) => string;
  onChange: (fields: Partial<T>) => void;
  onSave: () => void;
}) {
  return (
    <GraphConflictBanner
      entries={conflict.conflictingFields.map((field) => {
        const key = field as keyof T;
        return {
          field,
          label: labels[key] ?? field,
          localDisplay: format(key, conflict.local),
          serverDisplay: format(key, conflict.latest),
          selected: conflict.choices[field] ?? 'local',
        };
      })}
      busy={busy}
      onChooseField={(field, choice) => {
        const source = choice === 'local' ? conflict.local : conflict.latest;
        const key = field as keyof T;
        const next: Partial<T> = {};
        next[key] = source[key];
        onChange(next);
        setConflict({ ...conflict, choices: { ...conflict.choices, [field]: choice } });
      }}
      onSaveMerged={onSave}
      onAdoptServerAll={() => {
        onChange(conflict.latest);
        setConflict(null);
      }}
      onDismissKeepEditing={() => setConflict(null)}
    />
  );
}

export function GraphConflictBanner({
  entries,
  busy,
  onChooseField,
  onSaveMerged,
  onAdoptServerAll,
  onDismissKeepEditing,
}: {
  entries: readonly ConflictFieldEntry[];
  busy: boolean;
  onChooseField: (field: string, choice: 'local' | 'server') => void;
  onSaveMerged: () => void;
  onAdoptServerAll: () => void;
  onDismissKeepEditing: () => void;
}) {
  return (
    <section className="graph-conflict-banner" role="alert" data-testid="graph-conflict-banner">
      <div className="graph-conflict-head">
        <div className="graph-conflict-title-row">
          <Badge tone="warning">{'동시 수정 충돌'}</Badge>
          <strong>{'다른 탭이나 도우미가 같은 필드를 먼저 저장했어요.'}</strong>
        </div>
        <p className="graph-conflict-desc">
          {
            '충돌하지 않은 다른 필드는 자동으로 최신본에 맞춰 두었어요. 아래 충돌 항목만 비교해 남길 내용을 고르거나, 편집 칸에서 직접 합친 뒤 저장해 주세요.'
          }
        </p>
      </div>

      <div className="graph-conflict-fields">
        {entries.map((entry) => (
          <div
            key={entry.field}
            className="graph-conflict-field"
            data-testid={`graph-conflict-field-${entry.field}`}
          >
            <div className="graph-conflict-field-head">
              <strong>{entry.label}</strong>
              <div
                className="graph-conflict-field-choices"
                role="group"
                aria-label={`${entry.label} 선택`}
              >
                <button
                  type="button"
                  className={entry.selected === 'local' ? 'primary' : 'secondary'}
                  aria-pressed={entry.selected === 'local'}
                  disabled={busy}
                  onClick={() => onChooseField(entry.field, 'local')}
                >
                  {'내 내용 유지'}
                </button>
                <button
                  type="button"
                  className={entry.selected === 'server' ? 'primary' : 'secondary'}
                  aria-pressed={entry.selected === 'server'}
                  disabled={busy}
                  onClick={() => onChooseField(entry.field, 'server')}
                >
                  {'서버 내용 적용'}
                </button>
              </div>
            </div>
            <div className="graph-conflict-compare">
              <div
                className="graph-conflict-pane"
                data-selected={entry.selected === 'local' ? 'true' : undefined}
              >
                <span className="graph-conflict-pane-label">{'내 편집 내용'}</span>
                <pre className="graph-conflict-pane-text">{entry.localDisplay}</pre>
              </div>
              <div
                className="graph-conflict-pane"
                data-selected={entry.selected === 'server' ? 'true' : undefined}
              >
                <span className="graph-conflict-pane-label">{'서버 최신 내용'}</span>
                <pre className="graph-conflict-pane-text">{entry.serverDisplay}</pre>
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="graph-conflict-actions">
        <button
          type="button"
          className="primary"
          data-testid="graph-conflict-save-merged"
          disabled={busy}
          onClick={onSaveMerged}
        >
          {'선택 내용으로 저장'}
        </button>
        <button
          type="button"
          className="secondary"
          data-testid="graph-conflict-adopt-server"
          disabled={busy}
          onClick={onAdoptServerAll}
        >
          {'서버 최신본으로 모두 불러오기'}
        </button>
        <button type="button" className="ghost" disabled={busy} onClick={onDismissKeepEditing}>
          {'닫고 직접 편집'}
        </button>
      </div>
    </section>
  );
}
