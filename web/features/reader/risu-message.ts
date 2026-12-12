import DOMPurify from 'dompurify';

export type PreparedRisuMessage = {
  html: string;
  css: string;
  actions: Set<string>;
  storyUiSlots: number[];
};
export const risuActionKey = (kind: string, name: string) => JSON.stringify([kind, name]);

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
  template.innerHTML = DOMPurify.sanitize(template.innerHTML, {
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
    FORBID_ATTR: ['srcdoc', 'formaction', 'action', 'autofocus', 'nonce'],
    RETURN_TRUSTED_TYPE: false,
  });
  for (const node of template.content.querySelectorAll('[data-risu-style]')) {
    const value = styles.get(node.getAttribute('data-risu-style') ?? '');
    if (value === undefined) {
      node.remove();
      continue;
    }
    const style = document.createElement('style');
    style.textContent = value.replace(/<\/(?=style)/giu, '<\\/');
    node.replaceWith(style);
  }
  for (const chatText of template.content.querySelectorAll('.risu-chat-text')) {
    const parent = chatText.parentNode;
    if (!parent) continue;
    for (const bg of chatText.querySelectorAll('.risu-background')) {
      parent.insertBefore(bg, parent.firstChild);
    }
  }
  for (const node of template.content.querySelectorAll('[data-uimori-prose]')) {
    let parent = node.parentElement;
    while (
      parent &&
      ['BLOCKQUOTE', 'UL', 'OL', 'LI', 'TABLE', 'THEAD', 'TBODY', 'TR'].includes(parent.tagName)
    )
      parent = parent.parentElement;
    if (!parent?.classList.contains('risu-chat-text')) node.removeAttribute('data-uimori-prose');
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
        .filter((node) => !node.childElementCount && !(node.textContent ?? '').trim())
        .map((node) => node.getAttribute('data-uimori-story-ui') ?? '')
        .filter((value) => /^(?:0|[1-9]\d*)$/u.test(value))
        .map(Number)
        .filter(Number.isSafeInteger)
    ),
  ];
  return { html: template.innerHTML, css, actions, storyUiSlots };
}
