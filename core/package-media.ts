export const PACKAGE_MEDIA_KINDS = ['font', 'audio'] as const;
export type PackageMediaKind = (typeof PACKAGE_MEDIA_KINDS)[number];

export const PACKAGE_FONT_MIMES = ['font/woff2', 'font/woff', 'font/ttf', 'font/otf'] as const;
export type PackageFontMime = (typeof PACKAGE_FONT_MIMES)[number];

export const PACKAGE_AUDIO_MIMES = [
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'audio/mp4',
  'audio/aac',
  'audio/flac',
] as const;
export type PackageAudioMime = (typeof PACKAGE_AUDIO_MIMES)[number];

export type PackageMediaMime = PackageFontMime | PackageAudioMime;

export const MAX_PACKAGE_FONT_BYTES = 32 * 1024 * 1024;
export const MAX_PACKAGE_AUDIO_BYTES = 48 * 1024 * 1024;
export const MAX_WORK_FONTS = 24;
export const MAX_WORK_AUDIO_TRACKS = 200;
export const MAX_WORK_AUDIO_THEMES = 100;
export const MAX_WORK_AUDIO_GUIDE_CHARS = 12_000;
export const MAX_WORK_AUDIO_THEME_TRACKS = 64;
export const MAX_WORK_AUDIO_CROSSFADE_MS = 10_000;
export const DEFAULT_WORK_AUDIO_CROSSFADE_MS = 1200;
export const MAX_WORK_CUSTOM_CSS_CHARS = 120_000;

export function normalizeAudioAlias(value: string): string {
  return value.trim().normalize('NFKC').toLowerCase();
}

export function uniqueMediaSlug(existing: ReadonlySet<string>, candidate: string): string {
  if (!existing.has(candidate)) return candidate;
  let suffix = 2;
  while (existing.has(`${candidate}-${suffix}`)) suffix++;
  return `${candidate}-${suffix}`;
}

export type PackageMediaBlobSummary = {
  id: string;
  revision: 1;
  hash: string;
  kind: PackageMediaKind;
  mime: PackageMediaMime;
  byteLength: number;
};

const SAFE_PACKAGE_ASSET_URL_RE =
  /^\/api\/(?:package-image-blobs|package-media-blobs)\/[a-f0-9]{64}(?:\?[A-Za-z0-9=&_-]+)?$/u;
const SAFE_SVG_FRAGMENT_URL_RE = /^#[A-Za-z_][A-Za-z0-9_.-]*$/u;

export type SanitizeWorkCssOptions = {
  disableAssets?: boolean;
};

export function isSafeWorkCssUrl(rawUrl: string, options?: SanitizeWorkCssOptions): boolean {
  const trimmed = rawUrl
    .trim()
    .replace(/^['"]|['"]$/gu, '')
    .trim();
  if (!trimmed) return false;
  if (SAFE_SVG_FRAGMENT_URL_RE.test(trimmed)) return true;
  if (options?.disableAssets) return false;
  return SAFE_PACKAGE_ASSET_URL_RE.test(trimmed);
}

function decodeCssEscapes(input: string): string {
  return input
    .replace(/\\([0-9a-fA-F]{1,6})\s?/gu, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return '\ufffd';
      }
      const ch = String.fromCodePoint(cp);
      if (ch === '"' || ch === "'" || ch === '\\' || ch === '(' || ch === ')') {
        return `\\${ch}`;
      }
      return ch;
    })
    .replace(/\\([A-Za-z0-9@_-])/gu, '$1');
}

function unescapeCssStringContent(raw: string): string {
  return raw
    .replace(/\\([0-9a-fA-F]{1,6})\s?/gu, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return '\ufffd';
      }
      return String.fromCodePoint(cp);
    })
    .replace(/\\(.)/gu, '$1');
}

