import {
  alignBlocksToDomRuns,
  alignExcerptToDomRuns,
  type AlignmentBlockInput,
  type AlignmentHints,
  type DomTextRun,
} from '../../core/anchor-alignment.js';

export type DomSlotFailureReason = 'empty-block' | 'not-in-dom' | 'hidden-in-dom' | 'unsafe-layout';

export type DomInsertionPoint =
  | {
      kind: 'after-element';
      element: HTMLElement;
      anchorElement: HTMLElement;
    }
  | {
      kind: 'after-br';
      br: HTMLBRElement;
      anchorElement: HTMLElement;
    };

export type ResolvedDomSlot =
  | {
      status: 'placed';
      insertion: DomInsertionPoint;
    }
  | {
      status: 'failed';
      reason: DomSlotFailureReason;
    };

export type DomIllustrationTarget = {
  key: string;
  anchor: string;
  endExcerpt?: string;
  pinnedExcerpt?: string;
  pinnedBoundaryIndex?: number;
};

export type SafeBoundaryCandidate = {
  index: number;
  insertion: DomInsertionPoint;
  previewText: string;
  endExcerpt: string;
};

type CollectedRun = DomTextRun & {
  node: Text;
  blockElement: HTMLElement;
};

const SKIP_SUBTREE_TAGS = new Set([
  'STYLE',
  'SCRIPT',
  'TEMPLATE',
  'NOSCRIPT',
  'SVG',
  'MATH',
  'RT',
  'RP',
]);

const FORBIDDEN_SLOT_PARENTS = new Set([
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'COLGROUP',
  'DL',
  'SELECT',
  'OPTGROUP',
  'SUMMARY',
  'BUTTON',
  'A',
  'LABEL',
  'PRE',
  'CODE',
  'RUBY',
  'SVG',
  'MATH',
  'P',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'SPAN',
  'EM',
  'STRONG',
  'B',
  'I',
  'U',
  'S',
  'SMALL',
  'MARK',
  'SUB',
  'SUP',
]);

const BLOCK_LIKE_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DETAILS',
  'DIALOG',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'SUMMARY',
  'TABLE',
  'TD',
  'TH',
  'TR',
  'UL',
]);

function isSkippedElement(element: Element, excluded?: ReadonlySet<Element>): boolean {
  if (excluded?.has(element)) return true;
  if (SKIP_SUBTREE_TAGS.has(element.tagName)) return true;
  if (element.hasAttribute('hidden')) return true;
  if (element.getAttribute('aria-hidden') === 'true') return true;
  if (element.hasAttribute('data-uimori-story-ui')) return true;
  if (element.hasAttribute('data-uimori-illustration-slot')) return true;
  if (element.hasAttribute('data-uimori-pin-picker')) return true;
  return false;
}

function closestBlockLikeTag(node: Node, root: HTMLElement): HTMLElement {
  let current: Node | null = node.parentNode;
  while (current && current !== root) {
    if (current instanceof HTMLElement && BLOCK_LIKE_TAGS.has(current.tagName)) return current;
    current = current.parentNode;
  }
  return root;
}

function collectDomRuns(root: HTMLElement, excluded?: ReadonlySet<Element>): CollectedRun[] {
  const runs: CollectedRun[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node instanceof Element) {
        if (isSkippedElement(node, excluded)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_SKIP;
      }
      if (node.nodeType === Node.TEXT_NODE && node.nodeValue) {
        return NodeFilter.FILTER_ACCEPT;
      }
      return NodeFilter.FILTER_SKIP;
    },
  });

  let prevBlock: HTMLElement | null = null;
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const blockElement = closestBlockLikeTag(textNode, root);
    runs.push({
      id: runs.length,
      text: textNode.data,
      node: textNode,
      blockElement,
      blockBreakBefore: prevBlock !== null && prevBlock !== blockElement,
    });
    prevBlock = blockElement;
    current = walker.nextNode();
  }
  return runs;
}

