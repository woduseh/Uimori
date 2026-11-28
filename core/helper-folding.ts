import type { ToolEvent } from './types.js';

const FOLD_THRESHOLD_CHARS = 800;
const PREVIEW_CHARS = 240;

function summarizeResult(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    const raw = JSON.stringify(result) ?? '';
    return { preview: raw.slice(0, PREVIEW_CHARS) };
  }
  const record = result as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  for (const key of [
    'id',
    'kind',
    'title',
    'revision',
    'chatId',
    'sourceId',
    'path',
    'status',
    'code',
    'error',
    'total',
    'totalMatches',
    'nextOffset',
    'nextIndex',
    'truncated',
  ]) {
    if (record[key] !== undefined && (record[key] === null || typeof record[key] !== 'object'))
      summary[key] = record[key];
  }
  for (const arrayKey of [
    'rows',
    'items',
    'matches',
    'findings',
    'tasks',
    'scenes',
    'chats',
    'cuts',
    'nodes',
    'entries',
    'guides',
    'models',
  ]) {
    if (Array.isArray(record[arrayKey])) summary[`${arrayKey}Count`] = record[arrayKey].length;
  }
  if (typeof record.text === 'string') {
    summary.textChars = record.text.length;
    summary.textPreview = record.text.slice(0, PREVIEW_CHARS);
  } else if (Object.keys(summary).length === 0) {
    summary.keys = Object.keys(record).slice(0, 12);
    summary.preview = JSON.stringify(record).slice(0, PREVIEW_CHARS);
  }
  return summary;
}

function summarizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === null || typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string')
      out[key] = value.length > 120 ? `${value.slice(0, 120)}…` : value;
  }
  return out;
}

export function foldToolEvents(
  events: readonly ToolEvent[],
  isReadEvent: (event: ToolEvent) => boolean,
  keepRecentReads = 4
): { events: ToolEvent[]; foldedCallIds: Set<string> } {
  const readIndices: number[] = [];
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (isReadEvent(event) || event.denied) readIndices.push(i);
  }
  const keepSet = new Set(readIndices.slice(-Math.max(0, keepRecentReads)));
  const foldedCallIds = new Set<string>();
  const folded = events.map((event, index): ToolEvent => {
    if ((!isReadEvent(event) && !event.denied) || keepSet.has(index)) return event;
    const raw = JSON.stringify(event.result) ?? '';
    if (raw.length <= FOLD_THRESHOLD_CHARS) return event;
    foldedCallIds.add(event.callId);
    return {
      ...event,
      result: {
        folded: true,
        tool: event.name,
        argsSummary: summarizeArgs(event.args),
        summary: summarizeResult(event.result),
        originalChars: raw.length,
        note: 'Older output folded to save context; re-query if exact full text is needed.',
      },
    };
  });
  return { events: folded, foldedCallIds };
}
