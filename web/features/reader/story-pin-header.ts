import type { StoryUiDocument } from '#story-ui/scan';

export type StoryPinHeaderInput = {
  slot: string;
  original: { doc: StoryUiDocument };
  translated?: { doc: StoryUiDocument };
};

export type StoryPinHeader = {
  title: string;
  subtitle?: string;
};

function normalizeSingleLine(value: string | undefined): string | undefined {
  const collapsed = value?.replace(/\s+/gu, ' ').trim();
  return collapsed || undefined;
}

/** Extracts concise Frame/Canvas title and subtitle for a pinned board header. */
export function extractStoryPinHeader(
  pin: StoryPinHeaderInput,
  translated = false
): StoryPinHeader {
  const doc = (translated && pin.translated?.doc) || pin.original.doc;
  const rootTitle = normalizeSingleLine(doc.attrs.title);
  const rootSubtitle = normalizeSingleLine(doc.attrs.subtitle);
  if (rootTitle)
    return rootSubtitle ? { title: rootTitle, subtitle: rootSubtitle } : { title: rootTitle };
  const first = doc.nodes.find((node) => node.kind === 'element' || node.kind === 'canvas');
  if (first && (first.kind === 'element' || first.kind === 'canvas')) {
    const title = normalizeSingleLine(first.attrs.title) ?? pin.slot;
    const subtitle = normalizeSingleLine(first.attrs.subtitle);
    return subtitle ? { title, subtitle } : { title };
  }
  return { title: pin.slot };
}
