import { isSafeThemeColor } from '#contracts';
import {
  resolveStoryUiPresentation,
  type StoryUiStyleSetting,
  type WorkStoryUiStyleInput,
} from '#story-ui/scan';
import { useContext } from 'react';
import {
  WORK_LOOK_NAME_PATTERN,
  WORK_SURFACE_RADIUS_MAX,
  WORK_SURFACE_RADIUS_MIN,
  type WorkSurfacePalette,
  type WorkSurfaceTokens,
} from '../../../core/native-work.js';
import { ThemeContext } from '../settings/ThemeContext.js';

export function useStoryUiPresentation(
  style: StoryUiStyleSetting | undefined,
  messages: unknown,
  workStoryUiOverride?: WorkStoryUiStyleInput
) {
  const themeState = useContext(ThemeContext);
  const workStoryUi = themeState?.disabled
    ? undefined
    : (workStoryUiOverride ?? themeState?.scope.workPresentation?.storyUi);
  return resolveStoryUiPresentation(
    style,
    messages,
    themeState?.disabled ? undefined : themeState?.catalog,
    themeState?.scope.botId,
    workStoryUi
  );
}

function workPaletteDeclarations(
  palette: WorkSurfacePalette | undefined,
  mode: 'surface' | 'board',
  isLook: boolean
): { decls: string[]; frameHair?: string } {
  if (!palette) return { decls: [] };
  const safe = (value: unknown): string | undefined =>
    isSafeThemeColor(value) ? value.trim() : undefined;
  const decls: string[] = [];
  const paper = safe(palette.paper);
  const surface = safe(palette.surface);
  const ink = safe(palette.ink);
  const muted = safe(palette.muted);
  const border = safe(palette.border);
  const accent = safe(palette.accent);
  const accentInk = safe(palette.accentInk);
  if (paper) {
    decls.push(`--story-paper: ${paper};`);
    if (mode === 'board') decls.push(`--board-paper: ${paper};`);
  }
  if (surface) decls.push(`--story-surface: ${surface};`);
  if (ink) {
    decls.push(`--story-ink: ${ink};`);
    if (mode === 'board') decls.push(`--board-ink: ${ink};`);
  }
  if (muted) {
    decls.push(`--story-muted: ${muted};`);
    if (mode === 'board') decls.push(`--board-muted: ${muted};`);
  }
  let frameHair: string | undefined;
  if (border) {
    const hair = `color-mix(in srgb, ${border} 82%, transparent)`;
    decls.push(`--story-border: ${border};`, `--story-hair: ${hair};`);
    frameHair = hair;
    if (mode === 'board') decls.push(`--board-line: ${hair};`);
  } else if (ink) {
    const hair = `color-mix(in srgb, ${ink} 13%, transparent)`;
    if (isLook || mode === 'board') decls.push(`--story-hair: ${hair};`);
    if (mode === 'board') decls.push(`--board-line: ${hair};`);
  }
  if (accent) {
    const soft = `color-mix(in srgb, ${accent} 12%, transparent)`;
    decls.push(
      `--story-accent: ${accent};`,
      `--story-accent-text: ${accent};`,
      `--story-soft: ${soft};`,
      `--story-tone: ${accent};`,
      `--story-series-0: ${accent};`
    );
    if (mode === 'board') decls.push(`--board-selected: ${soft};`);
  }
  if (accentInk) decls.push(`--story-accent-ink: ${accentInk};`);
  return { decls, frameHair };
}

function workTokenRules(
  tokens: WorkSurfaceTokens | undefined,
  mode: 'surface' | 'board',
  lookName?: string
): string[] {
  if (!tokens) return [];
  const rules: string[] = [];
  const selectorFor = (prefix: string) =>
    lookName ? `${prefix} .look-${lookName}, ${prefix}.look-${lookName}` : prefix;
  if (
    typeof tokens.radius === 'number' &&
    Number.isSafeInteger(tokens.radius) &&
    tokens.radius >= WORK_SURFACE_RADIUS_MIN &&
    tokens.radius <= WORK_SURFACE_RADIUS_MAX
  ) {
    rules.push(`${selectorFor(':scope')} { --story-radius: ${tokens.radius}px; }`);
  }
  const emitMode = (palette: WorkSurfacePalette | undefined, modePrefix: string) => {
    const { decls, frameHair } = workPaletteDeclarations(palette, mode, Boolean(lookName));
    if (decls.length > 0) {
      rules.push(`${selectorFor(modePrefix)} { ${decls.join(' ')} }`);
    }
    if (frameHair && mode === 'surface' && !lookName) {
      rules.push(`${modePrefix} .story-ui-frame { --story-hair: ${frameHair}; }`);
    }
  };
  emitMode(tokens.light, ':root:not([data-theme="dark"]) :scope');
  emitMode(tokens.dark, ':root[data-theme="dark"] :scope');
  return rules;
}

