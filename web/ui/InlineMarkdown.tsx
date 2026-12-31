import { Fragment, type ReactNode } from 'react';

const ESCAPABLE = new Set(['\\', '`', '*', '_', '~']);

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

function findUnescaped(text: string, marker: string, from: number): number {
  for (let i = from; i <= text.length - marker.length; i++) {
    if (text[i] === '\\' && i + 1 < text.length && ESCAPABLE.has(text[i + 1]!)) {
      i++;
      continue;
    }
    if (text.startsWith(marker, i)) {
      if (marker === '_' && isWordChar(text[i + 1])) continue;
      if (marker === '*' && text[i + 1] === '*') {
        // Prefer matching a single '*' rather than consuming half of '**' when inside '*...*'.
        if (text[i - 1] !== '*') continue;
      }
      return i;
    }
  }
  return -1;
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let buffer = '';
  let index = 0;
  let seq = 0;

  const flush = () => {
    if (buffer) {
      nodes.push(buffer);
      buffer = '';
    }
  };

  while (index < text.length) {
    const ch = text[index]!;

    if (ch === '\\' && index + 1 < text.length && ESCAPABLE.has(text[index + 1]!)) {
      buffer += text[index + 1]!;
      index += 2;
      continue;
    }

    if (ch === '`') {
      const end = text.indexOf('`', index + 1);
      if (end > index + 1) {
        flush();
        nodes.push(<code key={`${keyPrefix}-c${seq++}`}>{text.slice(index + 1, end)}</code>);
        index = end + 1;
        continue;
      }
    }

    if (text.startsWith('***', index) || text.startsWith('___', index)) {
      const marker = text.slice(index, index + 3);
      if (marker !== '___' || !isWordChar(text[index - 1])) {
        const end = findUnescaped(text, marker, index + 3);
        if (end > index + 3 && (marker !== '___' || !isWordChar(text[end + 3]))) {
          flush();
          const childKey = `${keyPrefix}-bi${seq++}`;
          nodes.push(
            <strong key={childKey}>
              <em>{renderInline(text.slice(index + 3, end), childKey)}</em>
            </strong>
          );
          index = end + 3;
          continue;
        }
      }
    }

    if (text.startsWith('**', index) || text.startsWith('__', index)) {
      const marker = text.slice(index, index + 2);
      if (marker !== '__' || !isWordChar(text[index - 1])) {
        const end = findUnescaped(text, marker, index + 2);
        if (end > index + 2 && (marker !== '__' || !isWordChar(text[end + 2]))) {
          flush();
          const childKey = `${keyPrefix}-b${seq++}`;
          nodes.push(
            <strong key={childKey}>{renderInline(text.slice(index + 2, end), childKey)}</strong>
          );
          index = end + 2;
          continue;
        }
      }
    }

    if (text.startsWith('~~', index)) {
      const end = findUnescaped(text, '~~', index + 2);
      if (end > index + 2) {
        flush();
        const childKey = `${keyPrefix}-s${seq++}`;
        nodes.push(<s key={childKey}>{renderInline(text.slice(index + 2, end), childKey)}</s>);
        index = end + 2;
        continue;
      }
    }

    if (ch === '*' || (ch === '_' && !isWordChar(text[index - 1]))) {
      const end = findUnescaped(text, ch, index + 1);
      if (end > index + 1 && !/^\s/u.test(text[index + 1]!) && !/\s$/u.test(text[end - 1]!)) {
        flush();
        const childKey = `${keyPrefix}-i${seq++}`;
        nodes.push(<em key={childKey}>{renderInline(text.slice(index + 1, end), childKey)}</em>);
        index = end + 1;
        continue;
      }
    }

    buffer += ch;
    index++;
  }

  flush();
  return nodes;
}

export function InlineMarkdown({ text }: { text: string }) {
  return <Fragment>{renderInline(text, 'im')}</Fragment>;
}
