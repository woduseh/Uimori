import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  DisclosurePolicy,
  NarrativeEntity,
  NarrativeEpistemic,
} from '../../../core/narrative-entities.js';
import type { PackageImage } from '../../../core/package-images.js';
import { formatNumber } from '../../lib/format.js';
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
import { Badge } from '../../ui/Badge.js';
import { Chip } from '../../ui/Chip.js';
import { Dialog } from '../../ui/Dialog.js';
import { movePickerChoiceFocus } from '../../ui/picker-keyboard.js';
import { AddIcon, SearchIcon } from '../../ui/ui-icons.js';
import { EntityAvatar } from './EntityAvatar.js';
import './entity-directory.css';

const DISCLOSURE_POLICY_LABELS: Record<DisclosurePolicy, string> = {
  strict: '엄격 비공개',
  hint_only: '단서만 허용',
  dramatic_irony: '극적 아이러니',
};

export const EpistemicDirectory = memo(function EpistemicDirectory({
  epistemics,
  entityById,
  imagesById,
  selectedId,
  draftTitle,
  draftPolicy,
  onSelect,
  onAdd,
  busy,
}: {
  epistemics: readonly NarrativeEpistemic[];
  entityById: ReadonlyMap<string, NarrativeEntity>;
  imagesById: ReadonlyMap<string, PackageImage>;
  selectedId: string | null;
  draftTitle?: string;
  draftPolicy?: DisclosurePolicy;
  onSelect: (epistemic: NarrativeEpistemic) => void;
  onAdd: () => void;
  busy: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [policyFilter, setPolicyFilter] = useState<'all' | DisclosurePolicy>('all');
  const list = useRef<HTMLDivElement>(null);
  const currentLabel = useId();

  const policyCounts = useMemo(() => {
    const map = new Map<DisclosurePolicy, number>();
    for (const ep of epistemics) {
      map.set(ep.disclosurePolicy, (map.get(ep.disclosurePolicy) ?? 0) + 1);
    }
    return map;
  }, [epistemics]);

  const presentPolicies = useMemo(
    () =>
      (['strict', 'hint_only', 'dramatic_irony'] as const).filter(
        (policy) => (policyCounts.get(policy) ?? 0) > 0
      ),
    [policyCounts]
  );

  const activePolicy: 'all' | DisclosurePolicy =
    policyFilter !== 'all' && policyCounts.has(policyFilter) ? policyFilter : 'all';

  const filtered = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    return epistemics.filter((ep) => {
      if (activePolicy !== 'all' && ep.disclosurePolicy !== activePolicy) return false;
      if (!q) return true;
      const subject = ep.subjectEntityId ? entityById.get(ep.subjectEntityId) : undefined;
      return `${ep.title} ${ep.slug} ${subject?.name ?? ''}`.toLocaleLowerCase().includes(q);
    });
  }, [epistemics, entityById, activePolicy, search]);

  const current =
    selectedId === '__new__'
      ? draftTitle?.trim() || '새 비밀 (작성 중)'
      : epistemics.find((item) => item.id === selectedId)?.title;
  const showDraft = selectedId === '__new__' && !search.trim() && activePolicy === 'all';
  const tabStop =
    showDraft || filtered.some((item) => item.id === selectedId) ? selectedId : filtered[0]?.id;

  useEffect(() => {
    if (!selectedId && !open) return;
    const selected = list.current?.querySelector('[aria-current="true"]');
    if (selected) selected.scrollIntoView({ block: 'nearest' });
    else if (search || activePolicy !== 'all') list.current?.scrollTo({ top: 0 });
  }, [selectedId, open, search, activePolicy]);

  const directory = (
    <>
      <div className="entity-list-filters">
        <div className="studio-search-box">
          <SearchIcon size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="비밀과 인식 검색"
            placeholder="비밀 제목이나 대상 인물로 찾기"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (isImeCompositionEvent(event)) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                list.current
                  ?.querySelector<HTMLButtonElement>('.studio-epistemic-row:not(:disabled)')
                  ?.focus();
                return;
              }
              movePickerChoiceFocus(event, list.current, '.studio-epistemic-row');
            }}
          />
        </div>
        {presentPolicies.length > 1 && (
          <div className="studio-kind-chips" role="group" aria-label="공개 정책 필터">
            <Chip aria-pressed={activePolicy === 'all'} onClick={() => setPolicyFilter('all')}>
              {`전체 ${formatNumber(epistemics.length)}`}
            </Chip>
            {presentPolicies.map((policy) => (
              <Chip
                key={policy}
                aria-pressed={activePolicy === policy}
                onClick={() => setPolicyFilter(policy)}
              >
                {`${DISCLOSURE_POLICY_LABELS[policy]} ${formatNumber(policyCounts.get(policy) ?? 0)}`}
              </Chip>
            ))}
          </div>
        )}
      </div>

      <div
        ref={list}
        className="native-item-list entity-results"
        onKeyDown={(event) => movePickerChoiceFocus(event, list.current, '.studio-epistemic-row')}
      >
        {showDraft && (
          <button
            type="button"
            className="studio-epistemic-row"
            aria-current="true"
            onClick={() => setOpen(false)}
          >
            <span className="studio-entity-row-body">
              <span className="entity-list-row-top">
                <strong>{draftTitle?.trim() || '새 비밀 (작성 중)'}</strong>
                <small>{draftPolicy ? DISCLOSURE_POLICY_LABELS[draftPolicy] : ''}</small>
              </span>
            </span>
          </button>
        )}

        {filtered.map((ep) => {
          const subject = ep.subjectEntityId ? entityById.get(ep.subjectEntityId) : undefined;
          return (
            <button
              key={ep.id}
              type="button"
              className="studio-epistemic-row"
              aria-current={selectedId === ep.id ? 'true' : undefined}
              title={ep.title}
              tabIndex={tabStop === ep.id ? 0 : -1}
              disabled={busy}
              onClick={() => {
                setOpen(false);
                onSelect(ep);
              }}
            >
              {subject && <EntityAvatar entity={subject} imagesById={imagesById} size="sm" />}
              <span className="studio-entity-row-body">
                <span className="entity-list-row-top">
                  <strong>{ep.title}</strong>
                  <Badge tone={ep.disclosurePolicy === 'strict' ? 'warning' : 'outline'}>
                    {DISCLOSURE_POLICY_LABELS[ep.disclosurePolicy]}
                  </Badge>
                </span>
                <small className="studio-tabular-meta">{`인식 ${formatNumber(ep.holders.length)}명`}</small>
              </span>
            </button>
          );
        })}

        {!filtered.length && !showDraft && (
          <p className="muted" role="status">
            {'검색 조건에 맞는 비밀이 없어요.'}
          </p>
        )}
      </div>
    </>
  );

  return (
    <>
      <div className="studio-mobile-switcher" aria-label="비밀 전환">
        <button
          type="button"
          className="secondary entity-directory-trigger"
          aria-label="편집할 비밀 선택"
          aria-describedby={currentLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            setSearch('');
            setPolicyFilter('all');
            setOpen(true);
          }}
        >
          <SearchIcon size={16} aria-hidden="true" />
          <span id={currentLabel}>{current || '비밀 검색'}</span>
        </button>
        <button
          type="button"
          className="secondary"
          data-testid="epistemic-mobile-add-button"
          disabled={busy}
          onClick={onAdd}
        >
          <AddIcon size={16} aria-hidden="true" />
          {'비밀 추가'}
        </button>
      </div>
      <div className="entity-directory">
        <div className="native-list-heading">
          <strong>{'비밀과 인식'}</strong>
          <button
            type="button"
            className="secondary"
            data-testid="epistemic-add-button"
            disabled={busy}
            onClick={onAdd}
          >
            <AddIcon size={16} aria-hidden="true" />
            {'비밀 추가'}
          </button>
        </div>
        {!open && directory}
      </div>
      <Dialog
        open={open}
        title="편집할 비밀 선택"
        onClose={() => setOpen(false)}
        sheet
        className="entity-picker-dialog"
      >
        {open && directory}
      </Dialog>
    </>
  );
});
