import type { KeyboardEventHandler, ReactNode } from 'react';
import {
  ILLUSTRATION_PRESET_GENERATORS,
  type IllustrationPresetGenerator,
} from '../../../core/illustration-presets.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { CheckIcon, SearchIcon, SortIcon } from '../../ui/ui-icons.js';
import {
  ILLUSTRATION_GENERATOR_META,
  type IllustrationPresetGeneratorFilter,
  type IllustrationPresetGroupMode,
} from './illustration-preset-ui.js';
import './illustration-presets.css';

const GROUP_MODE_OPTIONS: ReadonlyArray<{ value: IllustrationPresetGroupMode; label: string }> = [
  { value: 'folders', label: '폴더' },
  { value: 'generator', label: '종류' },
  { value: 'flat', label: '순서' },
];

export function IllustrationPresetSearch({
  query,
  onQueryChange,
  onSearchKeyDown,
  count,
  generatorCounts,
  generatorFilter,
  onGeneratorFilterChange,
  groupMode,
  onGroupModeChange,
  children,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  onSearchKeyDown?: KeyboardEventHandler<HTMLInputElement>;
  count: number;
  generatorCounts: Record<IllustrationPresetGenerator, number>;
  generatorFilter: IllustrationPresetGeneratorFilter;
  onGeneratorFilterChange: (next: IllustrationPresetGeneratorFilter) => void;
  groupMode: IllustrationPresetGroupMode;
  onGroupModeChange: (next: IllustrationPresetGroupMode) => void;
  children?: ReactNode;
}) {
  const activeGroupLabel =
    GROUP_MODE_OPTIONS.find((option) => option.value === groupMode)?.label ?? '폴더';
  const activeGeneratorsCount = ILLUSTRATION_PRESET_GENERATORS.filter(
    (generator) => generatorCounts[generator] > 0
  ).length;
  const showGeneratorFilter = activeGeneratorsCount > 1 || generatorFilter !== 'all';
  const filterMenuLabel =
    generatorFilter === 'all'
      ? `보기와 필터: ${activeGroupLabel}`
      : `보기와 필터: ${ILLUSTRATION_GENERATOR_META[generatorFilter].shortLabel}, ${activeGroupLabel}`;

  return (
    <div className="illustration-picker-search-row">
      <label className="illustration-picker-search">
        <SearchIcon size={16} aria-hidden="true" />
        <input
          type="search"
          aria-label={'삽화 프리셋 검색'}
          placeholder={'프리셋, 폴더 검색'}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={onSearchKeyDown}
        />
      </label>
      <ActionMenu
        label={filterMenuLabel}
        className={`illustration-picker-grouping-menu${generatorFilter !== 'all' ? ' is-filtered' : ''}`}
        summary={
          <span className="illustration-picker-grouping-summary" aria-hidden="true">
            {generatorFilter !== 'all' ? (
              <>
                <span className="illustration-generator-dot" data-generator={generatorFilter} />
                <span>{ILLUSTRATION_GENERATOR_META[generatorFilter].shortLabel}</span>
                <small>{activeGroupLabel}</small>
              </>
            ) : (
              <>
                <SortIcon size={16} />
                <span>{activeGroupLabel}</span>
              </>
            )}
          </span>
        }
      >
        <div className="action-menu-group" role="radiogroup" aria-label={'모아보기'}>
          <span className="action-menu-heading">{'모아보기'}</span>
          {GROUP_MODE_OPTIONS.map((option) => {
            const checked = groupMode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={checked}
                className={`illustration-picker-menu-option${checked ? ' is-current' : ''}`}
                onClick={() => onGroupModeChange(option.value)}
              >
                <span className="illustration-picker-menu-label">{option.label}</span>
                {checked && <CheckIcon size={16} aria-hidden="true" />}
              </button>
            );
          })}
        </div>
        {showGeneratorFilter && (
          <div className="action-menu-group" role="radiogroup" aria-label={'생성기 필터'}>
            <span className="action-menu-heading">{'생성기'}</span>
            <button
              type="button"
              role="radio"
              aria-checked={generatorFilter === 'all'}
              className={`illustration-picker-menu-option${generatorFilter === 'all' ? ' is-current' : ''}`}
              onClick={() => onGeneratorFilterChange('all')}
            >
              <span className="illustration-picker-menu-label">
                <span>{'전체'}</span>
                <small>{count}</small>
              </span>
              {generatorFilter === 'all' && <CheckIcon size={16} aria-hidden="true" />}
            </button>
            {ILLUSTRATION_PRESET_GENERATORS.filter(
              (generator) => generatorCounts[generator] > 0 || generatorFilter === generator
            ).map((generator) => {
              const checked = generatorFilter === generator;
              return (
                <button
                  key={generator}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  className={`illustration-picker-menu-option${checked ? ' is-current' : ''}`}
                  onClick={() => onGeneratorFilterChange(generator)}
                >
                  <span className="illustration-picker-menu-label">
                    <span
                      className="illustration-generator-dot"
                      data-generator={generator}
                      aria-hidden="true"
                    />
                    <span>{ILLUSTRATION_GENERATOR_META[generator].shortLabel}</span>
                    <small>{generatorCounts[generator]}</small>
                  </span>
                  {checked && <CheckIcon size={16} aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        )}
      </ActionMenu>
      {children}
    </div>
  );
}
