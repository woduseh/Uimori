import type { ChatActivityCount } from './chat-activity.js';

export type ActivityFeedItem = {
  chatId: string;
  acknowledgementKey: string;
  kind: 'main' | 'translation' | 'illustration';
  status: string;
  at: string;
  sourceId: string | null;
  // Kept for older clients. Only a completed translation requests a specific view.
  representation: 'original' | 'translation';
  actionable: boolean;
  canAcknowledge: boolean;
};

export function activityRepresentation(kind: string, status: string) {
  return kind === 'translation' && status === 'completed' ? 'translation' : undefined;
}

export type ActivityFeed = {
  items: ActivityFeedItem[];
  running: ChatActivityCount[];
};

export function activityAcknowledgementKey(item: {
  kind: string;
  id: string;
  generation: number;
}): string {
  return JSON.stringify([item.kind, item.id, item.generation]);
}

export function parseActivityAcknowledgementKey(
  key: string
): { kind: string; id: string; generation: number } | null {
  if (!key.startsWith('[')) return null;
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      (parsed.length === 3 || parsed.length === 4) &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      typeof parsed[2] === 'number' &&
      Number.isFinite(parsed[2]) &&
      (parsed.length === 3 || typeof parsed[3] === 'string')
    ) {
      return { kind: parsed[0], id: parsed[1], generation: parsed[2] };
    }
  } catch {
    // Non-JSON keys such as request:<id> are not structured activity keys.
  }
  return null;
}

export function normalizeActivityAcknowledgementKey(key: string): string {
  const parsed = parseActivityAcknowledgementKey(key);
  return parsed ? activityAcknowledgementKey(parsed) : key;
}
