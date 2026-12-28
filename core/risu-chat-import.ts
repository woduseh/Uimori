import { CHAT_AUTHOR_NOTE_MAX_CHARS, CHAT_VARIABLE_LIMITS } from '#contracts';
import {
  CHAT_TRANSCRIPT_FORMAT,
  CHAT_TRANSCRIPT_LIMITS,
  CHAT_TRANSCRIPT_VERSION,
  validateChatTranscript,
  type ChatTranscript,
  type ChatTranscriptEntry,
} from './chat-transcript.js';
import { RESOURCE_TITLE_MAX_CHARS } from './content-limits.js';
import { jsonStringSize, UNSAFE_PROMPT_KEYS } from './prompt-values.js';
import { textPageEnd } from './text-pages.js';

export type ConvertedRisuChat = {
  index: number;
  title: string;
  transcript: ChatTranscript;
  authorNote: string;
  variables: Record<string, string>;
  stats: {
    scenes: number;
    variables: number;
    localLore: number;
    trailingUnansweredInputs: number;
    droppedMessages: number;
    droppedVariables: number;
    droppedLocalLore: number;
    shortenedLocalLore: number;
    shortenedTitle: boolean;
  };
};

export type RisuChatLengthIssue = {
  index: number;
  title: string;
  field: 'request' | 'text' | 'authorNote';
  scene?: number;
  maxChars: number;
};

