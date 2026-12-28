import { CHAT_AUTHOR_NOTE_MAX_CHARS, CHAT_VARIABLE_LIMITS } from '#contracts';
import {
  CHAT_TRANSCRIPT_FORMAT,
  CHAT_TRANSCRIPT_LIMITS,
  CHAT_TRANSCRIPT_VERSION,
  validateChatTranscript,
  type ChatTranscript,
  type ChatTranscriptEntry,
} from './chat-transcript.js';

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
    droppedVariables: number;
  };
};

export class RisuChatImportError extends Error {
  readonly code: 'RISU_CHAT_INVALID_FORMAT' | 'RISU_CHAT_UNSUPPORTED_VERSION' | 'RISU_CHAT_EMPTY';
  constructor(
    code: 'RISU_CHAT_INVALID_FORMAT' | 'RISU_CHAT_UNSUPPORTED_VERSION' | 'RISU_CHAT_EMPTY'
  ) {
    super(code);
    this.code = code;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function isRisuChatExportPayload(value: unknown): boolean {
  return isPlainRecord(value) && (value.type === 'risuChat' || value.type === 'risuAllChats');
}

function clampJoin(parts: readonly string[], maxChars: number): string {
  const joined = parts.join('\n\n');
  return joined.length > maxChars ? joined.slice(0, maxChars) : joined;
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

function extractVariablesAndLocalLore(rawChat: Record<string, unknown>): {
  variables: Record<string, string>;
  variableCount: number;
  localLoreCount: number;
  droppedVariables: number;
} {
  const variables: Record<string, string> = {};
  let totalChars = 0;
  let entryCount = 0;
  let variableCount = 0;
  let localLoreCount = 0;
  let droppedVariables = 0;

  let serializedLore: string | null = null;
  if (Array.isArray(rawChat.localLore) && rawChat.localLore.length > 0) {
    const normalizedLore: {
      comment: string;
      key: string;
      content: string;
      alwaysActive: boolean;
    }[] = [];
    for (const [idx, item] of rawChat.localLore.entries()) {
      if (!isPlainRecord(item)) continue;
      const rawComment = typeof item.comment === 'string' ? item.comment.trim() : '';
      const rawKey = typeof item.key === 'string' ? item.key.trim() : '';
      const content = typeof item.content === 'string' ? item.content.slice(0, 20_000) : '';
      if (!rawComment && !rawKey && !content.trim()) continue;
      normalizedLore.push({
        comment: (rawComment || rawKey || `로컬 로어 ${idx + 1}`).slice(0, 200),
        key: rawKey.slice(0, 500),
        content,
        alwaysActive: item.alwaysActive === true || item.constant === true,
      });
    }
    const cappedLore = normalizedLore.slice(-256);
    if (cappedLore.length > 0) {
      const candidate = JSON.stringify(cappedLore);
      if (
        candidate.length <= CHAT_VARIABLE_LIMITS.maxValueChars &&
        '__uimori_local_lore'.length + candidate.length <= CHAT_VARIABLE_LIMITS.maxTotalChars
      ) {
        serializedLore = candidate;
        localLoreCount = cappedLore.length;
      }
    }
  }

  const reservedEntries = serializedLore ? 1 : 0;
  const reservedChars = serializedLore ? '__uimori_local_lore'.length + serializedLore.length : 0;

  if (isPlainRecord(rawChat.scriptstate)) {
    for (const [rawKey, rawValue] of Object.entries(rawChat.scriptstate)) {
      const serialized = stringifyScriptValue(rawValue);
      if (serialized === null) continue;
      const key = (rawKey.startsWith('$') ? rawKey.slice(1) : rawKey).trim();
      if (!key || key === '__uimori_local_lore') continue;
      const addedChars = key.length + serialized.length;
      if (
        entryCount + reservedEntries >= CHAT_VARIABLE_LIMITS.maxEntries ||
        serialized.length > CHAT_VARIABLE_LIMITS.maxValueChars ||
        totalChars + reservedChars + addedChars > CHAT_VARIABLE_LIMITS.maxTotalChars
      ) {
        droppedVariables += 1;
        continue;
      }
      if (!Object.hasOwn(variables, key)) {
        entryCount += 1;
        variableCount += 1;
      } else {
        totalChars -= key.length + variables[key]!.length;
      }
      variables[key] = serialized;
      totalChars += addedChars;
    }
  }

  if (serializedLore) {
    variables.__uimori_local_lore = serializedLore;
  }

  return { variables, variableCount, localLoreCount, droppedVariables };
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
  const title = (rawName || (index === 0 ? baseFallback : `${baseFallback} ${index + 1}`)).slice(
    0,
    200
  );

  const entries: ChatTranscriptEntry[] = [];
  let pendingRequests: string[] = [];

  for (const rawMsg of rawChat.message) {
    if (!isPlainRecord(rawMsg)) continue;
    const role = typeof rawMsg.role === 'string' ? rawMsg.role : '';
    const data = typeof rawMsg.data === 'string' ? rawMsg.data : '';
    if (!data.trim()) continue;

    if (role === 'user') {
      pendingRequests.push(data);
      continue;
    }
    if (role === 'char' || role === 'bot' || role === 'assistant') {
      if (pendingRequests.length > 0) {
        entries.push({
          request: clampJoin(pendingRequests, CHAT_TRANSCRIPT_LIMITS.request),
          text: clampJoin([data], CHAT_TRANSCRIPT_LIMITS.text),
          translation: null,
        });
        pendingRequests = [];
      } else if (entries.length === 0) {
        entries.push({
          request: '',
          text: clampJoin([data], CHAT_TRANSCRIPT_LIMITS.text),
          translation: null,
        });
      } else {
        const last = entries[entries.length - 1]!;
        last.text = clampJoin([last.text, data], CHAT_TRANSCRIPT_LIMITS.text);
      }
    }
  }

  const authorNote =
    typeof rawChat.note === 'string' && rawChat.note.trim()
      ? rawChat.note.slice(0, CHAT_AUTHOR_NOTE_MAX_CHARS)
      : '';
  const { variables, variableCount, localLoreCount, droppedVariables } =
    extractVariablesAndLocalLore(rawChat);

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
      scenes: entries.length,
      variables: variableCount,
      localLore: localLoreCount,
      trailingUnansweredInputs: pendingRequests.length,
      droppedVariables,
    },
  };
}

export function parseRisuChatExport(
  value: unknown,
  options: {
    bot: { id: string; revision: number };
    fallbackTitle?: string;
    exportedAt?: string;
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
  for (const [idx, item] of rawChats.entries()) {
    if (!isPlainRecord(item)) throw new RisuChatImportError('RISU_CHAT_INVALID_FORMAT');
    converted.push(
      convertSingleRisuChat(item, idx, {
        bot: options.bot,
        fallbackTitle: options.fallbackTitle,
        exportedAt,
      })
    );
  }
  if (
    converted.every(
      (chat) =>
        chat.stats.scenes === 0 && !chat.authorNote && Object.keys(chat.variables).length === 0
    )
  ) {
    throw new RisuChatImportError('RISU_CHAT_EMPTY');
  }
  return converted;
}
