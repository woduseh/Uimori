import type { Ref } from 'react';
import { SearchIcon } from '../../ui/ui-icons.js';

export function settingsSearchText(value: string) {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, '');
}

export function matchesSettingsSearch(value: string, query: string) {
  const text = settingsSearchText(value);
  return query
    .trim()
    .split(/[\s/\u00b7-]+/)
    .filter(Boolean)
    .every((term) => text.includes(settingsSearchText(term)));
}

export function hasSettingsSearch(value: string) {
  return settingsSearchText(value).replace(/[/\u00b7-]/g, '').length > 0;
}

export function SettingsSearch({
  value,
  onChange,
  inputRef,
  items,
  onSelect,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  inputRef?: Ref<HTMLInputElement>;
  items: readonly { id: string; label: string; terms?: string }[];
  onSelect: (id: string) => void;
  className?: string;
}) {
  const results = items.filter((item) =>
    matchesSettingsSearch(`${item.label} ${item.terms ?? ''}`, value)
  );
  return (
    <div className={className}>
      <div className="settings-search-field">
        <SearchIcon size={16} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          className="settings-search"
          aria-label={'설정 검색'}
          placeholder={'설정 검색'}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
      {hasSettingsSearch(value) && (
        <div className="settings-search-results" aria-label={'설정 검색 결과'}>
          {results.length ? (
            results.map((item) => (
              <button
                type="button"
                key={item.id}
                onClick={() => {
                  onSelect(item.id);
                  onChange('');
                }}
              >
                <span>{item.label}</span>
              </button>
            ))
          ) : (
            <p className="muted" role="status">
              {'검색 결과가 없어요.'}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
