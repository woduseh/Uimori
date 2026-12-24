import type { PromptRoleName } from './risu-prompt.js';

export type NativePromptMessage = { role: PromptRoleName; text: string };

export function nativeExampleMessages(
  text: string,
  charName: string,
  userName: string
): NativePromptMessage[] {
  const result: NativePromptMessage[] = [];
  let current: NativePromptMessage | undefined;
  for (const line of text.split('\n')) {
    const value = line.trim();
    if (value.toLowerCase() === '<start>') {
      result.push({ role: 'system', text: '[Start a new chat]' });
      current = undefined;
      continue;
    }
    const speakers = [
      ['{{char}}', 'assistant'],
      ['<bot>', 'assistant'],
      [charName, 'assistant'],
      ['{{user}}', 'user'],
      ['<user>', 'user'],
      [userName, 'user'],
    ] as const;
    const speaker = speakers.find(
      ([name]) => name && value.toLowerCase().startsWith(`${name.toLowerCase()}:`)
    );
    if (speaker) {
      current = { role: speaker[1], text: value.slice(speaker[0].length + 1).trimStart() };
      result.push(current);
    } else if (current) current.text += `\n${value}`;
  }
  return result;
}

const THOUGHT_OPEN = '<Thoughts>';
const THOUGHT_CLOSE = '</Thoughts>';

function matchThoughtBlock(data: string, openIdx: number): { end: number; content: string } | null {
  let depth = 1;
  let cursor = openIdx + THOUGHT_OPEN.length;
  while (cursor < data.length) {
    const nextOpen = data.indexOf(THOUGHT_OPEN, cursor);
    const nextClose = data.indexOf(THOUGHT_CLOSE, cursor);
    if (nextClose === -1) break;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth++;
      cursor = nextOpen + THOUGHT_OPEN.length;
    } else {
      depth--;
      cursor = nextClose + THOUGHT_CLOSE.length;
      if (depth === 0) {
        return { end: cursor, content: data.substring(openIdx + THOUGHT_OPEN.length, nextClose) };
      }
    }
  }
  const firstClose = data.indexOf(THOUGHT_CLOSE, openIdx + THOUGHT_OPEN.length);
  if (firstClose === -1) return null;
  return {
    end: firstClose + THOUGHT_CLOSE.length,
    content: data.substring(openIdx + THOUGHT_OPEN.length, firstClose),
  };
}

/**
 * Replaces balanced `<Thoughts>...</Thoughts>` blocks using depth counting (RisuAI PR #1664).
 * Handles nested identical tags, falls back to the first close for mention-style nested opens,
 * and leaves unclosed blocks untouched.
 */
export function replaceThoughtBlocks(
  data: string,
  replacer: (content: string) => string,
  options: { stripTrailingNewlines?: boolean } = {}
): string {
  if (!data.includes(THOUGHT_OPEN)) return data;
  let out = '';
  let cursor = 0;
  while (cursor < data.length) {
    const openIdx = data.indexOf(THOUGHT_OPEN, cursor);
    if (openIdx === -1) {
      out += data.substring(cursor);
      break;
    }
    const matched = matchThoughtBlock(data, openIdx);
    if (matched === null) {
      out += data.substring(cursor);
      break;
    }
    let end = matched.end;
    if (options.stripTrailingNewlines) {
      while (end < data.length && data.charCodeAt(end) === 10) end++;
    }
    out += data.substring(cursor, openIdx) + replacer(matched.content);
    cursor = end;
  }
  return out;
}

export function nativeChatMlMessages(text: string): NativePromptMessage[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (!trimmed.startsWith('<|im_start|>')) throw new Error('RISU_NATIVE_CHATML_INVALID');
  return trimmed
    .split('<|im_start|>')
    .filter(Boolean)
    .map((part) => {
      const match = /^(system|user|assistant|bot|char)(?:<\|im_sep\|>|[ \r\n])/u.exec(part);
      if (!match) throw new Error('RISU_NATIVE_CHATML_ROLE');
      const rawRole = match[1]!;
      const normalizedRole: PromptRoleName =
        rawRole === 'bot' || rawRole === 'char' ? 'assistant' : (rawRole as PromptRoleName);
      return {
        role: normalizedRole,
        text: replaceThoughtBlocks(
          part
            .slice(match[0].length)
            .trim()
            .replace(/<\|im_end\|>$/u, ''),
          () => ''
        ),
      };
    });
}