function isInlineDisplay(display: string): boolean {
  return (
    display === 'inline' ||
    display === 'contents' ||
    display.startsWith('ruby') ||
    display === 'inline-block'
  );
}

function findHiddenAncestor(node: Node, root: HTMLElement): HTMLElement | null {
  let current: Element | null = node instanceof Element ? node : node.parentElement;
  let insideSummaryOf: Element | null = null;
  while (current && current !== root) {
    if (current.tagName === 'SUMMARY') {
      insideSummaryOf = current.parentElement;
    }
    if (current instanceof HTMLElement) {
      if (current.hidden) return current;
      if (current.tagName === 'DETAILS' && !(current as HTMLDetailsElement).open) {
        if (insideSummaryOf !== current) return current;
      }
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden') return current;
    }
    current = current.parentElement;
  }
  return null;
}

function countGridTracks(template: string): number {
  const trimmed = template.trim();
  if (!trimmed || trimmed === 'none') return 1;
  let depth = 0;
  let tracks = 0;
  let inToken = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '[' || ch === '(') {
      depth++;
      if (!inToken && ch === '(') {
        tracks++;
        inToken = true;
      }
    } else if (ch === ']' || ch === ')') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && /\s/u.test(ch)) {
      inToken = false;
    } else if (depth === 0 && !inToken) {
      tracks++;
      inToken = true;
    }
  }
  return Math.max(1, tracks);
}

function hasClippingFixedHeight(style: CSSStyleDeclaration): boolean {
  const clips = style.overflowY === 'hidden' || style.overflowY === 'clip';
  if (!clips) return false;
  const hasExplicitMax = style.maxHeight !== 'none' && style.maxHeight !== '';
  const hasFixedHeight =
    style.height !== 'auto' && style.height !== '' && Number.parseFloat(style.height) > 0;
  return hasExplicitMax || hasFixedHeight;
}

function isSafeSlotParent(parent: HTMLElement, root: HTMLElement): boolean {
  if (parent === root) return true;
  if (FORBIDDEN_SLOT_PARENTS.has(parent.tagName)) return false;
  const style = getComputedStyle(parent);
  if (style.position === 'absolute' || style.position === 'fixed') return false;
  if (hasClippingFixedHeight(style)) return false;
  if (style.columnCount !== 'auto' && style.columnCount !== '1') return false;

  const display = style.display;
  if (display === 'block' || display === 'flow-root' || display === 'list-item') {
    return true;
  }
  if (display === 'flex' || display === 'inline-flex') {
    return style.flexDirection === 'column' || style.flexDirection === 'column-reverse';
  }
  if (display === 'grid' || display === 'inline-grid') {
    return countGridTracks(style.gridTemplateColumns) <= 1;
  }
  return false;
}

function findBlockOwner(textNode: Text, root: HTMLElement): HTMLElement {
  let current: HTMLElement | null = textNode.parentElement;
  while (current && current !== root) {
    const style = getComputedStyle(current);
    if (!isInlineDisplay(style.display)) return current;
    current = current.parentElement;
  }
  return root;
}

function hasVisibleTextInSubtree(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) return !!(node.nodeValue ?? '').trim();
  if (node instanceof Element) {
    if (SKIP_SUBTREE_TAGS.has(node.tagName) || node.hasAttribute('hidden')) return false;
    if (
      node.hasAttribute('data-uimori-illustration-slot') ||
      node.hasAttribute('data-uimori-story-ui')
    )
      return false;
    return !!(node.textContent ?? '').trim();
  }
  return false;
}

