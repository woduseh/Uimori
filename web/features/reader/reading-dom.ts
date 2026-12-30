import { hasReadingQuotes, scanReadingQuotes, type ReadingQuote } from './reading-quotes.js';
import type { ReadabilitySettings } from './reading-preferences.js';

export const READING_LAYOUT_CHANGE_EVENT = 'uimori:reading-layout-change';

const protectedElements =
  'a, code, pre, ruby, rt, rp, button, input, select, textarea, label, summary, ' +
  'style, script, svg, math, [contenteditable], [risu-trigger], [risu-btn], [data-reading-literal]';
type TextPart = { node: Text | Element; start: number; end: number };

function watchRubyLayout(content: HTMLElement) {
  const rubies = [...content.querySelectorAll('[data-uimori-prose] ruby')].map((ruby) => ({
    ruby,
    paragraph: ruby.closest('[data-uimori-prose]')!,
    annotations: [...ruby.querySelectorAll('rt')],
  }));
  const rubyBlocks = [
    ...new Set(
      [...content.querySelectorAll('ruby')]
        .map((ruby) =>
          ruby.closest<HTMLElement>('p, li, blockquote, h4, h5, h6, [data-uimori-prose]')
        )
        .filter((el): el is HTMLElement => el !== null)
    ),
  ];
  for (const block of rubyBlocks) block.dataset.hasRuby = 'true';
  if (!rubies.length) {
    if (!rubyBlocks.length) return;
    return {
      remeasure() {},
      clear() {
        for (const block of rubyBlocks) delete block.dataset.hasRuby;
      },
    };
  }
  const rubiesByParagraph = new Map<Element, typeof rubies>();
  for (const item of rubies) {
    const list = rubiesByParagraph.get(item.paragraph);
    if (list) list.push(item);
    else rubiesByParagraph.set(item.paragraph, [item]);
  }
  const paragraphs = [...rubiesByParagraph.keys()];
  const resetParagraphs = (targets: Iterable<Element>) => {
    for (const paragraph of targets) {
      for (const { ruby } of rubiesByParagraph.get(paragraph) ?? []) {
        ruby.removeAttribute('data-reading-inline');
      }
    }
  };
  let frame = 0;
  const lastWidths = new WeakMap<Element, number>();
  const seen = new WeakSet<Element>();
  const mutated = new WeakSet<Element>();
  const dirtyParagraphs = new Set<Element>(paragraphs);
  const measure = () => {
    frame = 0;
    if (!dirtyParagraphs.size) return;
    const targets = [...dirtyParagraphs];
    dirtyParagraphs.clear();
    const targetRubies: typeof rubies = [];
    const before = new Map<Element, boolean>();
    for (const paragraph of targets) {
      for (const item of rubiesByParagraph.get(paragraph) ?? []) {
        targetRubies.push(item);
        before.set(item.ruby, item.ruby.hasAttribute('data-reading-inline'));
      }
    }
    if (!targetRubies.length) return;
    resetParagraphs(targets);
    const bounds = new Map<Element, { left: number; right: number }>();
    for (const paragraph of targets) {
      const rect = paragraph.getBoundingClientRect();
      const style = getComputedStyle(paragraph);
      const left =
        rect.left +
        (Number.parseFloat(style.borderLeftWidth) || 0) +
        (Number.parseFloat(style.paddingLeft) || 0);
      const right =
        rect.right -
        (Number.parseFloat(style.borderRightWidth) || 0) -
        (Number.parseFloat(style.paddingRight) || 0);
      bounds.set(paragraph, { left, right });
      lastWidths.set(paragraph, Math.max(0, right - left));
    }
    const overflowing = new Set(
      targetRubies
        .filter(({ ruby, paragraph, annotations }) => {
          const { left, right } = bounds.get(paragraph)!;
          if (right <= left) return false;
          return [ruby, ...annotations].some((node) =>
            [...node.getClientRects()].some((box) => box.left < left - 1 || box.right > right + 1)
          );
        })
        .map(({ ruby }) => ruby)
    );
    for (const { ruby, paragraph } of targetRubies) {
      const next = overflowing.has(ruby);
      if (next) ruby.setAttribute('data-reading-inline', '');
      if (next !== before.get(ruby)) mutated.add(paragraph);
    }
  };
  const scheduleAll = () => {
    for (const paragraph of paragraphs) dirtyParagraphs.add(paragraph);
    if (!frame) frame = requestAnimationFrame(measure);
  };
  measure();
  const observer = new ResizeObserver((entries) => {
    let shouldMeasure = false;
    for (const entry of entries) {
      const width = entry.contentRect.width;
      const previous = lastWidths.get(entry.target);
      lastWidths.set(entry.target, width);
      const first = !seen.has(entry.target);
      seen.add(entry.target);
      const widthChanged = previous !== undefined && Math.abs(width - previous) > 0.5;
      if (widthChanged) {
        mutated.delete(entry.target);
        dirtyParagraphs.add(entry.target);
        shouldMeasure = true;
      } else if (first || mutated.has(entry.target)) {
        mutated.delete(entry.target);
      } else {
        dirtyParagraphs.add(entry.target);
        shouldMeasure = true;
      }
    }
    if (shouldMeasure && !frame) frame = requestAnimationFrame(measure);
  });
  for (const paragraph of paragraphs) observer.observe(paragraph);
  document.fonts.addEventListener('loadingdone', scheduleAll);
  window.addEventListener(READING_LAYOUT_CHANGE_EVENT, scheduleAll);
  return {
    remeasure: scheduleAll,
    clear() {
      observer.disconnect();
      document.fonts.removeEventListener('loadingdone', scheduleAll);
      window.removeEventListener(READING_LAYOUT_CHANGE_EVENT, scheduleAll);
      cancelAnimationFrame(frame);
      resetParagraphs(paragraphs);
      for (const block of rubyBlocks) delete block.dataset.hasRuby;
    },
  };
}

