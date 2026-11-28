export type EpisodeHandoverLoreDraft = {
  name: string;
  keys: string[];
  content: string;
  constant: boolean;
};

export type EpisodeHandoverPreview = {
  botId: string;
  botTitle: string;
  botRevision: number;
  summaryTitle: string;
  suggestedSpinoffTitle: string;
  suggestedChatTitle: string;
  suggestedFirstMessage: string;
  loreEntries: EpisodeHandoverLoreDraft[];
};

export type EpisodeHandoverApplyMode = 'merge-bot' | 'spinoff-bot';

export type EpisodeHandoverApplyResult = {
  mode: EpisodeHandoverApplyMode;
  botId: string;
  botTitle: string;
  botRevision: number;
  addedLoreCount: number;
  chat: import('./types.js').Chat;
};

export function appendHandoverLoreEntries(
  card: Record<string, unknown>,
  entries: EpisodeHandoverLoreDraft[]
): Record<string, unknown> {
  const existingBook =
    card.character_book &&
    typeof card.character_book === 'object' &&
    !Array.isArray(card.character_book)
      ? (card.character_book as Record<string, unknown>)
      : {};
  const existingEntries = Array.isArray(existingBook.entries) ? [...existingBook.entries] : [];
  let maxId = 0;
  let maxOrder = 100;
  for (const item of existingEntries) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      if (typeof record.id === 'number' && Number.isFinite(record.id)) {
        maxId = Math.max(maxId, record.id);
      }
      if (typeof record.insertion_order === 'number' && Number.isFinite(record.insertion_order)) {
        maxOrder = Math.max(maxOrder, record.insertion_order);
      }
    }
  }

  const nextEntries = entries
    .filter((entry) => entry.name.trim() && entry.content.trim())
    .map((entry, idx) => ({
      id: maxId + idx + 1,
      keys: entry.keys.map((k) => k.trim()).filter(Boolean),
      secondary_keys: [],
      comment: entry.name.trim(),
      name: entry.name.trim(),
      content: entry.content.trim(),
      constant: Boolean(entry.constant),
      selective: false,
      insertion_order: maxOrder + idx + 1,
      enabled: true,
      position: 'before_char',
      use_regex: false,
      extensions: {},
    }));

  return {
    ...card,
    character_book: {
      ...existingBook,
      name:
        typeof existingBook.name === 'string' && existingBook.name.trim()
          ? existingBook.name
          : typeof card.name === 'string'
            ? card.name
            : 'Lorebook',
      entries: [...existingEntries, ...nextEntries],
    },
  };
}
