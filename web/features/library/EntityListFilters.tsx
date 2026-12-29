import { useMemo, useRef, useState } from 'react';
import {
  NARRATIVE_ENTITY_KINDS,
  type NarrativeEntity,
  type NarrativeEntityKind,
} from '../../../core/narrative-entities.js';
import { formatNumber } from '../../lib/format.js';
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
import { Chip } from '../../ui/Chip.js';
import { movePickerChoiceFocus } from '../../ui/picker-keyboard.js';
import { SearchIcon } from '../../ui/ui-icons.js';
import { formatEntityKindLabel } from '../story/narrative-labels.js';

const builtinKinds = new Set<string>(NARRATIVE_ENTITY_KINDS);

export function useEntityListFilters(entities: readonly NarrativeEntity[]) {
  const list = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  // Every string, including "all", can be a user-defined kind.
  const [kindFilter, setKindFilter] = useState<NarrativeEntityKind | null>(null);
  const { kindCounts, presentKinds } = useMemo(() => {
    const kindCounts = new Map<NarrativeEntityKind, number>();
    for (const entity of entities) {
      kindCounts.set(entity.kind, (kindCounts.get(entity.kind) ?? 0) + 1);
    }
    const builtin = NARRATIVE_ENTITY_KINDS.filter((kind) => kindCounts.has(kind));
    const custom = [...kindCounts.keys()].filter((kind) => !builtinKinds.has(kind)).sort();
    return { kindCounts, presentKinds: [...builtin, ...custom] };
  }, [entities]);
  const activeKind = kindFilter !== null && kindCounts.has(kindFilter) ? kindFilter : null;
  const filtered = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    if (!q && activeKind === null) return entities;
    return entities.filter((entity) => {
      if (activeKind !== null && entity.kind !== activeKind) return false;
      if (!q) return true;
      return `${entity.name} ${entity.aliases.join(' ')} ${entity.slug}`
        .toLocaleLowerCase()
        .includes(q);
    });
  }, [entities, activeKind, search]);

  function reset() {
    setSearch('');
    setKindFilter(null);
  }
  return {
    list,
    search,
    setSearch,
    activeKind,
    setKindFilter,
    kindCounts,
    presentKinds,
    filtered,
    total: entities.length,
    reset,
  };
}

export function EntityListFilters({
  filters,
  searchLabel,
}: {
  filters: ReturnType<typeof useEntityListFilters>;
  searchLabel: string;
}) {
  const { list, search, setSearch, activeKind, setKindFilter, kindCounts, presentKinds, total } =
    filters;
  return (
    <div className="entity-list-filters">
      <div className="studio-search-box">
        <SearchIcon size={14} aria-hidden="true" />
        <input
          type="search"
          aria-label={searchLabel}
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
          <Chip aria-pressed={activeKind === null} onClick={() => setKindFilter(null)}>
            {`전체 ${formatNumber(total)}`}
          </Chip>
          {presentKinds.map((kind) => (
            <Chip key={kind} aria-pressed={activeKind === kind} onClick={() => setKindFilter(kind)}>
              {`${formatEntityKindLabel(kind)} ${formatNumber(kindCounts.get(kind) ?? 0)}`}
            </Chip>
          ))}
        </div>
      )}
    </div>
  );
}
