import type DOMPurify from 'dompurify';

const SAFE_LOCAL_API_URL_PATH =
  /^\/api\/(?:(?:assets|package-image-blobs|illustration-images|theme-assets)\/[A-Za-z0-9_-]+|fonts\/[A-Za-z0-9_-]+\/file)$/;
const URL_CALL_RE = /(?:^|[^A-Za-z0-9_-])url\s*\(([^)]*)\)/gi;
const ANY_URL_OPEN_RE = /(?:^|[^A-Za-z0-9_-])url\s*\(/gi;
const FETCHING_RE =
  /(?:^|[^A-Za-z0-9_-])(?:(?:-[a-z]+-)?image-set|src|image|element|cross-fade)\s*\(/i;
const EXTERNAL_REF_RE = /(?:https?:|data:|blob:|file:|javascript:|\/\/)/i;
const SAFE_DATA_MEDIA_RE = /^data:(?:image|audio|video)\/[a-z0-9.+-]+(?:;[a-z0-9=+.-]+)*,/i;
const BLOB_URL_RE = /^blob:(?:https?:\/\/[^/\s]+\/[A-Za-z0-9-]+|null\/[A-Za-z0-9-]+)$/i;
const SAFE_KEYFRAME_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

const elementTagNameGetter =
  typeof Element !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')?.get
    : undefined;

export function decodeCssEscapes(value: string): string {
  return value.replace(
    /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|([^\r\n\f]))/g,
    (_match, hex: string | undefined, literal: string | undefined) => {
      if (literal !== undefined) return literal;
      const code = Number.parseInt(hex!, 16);
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\uFFFD';
      return String.fromCodePoint(code);
    }
  );
}

export function hasBalancedCssDelimiters(text: string): boolean {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return false;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return quote === null && depth === 0;
}

export function isSafeLocalApiPath(path: string): boolean {
  return SAFE_LOCAL_API_URL_PATH.test(path.trim());
}

function isSafeStoredUrlArg(rawArg: string): boolean {
  const trimmed = rawArg.trim();
  let inner = trimmed;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    inner = trimmed.slice(1, -1).trim();
  }
  return SAFE_LOCAL_API_URL_PATH.test(inner);
}

