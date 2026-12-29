import { UiError } from '../../lib/ui-error.js';

import { toUiMessage } from '../../lib/api-errors.js';
import DOMPurify from 'dompurify';
import { useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { DEFAULT_THEME_TEMPLATE, THEME_SLOTS, type Theme } from '../../../core/themes.js';
import { ThemeContext } from './ThemeContext.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';

type CachedThemeTemplate = {
  fragment: DocumentFragment;
  strippedCount: number;
  hasPortrait: boolean;
  hasRequestPersona: boolean;
};

const TEMPLATE_CACHE_LIMIT = 32;
const STYLESHEET_CACHE_LIMIT = 32;
const BASE_SHADOW_CSS =
  ':host{display:block;min-width:0}slot{display:contents}::slotted(*){min-width:0}';
const FALLBACK_SHADOW_CSS = ':host{display:block;min-width:0}slot{display:contents}';

const templateCache = new Map<string, CachedThemeTemplate>();
const sheetCache = new Map<string, CSSStyleSheet>();

function buildDefaultTemplate(): CachedThemeTemplate {
  const fragment = document.createDocumentFragment();
  for (const name of THEME_SLOTS) {
    const slot = document.createElement('slot');
    slot.name = name;
    fragment.append(slot);
  }
  fragment.append(document.createElement('slot'));
  return {
    fragment,
    strippedCount: 0,
    hasPortrait: false,
    hasRequestPersona: false,
  };
}

function getCachedTemplate(html: string): CachedThemeTemplate {
  const key = html || DEFAULT_THEME_TEMPLATE;
  const cached = templateCache.get(key);
  if (cached) {
    templateCache.delete(key);
    templateCache.set(key, cached);
    return cached;
  }
  const built: CachedThemeTemplate =
    key === DEFAULT_THEME_TEMPLATE
      ? buildDefaultTemplate()
      : (() => {
          const template = document.createElement('template');
          template.innerHTML = key;
          const fragment = DOMPurify.sanitize(template.content, {
            RETURN_DOM_FRAGMENT: true,
            SANITIZE_DOM: false,
            ADD_TAGS: ['slot', 'style'],
            ADD_ATTR: ['name'],
            ALLOW_DATA_ATTR: true,
            FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'link', 'base', 'meta', 'form'],
          });
          const strippedCount = DOMPurify.removed.length;
          const slots = [...fragment.querySelectorAll('slot')];
          for (const name of THEME_SLOTS) {
            if (slots.filter((slot) => slot.name === name).length !== 1)
              throw new UiError(
                `레이아웃에 ${`<slot name="${name}"></slot>`} 요소가 정확히 하나 필요해요.`
              );
          }
          if (
            slots.some(
              (slot) =>
                slot.name &&
                slot.name !== 'portrait' &&
                slot.name !== 'request-persona' &&
                !THEME_SLOTS.includes(slot.name as (typeof THEME_SLOTS)[number])
            )
          )
            throw new UiError('알 수 없는 레이아웃 슬롯이 있어요.');
          if (
            ['portrait', 'request-persona'].some(
              (name) => slots.filter((slot) => slot.name === name).length > 1
            )
          )
            throw new UiError('등장인물 슬롯은 하나만 사용할 수 있어요.');
          if (slots.filter((slot) => !slot.name).length > 1)
            throw new UiError('기본 슬롯은 하나만 사용할 수 있어요.');
          if (!slots.some((slot) => !slot.name)) fragment.append(document.createElement('slot'));
          return {
            fragment,
            strippedCount,
            hasPortrait: slots.some((slot) => slot.name === 'portrait'),
            hasRequestPersona: slots.some((slot) => slot.name === 'request-persona'),
          };
        })();
  templateCache.set(key, built);
  if (templateCache.size > TEMPLATE_CACHE_LIMIT) {
    templateCache.delete(templateCache.keys().next().value!);
  }
  return built;
}

function getSharedStyleSheet(cssText: string): CSSStyleSheet | null {
  if (
    typeof CSSStyleSheet !== 'function' ||
    typeof CSSStyleSheet.prototype.replaceSync !== 'function' ||
    /@import\b/iu.test(cssText)
  ) {
    return null;
  }
  const cached = sheetCache.get(cssText);
  if (cached) {
    sheetCache.delete(cssText);
    sheetCache.set(cssText, cached);
    return cached;
  }
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    sheetCache.set(cssText, sheet);
    if (sheetCache.size > STYLESHEET_CACHE_LIMIT) {
      sheetCache.delete(sheetCache.keys().next().value!);
    }
    return sheet;
  } catch {
    return null;
  }
}