function paragraphText(paragraph: Element): { text: string; parts: TextPart[] } {
  const parts: TextPart[] = [];
  let text = '';
  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const start = text.length;
      const value = node.textContent ?? '';
      text +=
        node.previousSibling instanceof Element && node.previousSibling.tagName === 'BR'
          ? value.replace(/^\r?\n/u, (newline) => ' '.repeat(newline.length))
          : value;
      parts.push({ node: node as Text, start, end: text.length });
    } else if (node instanceof Element) {
      if (
        node.tagName === 'RUBY' &&
        !node.attributes.length &&
        [...node.querySelectorAll('*')].every(
          (child) => ['RB', 'RT', 'RP'].includes(child.tagName) && !child.attributes.length
        )
      ) {
        const start = text.length;
        text += '\u0000';
        parts.push({ node, start, end: text.length });
      } else if (node.matches(protectedElements)) text += '\u0000';
      else if (node.tagName === 'BR') text += '\n';
      else for (const child of node.childNodes) visit(child);
    }
  };
  for (const child of paragraph.childNodes) visit(child);
  const mask = (value: string) => '\u0000'.repeat(value.length);
  const templateEnd = text.lastIndexOf('}}') + 2;
  if (templateEnd > 1)
    text = text.slice(0, templateEnd).replace(/\{\{[\s\S]*?\}\}/gu, mask) + text.slice(templateEnd);
  text = text.replace(
    /\[\[p_[a-f0-9]+_\d+\]\]|(?:https?:\/\/|mailto:|www\.)[^\s<>“”‘’「」『』"]+/gu,
    mask
  );
  return { text, parts };
}

export function createReadingDecorator(content: HTMLElement) {
  const owned: HTMLElement[] = [];
  let rubyLayout: ReturnType<typeof watchRubyLayout>;
  let previous = '';
  const clear = () => {
    rubyLayout?.clear();
    rubyLayout = undefined;
    previous = '';
    const parents = new Set<Node>();
    for (const span of owned.reverse()) {
      const parent = span.parentNode;
      if (!parent) continue;
      parents.add(parent);
      span.replaceWith(...span.childNodes);
    }
    owned.length = 0;
    for (const parent of parents) parent.normalize();
  };
  return {
    update(settings: ReadabilitySettings, options?: { workDialogue?: boolean }) {
      const workDialogue = options?.workDialogue === true && settings.emphasis === 'off';
      const key = JSON.stringify([
        settings.emphasis,
        settings.dialogueBreaks,
        settings.thoughtBreaks,
        settings.quoteRoles,
        workDialogue,
      ]);
      if (key === previous) return;
      clear();
      previous = key;
      const scanSettings = workDialogue ? { ...settings, emphasis: 'subtle' as const } : settings;
      if (hasReadingQuotes(scanSettings)) {
        for (const paragraph of content.querySelectorAll('[data-uimori-prose]')) {
          if (paragraph.closest(protectedElements)) continue;
          const { text, parts } = paragraphText(paragraph);
          const quotes = scanReadingQuotes(text, scanSettings);
          if (!quotes.length) continue;
          for (const part of parts) {
            let changed = false;
            const render = (
              start: number,
              end: number,
              ranges: ReadingQuote[]
            ): DocumentFragment => {
              const result = document.createDocumentFragment();
              const appendText = (from: number, to: number) => {
                if (to > from)
                  result.append(
                    part.node instanceof Element
                      ? part.node
                      : part.node.data.slice(from - part.start, to - part.start)
                  );
              };
              let low = 0;
              let high = ranges.length;
              while (low < high) {
                const middle = (low + high) >>> 1;
                if (ranges[middle]!.end <= start) low = middle + 1;
                else high = middle;
              }
              let offset = start;
              for (let i = low; i < ranges.length && ranges[i]!.start < end; i++) {
                const quote = ranges[i]!;
                const from = Math.max(start, quote.start);
                const to = Math.min(end, quote.end);
                appendText(offset, from);
                const children = render(from, to, quote.children);
                const workOnlyDialogue = workDialogue && quote.role === 'dialogue';
                if (
                  quote.role === 'off' ||
                  (settings.emphasis === 'off' && !quote.separate && !workOnlyDialogue)
                ) {
                  result.append(children);
                } else {
                  const span = document.createElement('span');
                  span.className = 'reading-quote';
                  span.dataset.quoteRole = quote.role;
                  span.dataset.emphasis = workOnlyDialogue ? 'work' : settings.emphasis;
                  if (quote.separate) span.classList.add('reading-quote-break');
                  if (quote.breakBefore && from === quote.start)
                    span.classList.add('reading-quote-break-before');
                  if (quote.breakAfter && to === quote.end)
                    span.classList.add('reading-quote-break-after');
                  span.append(children);
                  owned.push(span);
                  result.append(span);
                  changed = true;
                }
                offset = to;
              }
              appendText(offset, end);
              return result;
            };
            const placeholder = document.createTextNode('');
            if (part.node instanceof Element) part.node.before(placeholder);
            const fragment = render(part.start, part.end, quotes);
            if (changed) {
              if (part.node instanceof Element) {
                placeholder.replaceWith(fragment);
              } else part.node.replaceWith(fragment);
            } else if (part.node instanceof Element) placeholder.replaceWith(fragment);
          }
        }
      }
      rubyLayout = watchRubyLayout(content);
    },
    remeasure() {
      rubyLayout?.remeasure();
    },
    clear,
  };
}