export class RisuChatImportError extends Error {
  readonly code:
    | 'RISU_CHAT_INVALID_FORMAT'
    | 'RISU_CHAT_UNSUPPORTED_VERSION'
    | 'RISU_CHAT_EMPTY'
    | 'RISU_CHAT_TOO_LONG';
  readonly issue?: RisuChatLengthIssue;
  constructor(code: RisuChatImportError['code'], issue?: RisuChatLengthIssue) {
    super(code);
    this.code = code;
    this.issue = issue;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function isRisuChatExportPayload(value: unknown): boolean {
  return isPlainRecord(value) && (value.type === 'risuChat' || value.type === 'risuAllChats');
}

function stringifyScriptValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

const LOCAL_LORE_KEY = '__uimori_local_lore';

function extractLocalLore(raw: unknown) {
  const entries = Array.isArray(raw) ? raw : [];
  const kept: string[] = [];
  let shortenedLocalLore = 0;
  let chars = 2; // JSON array brackets
  // The Risu runtime retains the latest 256. Count escaped JSON as we go so
  // one oversize array cannot silently erase the entire lorebook.
  for (let i = entries.length - 1; i >= 0 && kept.length < 256; i--) {
    const item = entries[i];
    if (!isPlainRecord(item)) continue;
    const rawComment = typeof item.comment === 'string' ? item.comment.trim() : '';
    const rawKey = typeof item.key === 'string' ? item.key.trim() : '';
    const rawContent = typeof item.content === 'string' ? item.content : '';
    if (!rawComment && !rawKey && !rawContent.trim()) continue;
    const label = rawComment || rawKey || `로컬 로어 ${i + 1}`;
    const comment = label.slice(0, textPageEnd(label, 0, 200));
    const key = rawKey.slice(0, textPageEnd(rawKey, 0, 500));
    const content = rawContent.slice(0, textPageEnd(rawContent, 0, 20_000));
    const entry = JSON.stringify({
      comment,
      key,
      content,
      alwaysActive: item.alwaysActive === true || item.constant === true,
    });
    const added = entry.length + (kept.length ? 1 : 0);
    if (chars + added > CHAT_VARIABLE_LIMITS.maxValueChars) continue;
    kept.push(entry);
    chars += added;
    if (comment !== label || key !== rawKey || content !== rawContent) shortenedLocalLore++;
  }

  return {
    serialized: kept.length ? `[${kept.reverse().join(',')}]` : null,
    localLore: kept.length,
    droppedLocalLore: entries.length - kept.length,
    shortenedLocalLore,
  };
}

function extractVariablesAndLocalLore(rawChat: Record<string, unknown>) {
  const { serialized, ...loreStats } = extractLocalLore(rawChat.localLore);
  const variables: Record<string, string> = {};
  // Match inspectRuntimeValue's budget, including quotes, escape sequences
  // and object punctuation. Reserve room for local lore before script state.
  const cost = (key: string, value: string) => jsonStringSize(key) + jsonStringSize(value) + 2;
  let totalChars = 2;
  let variableCount = 0;
  let droppedVariables = 0;
  if (serialized) {
    variables[LOCAL_LORE_KEY] = serialized;
    totalChars += cost(LOCAL_LORE_KEY, serialized);
  }
  if (isPlainRecord(rawChat.scriptstate)) {
    for (const [rawKey, rawValue] of Object.entries(rawChat.scriptstate)) {
      const key = (rawKey.startsWith('$') ? rawKey.slice(1) : rawKey).trim();
      const value = stringifyScriptValue(rawValue);
      if (
        !key ||
        key === LOCAL_LORE_KEY ||
        UNSAFE_PROMPT_KEYS.has(key) ||
        value === null ||
        value.length > CHAT_VARIABLE_LIMITS.maxValueChars
      ) {
        droppedVariables++;
        continue;
      }
      const duplicate = Object.hasOwn(variables, key);
      const nextChars =
        totalChars + cost(key, value) - (duplicate ? cost(key, variables[key]!) : 0);
      if (
        (!duplicate && variableCount + Number(!!serialized) >= CHAT_VARIABLE_LIMITS.maxEntries) ||
        nextChars > CHAT_VARIABLE_LIMITS.maxTotalChars
      ) {
        droppedVariables++;
        continue;
      }
      if (duplicate) droppedVariables++;
      else variableCount++;
      variables[key] = value;
      totalChars = nextChars;
    }
  }
  return { variables, stats: { variables: variableCount, droppedVariables, ...loreStats } };
}

function convertSingleRisuChat(
  rawChat: Record<string, unknown>,
  index: number,
  options: {
    bot: { id: string; revision: number };
    fallbackTitle?: string;
    exportedAt: string;
  }
): ConvertedRisuChat {
  if (!Array.isArray(rawChat.message)) {
    throw new RisuChatImportError('RISU_CHAT_INVALID_FORMAT');
  }

  const rawName = typeof rawChat.name === 'string' ? rawChat.name.trim() : '';
  const baseFallback = options.fallbackTitle?.trim() || '가져온 Risu 채팅';
  const fullTitle = rawName || (index === 0 ? baseFallback : `${baseFallback} ${index + 1}`);
  const title = fullTitle.slice(0, textPageEnd(fullTitle, 0, RESOURCE_TITLE_MAX_CHARS));
  const entries: ChatTranscriptEntry[] = [];
  const authorNote = typeof rawChat.note === 'string' && rawChat.note.trim() ? rawChat.note : '';
  if (authorNote.length > CHAT_AUTHOR_NOTE_MAX_CHARS) {
    throw new RisuChatImportError('RISU_CHAT_TOO_LONG', {
      index,
      title,
      field: 'authorNote',
      maxChars: CHAT_AUTHOR_NOTE_MAX_CHARS,
    });
  }

  const pendingRequests: string[] = [];
  const pendingReplies: string[] = [];
  let droppedMessages = 0;
  function finishScene() {
    if (!pendingReplies.length) return;
    const scene = {
      request: pendingRequests.join('\n\n'),
      text: pendingReplies.join('\n\n'),
      translation: null,
    };
    for (const field of ['request', 'text'] as const) {
      const maxChars = CHAT_TRANSCRIPT_LIMITS[field];
      if (scene[field].length > maxChars) {
        throw new RisuChatImportError('RISU_CHAT_TOO_LONG', {
          index,
          title,
          field,
          maxChars,
          scene: entries.length + 1,
        });
      }
    }
    entries.push(scene);
    pendingRequests.length = 0;
    pendingReplies.length = 0;
  }

  for (const rawMsg of rawChat.message) {
    if (!isPlainRecord(rawMsg) || typeof rawMsg.data !== 'string' || !rawMsg.data.trim()) {
      droppedMessages++;
      continue;
    }
    const { role, data } = rawMsg;
    if (role === 'user') {
      finishScene();
      pendingRequests.push(data);
    } else if (role === 'char' || role === 'bot' || role === 'assistant') {
      pendingReplies.push(data);
    } else {
      droppedMessages++;
    }
  }
  finishScene();

  const { variables, stats } = extractVariablesAndLocalLore(rawChat);
  const transcript = validateChatTranscript({
    format: CHAT_TRANSCRIPT_FORMAT,
    version: CHAT_TRANSCRIPT_VERSION,
    exportedAt: options.exportedAt,
    title,
    packageAttachments: [{ id: options.bot.id, revision: options.bot.revision, role: 'bot' }],
    notes: [],
    entries,
  });

  return {
    index,
    title,
    transcript,
    authorNote,
    variables,
    stats: {
      ...stats,
      scenes: entries.length,
      trailingUnansweredInputs: pendingRequests.length,
      droppedMessages,
      shortenedTitle: title !== fullTitle,
    },
  };
}

export function parseRisuChatExport(
  value: unknown,
  options: {
    bot: { id: string; revision: number };
    fallbackTitle?: string;
    exportedAt?: string;
    onOversizedChat?: (issue: RisuChatLengthIssue) => void;
  }
): ConvertedRisuChat[] {
  if (!isPlainRecord(value) || (value.type !== 'risuChat' && value.type !== 'risuAllChats')) {
    throw new RisuChatImportError('RISU_CHAT_INVALID_FORMAT');
  }
  if (value.ver !== undefined && value.ver !== 1 && value.ver !== 2) {
    throw new RisuChatImportError('RISU_CHAT_UNSUPPORTED_VERSION');
  }
  const rawChats = Array.isArray(value.data)
    ? value.data
    : isPlainRecord(value.data)
      ? [value.data]
      : null;
  if (!rawChats || rawChats.length === 0) {
    throw new RisuChatImportError('RISU_CHAT_EMPTY');
  }

  const exportedAt = options.exportedAt ?? new Date().toISOString();
  const converted: ConvertedRisuChat[] = [];
  let firstOversized: RisuChatImportError | undefined;
  for (const [idx, item] of rawChats.entries()) {
    if (!isPlainRecord(item)) throw new RisuChatImportError('RISU_CHAT_INVALID_FORMAT');
    try {
      converted.push(
        convertSingleRisuChat(item, idx, {
          bot: options.bot,
          fallbackTitle: options.fallbackTitle,
          exportedAt,
        })
      );
    } catch (err) {
      // A multi-chat file may contain other complete, importable conversations.
      if (!(err instanceof RisuChatImportError) || !err.issue || !options.onOversizedChat)
        throw err;
      firstOversized ??= err;
      options.onOversizedChat(err.issue);
    }
  }
  if (
    converted.every(
      (chat) =>
        chat.stats.scenes === 0 && !chat.authorNote && Object.keys(chat.variables).length === 0
    )
  ) {
    if (firstOversized) throw firstOversized;
    throw new RisuChatImportError('RISU_CHAT_EMPTY');
  }
  return converted;
}
