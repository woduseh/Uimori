import { useId, useRef, useState, type Ref } from 'react';
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
import { SearchIcon } from '../../ui/ui-icons.js';
import { searchSettings, hasSettingsSearch } from './settings-search.js';
import type { SettingsEntry } from './settings-categories.js';

export function SettingsSearch<Key extends string>({
  value,
  onChange,
  inputRef,
  items,
  onSelect,
  onPreview,
}: {
  value: string;
  onChange: (value: string) => void;
  inputRef: Ref<HTMLInputElement>;
  items: readonly SettingsEntry<Key>[];
  onSelect: (item: SettingsEntry<Key>) => void;
  onPreview?: (item: SettingsEntry<Key>) => void;
}) {
  const listId = useId();
  const [index, setIndex] = useState(0);
  const composing = useRef(false);
  const results = searchSettings(items, value);
  const searching = hasSettingsSearch(value);
  const active = Math.min(index, results.length - 1);
  const optionId = (i: number) => listId + '-' + i;
  function change(next: string) {
    setIndex(0);
    onChange(next);
  }
  function choose(item: SettingsEntry<Key>) {
    onSelect(item);
    change('');
  }
  return (
    <>
      <div className="settings-search-field">
        <SearchIcon size={16} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          className="settings-search"
          role="combobox"
          aria-label="설정 검색"
          placeholder="설정 검색"
          aria-expanded={searching}
          aria-autocomplete="list"
          aria-controls={searching ? listId : undefined}
          aria-activedescendant={active >= 0 ? optionId(active) : undefined}
          value={value}
          onChange={(event) => change(event.target.value)}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          onKeyDown={(event) => {
            if (isImeCompositionEvent(event, composing.current)) return;
            if (event.key === 'Escape' && value) {
              event.preventDefault();
              event.stopPropagation();
              change('');
              return;
            }
            if (!results.length) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              choose(results[active]);
            } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
              event.preventDefault();
              const next =
                (active + (event.key === 'ArrowUp' ? -1 : 1) + results.length) % results.length;
              setIndex(next);
              onPreview?.(results[next]);
              document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' });
            }
          }}
        />
      </div>
      {searching && (
        <>
          <div
            key={value}
            id={listId}
            className="settings-search-results"
            role="listbox"
            aria-label="설정 검색 결과"
          >
            {results.map((item, i) => (
              <button
                type="button"
                role="option"
                id={optionId(i)}
                key={item.key + '-' + item.label}
                aria-selected={i === active}
                tabIndex={-1}
                onMouseEnter={() => onPreview?.(item)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(item)}
              >
                <span>{item.label}</span>
                {item.path && <small>{item.path}</small>}
              </button>
            ))}
          </div>
          {!results.length && (
            <p className="muted" role="status">
              {'검색 결과가 없어요.'}
            </p>
          )}
        </>
      )}
    </>
  );
}
