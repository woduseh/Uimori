import {
  inputSuggestionMaxChars,
  INPUT_SUGGESTION_MAX_HISTORY,
  type StoredInputSuggestionSlot,
  type StoredInputSuggestions,
} from '#contracts';
import type { Store } from '../store.js';

const MAX_RETAINED_SOURCES_PER_CHAT = 8;

type SuggestionKind = 'empty' | 'draft';

type RawRow = {
  kind: string;
  source_hash: string;
  draft_prefix: string;
  items_json: string;
  active_index: number;
  updated_at: string;
};

function normalizeSuggestionKey(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().toLowerCase();
}

function parseStoredItems(raw: string, maxChars: number): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const trimmed = item.replace(/\r\n?/gu, '\n').trim();
      if (!trimmed || [...trimmed].length > maxChars) continue;
      const key = normalizeSuggestionKey(trimmed);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
    return out.slice(-INPUT_SUGGESTION_MAX_HISTORY);
  } catch {
    return [];
  }
}

function rowToSlot(row: RawRow): StoredInputSuggestionSlot | null {
  const draftPrefix = row.kind === 'draft' ? String(row.draft_prefix ?? '') : '';
  const items = parseStoredItems(row.items_json, inputSuggestionMaxChars(draftPrefix));
  if (!items.length) return null;
  const rawIndex = Number(row.active_index);
  const activeIndex =
    Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < items.length ? rawIndex : 0;
  return {
    draftPrefix,
    items,
    activeIndex,
    updatedAt: String(row.updated_at),
  };
}

export function mergeSuggestionHistory(
  existingItems: readonly string[],
  incomingItems: readonly string[],
  maxHistory = INPUT_SUGGESTION_MAX_HISTORY,
  maxChars = inputSuggestionMaxChars()
): { items: string[]; activeIndex: number } {
  const merged: string[] = [];
  const seen = new Map<string, number>();

  for (const item of existingItems) {
    const cleaned = item.replace(/\r\n?/gu, '\n').trim();
    if (!cleaned || [...cleaned].length > maxChars) continue;
    const key = normalizeSuggestionKey(cleaned);
    if (seen.has(key)) continue;
    seen.set(key, merged.length);
    merged.push(cleaned);
  }

  let firstNewIndex = -1;
  let firstIncomingExistingIndex = -1;
  for (const item of incomingItems) {
    const cleaned = item.replace(/\r\n?/gu, '\n').trim();
    if (!cleaned || [...cleaned].length > maxChars) continue;
    const key = normalizeSuggestionKey(cleaned);
    const existingIndex = seen.get(key);
    if (existingIndex !== undefined) {
      if (firstIncomingExistingIndex === -1) firstIncomingExistingIndex = existingIndex;
      continue;
    }
    const nextIndex = merged.length;
    seen.set(key, nextIndex);
    merged.push(cleaned);
    if (firstNewIndex === -1) firstNewIndex = nextIndex;
  }

  if (!merged.length) return { items: [], activeIndex: 0 };

  const targetIndex =
    firstNewIndex !== -1
      ? firstNewIndex
      : firstIncomingExistingIndex !== -1
        ? firstIncomingExistingIndex
        : 0;
  const dropped = Math.max(0, merged.length - maxHistory);
  const items = dropped > 0 ? merged.slice(dropped) : merged;
  const activeIndex = Math.max(0, Math.min(items.length - 1, targetIndex - dropped));
  return { items, activeIndex };
}

function nextMonotonicTimestamp(previous?: string): string {
  const nowMs = Date.now();
  const prevMs = previous ? Date.parse(previous) : Number.NaN;
  const nextMs = Number.isFinite(prevMs) && prevMs >= nowMs ? prevMs + 1 : nowMs;
  return new Date(nextMs).toISOString();
}

export function readStoredInputSuggestions(
  store: Store,
  chatId: string,
  requestedSourceId?: string
): StoredInputSuggestions {
  const chat = store.chat(chatId);
  const targetSourceId = requestedSourceId ?? chat.headRevision;
  if (!targetSourceId) {
    return { sourceId: null, sourceHash: null, empty: null, draft: null };
  }
  const source = store.sourceMetadata(targetSourceId);
  if (source.chatId !== chatId) {
    return { sourceId: null, sourceHash: null, empty: null, draft: null };
  }
  const rows = store
    .stmt(
      `SELECT kind, source_hash, draft_prefix, items_json, active_index, updated_at
       FROM chat_input_suggestions
       WHERE chat_id=? AND source_id=?`
    )
    .all(chatId, source.id) as RawRow[];

  let empty: StoredInputSuggestionSlot | null = null;
  let draft: StoredInputSuggestionSlot | null = null;
  for (const row of rows) {
    if (row.source_hash !== source.hash) continue;
    const slot = rowToSlot(row);
    if (!slot) continue;
    if (row.kind === 'empty') empty = { ...slot, draftPrefix: '' };
    else if (row.kind === 'draft' && slot.draftPrefix.trim().length > 0) draft = slot;
  }

  return {
    sourceId: source.id,
    sourceHash: source.hash,
    empty,
    draft,
  };
}