function findBrSplitInsertion(
  textNode: Text,
  charOffset: number,
  blockOwner: HTMLElement,
  root: HTMLElement
): HTMLBRElement | null {
  if (blockOwner.tagName === 'PRE' || !isSafeSlotParent(blockOwner, root)) return null;
  const trailingInNode = textNode.data.slice(charOffset).trim();
  if (trailingInNode.length > 4) return null;

  // Climb through inline wrappers inside blockOwner to find the direct child of blockOwner
  // that ends right at this textNode.
  let directChild: Node = textNode;
  while (directChild.parentNode && directChild.parentNode !== blockOwner) {
    let sib = directChild.nextSibling;
    while (sib) {
      if (hasVisibleTextInSubtree(sib)) return null;
      sib = sib.nextSibling;
    }
    directChild = directChild.parentNode;
  }
  if (directChild.parentNode !== blockOwner) return null;

  let cursor = directChild.nextSibling;
  let lastBr: HTMLBRElement | null = null;
  while (cursor) {
    if (cursor instanceof HTMLBRElement) {
      lastBr = cursor;
      cursor = cursor.nextSibling;
      continue;
    }
    if (cursor.nodeType === Node.TEXT_NODE && !(cursor.nodeValue ?? '').trim()) {
      cursor = cursor.nextSibling;
      continue;
    }
    if (
      cursor instanceof Element &&
      (cursor.hasAttribute('data-uimori-illustration-slot') ||
        cursor.hasAttribute('data-uimori-pin-picker'))
    ) {
      cursor = cursor.nextSibling;
      continue;
    }
    break;
  }
  if (!lastBr) return null;

  // Verify there is actual visible content after the <br> inside the same blockOwner;
  // otherwise we are at the end of blockOwner and placing after blockOwner is cleaner.
  let after = lastBr.nextSibling;
  while (after) {
    if (hasVisibleTextInSubtree(after)) return lastBr;
    after = after.nextSibling;
  }
  return null;
}

function trailingCharsAfterNodeInContainer(
  container: HTMLElement,
  targetTextNode: Text,
  charOffset: number
): number {
  let seen = false;
  let trailing = 0;
  const walker = document.createTreeWalker(
    container,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node instanceof Element) {
          if (isSkippedElement(node)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_SKIP;
        }
        return node.nodeType === Node.TEXT_NODE ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    }
  );
  let current = walker.nextNode();
  while (current) {
    if (current === targetTextNode) {
      seen = true;
      trailing += targetTextNode.data.slice(charOffset).replace(/\s+/gu, '').length;
    } else if (seen) {
      trailing += (current as Text).data.replace(/\s+/gu, '').length;
    }
    current = walker.nextNode();
  }
  return trailing;
}

function resolveInsertionForTextPosition(
  root: HTMLElement,
  textNode: Text,
  charOffset: number,
  totalRootChars: number
):
  | { kind: 'ok'; insertion: DomInsertionPoint }
  | { kind: 'hidden'; ancestor: HTMLElement }
  | { kind: 'unsafe-layout' } {
  const hiddenAncestor = findHiddenAncestor(textNode, root);
  if (hiddenAncestor) return { kind: 'hidden', ancestor: hiddenAncestor };

  const blockOwner = findBlockOwner(textNode, root);

  // Check the entire ancestor chain up to `root` for any layout-constraining widget
  // (e.g. a flex-row dialogue card wrapping an inner block `.dialogue-bubble`, a multi-column grid,
  // a table, or a fixed-height clipped card). Inserting inside such a widget would squeeze or break it,
  // so hoist cleanly to the outermost constraining widget that still sits inside a safe vertical parent.
  let outermostUnsafeWidget: HTMLElement | null = null;
  let probe: HTMLElement | null = blockOwner.parentElement;
  while (probe && probe !== root) {
    if (!isSafeSlotParent(probe, root)) {
      outermostUnsafeWidget = probe;
    }
    probe = probe.parentElement;
  }

  if (!outermostUnsafeWidget) {
    const brSplit = findBrSplitInsertion(textNode, charOffset, blockOwner, root);
    if (brSplit) {
      return {
        kind: 'ok',
        insertion: { kind: 'after-br', br: brSplit, anchorElement: blockOwner },
      };
    }
  }

  let boundary: HTMLElement = outermostUnsafeWidget ?? blockOwner;
  let hoisted = outermostUnsafeWidget !== null;
  while (boundary !== root) {
    const parent = boundary.parentElement;
    if (!parent) return { kind: 'unsafe-layout' };
    if (isSafeSlotParent(parent, root)) {
      if (hoisted) {
        const trailing = trailingCharsAfterNodeInContainer(boundary, textNode, charOffset);
        if (trailing >= 120 && totalRootChars > 0 && trailing / totalRootChars >= 0.25) {
          return { kind: 'unsafe-layout' };
        }
      }
      return {
        kind: 'ok',
        insertion: { kind: 'after-element', element: boundary, anchorElement: boundary },
      };
    }
    boundary = parent;
    hoisted = true;
  }

  return { kind: 'unsafe-layout' };
}

