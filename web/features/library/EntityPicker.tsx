import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  NARRATIVE_ENTITY_KINDS,
  type NarrativeEntity,
  type NarrativeEntityKind,
} from '../../../core/narrative-entities.js';
import type { PackageImage } from '../../../core/package-images.js';
import { formatNumber } from '../../lib/format.js';
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
import { Chip } from '../../ui/Chip.js';
import { Dialog } from '../../ui/Dialog.js';
import { movePickerChoiceFocus } from '../../ui/picker-keyboard.js';
import { CheckIcon, DropdownIcon, SearchIcon } from '../../ui/ui-icons.js';
import { formatEntityKindLabel } from '../story/narrative-labels.js';
import { EntityAvatar } from './EntityAvatar.js';
import './entity-directory.css';

export const EntityPicker = memo(function EntityPicker({
  entities,
  imagesById,
  value,
  onChange,
  label,
  placeholder = '항목 선택…',
  emptyOption,
  disabled = false,
  className = '',
}: {
  entities: readonly NarrativeEntity[];
  imagesById: ReadonlyMap<string, PackageImage>;
  value: string;
  onChange: (entityId: string) => void;
  label: string;
  placeholder?: string;
  emptyOption?: { value: string; label: string };
  disabled?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | NarrativeEntityKind>('all');
  const list = useRef<HTMLDivElement>(null);
  const currentId = useId();

  const kindCounts = useMemo(() => {
    const map = new Map<NarrativeEntityKind, number>();
    for (const entity of entities) {
      map.set(entity.kind, (map.get(entity.kind) ?? 0) + 1);
    }
    return map;
  }, [entities]);

  const presentKinds = useMemo(() => {
    const builtin = NARRATIVE_ENTITY_KINDS.filter((kind) => (kindCounts.get(kind) ?? 0) > 0);
    const builtinSet = new Set<string>(NARRATIVE_ENTITY_KINDS);
    const custom = [...kindCounts.keys()].filter((k) => !builtinSet.has(k)).sort();
    return [...builtin, ...custom];
  }, [kindCounts]);

  const activeKind = kindCounts.has(kindFilter) ? kindFilter : 'all';

  const filtered = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    return entities.filter((entity) => {
      if (activeKind !== 'all' && entity.kind !== activeKind) return false;
      if (!q) return true;
      return `${entity.name} ${entity.aliases.join(' ')} ${entity.slug}`
        .toLocaleLowerCase()
        .includes(q);
    });
  }, [entities, activeKind, search]);

  const selectedEntity = entities.find((entity) => entity.id === value);
  const displayLabel = selectedEntity
    ? selectedEntity.name
    : emptyOption && value === emptyOption.value
      ? emptyOption.label
      : placeholder;

  const showEmptyOption =
    Boolean(emptyOption) &&
    activeKind === 'all' &&
    (!search.trim() ||
      emptyOption!.label.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));

  useEffect(() => {
    if (!open) return;
    const selected = list.current?.querySelector('[aria-pressed="true"]');
    if (selected) selected.scrollIntoView({ block: 'nearest' });
    else if (search || activeKind !== 'all') list.current?.scrollTo({ top: 0 });
  }, [open, search, activeKind]);

  return (
    <>
      <button
        type="button"
        className={`secondary entity-picker-trigger ${className}`.trim()}
        aria-label={label}
        aria-describedby={currentId}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          setSearch('');
          setKindFilter('all');
          setOpen(true);
        }}
      >
        {selectedEntity && (
          <EntityAvatar entity={selectedEntity} imagesById={imagesById} size="sm" />
        )}
        <span id={currentId} className={selectedEntity ? undefined : 'muted'}>
          {displayLabel}
        </span>
        <DropdownIcon size={16} aria-hidden="true" />
      </button>
      <Dialog
        open={open}
        title={label}
        onClose={() => setOpen(false)}
        sheet
        className="entity-picker-dialog"
      >
        <div className="entity-list-filters">
          <div className="studio-search-box">
            <SearchIcon size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label={`${label} 검색`}
              placeholder="이름이나 별칭으로 찾기"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (isImeCompositionEvent(event)) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  event.stopPropagation();
                  list.current
                    ?.querySelector<HTMLButtonElement>('.studio-entity-row:not(:disabled)')
                    ?.focus();
                  return;
                }
                movePickerChoiceFocus(event, list.current, '.studio-entity-row');
              }}
            />
          </div>
          {presentKinds.length > 1 && (
            <div className="studio-kind-chips" role="group" aria-label="항목 종류 필터">
              <Chip aria-pressed={activeKind === 'all'} onClick={() => setKindFilter('all')}>
                {`전체 ${formatNumber(entities.length)}`}
              </Chip>
              {presentKinds.map((kind) => (
                <Chip
                  key={kind}
                  aria-pressed={activeKind === kind}
                  onClick={() => setKindFilter(kind)}
                >
                  {`${formatEntityKindLabel(kind)} ${formatNumber(kindCounts.get(kind) ?? 0)}`}
                </Chip>
              ))}
            </div>
          )}
        </div>
        <div
          ref={list}
          className="native-item-list entity-results"
          onKeyDown={(event) => movePickerChoiceFocus(event, list.current, '.studio-entity-row')}
        >
          {showEmptyOption && emptyOption && (
            <button
              type="button"
              className="studio-entity-row"
              aria-pressed={value === emptyOption.value}
              onClick={() => {
                onChange(emptyOption.value);
                setOpen(false);
              }}
            >
              <span className="studio-entity-row-body">
                <span className="entity-list-row-top">
                  <strong>{emptyOption.label}</strong>
                </span>
              </span>
              {value === emptyOption.value && <CheckIcon size={16} aria-hidden="true" />}
            </button>
          )}
          {filtered.map((entity) => (
            <button
              key={entity.id}
              type="button"
              className="studio-entity-row"
              aria-pressed={value === entity.id}
              title={entity.name}
              onClick={() => {
                onChange(entity.id);
                setOpen(false);
              }}
            >
              <EntityAvatar entity={entity} imagesById={imagesById} size="sm" />
              <span className="studio-entity-row-body">
                <span className="entity-list-row-top">
                  <strong>{entity.name}</strong>
                  <small>{formatEntityKindLabel(entity.kind)}</small>
                </span>
              </span>
              {value === entity.id && <CheckIcon size={16} aria-hidden="true" />}
            </button>
          ))}
          {!filtered.length && !showEmptyOption && (
            <p className="muted" role="status">
              {'검색 조건에 맞는 항목이 없어요.'}
            </p>
          )}
        </div>
      </Dialog>
    </>
  );
});
