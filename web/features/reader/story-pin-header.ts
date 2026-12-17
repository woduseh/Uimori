import { record, type StoryUiMessage } from '#story-ui/scan';

export type StoryPinHeaderInput = {
  slot: string;
  original: { messages: readonly StoryUiMessage[] };
  translated?: { messages: readonly StoryUiMessage[] };
};

export type StoryPinHeader = {
  title: string;
  subtitle?: string;
};

const FORBIDDEN_POINTER_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeSingleLine(value: string): string | undefined {
  const collapsed = value.replace(/\s+/gu, ' ').trim();
  return collapsed || undefined;
}

function readStaticPointer(dataModel: unknown, pointer: string): unknown {
  if (dataModel === null || dataModel === undefined || typeof dataModel !== 'object')
    return undefined;
  const trimmed = pointer.startsWith('/') ? pointer.slice(1) : pointer;
  if (!trimmed) return dataModel;
  const parts = trimmed.split('/');
  if (parts.length > 20) return undefined;
  let current: unknown = dataModel;
  for (const rawPart of parts) {
    const segment = rawPart.replace(/~1/gu, '/').replace(/~0/gu, '~');
    if (FORBIDDEN_POINTER_SEGMENTS.has(segment)) return undefined;
    if (Array.isArray(current)) {
      if (!/^\d+$/u.test(segment)) return undefined;
      const index = Number(segment);
      if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else if (record(current)) {
      if (!Object.hasOwn(current, segment)) return undefined;
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function resolveDynamicHeaderText(value: unknown, dataModel: unknown): string | undefined {
  if (typeof value === 'string') return normalizeSingleLine(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (!record(value)) return undefined;
  const path =
    typeof value['@path'] === 'string'
      ? value['@path']
      : typeof value.path === 'string'
        ? value.path
        : undefined;
  if (path === undefined) return undefined;
  const resolved = readStaticPointer(dataModel, path);
  if (typeof resolved === 'string') return normalizeSingleLine(resolved);
  if (typeof resolved === 'number' || typeof resolved === 'boolean') return String(resolved);
  return undefined;
}

/** Extracts concise Frame title/subtitle for a pinned board without pulling #story-ui into main bundle. */
export function extractStoryPinHeader(
  pin: StoryPinHeaderInput,
  translated = false
): StoryPinHeader {
  const messages = (translated && pin.translated?.messages) || pin.original.messages;
  const surface = messages[0]?.createSurface;
  const root = surface?.components?.find((component) => component.id === 'root');
  if (!root || root.component !== 'Frame') {
    return { title: pin.slot };
  }
  const title = resolveDynamicHeaderText(root.title, surface?.dataModel) ?? pin.slot;
  const subtitle = resolveDynamicHeaderText(root.subtitle, surface?.dataModel);
  return subtitle ? { title, subtitle } : { title };
}