export function resolveBlockElementsInDom(
  root: HTMLElement,
  blocks: readonly AlignmentBlockInput[],
  hints?: AlignmentHints
): Map<string, { startElement: HTMLElement; endElement: HTMLElement }> {
  const map = new Map<string, { startElement: HTMLElement; endElement: HTMLElement }>();
  if (!blocks.length) return map;
  const runs = collectDomRuns(root);
  if (!runs.length) return map;
  const aligned = alignBlocksToDomRuns(blocks, runs, hints);
  for (const match of aligned) {
    if (match.status !== 'matched') continue;
    const startRun = runs[match.startRunId];
    const endRun = runs[match.endRunId];
    if (!startRun || !endRun) continue;
    if (findHiddenAncestor(startRun.node, root) || findHiddenAncestor(endRun.node, root)) continue;
    map.set(match.anchor, {
      startElement: startRun.blockElement,
      endElement: endRun.blockElement,
    });
  }
  return map;
}

export function resolveDomIllustrationSlots(
  root: HTMLElement,
  blocks: readonly AlignmentBlockInput[],
  targets: readonly DomIllustrationTarget[],
  hints?: AlignmentHints
): Map<string, ResolvedDomSlot> {
  const results = new Map<string, ResolvedDomSlot>();
  if (!targets.length) return results;

  const excluded = new Set<Element>();
  const hiddenTargets = new Set<string>();
  const pending = new Set(targets.map((target) => target.key));
  const targetByKey = new Map(targets.map((target) => [target.key, target]));

  for (let pass = 0; pass < 4 && pending.size > 0; pass++) {
    const runs = collectDomRuns(root, excluded);
    const totalRootChars = runs.reduce((sum, run) => sum + run.text.replace(/\s+/gu, '').length, 0);
    const aligned = alignBlocksToDomRuns(blocks, runs, hints);
    const matchByAnchor = new Map(aligned.map((item) => [item.anchor, item]));
    let addedHidden = false;

    for (const key of [...pending]) {
      const target = targetByKey.get(key)!;

      // 1. Pinned explicit override takes highest precedence.
      if (target.pinnedExcerpt || target.pinnedBoundaryIndex !== undefined) {
        const candidates = listSafeInsertionBoundaries(root);
        let chosen: DomInsertionPoint | undefined;
        if (target.pinnedExcerpt) {
          const hit = alignExcerptToDomRuns(target.pinnedExcerpt, runs, { hints });
          if (hit) {
            const run = runs[hit.endRunId];
            if (run) {
              const resolved = resolveInsertionForTextPosition(
                root,
                run.node,
                hit.endCharOffset,
                totalRootChars
              );
              if (resolved.kind === 'ok') chosen = resolved.insertion;
            }
          }
        }
        if (!chosen && target.pinnedBoundaryIndex !== undefined) {
          chosen = candidates[target.pinnedBoundaryIndex]?.insertion;
        }
        if (chosen) {
          results.set(key, { status: 'placed', insertion: chosen });
          pending.delete(key);
          continue;
        }
      }

      // 2. Excerpt-specific pinpoint when provided (e.g. sub-block inside blank-line-free HTML).
      let endRun: CollectedRun | undefined;
      let endCharOffset = 0;
      let failureReason: DomSlotFailureReason | undefined;

      if (target.endExcerpt) {
        const hit = alignExcerptToDomRuns(target.endExcerpt, runs, { hints });
        if (hit) {
          endRun = runs[hit.endRunId];
          endCharOffset = hit.endCharOffset;
        }
      }

      // 3. Standard monotonic block alignment.
      if (!endRun) {
        const blockMatch = matchByAnchor.get(target.anchor);
        if (!blockMatch) {
          failureReason = 'not-in-dom';
        } else if (blockMatch.status === 'unmatched') {
          failureReason = blockMatch.reason;
        } else {
          endRun = runs[blockMatch.endRunId];
          endCharOffset = blockMatch.endCharOffset;
        }
      }

      if (!endRun) {
        results.set(key, {
          status: 'failed',
          reason: hiddenTargets.has(key) ? 'hidden-in-dom' : (failureReason ?? 'not-in-dom'),
        });
        pending.delete(key);
        continue;
      }

      const resolved = resolveInsertionForTextPosition(
        root,
        endRun.node,
        endCharOffset,
        totalRootChars
      );
      if (resolved.kind === 'ok') {
        results.set(key, { status: 'placed', insertion: resolved.insertion });
        pending.delete(key);
      } else if (resolved.kind === 'hidden') {
        hiddenTargets.add(key);
        if (!excluded.has(resolved.ancestor)) {
          excluded.add(resolved.ancestor);
          addedHidden = true;
        } else {
          results.set(key, { status: 'failed', reason: 'hidden-in-dom' });
          pending.delete(key);
        }
      } else {
        results.set(key, { status: 'failed', reason: 'unsafe-layout' });
        pending.delete(key);
      }
    }

    if (!addedHidden) break;
  }

  for (const key of pending) {
    results.set(key, { status: 'failed', reason: 'hidden-in-dom' });
  }
  return results;
}

