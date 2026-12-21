import DOMPurify from 'dompurify';
import { sanitizeUntrustedCss, withResourceSanitizeHook } from '../../lib/css-sanitizer.js';

export type PreparedRisuMessage = {
  html: string;
  css: string;
  actions: Set<string>;
  storyUiSlots: number[];
};
export const risuActionKey = (kind: string, name: string) => JSON.stringify([kind, name]);

const nodeParentNodeGetter =
  typeof Node !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Node.prototype, 'parentNode')?.get
    : undefined;
const nodeParentElementGetter =
  typeof Node !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Node.prototype, 'parentElement')?.get
    : undefined;
const nodeFirstChildGetter =
  typeof Node !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Node.prototype, 'firstChild')?.get
    : undefined;
const elementTagNameGetter =
  typeof Element !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')?.get
    : undefined;
const elementClassListGetter =
  typeof Element !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Element.prototype, 'classList')?.get
    : undefined;
const elementChildElementCountGetter =
  typeof Element !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Element.prototype, 'childElementCount')?.get
    : undefined;
const nodeTextContentGetter =
  typeof Node !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')?.get
    : undefined;

export function prepareRisuMessage(html: string, css = ''): PreparedRisuMessage {
  if (html.length > 4_000_000 || css.length > 2_000_000)
    throw new Error('RISU_NATIVE_MESSAGE_LIMIT');
  const template = document.createElement('template');
  template.innerHTML = `<div>${html}</div>`;
  const styles = new Map<string, string>();
  for (const node of template.content.querySelectorAll('style')) {
    const key = crypto.randomUUID();
    const placeholder = document.createElement('span');
    styles.set(key, node.textContent ?? '');
    placeholder.dataset.risuStyle = key;
    node.replaceWith(placeholder);
  }
  template.innerHTML = withResourceSanitizeHook(DOMPurify, () =>
    DOMPurify.sanitize(template.innerHTML, {
      ADD_ATTR: [
        'risu-trigger',
        'risu-btn',
        'risu-form',
        'risu-ctrl',
        'risu-id',
        'risu-mark',
        'data-risu-style',
      ],
      ADD_URI_SAFE_ATTR: [
        'risu-trigger',
        'risu-btn',
        'risu-form',
        'risu-ctrl',
        'risu-id',
        'risu-mark',
      ],
      ALLOW_DATA_ATTR: true,
      ALLOW_ARIA_ATTR: true,
      SANITIZE_DOM: false,
      FORBID_TAGS: ['script', 'iframe', 'frame', 'object', 'embed', 'base', 'meta', 'link'],
      FORBID_ATTR: ['srcdoc', 'formaction', 'action', 'autofocus', 'nonce', 'ping'],
      RETURN_TRUSTED_TYPE: false,
    })
  );
  for (const node of template.content.querySelectorAll('[data-risu-style]')) {
    const value = styles.get(Element.prototype.getAttribute.call(node, 'data-risu-style') ?? '');
    if (value === undefined) {
      Element.prototype.remove.call(node);
      continue;
    }
    const sanitized = sanitizeUntrustedCss(value);
    if (!sanitized) {
      Element.prototype.remove.call(node);
      continue;
    }
    const style = document.createElement('style');
    style.textContent = sanitized;
    Element.prototype.replaceWith.call(node, style);
  }
  const prunableTags = new Set([
    'DIV',
    'FIGURE',
    'P',
    'SPAN',
    'SECTION',
    'TABLE',
    'THEAD',
    'TBODY',
    'TR',
    'TD',
    'CENTER',
  ]);
  const meaningfulSelector =
    'img,video,audio,svg,canvas,button,input,select,textarea,a,details,style,[risu-btn],[risu-trigger],[risu-form],[data-uimori-story-ui]';
  const canPruneEmptyWrapper = (el: Element): boolean => {
    const tag = String(elementTagNameGetter ? elementTagNameGetter.call(el) : el.tagName);
    if (!prunableTags.has(tag)) return false;
    const classList = (elementClassListGetter ? elementClassListGetter.call(el) : el.classList) as
      | DOMTokenList
      | undefined;
    if (classList?.contains('risu-chat') || classList?.contains('risu-chat-text')) return false;
    if (Element.prototype.hasAttribute.call(el, 'data-risu-message-index')) return false;
    const text = nodeTextContentGetter ? nodeTextContentGetter.call(el) : el.textContent;
    if (String(text ?? '').trim()) return false;
    return !Element.prototype.querySelector.call(el, meaningfulSelector);
  };
  const assetRemovedMarkers = [...template.content.querySelectorAll('[data-uimori-asset-removed]')];
  for (const marker of assetRemovedMarkers) {
    const kind = Element.prototype.getAttribute.call(marker, 'data-uimori-asset-removed');
    let candidate: Element | null = null;
    if (kind === 'bg') {
      Element.prototype.removeAttribute.call(marker, 'data-uimori-asset-removed');
      candidate = marker;
    } else {
      candidate = (
        nodeParentElementGetter ? nodeParentElementGetter.call(marker) : marker.parentElement
      ) as Element | null;
      Element.prototype.remove.call(marker);
    }
    while (candidate && candidate.isConnected && canPruneEmptyWrapper(candidate)) {
      const nextParent = (
        nodeParentElementGetter ? nodeParentElementGetter.call(candidate) : candidate.parentElement
      ) as Element | null;
      Element.prototype.remove.call(candidate);
      candidate = nextParent;
    }
  }
  for (const chatText of template.content.querySelectorAll('.risu-chat-text')) {
    const parent = (
      nodeParentNodeGetter ? nodeParentNodeGetter.call(chatText) : chatText.parentNode
    ) as (ParentNode & Node) | null | undefined;
    if (!parent) continue;
    for (const bg of Element.prototype.querySelectorAll.call(chatText, '.risu-background')) {
      const firstChild = (
        nodeFirstChildGetter ? nodeFirstChildGetter.call(parent) : parent.firstChild
      ) as Node | null;
      Node.prototype.insertBefore.call(parent, bg, firstChild);
    }
  }
  for (const node of template.content.querySelectorAll('[data-uimori-prose]')) {
    let parent = (
      nodeParentElementGetter ? nodeParentElementGetter.call(node) : node.parentElement
    ) as HTMLElement | null;
    while (
      parent &&
      ['BLOCKQUOTE', 'UL', 'OL', 'LI', 'TABLE', 'THEAD', 'TBODY', 'TR'].includes(
        String(elementTagNameGetter ? elementTagNameGetter.call(parent) : parent.tagName)
      )
    )
      parent = (
        nodeParentElementGetter ? nodeParentElementGetter.call(parent) : parent.parentElement
      ) as HTMLElement | null;
    const parentClassList = parent
      ? ((elementClassListGetter ? elementClassListGetter.call(parent) : parent.classList) as
          | DOMTokenList
          | undefined)
      : undefined;
    if (!parentClassList?.contains('risu-chat-text')) {
      Element.prototype.removeAttribute.call(node, 'data-uimori-prose');
    }
  }
  const actions = new Set<string>();
  for (const node of template.content.querySelectorAll('[risu-trigger],[risu-btn]')) {
    const kind = Element.prototype.hasAttribute.call(node, 'risu-trigger') ? 'trigger' : 'button';
    const name =
      Element.prototype.getAttribute.call(node, kind === 'trigger' ? 'risu-trigger' : 'risu-btn') ??
      '';
    if (!name || name.length > 1000) {
      Element.prototype.removeAttribute.call(node, 'risu-trigger');
      Element.prototype.removeAttribute.call(node, 'risu-btn');
    } else actions.add(risuActionKey(kind, name));
  }
  for (const form of template.content.querySelectorAll('form[risu-form]')) {
    const name = Element.prototype.getAttribute.call(form, 'risu-form') ?? '';
    if (!name || name.length > 1000) Element.prototype.removeAttribute.call(form, 'risu-form');
    else actions.add(risuActionKey('form', name));
  }
  const storyUiSlots = [
    ...new Set(
      [...template.content.querySelectorAll('div[data-uimori-story-ui]')]
        .filter((node) => {
          const childCount = elementChildElementCountGetter
            ? elementChildElementCountGetter.call(node)
            : node.childElementCount;
          const text = nodeTextContentGetter ? nodeTextContentGetter.call(node) : node.textContent;
          return !childCount && !String(text ?? '').trim();
        })
        .map((node) => Element.prototype.getAttribute.call(node, 'data-uimori-story-ui') ?? '')
        .filter((value) => /^(?:0|[1-9]\d*)$/u.test(value))
        .map(Number)
        .filter(Number.isSafeInteger)
    ),
  ];
  return { html: template.innerHTML, css: sanitizeUntrustedCss(css), actions, storyUiSlots };
}
