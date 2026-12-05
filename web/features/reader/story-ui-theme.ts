import { useContext } from 'react';
import { resolveStoryUiPresentation, type StoryUiStyleSetting } from '#story-ui/scan';
import { ThemeContext } from '../settings/ThemeContext.js';

export function useStoryUiPresentation(style: StoryUiStyleSetting | undefined, messages: unknown) {
  const themeState = useContext(ThemeContext);
  return resolveStoryUiPresentation(
    style,
    messages,
    themeState?.disabled ? undefined : themeState?.catalog,
    themeState?.scope.botId
  );
}

const scoped = (rules: string, attribute: string, id: string) =>
  `@scope ([${attribute}=${JSON.stringify(id)}]) {
    :scope[${attribute}][data-story-ui-style] { ${rules} }
  }`;

export function scopedStoryBoardCss(css: string, id: string): string {
  if (!css.trim() || typeof CSSStyleSheet === 'undefined') return '';
  const sheet = new CSSStyleSheet();
  try {
    sheet.replaceSync(css);
  } catch {
    return '';
  }
  const rules = [...sheet.cssRules].map((rule) => rule.cssText).join('\n');
  return `@scope ([data-story-board-custom=${JSON.stringify(id)}]) to (.story-ui-block) {
    :scope[data-story-board-custom] { ${rules} }
  }`;
}

export function scopedStoryUiCss(css: string, id: string): string {
  if (!css.trim() || typeof CSSStyleSheet === 'undefined') return '';
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  const rules = [...sheet.cssRules].map((rule) => rule.cssText).join('\n');
  return scoped(rules, 'data-story-ui-custom', id);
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
  if (!css.trim() || typeof CSSStyleSheet === 'undefined') return '';
  const sheet = new CSSStyleSheet();
  try {
    sheet.replaceSync(css);
  } catch {
    return '';
  }
  const prefix = `story-ui-${id.replace(/[^A-Za-z0-9_-]/g, '')}-`;
  const keyframes = new Set<string>();
  const collect = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSKeyframesRule) keyframes.add(rule.name);
      else if ('cssRules' in rule) collect(rule.cssRules as CSSRuleList);
    }
  };
  collect(sheet.cssRules);
  const clean = (style: CSSStyleDeclaration): string => {
    for (const name of [...style]) {
      const value = style.getPropertyValue(name);
      if (isUnsafeStoryUiCssValue(value, { customProperty: name.startsWith('--') })) {
        style.removeProperty(name);
      } else if (name === 'position' && value.trim().toLowerCase() === 'fixed') {
        style.removeProperty(name);
      } else if (ANIMATION.test(name)) {
        style.setProperty(
          name,
          value.replace(/[A-Za-z_][\w-]*/g, (word) => (keyframes.has(word) ? prefix + word : word)),
          style.getPropertyPriority(name)
        );
      }
    }
    const text = style.cssText;
    return isUnsafeStoryUiCssValue(text) ? '' : text.replace(/\s*!\s*important/gi, '');
  };
  const write = (rules: CSSRuleList): string =>
    [...rules]
      .map((rule) => {
        if (rule instanceof CSSKeyframesRule) {
          const frames = [...rule.cssRules]
            .map((frame) => {
              const { keyText, style } = frame as CSSKeyframeRule;
              return `${keyText} { ${clean(style)} }`;
            })
            .join(' ');
          return `@keyframes ${prefix}${rule.name} { ${frames} }`;
        }
        if (rule instanceof CSSStyleRule)
          return `${rule.selectorText} { ${clean(rule.style)} ${write(rule.cssRules)} }`;
        if (
          rule instanceof CSSMediaRule ||
          rule instanceof CSSSupportsRule ||
          rule instanceof CSSContainerRule
        )
          return `${rule.cssText.slice(0, rule.cssText.indexOf('{'))}{ ${write(rule.cssRules)} }`;
        if (rule.constructor.name === 'CSSNestedDeclarations')
          return clean((rule as unknown as { style: CSSStyleDeclaration }).style);
        return '';
      })
      .join('\n');
  return scoped(write(sheet.cssRules), 'data-story-ui-authored', id);
}
