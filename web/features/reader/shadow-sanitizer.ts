import {
  ALLOWED_CUSTOM_VIEW_TAGS,
  isSafeCustomViewUrl,
  isSafeSmilAttributeName,
  isSafeSmilValue,
  sanitizeSvgReferenceAttr,
  SVG_SMIL_TAGS,
  SVG_SMIL_VALUE_ATTRS,
  SVG_URL_REF_ATTRS,
} from '../../../core/custom-views.js';
import { sanitizeInlineCssDeclarations, sanitizeWorkCss } from '../../../core/package-media.js';

const FORBIDDEN_DOM_ATTRS = new Set([
  'srcdoc',
  'formaction',
  'action',
  'ping',
  'attributionsrc',
  'srcset',
  'imagesrcset',
  'background',
  'dynsrc',
  'lowsrc',
  'is',
  'xlink:actuate',
  'autofocus',
]);

const SVG_NS = 'http://www.w3.org/2000/svg';
const MATH_NS = 'http://www.w3.org/1998/Math/MathML';
const IMAGE_ALIAS_TOKEN_RE = /\{\{\s*(?:img|image|asset|emotion|raw|path)::([^{}\r\n]+)\}\}/giu;

const sheetCache = new Map<string, CSSStyleSheet>();
export const SUPPORTS_ADOPTED_SHEETS =
  typeof CSSStyleSheet !== 'undefined' &&
  typeof Document !== 'undefined' &&
  'adoptedStyleSheets' in Document.prototype &&
  'replaceSync' in CSSStyleSheet.prototype;

export function getConstructableSheet(cssText: string): CSSStyleSheet | null {
  if (!SUPPORTS_ADOPTED_SHEETS) return null;
  let sheet = sheetCache.get(cssText);
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    if (sheetCache.size > 256) {
      const oldest = sheetCache.keys().next().value;
      if (oldest !== undefined) sheetCache.delete(oldest);
    }
    sheetCache.set(cssText, sheet);
  }
  return sheet;
}

export type ShadowSanitizeOptions = {
  disableBotAssets?: boolean;
  /** Optional resolver for `{{img::...}}` aliases and URL policy checks (used by Story UI Canvas). */
  resolveImageUrl?: (raw: string) => string | undefined;
};

function expandImageTokensInCss(
  cssText: string,
  resolveImageUrl: (raw: string) => string | undefined
): string {
  if (!cssText.includes('{{')) return cssText;
  return cssText.replace(IMAGE_ALIAS_TOKEN_RE, (full) => resolveImageUrl(full) ?? '');
}

export function mountSanitizedShadowFragment(
  root: HTMLElement,
  html: string,
  options: boolean | ShadowSanitizeOptions = false
): void {
  root.replaceChildren(sanitizeShadowFragment(html, options));
}

/**
 * Native views and Story UI Canvas share the same inert template and allowlist.
 * Mount only these nodes, without serializing the sanitized fragment back into HTML.
 */