export function compileWorkStoryUiCss(
  workStoryUi: WorkStoryUiStyleInput | undefined,
  id: string,
  mode: 'surface' | 'board'
): string {
  if (!workStoryUi) return '';
  const rules: string[] = [...workTokenRules(workStoryUi.tokens, mode)];
  if (mode === 'surface' && workStoryUi.looks) {
    for (const [lookName, lookTokens] of Object.entries(workStoryUi.looks)) {
      if (!WORK_LOOK_NAME_PATTERN.test(lookName)) continue;
      rules.push(...workTokenRules(lookTokens, mode, lookName));
    }
  }
  if (rules.length === 0) return '';
  const attribute = mode === 'board' ? 'data-story-board-work' : 'data-story-ui-work';
  const scopeHeader =
    mode === 'board'
      ? `@scope ([${attribute}=${JSON.stringify(id)}]) to (.story-ui-block)`
      : `@scope ([${attribute}=${JSON.stringify(id)}])`;
  return `${scopeHeader} {\n  ${rules.join('\n  ')}\n}`;
}

const SAFE_KEYFRAME_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function hasBalancedCssDelimiters(text: string): boolean {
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

function safeConditionalHeader(
  rule: CSSMediaRule | CSSSupportsRule | CSSContainerRule,
  sanitize: boolean
): string | null {
  let header: string;
  if (rule instanceof CSSMediaRule) {
    header = `@media ${rule.conditionText}`;
  } else if (rule instanceof CSSSupportsRule) {
    header = `@supports ${rule.conditionText}`;
  } else {
    const name = rule.containerName ? `${rule.containerName} ` : '';
    header = `@container ${name}${rule.conditionText}`;
  }
  if (!hasBalancedCssDelimiters(header) || (sanitize && /[{}]/.test(header))) return null;
  return header;
}

function isSafePositionValue(value: string): boolean {
  const decoded = decodeCssEscapes(value.replace(/\/\*[\s\S]*?\*\//g, ''));
  return !/\bfixed\b/i.test(decoded);
}

function safeScopePrefix(prefix: string, id: string): string {
  return `${prefix}-${id.replace(/[^A-Za-z0-9_-]/g, '')}-`;
}

function compileScopedStoryCss(
  css: string,
  options: {
    attribute: string;
    id: string;
    keyframePrefix: string;
    extraScopeSelector?: string;
    limitSelector?: string;
    sanitize?: boolean;
  }
): string {
  if (!css.trim() || typeof CSSStyleSheet === 'undefined') return '';
  const sheet = new CSSStyleSheet();
  try {
    sheet.replaceSync(css);
  } catch {
    return '';
  }
  const sanitize = options.sanitize === true;
  const prefix = safeScopePrefix(options.keyframePrefix, options.id);
  const keyframes = new Set<string>();
  const collect = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSKeyframesRule && SAFE_KEYFRAME_NAME.test(rule.name)) {
        keyframes.add(rule.name);
      } else if ('cssRules' in rule) {
        collect(rule.cssRules as CSSRuleList);
      }
    }
  };
  collect(sheet.cssRules);

  const cleanStyle = (style: CSSStyleDeclaration): string => {
    if (sanitize || keyframes.size > 0) {
      for (const name of [...style]) {
        const value = style.getPropertyValue(name);
        if (sanitize && isUnsafeStoryUiCssValue(value, { customProperty: name.startsWith('--') })) {
          style.removeProperty(name);
        } else if (sanitize && name === 'position' && !isSafePositionValue(value)) {
          style.removeProperty(name);
        } else if (keyframes.size > 0 && ANIMATION.test(name)) {
          const rewritten = value.replace(/[A-Za-z_][\w-]*/g, (word) =>
            keyframes.has(word) ? prefix + word : word
          );
          if (rewritten !== value) {
            style.setProperty(name, rewritten, style.getPropertyPriority(name));
          }
        }
      }
    }
    const text = style.cssText;
    if (!sanitize) return text;
    if (!hasBalancedCssDelimiters(text)) return '';
    return isUnsafeStoryUiCssValue(text) ? '' : text.replace(/\s*!\s*important/gi, '');
  };

  const hoistedKeyframes: string[] = [];
  const wrapConditions = (conditions: readonly string[], body: string): string =>
    conditions.reduceRight((inner, header) => `${header}{ ${inner} }`, body);

  const write = (rules: CSSRuleList, conditions: readonly string[] = []): string =>
    [...rules]
      .map((rule) => {
        if (rule instanceof CSSKeyframesRule) {
          if (!SAFE_KEYFRAME_NAME.test(rule.name)) return '';
          const frames = [...rule.cssRules]
            .map((frame) => {
              const { keyText, style } = frame as CSSKeyframeRule;
              if (!hasBalancedCssDelimiters(keyText) || /[{}]/.test(keyText)) return '';
              return `${keyText} { ${cleanStyle(style)} }`;
            })
            .filter(Boolean)
            .join(' ');
          if (!frames) return '';
          hoistedKeyframes.push(
            wrapConditions(conditions, `@keyframes ${prefix}${rule.name} { ${frames} }`)
          );
          return '';
        }
        if (rule instanceof CSSStyleRule) {
          const selector = rule.selectorText;
          if (!hasBalancedCssDelimiters(selector) || (sanitize && /[{}]/.test(selector))) return '';
          const declarations = cleanStyle(rule.style);
          const nested = write(rule.cssRules, conditions);
          if (!declarations && !nested) return '';
          return `${selector} { ${declarations}${nested ? ` ${nested}` : ''} }`;
        }
        if (
          rule instanceof CSSMediaRule ||
          rule instanceof CSSSupportsRule ||
          rule instanceof CSSContainerRule
        ) {
          const header = safeConditionalHeader(rule, sanitize);
          if (!header) return '';
          const inner = write(rule.cssRules, [...conditions, header]);
          return inner ? `${header}{ ${inner} }` : '';
        }
        if (rule.constructor.name === 'CSSNestedDeclarations') {
          return cleanStyle((rule as unknown as { style: CSSStyleDeclaration }).style);
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');

  const body = write(sheet.cssRules);
  if (!body && hoistedKeyframes.length === 0) return '';
  const scopeHeader = options.limitSelector
    ? `@scope ([${options.attribute}=${JSON.stringify(options.id)}]) to (${options.limitSelector})`
    : `@scope ([${options.attribute}=${JSON.stringify(options.id)}])`;
  const scopedBlock = body
    ? `${scopeHeader} {\n  :scope[${options.attribute}]${options.extraScopeSelector ?? ''} { ${body} }\n}`
    : '';
  return [...hoistedKeyframes, scopedBlock].filter(Boolean).join('\n');
}

export function scopedStoryBoardCss(css: string, id: string): string {
  return compileScopedStoryCss(css, {
    attribute: 'data-story-board-custom',
    id,
    keyframePrefix: 'story-board',
    limitSelector: '.story-ui-block',
  });
}

export function scopedStoryUiCss(css: string, id: string): string {
  return compileScopedStoryCss(css, {
    attribute: 'data-story-ui-custom',
    id,
    keyframePrefix: 'story-ui',
    extraScopeSelector: '[data-story-ui-style]',
  });
}

const STORED_IMAGE_PATH =
  /^\/api\/(?:assets|package-image-blobs|illustration-images)\/[A-Za-z0-9_-]+$/;
const URL_CALL_RE = /(?:^|[^A-Za-z0-9_-])url\s*\(([^)]*)\)/gi;
const ANY_URL_OPEN_RE = /(?:^|[^A-Za-z0-9_-])url\s*\(/gi;
const FETCHING_RE =
  /(?:^|[^A-Za-z0-9_-])(?:(?:-[a-z]+-)?image-set|src|image|element|cross-fade)\s*\(/i;
const EXTERNAL_REF_RE = /(?:https?:|data:|blob:|file:|javascript:|\/\/)/i;
const ANIMATION = /^(?:-webkit-)?animation(?:-name)?$/;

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

function isSafeStoredUrlArg(rawArg: string): boolean {
  const trimmed = rawArg.trim();
  let inner = trimmed;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    inner = trimmed.slice(1, -1).trim();
  }
  return STORED_IMAGE_PATH.test(inner);
}

export function isUnsafeStoryUiCssValue(
  value: string,
  options?: { customProperty?: boolean }
): boolean {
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

export function modelStoryUiCss(css: string, id: string): string {
  return compileScopedStoryCss(css, {
    attribute: 'data-story-ui-authored',
    id,
    keyframePrefix: 'story-ui',
    extraScopeSelector: '[data-story-ui-style]',
    sanitize: true,
  });
}
