import { useMemo, useRef } from 'react';
import {
  advanceParagraphBlockCursor,
  type ParagraphBlockCursor,
} from '../../core/reading-markdown.js';

const EMPTY_BLOCKS: readonly string[] = [];

export function useParagraphBlocks(
  text: string,
  active = true
): { blocks: readonly string[]; pending: string } {
  const cursorRef = useRef<ParagraphBlockCursor | null>(null);
  return useMemo(() => {
    if (!active) {
      cursorRef.current = null;
      return { blocks: EMPTY_BLOCKS, pending: '' };
    }
    const next = advanceParagraphBlockCursor(cursorRef.current, text);
    cursorRef.current = next;
    return { blocks: next.blocks, pending: next.pending };
  }, [text, active]);
}