export function sanitizeShadowFragment(
  html: string,
  options: boolean | ShadowSanitizeOptions = false
): DocumentFragment {
  const opts: ShadowSanitizeOptions =
    typeof options === 'boolean' ? { disableBotAssets: options } : options;
  const disableBotAssets = opts.disableBotAssets === true;
  const resolveImageUrl = opts.resolveImageUrl;

  const tpl = document.createElement('template');
  tpl.innerHTML = html;

  const sanitizeNode = (parent: Node) => {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) {
        child.parentNode?.removeChild(child);
        continue;
      }
      const el = child as Element;
      const lowerTag = el.localName.toLowerCase();
      if (!ALLOWED_CUSTOM_VIEW_TAGS.has(lowerTag)) {
        el.remove();
        continue;
      }
      // Forbid `<style>` inside SVG or MathML namespace (eliminates foreign-content mXSS)
      if (lowerTag === 'style') {
        if (el.namespaceURI === SVG_NS || el.namespaceURI === MATH_NS || el.closest('svg, math')) {
          el.remove();
          continue;
        }
        const rawCss = resolveImageUrl
          ? expandImageTokensInCss(el.textContent ?? '', resolveImageUrl)
          : (el.textContent ?? '');
        const safeCss = sanitizeWorkCss(rawCss, undefined, {
          disableAssets: disableBotAssets,
        });
        if (!safeCss) {
          el.remove();
        } else {
          el.textContent = safeCss;
        }
        continue;
      }

      if (SVG_SMIL_TAGS.has(lowerTag)) {
        const attrNameVal = el.getAttribute('attributeName') ?? el.getAttribute('attributename');
        if (
          (lowerTag === 'animate' && attrNameVal === null) ||
          (attrNameVal !== null && !isSafeSmilAttributeName(attrNameVal))
        ) {
          el.remove();
          continue;
        }
      }

      const hasMuted = el.hasAttribute('muted');
      for (const attr of Array.from(el.attributes)) {
        const lowerName = attr.name.toLowerCase();
        const localLower = attr.localName.toLowerCase();
        if (
          lowerName.startsWith('on') ||
          localLower.startsWith('on') ||
          FORBIDDEN_DOM_ATTRS.has(lowerName) ||
          FORBIDDEN_DOM_ATTRS.has(localLower)
        ) {
          el.removeAttributeNode(attr);
          continue;
        }
        if (lowerName === 'attributename' || localLower === 'attributename') {
          if (!isSafeSmilAttributeName(attr.value)) {
            el.removeAttributeNode(attr);
          }
          continue;
        }
        if (
          SVG_SMIL_TAGS.has(lowerTag) &&
          (SVG_SMIL_VALUE_ATTRS.has(lowerName) || SVG_SMIL_VALUE_ATTRS.has(localLower))
        ) {
          if (!isSafeSmilValue(attr.value)) {
            el.removeAttributeNode(attr);
          }
          continue;
        }
        if (lowerName === 'autoplay' || localLower === 'autoplay') {
          if (lowerTag === 'audio' || (lowerTag === 'video' && !hasMuted)) {
            el.removeAttributeNode(attr);
          }
          continue;
        }
        if (
          lowerName === 'src' ||
          lowerName === 'href' ||
          lowerName === 'xlink:href' ||
          localLower === 'href' ||
          lowerName === 'poster'
        ) {
          const checkKey = lowerName === 'src' || lowerName === 'poster' ? lowerName : 'href';
          let candidate = attr.value;
          if (
            resolveImageUrl &&
            (checkKey === 'src' || checkKey === 'poster' || candidate.includes('{{'))
          ) {
            const resolved = resolveImageUrl(candidate);
            if (resolved) {
              candidate = resolved;
              attr.value = resolved;
            } else if (candidate.includes('{{')) {
              el.removeAttributeNode(attr);
              continue;
            }
          }
          if (
            !isSafeCustomViewUrl(checkKey, candidate, { disableAssets: disableBotAssets }, lowerTag)
          ) {
            el.removeAttributeNode(attr);
          } else if (
            resolveImageUrl &&
            checkKey === 'src' &&
            candidate.startsWith('/api/') &&
            !resolveImageUrl(candidate)
          ) {
            el.removeAttributeNode(attr);
          }
          continue;
        }
        if (SVG_URL_REF_ATTRS.has(lowerName) || SVG_URL_REF_ATTRS.has(localLower)) {
          const safeRef = sanitizeSvgReferenceAttr(attr.value);
          if (safeRef === null) {
            el.removeAttributeNode(attr);
          } else if (safeRef !== attr.value) {
            attr.value = safeRef;
          }
          continue;
        }
        if (lowerName === 'style') {
          const rawStyle = resolveImageUrl
            ? expandImageTokensInCss(attr.value, resolveImageUrl)
            : attr.value;
          const cleanStyle = sanitizeInlineCssDeclarations(rawStyle, {
            disableAssets: disableBotAssets,
          });
          if (!cleanStyle) el.removeAttributeNode(attr);
          else attr.value = cleanStyle;
        }
      }

      sanitizeNode(el);
    }
  };

  sanitizeNode(tpl.content);
  return tpl.content;
}