function sanitizeBalancedCssFunction(
  css: string,
  fnPattern: RegExp,
  transformInner: (inner: string) => string
): string {
  let out = '';
  let cursor = 0;
  const re = new RegExp(fnPattern.source, 'giu');
  while (cursor < css.length) {
    re.lastIndex = cursor;
    const match = re.exec(css);
    if (!match) {
      out += css.slice(cursor);
      break;
    }
    const fnStart = match.index;
    const openParenAfter = fnStart + match[0].length;
    out += css.slice(cursor, fnStart);
    let depth = 1;
    let i = openParenAfter;
    let quote: '"' | "'" | null = null;
    while (i < css.length && depth > 0) {
      const ch = css[i]!;
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
        if (depth === 0) break;
      }
      i++;
    }
    if (depth !== 0) {
      out += 'none';
      cursor = css.length;
      break;
    }
    const inner = css.slice(openParenAfter, i);
    out += transformInner(inner);
    cursor = i + 1;
  }
  return out;
}

export function sanitizeInlineCssDeclarations(
  rawDecls: string | undefined,
  options?: SanitizeWorkCssOptions
): string {
  if (!rawDecls?.trim()) return '';
  return stripDangerousCssConstructs(rawDecls, options);
}

const MAX_CSS_SANITIZE_PASSES = 10;
const DANGEROUS_CSS_RESIDUAL_RE = /@(?:import|charset|namespace)\b|(?:javascript|vbscript)\s*:/iu;

function extractCssUrlCandidate(inner: string): string {
  const trimmed = inner.trim();
  const unquoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
      ? trimmed.slice(1, -1)
      : trimmed;
  return unescapeCssStringContent(unquoted).trim();
}

function hasOnlySafeCssUrls(css: string, options?: SanitizeWorkCssOptions): boolean {
  const re = /url\s*\(/giu;
  let cursor = 0;
  while (cursor < css.length) {
    re.lastIndex = cursor;
    const match = re.exec(css);
    if (!match) break;
    const openParenAfter = match.index + match[0].length;
    let depth = 1;
    let i = openParenAfter;
    let quote: '"' | "'" | null = null;
    while (i < css.length && depth > 0) {
      const ch = css[i]!;
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
        if (depth === 0) break;
      }
      i++;
    }
    if (depth !== 0) return false;
    const candidate = extractCssUrlCandidate(css.slice(openParenAfter, i));
    if (!isSafeWorkCssUrl(candidate, options)) return false;
    cursor = i + 1;
  }
  return true;
}