export function isUnsafeCssValue(value: string, options?: { customProperty?: boolean }): boolean {
  const customProperty = options?.customProperty === true;
  const variants = [
    value,
    decodeCssEscapes(value.replace(/\/\*[\s\S]*?\*\//g, '')),
    decodeCssEscapes(value.replace(/\/\*[\s\S]*?\*\//g, ' ')),
  ];
  for (const variant of variants) {
    if (FETCHING_RE.test(variant)) return true;
    const opens = variant.match(ANY_URL_OPEN_RE)?.length ?? 0;
    if (customProperty) {
      if (opens > 0 || EXTERNAL_REF_RE.test(variant)) return true;
      continue;
    }
    if (opens > 0) {
      const matches = [...variant.matchAll(URL_CALL_RE)];
      if (matches.length !== opens) return true;
      if (matches.some((match) => !isSafeStoredUrlArg(match[1] ?? ''))) return true;
    }
  }
  return false;
}

/**
 * Strips `@import` and `@namespace` at-rules (including CSS-escaped variants such as `@\69mport`)
 * while preserving strings and comments.
 */
export function stripCssImportRules(css: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  let i = 0;

  while (i < css.length) {
    const ch = css[i]!;
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < css.length) {
        out += css[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end < 0) break;
      out += css.slice(i, end + 2);
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '@') {
      let j = i + 1;
      while (j < css.length) {
        const c = css[j]!;
        if (c === '\\' && j + 1 < css.length) {
          j += 2;
          while (j < css.length && /[0-9a-fA-F]/.test(css[j]!)) j++;
          if (j < css.length && /[ \t\r\n\f]/.test(css[j]!)) j++;
          continue;
        }
        if (/[A-Za-z0-9_-]/.test(c)) {
          j++;
          continue;
        }
        break;
      }
      const atName = decodeCssEscapes(css.slice(i + 1, j)).toLowerCase();
      if (atName === 'import' || atName === 'namespace') {
        let parenDepth = 0;
        let skipQuote: '"' | "'" | null = null;
        while (j < css.length) {
          const c = css[j]!;
          if (skipQuote) {
            if (c === '\\' && j + 1 < css.length) {
              j += 2;
              continue;
            }
            if (c === skipQuote) skipQuote = null;
            j++;
            continue;
          }
          if (c === '/' && css[j + 1] === '*') {
            const end = css.indexOf('*/', j + 2);
            if (end < 0) {
              j = css.length;
              break;
            }
            j = end + 2;
            continue;
          }
          if (c === '"' || c === "'") {
            skipQuote = c;
            j++;
            continue;
          }
          if (c === '(') {
            parenDepth++;
            j++;
            continue;
          }
          if (c === ')') {
            if (parenDepth > 0) parenDepth--;
            j++;
            continue;
          }
          if (c === ';' && parenDepth === 0) {
            j++;
            break;
          }
          if (c === '{' && parenDepth === 0) {
            break;
          }
          j++;
        }
        i = j;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function cleanStyleDeclaration(style: CSSStyleDeclaration): string {
  for (const name of [...style]) {
    const value = style.getPropertyValue(name);
    if (isUnsafeCssValue(value, { customProperty: name.startsWith('--') })) {
      style.removeProperty(name);
    }
  }
  const text = style.cssText;
  if (!hasBalancedCssDelimiters(text)) return '';
  return isUnsafeCssValue(text) ? '' : text;
}

function splitCssTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
    } else if (ch === '{') {
      braceDepth++;
    } else if (ch === '}') {
      if (braceDepth > 0) braceDepth--;
    } else if (ch === delimiter && parenDepth === 0 && braceDepth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function sanitizeDeclarationsText(block: string): string {
  const kept: string[] = [];
  for (const rawDecl of splitCssTopLevel(block, ';')) {
    const trimmed = rawDecl.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const prop = trimmed.slice(0, colon).trim();
    const val = trimmed.slice(colon + 1).trim();
    if (!prop || !val) continue;
    if (isUnsafeCssValue(val, { customProperty: prop.startsWith('--') })) continue;
    kept.push(`${prop}: ${val}`);
  }
  return kept.join('; ');
}

function sanitizeCssFallback(css: string): string {
  const stripped = stripCssImportRules(css);
  if (!hasBalancedCssDelimiters(stripped)) return '';

  let out = '';
  let i = 0;
  while (i < stripped.length) {
    const open = stripped.indexOf('{', i);
    if (open < 0) break;
    const prelude = stripped.slice(i, open).trim();
    let depth = 1;
    let quote: '"' | "'" | null = null;
    let j = open + 1;
    while (j < stripped.length && depth > 0) {
      const ch = stripped[j]!;
      if (quote) {
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (ch === quote) quote = null;
        j++;
        continue;
      }
      if (ch === '/' && stripped[j + 1] === '*') {
        const end = stripped.indexOf('*/', j + 2);
        if (end < 0) return '';
        j = end + 2;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '{') depth++;
      else if (ch === '}') depth--;
      j++;
    }
    if (depth !== 0) return '';
    const inner = stripped.slice(open + 1, j - 1);
    const cleanedInner = inner.includes('{')
      ? sanitizeCssFallback(inner)
      : sanitizeDeclarationsText(inner);
    if (prelude && cleanedInner) {
      out += `${out ? '\n' : ''}${prelude} { ${cleanedInner} }`;
    }
    i = j;
  }
  return out;
}

export function sanitizeUntrustedCss(css: string): string {
  if (!css.trim()) return '';
  const stripped = stripCssImportRules(css);
  if (!stripped.trim()) return '';

  if (typeof CSSStyleSheet === 'undefined') {
    return sanitizeCssFallback(stripped).replace(/<\/(?=style)/giu, '<\\/');
  }

  const sheet = new CSSStyleSheet();
  try {
    sheet.replaceSync(stripped);
  } catch {
    return '';
  }

  const write = (rules: CSSRuleList): string =>
    [...rules]
      .map((rule) => {
        if (typeof CSSImportRule !== 'undefined' && rule instanceof CSSImportRule) return '';
        if (typeof CSSNamespaceRule !== 'undefined' && rule instanceof CSSNamespaceRule) return '';
        if (rule instanceof CSSStyleRule) {
          const selector = rule.selectorText;
          if (!hasBalancedCssDelimiters(selector) || /[{}]/.test(selector)) return '';
          const declarations = cleanStyleDeclaration(rule.style);
          const nested = 'cssRules' in rule ? write(rule.cssRules) : '';
          if (!declarations && !nested) return '';
          return `${selector} { ${declarations}${nested ? ` ${nested}` : ''} }`;
        }
        if (rule instanceof CSSKeyframesRule) {
          if (!SAFE_KEYFRAME_NAME.test(rule.name)) return '';
          const frames = [...rule.cssRules]
            .map((frame) => {
              const { keyText, style } = frame as CSSKeyframeRule;
              if (!hasBalancedCssDelimiters(keyText) || /[{}]/.test(keyText)) return '';
              const declarations = cleanStyleDeclaration(style);
              return declarations ? `${keyText} { ${declarations} }` : '';
            })
            .filter(Boolean)
            .join(' ');
          return frames ? `@keyframes ${rule.name} { ${frames} }` : '';
        }
        if (typeof CSSFontFaceRule !== 'undefined' && rule instanceof CSSFontFaceRule) {
          const declarations = cleanStyleDeclaration(rule.style);
          return declarations ? `@font-face { ${declarations} }` : '';
        }
        if (
          rule instanceof CSSMediaRule ||
          rule instanceof CSSContainerRule ||
          rule instanceof CSSSupportsRule
        ) {
          let header: string;
          if (rule instanceof CSSMediaRule) {
            header = `@media ${rule.conditionText}`;
          } else if (rule instanceof CSSContainerRule) {
            const name = rule.containerName ? `${rule.containerName} ` : '';
            header = `@container ${name}${rule.conditionText}`;
          } else {
            header = `@supports ${rule.conditionText}`;
          }
          if (!hasBalancedCssDelimiters(header) || /[{}]/.test(header)) return '';
          const inner = write(rule.cssRules);
          return inner ? `${header} { ${inner} }` : '';
        }
        if (typeof CSSLayerBlockRule !== 'undefined' && rule instanceof CSSLayerBlockRule) {
          const name = rule.name ? ` ${rule.name}` : '';
          const header = `@layer${name}`;
          if (!hasBalancedCssDelimiters(header) || /[{}]/.test(header)) return '';
          const inner = write(rule.cssRules);
          return inner ? `${header} { ${inner} }` : '';
        }
        if (typeof CSSLayerStatementRule !== 'undefined' && rule instanceof CSSLayerStatementRule) {
          const text = rule.cssText;
          return hasBalancedCssDelimiters(text) ? text : '';
        }
        if (typeof CSSScopeRule !== 'undefined' && rule instanceof CSSScopeRule) {
          const start = rule.start ? `(${rule.start})` : '';
          const end = rule.end ? ` to (${rule.end})` : '';
          const header = `@scope${start ? ` ${start}` : ''}${end}`;
          if (!hasBalancedCssDelimiters(header) || /[{}]/.test(header)) return '';
          const inner = write(rule.cssRules);
          return inner ? `${header} { ${inner} }` : '';
        }
        if (rule.constructor.name === 'CSSNestedDeclarations') {
          return cleanStyleDeclaration((rule as unknown as { style: CSSStyleDeclaration }).style);
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');

  return write(sheet.cssRules).replace(/<\/(?=style)/giu, '<\\/');
}

export function sanitizeInlineStyle(styleValue: string): string {
  if (!styleValue.trim()) return '';
  if (typeof CSSStyleSheet === 'undefined') {
    return sanitizeDeclarationsText(styleValue);
  }
  const sheet = new CSSStyleSheet();
  try {
    sheet.replaceSync(`x{${styleValue}}`);
  } catch {
    return '';
  }
  const first = sheet.cssRules[0];
  if (!first || !(first instanceof CSSStyleRule)) return '';
  return cleanStyleDeclaration(first.style);
}

export function isSafeResourceUrl(
  rawUrl: string,
  options?: { allowData?: boolean; allowBlob?: boolean; allowFragment?: boolean }
): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (options?.allowFragment && trimmed.startsWith('#')) {
    return /^#[A-Za-z0-9_-]+$/.test(trimmed);
  }
  if (SAFE_LOCAL_API_URL_PATH.test(trimmed)) return true;
  if (options?.allowData && SAFE_DATA_MEDIA_RE.test(trimmed)) return true;
  if (options?.allowBlob && BLOB_URL_RE.test(trimmed)) {
    if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') {
      return trimmed.startsWith(`blob:${location.origin}/`);
    }
    return true;
  }
  return false;
}

export function sanitizeSrcset(
  rawSrcset: string,
  options?: { allowData?: boolean; allowBlob?: boolean }
): string {
  const kept: string[] = [];
  let i = 0;
  while (i < rawSrcset.length) {
    while (i < rawSrcset.length && /[\s,]/.test(rawSrcset[i]!)) i++;
    if (i >= rawSrcset.length) break;
    const urlStart = i;
    while (i < rawSrcset.length && !/\s/.test(rawSrcset[i]!)) i++;
    let urlEnd = i;
    if (urlEnd > urlStart && rawSrcset[urlEnd - 1] === ',') {
      urlEnd--;
    }
    const url = rawSrcset.slice(urlStart, urlEnd);
    const descStart = i;
    while (i < rawSrcset.length && rawSrcset[i] !== ',') i++;
    const descriptor = rawSrcset.slice(descStart, i).trim();
    if (i < rawSrcset.length && rawSrcset[i] === ',') i++;
    if (isSafeResourceUrl(url, options)) {
      kept.push(descriptor ? `${url} ${descriptor}` : url);
    }
  }
  return kept.join(', ');
}

export function withResourceSanitizeHook<T>(
  purify: typeof DOMPurify,
  run: () => T,
  options?: { allowData?: boolean; allowBlob?: boolean }
): T {
  const allowData = options?.allowData ?? true;
  const allowBlob = options?.allowBlob ?? true;
  const hook = (
    node: Element,
    data: { attrName: string; attrValue: string; keepAttr: boolean }
  ) => {
    const attrName = data.attrName.toLowerCase();
    if (attrName === 'style') {
      const cleaned = sanitizeInlineStyle(data.attrValue);
      if (!cleaned) {
        data.keepAttr = false;
      } else {
        data.attrValue = cleaned;
      }
      return;
    }
    if (attrName === 'src' || attrName === 'poster' || attrName === 'background') {
      if (!isSafeResourceUrl(data.attrValue, { allowData, allowBlob })) {
        data.keepAttr = false;
      }
      return;
    }
    if (attrName === 'srcset') {
      const cleaned = sanitizeSrcset(data.attrValue, { allowData, allowBlob });
      if (!cleaned) {
        data.keepAttr = false;
      } else {
        data.attrValue = cleaned;
      }
      return;
    }
    if (attrName === 'href' || attrName === 'xlink:href') {
      const tag = String(
        elementTagNameGetter ? elementTagNameGetter.call(node) : node.tagName
      ).toUpperCase();
      if (tag !== 'A' && tag !== 'AREA') {
        if (!isSafeResourceUrl(data.attrValue, { allowData, allowBlob, allowFragment: true })) {
          data.keepAttr = false;
        }
      }
    }
  };
  purify.addHook('uponSanitizeAttribute', hook);
  try {
    return run();
  } finally {
    purify.removeHook('uponSanitizeAttribute');
  }
}
