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
export function updateMessageTheme(document: Document, css: string) {
  themeMessageSheet(document).replaceSync(css ? `@layer uimori-message-theme { ${css}\n }` : '');
  document.defaultView?.dispatchEvent(new Event(READING_LAYOUT_CHANGE_EVENT));
}
