import { parseStoryUi, STORY_UI_MAX_MARKUP_CHARS } from '#story-ui';
import { resolveStoryUiCbsInBlock } from '../story/story-ui.js';
import {
  createNativeRisuCbs,
  hasNativeRisuCbsHint,
  type NativeRisuCbsContext,
} from './risu-native-cbs.js';
import { runNativeRisuWorker } from './risu-native-worker.js';

type Block = { start: number; markup: string };
type Context = Omit<NativeRisuCbsContext, 'random'>;

export function openingCbsBlocks(text: string): Block[] {
  if (!text.includes('<story-ui') || !hasNativeRisuCbsHint(text)) return [];
  return parseStoryUi(text).flatMap((part) =>
    part.kind === 'ui' &&
    part.markup.length <= STORY_UI_MAX_MARKUP_CHARS &&
    hasNativeRisuCbsHint(part.markup)
      ? [{ start: part.start, markup: part.markup }]
      : []
  );
}

// One evaluator per opening preserves the order of writes across attributes and blocks.
// Only markup crosses back to the caller. Asset authorization and pinning stay on the host.
export function resolveOpeningCbsInWorker(input: { blocks: Block[]; context: Context }) {
  const cbs = createNativeRisuCbs({ ...input.context, messageIndex: -1 });
  const results = new Map<number, string>();
  for (const { start, markup } of input.blocks) {
    results.set(
      start,
      resolveStoryUiCbsInBlock(markup, (value) => cbs.parse(value, 'assistant'))
    );
  }
  return results;
}

export function resolveOpeningCbs(blocks: Block[], context: Context, signal?: AbortSignal) {
  return runNativeRisuWorker<ReturnType<typeof resolveOpeningCbsInWorker>>(
    new URL('./risu-opening-cbs.js', import.meta.url),
    'resolveOpeningCbsInWorker',
    { blocks, context },
    undefined,
    signal
  );
}
