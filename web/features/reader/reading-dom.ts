import { hasReadingQuotes, scanReadingQuotes, type ReadingQuote } from './reading-quotes.js';
import type { ReadabilitySettings } from './reading-preferences.js';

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
  if (!rubies.length) return;
  const reset = () => {
    for (const { ruby } of rubies) ruby.removeAttribute('data-reading-inline');
  };
  let frame = 0;
  const measure = () => {
    frame = 0;
    reset();
    const overflowing = rubies.filter(({ ruby, paragraph, annotations }) => {
      const { left, right } = paragraph.getBoundingClientRect();
      return [ruby, ...annotations].some((node) =>
        [...node.getClientRects()].some((box) => box.left < left - 1 || box.right > right + 1)
      );
    });
    for (const { ruby } of overflowing) ruby.setAttribute('data-reading-inline', '');
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(measure);
  };
  const observer = new ResizeObserver(schedule);
  for (const { paragraph } of rubies) observer.observe(paragraph);
  document.fonts.addEventListener('loadingdone', schedule);
  schedule();
  return () => {
    observer.disconnect();
    document.fonts.removeEventListener('loadingdone', schedule);
    cancelAnimationFrame(frame);
    reset();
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
  let clearRuby: (() => void) | undefined;
  let previous = '';
  const clear = () => {
    clearRuby?.();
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
    update(settings: ReadabilitySettings) {
      const key = JSON.stringify([
        settings.emphasis,
        settings.dialogueBreaks,
        settings.thoughtBreaks,
        settings.quoteRoles,
      ]);
      if (key === previous) return;
      previous = key;
      clear();
      clearRuby = watchRubyLayout(content);
      if (!hasReadingQuotes(settings)) return;
      for (const paragraph of content.querySelectorAll('[data-uimori-prose]')) {
        if (paragraph.closest(protectedElements)) continue;
        const { text, parts } = paragraphText(paragraph);
        const quotes = scanReadingQuotes(text, settings);
        if (!quotes.length) continue;
        for (const part of parts) {
          let changed = false;
          const render = (start: number, end: number, ranges: ReadingQuote[]): DocumentFragment => {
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
              if (quote.role === 'off' || (settings.emphasis === 'off' && !quote.separate)) {
                result.append(children);
              } else {
                const span = document.createElement('span');
                span.className = 'reading-quote';
                span.dataset.quoteRole = quote.role;
                span.dataset.emphasis = settings.emphasis;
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
    },
    clear,
  };
}