export function readStoredInputSuggestionSlot(
  store: Store,
  chatId: string,
  sourceId: string,
  sourceHash: string,
  draftPrefix = ''
): StoredInputSuggestionSlot | null {
  const kind: SuggestionKind = draftPrefix.length > 0 ? 'draft' : 'empty';
  const row = store
    .stmt(
      `SELECT kind, source_hash, draft_prefix, items_json, active_index, updated_at
       FROM chat_input_suggestions
       WHERE chat_id=? AND source_id=? AND kind=?`
    )
    .get(chatId, sourceId, kind) as RawRow | undefined;
  if (!row || row.source_hash !== sourceHash) return null;
  if (kind === 'draft' && row.draft_prefix !== draftPrefix) return null;
  const slot = rowToSlot(row);
  if (!slot) return null;
  return kind === 'empty' ? { ...slot, draftPrefix: '' } : slot;
}

export function saveStoredInputSuggestions(
  store: Store,
  input: {
    chatId: string;
    sourceId: string;
    sourceHash: string;
    draftPrefix?: string;
    newItems: readonly string[];
  }
): StoredInputSuggestionSlot | null {
  const draftPrefix = input.draftPrefix ?? '';
  const kind: SuggestionKind = draftPrefix.length > 0 ? 'draft' : 'empty';

  if (!input.newItems.length) {
    return readStoredInputSuggestionSlot(
      store,
      input.chatId,
      input.sourceId,
      input.sourceHash,
      draftPrefix
    );
  }

  return store.transaction(() => {
    const existing = store
      .stmt(
        `SELECT kind, source_hash, draft_prefix, items_json, active_index, updated_at
         FROM chat_input_suggestions
         WHERE chat_id=? AND source_id=? AND kind=?`
      )
      .get(input.chatId, input.sourceId, kind) as RawRow | undefined;

    const canAccumulate =
      Boolean(existing) &&
      existing!.source_hash === input.sourceHash &&
      (kind === 'empty' || existing!.draft_prefix === draftPrefix);
    const maxChars = inputSuggestionMaxChars(draftPrefix);
    const previousItems = canAccumulate ? parseStoredItems(existing!.items_json, maxChars) : [];
    const { items, activeIndex } = mergeSuggestionHistory(
      previousItems,
      input.newItems,
      INPUT_SUGGESTION_MAX_HISTORY,
      maxChars
    );
    if (!items.length) return null;

    const updatedAt = nextMonotonicTimestamp(existing?.updated_at);
    store
      .stmt(
        `INSERT INTO chat_input_suggestions(
           chat_id, source_id, kind, source_hash, draft_prefix, items_json, active_index, updated_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, source_id, kind) DO UPDATE SET
           source_hash = excluded.source_hash,
           draft_prefix = excluded.draft_prefix,
           items_json = excluded.items_json,
           active_index = excluded.active_index,
           updated_at = excluded.updated_at`
      )
      .run(
        input.chatId,
        input.sourceId,
        kind,
        input.sourceHash,
        kind === 'empty' ? '' : draftPrefix,
        JSON.stringify(items),
        activeIndex,
        updatedAt
      );

    store
      .stmt(
        `DELETE FROM chat_input_suggestions
         WHERE chat_id = ?
           AND source_id NOT IN (
             SELECT source_id
             FROM chat_input_suggestions
             WHERE chat_id = ?
             GROUP BY source_id
             ORDER BY MAX(updated_at) DESC
             LIMIT ?
           )`
      )
      .run(input.chatId, input.chatId, MAX_RETAINED_SOURCES_PER_CHAT);

    store.event(input.chatId, 'input.suggestion.updated', input.sourceId, { notify: false });

    return {
      draftPrefix: kind === 'empty' ? '' : draftPrefix,
      items,
      activeIndex,
      updatedAt,
    };
  });
}
