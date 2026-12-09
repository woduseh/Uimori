import { useState, type InputHTMLAttributes } from 'react';

export function parseDelimitedList(raw: string, separator: RegExp | string = /[,，]/u): string[] {
  return raw
    .split(separator)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

export type DelimitedDraft = { text: string; parsed: string[] };

export function normalizeDelimitedItems(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

export function resolveDelimitedDisplayValue(
  items: readonly string[],
  draft: DelimitedDraft | null,
  joiner = ', '
): string {
  return draft && sameList(draft.parsed, items) ? draft.text : items.join(joiner);
}

export type DelimitedListInputProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'value' | 'onChange' | 'type'
> & {
  value: unknown;
  onChange: (items: string[]) => void;
  separator?: RegExp | string;
  joiner?: string;
};

/**
 * Keeps raw text in local state while editing so trailing spaces and delimiters
 * survive controlled re-renders, resetting automatically if `value` changes externally.
 */
export function DelimitedListInput({
  value,
  onChange,
  onBlur,
  separator = /[,，]/u,
  joiner = ', ',
  ...rest
}: DelimitedListInputProps) {
  const items = normalizeDelimitedItems(value);
  const [draft, setDraft] = useState<DelimitedDraft | null>(null);
  const displayValue = resolveDelimitedDisplayValue(items, draft, joiner);

  return (
    <input
      type="text"
      {...rest}
      value={displayValue}
      onChange={(event) => {
        const text = event.target.value;
        const parsed = parseDelimitedList(text, separator);
        setDraft({ text, parsed });
        onChange(parsed);
      }}
      onBlur={(event) => {
        setDraft(null);
        onBlur?.(event);
      }}
    />
  );
}