function stripDangerousCssConstructs(rawCss: string, options?: SanitizeWorkCssOptions): string {
  let css = rawCss
    .slice(0, MAX_WORK_CUSTOM_CSS_CHARS)
    .replace(/\r\n?/gu, '\n')
    .replaceAll('\0', '');
  let converged = false;
  for (let pass = 0; pass < MAX_CSS_SANITIZE_PASSES; pass++) {
    const prev = css;
    // 1) Remove comments FIRST so comment-split tokens (`@im/**/port`) cannot smuggle rules.
    css = css.replace(/\/\*[\s\S]*?\*\//gu, '');
    // 2) Decode CSS hex/letter escapes (`\75 rl`, `@\69 mport`, `\69 mage-set`) so keyword scanners cannot be bypassed.
    css = decodeCssEscapes(css);
    // 3) Escape `<` only where HTML5 tag-open state could trigger (`</`, `<!`, `<?`, `<\`, `<tag`),
    // preserving modern CSS range queries such as `@container (width < 480px)` and `(width <= 640px)`.
    css = css.replace(/<(?=[/!?\\A-Za-z])/gu, '\\3c ');
    // 4) Remove @import, @charset, @namespace rules.
    css = sanitizeBalancedCssFunction(css, /@import\s*\(/u, () => '');
    css = css.replace(/@(?:import|charset|namespace)\b[^{};]*(?:;|\{[\s\S]*?\}|$)/giu, '');
    // 5) Block legacy IE/script expressions and javascript:/vbscript: schemes.
    css = sanitizeBalancedCssFunction(css, /expression\s*\(/u, () => 'none');
    css = css.replace(/(?:javascript|vbscript)\s*:/giu, '');
    if (css === prev) {
      converged = true;
      break;
    }
  }
  if (!converged || DANGEROUS_CSS_RESIDUAL_RE.test(css)) {
    return '';
  }
  // 6) Sanitize all url(...) values with balanced parenthesis + quote awareness.
  css = sanitizeBalancedCssFunction(css, /url\s*\(/u, (inner) => {
    const candidate = extractCssUrlCandidate(inner);
    if (!isSafeWorkCssUrl(candidate, options)) return 'none';
    const escaped = candidate.replace(/["\\\r\n<>]/gu, '');
    return `url("${escaped}")`;
  });
  // 7) Sanitize image-set(...) / -webkit-image-set(...) bare string URLs (`image-set("https://..." 1x)`).
  css = sanitizeBalancedCssFunction(css, /(?:-webkit-)?image-set\s*\(/u, (inner) => {
    let invalid = false;
    const sanitizedInner = inner.replace(
      /(url\s*\(\s*"[^"]*"\s*\))|("((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/giu,
      (_full, alreadyUrl?: string, _qStr?: string, dq?: string, sq?: string) => {
        if (alreadyUrl) return alreadyUrl;
        const candidate = unescapeCssStringContent(dq ?? sq ?? '').trim();
        if (!isSafeWorkCssUrl(candidate, options)) {
          invalid = true;
          return 'none';
        }
        const escaped = candidate.replace(/["\\\r\n<>]/gu, '');
        return `url("${escaped}")`;
      }
    );
    return invalid ? 'none' : `image-set(${sanitizedInner})`;
  });
  if (DANGEROUS_CSS_RESIDUAL_RE.test(css)) {
    return '';
  }
  return css.trim();
}

function splitTopLevelCssBlocks(css: string): { prelude: string; body: string | null }[] {
  const blocks: { prelude: string; body: string | null }[] = [];
  let start = 0;
  let depth = 0;
  let braceOpen = -1;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < css.length; i++) {
    const ch = css[i]!;
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) braceOpen = i;
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && braceOpen >= 0) {
          blocks.push({
            prelude: css.slice(start, braceOpen).trim(),
            body: css.slice(braceOpen + 1, i),
          });
          braceOpen = -1;
          start = i + 1;
        }
      }
    } else if (ch === ';' && depth === 0) {
      const statement = css.slice(start, i).trim();
      if (statement) blocks.push({ prelude: statement, body: null });
      start = i + 1;
    }
  }
  return blocks;
}

function splitSelectors(prelude: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < prelude.length; i++) {
    const ch = prelude[i]!;
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const sel = prelude.slice(start, i).trim();
      if (sel) parts.push(sel);
      start = i + 1;
    }
  }
  const tail = prelude.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function scopeSingleSelector(rawSelector: string, scopeSelector: string): string {
  const trimmed = rawSelector.trim();
  if (!trimmed) return '';
  // Replace leading standalone :root / :host / html / body only when NOT followed by sibling combinators (+ or ~) or part of a class/attribute (.card-body).
  const replaced = trimmed
    .replace(/^(?::root|:host|html|body)(?=$|[\s>.[#:])/iu, scopeSelector)
    .trim();
  if (!replaced) return '';
  if (replaced === scopeSelector) return scopeSelector;
  if (replaced.startsWith(scopeSelector)) {
    const rest = replaced.slice(scopeSelector.length);
    if (/^(?:[\s>]|[.#[]:?(?!has\b)|:[A-Za-z-]+)/iu.test(rest) && !/^\s*[+~]/u.test(rest)) {
      return replaced;
    }
  }
  return `${scopeSelector} ${replaced}`;
}

function scopeCssRulesInner(css: string, scopeSelector: string): string {
  const out: string[] = [];
  for (const block of splitTopLevelCssBlocks(css)) {
    if (block.body === null) {
      // Allow `@layer a, b;` ordering statements; drop other stray top-level statements.
      if (/^@layer\b/iu.test(block.prelude)) {
        out.push(`${block.prelude};`);
      }
      continue;
    }
    if (block.prelude.startsWith('@')) {
      // Drop authored @font-face in Light DOM readerCss so it cannot hijack global app UI fonts (use work.fonts instead).
      if (/^@font-face\b/iu.test(block.prelude)) {
        continue;
      }
      if (/^@(?:-webkit-)?keyframes\b/iu.test(block.prelude)) {
        out.push(`${block.prelude} {${block.body}}`);
      } else if (/^@(?:media|supports|container|layer)\b/iu.test(block.prelude)) {
        const inner = scopeCssRulesInner(block.body, scopeSelector);
        if (inner) out.push(`${block.prelude} {\n${inner}\n}`);
      }
      continue;
    }
    const selectors = splitSelectors(block.prelude)
      .map((sel) => scopeSingleSelector(sel, scopeSelector))
      .filter(Boolean);
    if (selectors.length > 0) {
      out.push(`${selectors.join(', ')} {${block.body}}`);
    }
  }
  return out.join('\n');
}

function scopeCssRules(css: string, scopeSelector: string): string {
  const inner = scopeCssRulesInner(css, scopeSelector);
  if (!inner) return '';
  return `@scope (${scopeSelector}) {\n${inner}\n}`;
}

function filterAllowedCssBlocks(css: string, options?: SanitizeWorkCssOptions): string {
  const out: string[] = [];
  for (const block of splitTopLevelCssBlocks(css)) {
    if (block.body === null) {
      // Allow `@layer a, b;` ordering statements; drop other stray top-level statements.
      if (/^@layer\b/iu.test(block.prelude)) {
        out.push(`${block.prelude};`);
      }
      continue;
    }
    if (block.prelude.startsWith('@')) {
      if (/^@(?:-webkit-)?keyframes\b/iu.test(block.prelude)) {
        out.push(`${block.prelude} {${block.body}}`);
      } else if (
        /^@(?:media|supports|container|layer|scope|starting-style)\b/iu.test(block.prelude)
      ) {
        const inner = filterAllowedCssBlocks(block.body, options);
        if (inner) out.push(`${block.prelude} {\n${inner}\n}`);
      } else if (
        (/^@font-face$/iu.test(block.prelude) ||
          /^@property\s+--[^\s{}();:,]+$/iu.test(block.prelude)) &&
        hasOnlySafeCssUrls(block.body, options)
      ) {
        out.push(`${block.prelude} {${block.body}}`);
      }
      continue;
    }
    if (block.prelude) {
      out.push(`${block.prelude} {${block.body}}`);
    }
  }
  return out.join('\n');
}

/**
 * Sanitizes work-authored CSS (`readerCss` or Shadow DOM `viewCss` / `view.css`).
 * When `scopeSelector` is provided (Light DOM reader stage), every selector is strictly scoped
 * inside `scopeSelector` (both via selector prefixing and `@scope`) so work styles cannot bleed
 * into Uimori's chrome, dialogs, or settings.
 */
export function sanitizeWorkCss(
  rawCss: string | undefined,
  scopeSelector?: string,
  options?: SanitizeWorkCssOptions
): string {
  if (!rawCss?.trim()) return '';
  const cleaned = stripDangerousCssConstructs(rawCss, options);
  if (!cleaned) return '';
  return scopeSelector
    ? scopeCssRules(cleaned, scopeSelector)
    : filterAllowedCssBlocks(cleaned, options);
}

export function buildWorkFontFaceCss(
  fonts: readonly {
    family: string;
    blobHash: string;
    mime: PackageFontMime;
    weight?: string;
    style?: 'normal' | 'italic';
    display?: 'swap' | 'block' | 'fallback' | 'optional';
  }[]
): string {
  if (!fonts.length) return '';
  const formatByMime: Record<PackageFontMime, string> = {
    'font/woff2': 'woff2',
    'font/woff': 'woff',
    'font/ttf': 'truetype',
    'font/otf': 'opentype',
  };
  const rules: string[] = [];
  for (const font of fonts) {
    if (!/^[a-f0-9]{64}$/u.test(font.blobHash)) continue;
    const safeFamily = font.family.replace(/["\\\r\n]/gu, '').trim();
    if (!safeFamily) continue;
    const format = formatByMime[font.mime] ?? 'woff2';
    const weight = font.weight?.replace(/[^0-9 a-zA-Z-]/gu, '').trim() || '100 900';
    const style = font.style === 'italic' ? 'italic' : 'normal';
    const display = font.display ?? 'swap';
    rules.push(
      `@font-face {\n` +
        `  font-family: "${safeFamily}";\n` +
        `  src: url("/api/package-media-blobs/${font.blobHash}") format("${format}");\n` +
        `  font-weight: ${weight};\n` +
        `  font-style: ${style};\n` +
        `  font-display: ${display};\n` +
        `}`
    );
  }
  return rules.join('\n');
}
