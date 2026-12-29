import { memo, useEffect, useId, useState } from 'react';
import type { NarrativeEntity, NarrativeEntityKind } from '../../../core/narrative-entities.js';
import type { PackageImage } from '../../../core/package-images.js';
import { Dialog } from '../../ui/Dialog.js';
import { movePickerChoiceFocus } from '../../ui/picker-keyboard.js';
import { AddIcon, SearchIcon } from '../../ui/ui-icons.js';
import { formatEntityKindLabel } from '../story/narrative-labels.js';
import { EntityAvatar } from './EntityAvatar.js';
import { EntityListFilters, useEntityListFilters } from './EntityListFilters.js';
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
  const currentLabel = useId();
  const filters = useEntityListFilters(entities);
  const { list, search, activeKind, filtered: filteredEntities } = filters;

  const current =
    selectedId === '__new__'
      ? draftName?.trim() || '새 항목 (작성 중)'
      : entities.find((item) => item.id === selectedId)?.name;
  const showDraft = selectedId === '__new__' && !search.trim() && activeKind === null;
  const tabStop =
    showDraft || filteredEntities.some((item) => item.id === selectedId)
      ? selectedId
      : filteredEntities[0]?.id;
  useEffect(() => {
    if (!selectedId && !open) return;
    const selected = list.current?.querySelector('[aria-current="true"]');
    if (selected) selected.scrollIntoView({ block: 'nearest' });
    else if (search || activeKind !== null) list.current?.scrollTo({ top: 0 });
  }, [selectedId, open, search, activeKind, list]);

  const directory = (
    <>
      <EntityListFilters filters={filters} searchLabel="인물과 항목 검색" />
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
            filters.reset();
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
