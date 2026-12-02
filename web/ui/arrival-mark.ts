import './arrival-mark.css';

const ARRIVAL_CLASS = 'arrival-mark';
const INSET_ATTRIBUTE = 'data-arrival-inset';

function ringClipped(element: Element) {
  const style = getComputedStyle(element);
  const extent = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
  const ring = element.getBoundingClientRect();
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const clipping = getComputedStyle(parent);
    if (clipping.overflowX === 'visible' && clipping.overflowY === 'visible') continue;
    const box = parent.getBoundingClientRect();
    return (
      ring.left - extent < box.left ||
      ring.top - extent < box.top ||
      ring.right + extent > box.right ||
      ring.bottom + extent > box.bottom
    );
  }
  return false;
}

export function markArrival(element: Element, scroll = true) {
  if (scroll) element.scrollIntoView({ block: 'center', inline: 'nearest' });
  element.classList.remove(ARRIVAL_CLASS);
  element.removeAttribute(INSET_ATTRIBUTE);
  void (element as HTMLElement).offsetWidth;
  element.classList.add(ARRIVAL_CLASS);
  element.toggleAttribute(INSET_ATTRIBUTE, ringClipped(element));
  const clear = () => {
    element.classList.remove(ARRIVAL_CLASS);
    element.removeAttribute(INSET_ATTRIBUTE);
    element.removeEventListener('animationend', ended);
    document.removeEventListener('pointerdown', clear, true);
    document.removeEventListener('keydown', clear, true);
  };
  const ended = (event: Event) => {
    if (event.target === element) clear();
  };
  element.addEventListener('animationend', ended);
  document.addEventListener('pointerdown', clear, true);
  document.addEventListener('keydown', clear, true);
}

export function markArrivalWhenShown(
  find: () => Element | null,
  signal: AbortSignal,
  scroll = true
) {
  let frame = 0;
  let observer: MutationObserver | null = null;
  const stop = () => {
    cancelAnimationFrame(frame);
    observer?.disconnect();
    document.removeEventListener('pointerdown', stop, true);
    document.removeEventListener('keydown', stop, true);
  };
  const attempt = () => {
    if (signal.aborted) return stop();
    const element = find();
    if (!element || !element.getClientRects().length) return;
    stop();
    frame = requestAnimationFrame(() => {
      if (!signal.aborted) markArrival(element, scroll);
    });
  };
  signal.addEventListener('abort', stop, { once: true });
  document.addEventListener('pointerdown', stop, true);
  document.addEventListener('keydown', stop, true);
  observer = new MutationObserver(attempt);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['hidden', 'class'],
  });
  attempt();
}

const SEARCH_HIGHLIGHT_NAME = 'uimori-search-match';

export function highlightSearchQueryInElement(
  root: Element,
  query: string,
  signal: AbortSignal
): boolean {
  const terms = [...query.matchAll(/"([^"]+)"|([^\s"]+)/gu)]
    .map((match) => (match[1] ?? match[2] ?? '').normalize('NFC').toLowerCase())
    .filter(Boolean);
  if (!terms.length) return false;
  const highlightsApi = globalThis as {
    CSS?: { highlights?: Map<string, unknown> };
    Highlight?: new (...ranges: Range[]) => unknown;
  };
  if (!highlightsApi.CSS?.highlights || typeof highlightsApi.Highlight !== 'function') return false;
  const ranges: Range[] = [];
  const collectTextNodes = (container: Node) => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      const node = current as Text;
      const raw = node.data;
      if (!raw) continue;
      const folded = raw.normalize('NFC').toLowerCase();
      if (folded.length !== raw.length) continue;
      for (const term of terms) {
        let from = 0;
        while (from < folded.length && ranges.length < 64) {
          const hit = folded.indexOf(term, from);
          if (hit < 0) break;
          const range = document.createRange();
          range.setStart(node, hit);
          range.setEnd(node, hit + term.length);
          ranges.push(range);
          from = hit + term.length;
        }
      }
    }
    if (container instanceof Element) {
      for (const host of container.querySelectorAll('*')) {
        if (host.shadowRoot) collectTextNodes(host.shadowRoot);
      }
    }
  };
  collectTextNodes(root);
  if (!ranges.length) return false;
  highlightsApi.CSS.highlights.set(SEARCH_HIGHLIGHT_NAME, new highlightsApi.Highlight(...ranges));
  const clear = () => {
    highlightsApi.CSS?.highlights?.delete(SEARCH_HIGHLIGHT_NAME);
    clearTimeout(timer);
    document.removeEventListener('pointerdown', clear, true);
    document.removeEventListener('keydown', clear, true);
  };
  const timer = window.setTimeout(clear, 6000);
  signal.addEventListener('abort', clear, { once: true });
  document.addEventListener('pointerdown', clear, true);
  document.addEventListener('keydown', clear, true);
  return true;
}