function summarizeText(text: string): { previewText: string; endExcerpt: string } {
  const clean = text.replace(/\s+/gu, ' ').trim();
  const previewText = clean.length > 72 ? `${clean.slice(0, 70)}…` : clean;
  const endExcerpt = clean.length > 80 ? clean.slice(-80).trim() : clean;
  return { previewText, endExcerpt };
}

export function listSafeInsertionBoundaries(root: HTMLElement): SafeBoundaryCandidate[] {
  const runs = collectDomRuns(root);
  if (!runs.length) return [];
  const totalRootChars = runs.reduce((sum, run) => sum + run.text.replace(/\s+/gu, '').length, 0);
  const seenNodes = new Set<Node>();
  const candidates: SafeBoundaryCandidate[] = [];

  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]!;
    const trimmed = run.text.trim();
    if (!trimmed) continue;
    const isLastInBlock = i === runs.length - 1 || runs[i + 1]!.blockElement !== run.blockElement;

    // Check for <br> split inside a block even if not the last run in the block.
    const resolved = resolveInsertionForTextPosition(
      root,
      run.node,
      run.text.length,
      totalRootChars
    );
    if (resolved.kind !== 'ok') continue;
    const insertion = resolved.insertion;
    if (insertion.kind === 'after-element' && !isLastInBlock) continue;

    const keyNode: Node = insertion.kind === 'after-br' ? insertion.br : insertion.element;
    if (seenNodes.has(keyNode)) continue;
    seenNodes.add(keyNode);

    const sourceText =
      insertion.kind === 'after-br' ? run.text : (insertion.element.textContent ?? run.text);
    const { previewText, endExcerpt } = summarizeText(sourceText);
    if (!previewText) continue;

    candidates.push({
      index: candidates.length,
      insertion,
      previewText,
      endExcerpt,
    });
  }

  return candidates;
}

export function insertSlotAtPoint(point: DomInsertionPoint, slot: HTMLElement): void {
  if (point.kind === 'after-br') point.br.after(slot);
  else point.element.after(slot);
}