export function parseThemeTemplate(html: string): {
  fragment: DocumentFragment;
  strippedCount: number;
} {
  const cached = getCachedTemplate(html);
  return {
    fragment: cached.fragment.cloneNode(true) as DocumentFragment,
    strippedCount: cached.strippedCount,
  };
}

export function themeTemplate(html: string): DocumentFragment {
  return parseThemeTemplate(html).fragment;
}

export function ThemeFrame({
  children,
  portrait,
  requestPersona,
  toolsHidden = false,
  theme: themeOverride,
}: {
  children: ReactNode;
  portrait?: ReactNode;
  requestPersona?: ReactNode;
  toolsHidden?: boolean;
  theme?: Theme;
}) {
  const bodyLabel = '장면 본문';
  const contextTheme = useContext(ThemeContext)?.active;
  const theme = themeOverride ?? contextTheme;
  const host = useRef<HTMLDivElement>(null);
  const html = theme?.templateHtml ?? '';
  const css = theme?.templateCss ?? '';
  const resolved = useMemo(() => {
    try {
      const parsed = getCachedTemplate(html);
      return {
        parsed,
        hasPortrait: parsed.hasPortrait,
        hasRequestPersona: parsed.hasRequestPersona,
        error: null as string | null,
        warning:
          parsed.strippedCount > 0
            ? `테마 HTML에서 보안상 지원하지 않는 요소와 속성 ${parsed.strippedCount}개를 정리한 뒤 적용했어요.`
            : null,
      };
    } catch (cause) {
      return {
        parsed: null as CachedThemeTemplate | null,
        hasPortrait: false,
        hasRequestPersona: false,
        error: toUiMessage(cause),
        warning: null as string | null,
      };
    }
  }, [html]);
  const { hasPortrait, hasRequestPersona, error, warning } = resolved;

  useLayoutEffect(() => {
    if (!host.current) return;
    const root = host.current.shadowRoot ?? host.current.attachShadow({ mode: 'open' });
    const cssText = resolved.parsed
      ? css
        ? `${BASE_SHADOW_CSS}\n${css}`
        : BASE_SHADOW_CSS
      : FALLBACK_SHADOW_CSS;
    const fragment = resolved.parsed
      ? (resolved.parsed.fragment.cloneNode(true) as DocumentFragment)
      : themeTemplate('');
    const sharedSheet = 'adoptedStyleSheets' in root ? getSharedStyleSheet(cssText) : null;
    if (sharedSheet) {
      root.adoptedStyleSheets = [sharedSheet];
      root.replaceChildren(fragment);
    } else {
      if ('adoptedStyleSheets' in root) root.adoptedStyleSheets = [];
      const style = document.createElement('style');
      style.textContent = cssText;
      root.replaceChildren(style, fragment);
    }
    const body = host.current.querySelector<HTMLElement>('[slot="body"]');
    if (body && root.querySelector('slot[name="body"][data-uimori-body-scroll]')) {
      const previous = ['tabindex', 'role', 'aria-label'].map(
        (name) => [name, body.getAttribute(name)] as const
      );
      body.setAttribute('data-uimori-body-scroll', '');
      body.setAttribute('tabindex', '0');
      body.setAttribute('role', 'region');
      body.setAttribute('aria-label', bodyLabel);
      return () => {
        body.removeAttribute('data-uimori-body-scroll');
        for (const [name, value] of previous) {
          if (value === null) body.removeAttribute(name);
          else body.setAttribute(name, value);
        }
      };
    }
  }, [resolved, css]);

  return (
    <>
      {error && (
        <NoticeBanner tone="error">{`테마 레이아웃 대신 기본 화면을 표시해요. ${error}`}</NoticeBanner>
      )}
      {!error && warning && <NoticeBanner>{warning}</NoticeBanner>}
      <div
        ref={host}
        className="theme-frame"
        data-uimori-part="scene-frame"
        data-has-portrait={hasPortrait && !!portrait ? 'true' : 'false'}
        data-has-request-persona={hasRequestPersona && !!requestPersona ? 'true' : 'false'}
        data-tools-hidden={toolsHidden ? 'true' : undefined}
      >
        {hasPortrait && portrait && (
          <div slot="portrait" data-uimori-part="scene-portraits">
            {portrait}
          </div>
        )}
        {hasRequestPersona && requestPersona && (
          <div slot="request-persona" data-uimori-part="request-persona">
            {requestPersona}
          </div>
        )}
        {children}
      </div>
    </>
  );
}
