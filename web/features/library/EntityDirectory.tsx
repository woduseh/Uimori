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
import { AddIcon, SearchIcon } from '../../ui/ui-icons.js';
import { formatEntityKindLabel } from '../story/narrative-labels.js';
import { EntityAvatar } from './EntityAvatar.js';
import { projectionBadges } from './EntityProjectionSection.js';
import './entity-directory.css';

export const EntityDirectory = memo(function EntityDirectory({
  entities,
  imagesById,
  selectedId,
  draftName,
  draftKind,
  onSelect,
  onAdd,
  busy,
}: {
  entities: readonly NarrativeEntity[];
  imagesById: ReadonlyMap<string, PackageImage>;
  selectedId: string | null;
  draftName?: string;
  draftKind?: NarrativeEntityKind;
  onSelect: (entity: NarrativeEntity) => void;
  onAdd: () => void;
  busy: boolean;
}) {
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const currentLabel = useId();
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | NarrativeEntityKind>('all');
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
  const filteredEntities = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    return entities.filter((entity) => {
      if (activeKind !== 'all' && entity.kind !== activeKind) return false;
      if (!q) return true;
      return `${entity.name} ${entity.aliases.join(' ')} ${entity.slug}`
        .toLocaleLowerCase()
        .includes(q);
    });
  }, [entities, activeKind, search]);

  const current =
    selectedId === '__new__'
      ? draftName?.trim() || '새 항목 (작성 중)'
      : entities.find((item) => item.id === selectedId)?.name;
  const showDraft = selectedId === '__new__' && !search.trim() && activeKind === 'all';
  const tabStop =
    showDraft || filteredEntities.some((item) => item.id === selectedId)
      ? selectedId
      : filteredEntities[0]?.id;
  useEffect(() => {
    if (!selectedId && !open) return;
    const selected = list.current?.querySelector('[aria-current="true"]');
    if (selected) selected.scrollIntoView({ block: 'nearest' });
    else if (search || activeKind !== 'all') list.current?.scrollTo({ top: 0 });
  }, [selectedId, open, search, activeKind]);

  const directory = (
    <>
      <div className="entity-list-filters">
        <div className="studio-search-box">
          <SearchIcon size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="인물과 항목 검색"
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
        {showDraft && (
          <button
            type="button"
            className="studio-entity-row"
            aria-current="true"
            onClick={() => setOpen(false)}
          >
            <EntityAvatar
              name={draftName || '새'}
              kind={draftKind ?? 'character'}
              imagesById={imagesById}
              size="md"
            />
            <span className="studio-entity-row-body">
              <span className="entity-list-row-top">
                <strong>{draftName?.trim() || '새 항목 (작성 중)'}</strong>
                <small>{formatEntityKindLabel(draftKind ?? 'character')}</small>
              </span>
            </span>
          </button>
        )}

        {filteredEntities.map((entity) => {
          const itemBadges = projectionBadges(entity.projection);
          return (
            <button
              key={entity.id}
              type="button"
              className="studio-entity-row"
              aria-current={selectedId === entity.id ? 'true' : undefined}
              title={entity.name}
              tabIndex={tabStop === entity.id ? 0 : -1}
              disabled={busy}
              onClick={() => {
                setOpen(false);
                onSelect(entity);
              }}
            >
              <EntityAvatar entity={entity} imagesById={imagesById} size="md" />
              <span className="studio-entity-row-body">
                <span className="entity-list-row-top">
                  <strong>{entity.name}</strong>
                  <small>{formatEntityKindLabel(entity.kind)}</small>
                </span>
                {(entity.archived ||
                  itemBadges.hasTranslation ||
                  itemBadges.hasIllustration ||
                  itemBadges.hasStoryUi) && (
                  <span className="entity-list-row-badges">
                    {entity.archived && <span className="studio-inline-tag">{'보관됨'}</span>}
                    {itemBadges.hasTranslation && (
                      <span className="studio-inline-tag">{'번역'}</span>
                    )}
                    {itemBadges.hasIllustration && (
                      <span className="studio-inline-tag">{'삽화'}</span>
                    )}
                    {itemBadges.hasStoryUi && <span className="studio-inline-tag">{'에셋'}</span>}
                  </span>
                )}
              </span>
            </button>
          );
        })}

        {!filteredEntities.length && !showDraft && (
          <p className="muted" role="status">
            {'검색 조건에 맞는 항목이 없어요.'}
          </p>
        )}
      </div>
    </>
  );
  return (
    <>
      <div className="studio-mobile-switcher" aria-label="항목 전환">
        <button
          type="button"
          className="secondary entity-directory-trigger"
          aria-label="편집할 항목 선택"
          aria-describedby={currentLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            setSearch('');
            setKindFilter('all');
            setOpen(true);
          }}
        >
          <SearchIcon size={16} aria-hidden="true" />
          <span id={currentLabel}>{current || '인물과 항목 검색'}</span>
        </button>
        <button
          type="button"
          className="secondary"
          data-testid="entity-mobile-add-button"
          disabled={busy}
          onClick={onAdd}
        >
          <AddIcon size={16} aria-hidden="true" />
          {'새 항목'}
        </button>
      </div>
      <div className="entity-directory">
        <div className="native-list-heading">
          <strong>{'인물과 항목'}</strong>
          <button
            type="button"
            className="secondary"
            data-testid="entity-add-button"
            disabled={busy}
            onClick={onAdd}
          >
            <AddIcon size={16} aria-hidden="true" />
            {'새 항목'}
          </button>
        </div>
        {!open && directory}
      </div>
      <Dialog
        open={open}
        title="편집할 항목 선택"
        onClose={() => setOpen(false)}
        sheet
        className="entity-picker-dialog"
      >
        {open && directory}
      </Dialog>
    </>
  );
});
