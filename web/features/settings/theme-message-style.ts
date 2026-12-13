import { READING_LAYOUT_CHANGE_EVENT } from '../reader/reading-dom.js';

const sheets = new WeakMap<Document, CSSStyleSheet>();
export function themeMessageSheet(document: Document): CSSStyleSheet {
  let sheet = sheets.get(document);
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheets.set(document, sheet);
  }
  return sheet;
}
export function wrapMessageThemeLayer(css: string): string {
  if (!css.trim()) return '';
  if (typeof CSSStyleSheet !== 'undefined') {
    const parsed = new CSSStyleSheet();
    try {
      parsed.replaceSync(css);
      const serialized = [...parsed.cssRules].map((rule) => rule.cssText).join('\n');
      return serialized ? `@layer uimori-message-theme {\n${serialized}\n}` : '';
    } catch {
      return '';
    }
  }
  return `@layer uimori-message-theme { ${css}\n }`;
}

export function updateMessageTheme(document: Document, css: string) {
  themeMessageSheet(document).replaceSync(wrapMessageThemeLayer(css));
  document.defaultView?.dispatchEvent(new Event(READING_LAYOUT_CHANGE_EVENT));
}
