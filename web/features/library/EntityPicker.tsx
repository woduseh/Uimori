import { memo, useEffect, useId, useState } from 'react';
import type { NarrativeEntity } from '../../../core/narrative-entities.js';
import type { PackageImage } from '../../../core/package-images.js';
import { Dialog } from '../../ui/Dialog.js';
import { movePickerChoiceFocus } from '../../ui/picker-keyboard.js';
import { CheckIcon, DropdownIcon } from '../../ui/ui-icons.js';
import { formatEntityKindLabel } from '../story/narrative-labels.js';
import { EntityAvatar } from './EntityAvatar.js';
import { EntityListFilters, useEntityListFilters } from './EntityListFilters.js';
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
  const currentId = useId();
  const filters = useEntityListFilters(entities);
  const { list, search, activeKind, filtered } = filters;

  const selectedEntity = entities.find((entity) => entity.id === value);
  const displayLabel = selectedEntity
    ? selectedEntity.name
    : emptyOption && value === emptyOption.value
      ? emptyOption.label
      : placeholder;

  const showEmptyOption =
    emptyOption &&
    activeKind === null &&
    (!search.trim() ||
      emptyOption.label.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));

  useEffect(() => {
    if (!open) return;
    const selected = list.current?.querySelector('[aria-pressed="true"]');
    if (selected) selected.scrollIntoView({ block: 'nearest' });
    else if (search || activeKind !== null) list.current?.scrollTo({ top: 0 });
  }, [open, search, activeKind, list]);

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
          filters.reset();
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
        <EntityListFilters filters={filters} searchLabel={`${label} 검색`} />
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
