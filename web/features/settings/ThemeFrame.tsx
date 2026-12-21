import { UiError } from '../../lib/ui-error.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { DEFAULT_THEME_TEMPLATE, THEME_SLOTS, type Theme } from '../../../core/themes.js';
import { ThemeContext } from './ThemeContext.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';

type DOMPurifyModule = typeof import('dompurify')['default'];
let cachedDOMPurify: DOMPurifyModule | null = null;
let pendingDOMPurify: Promise<DOMPurifyModule> | null = null;

function loadDOMPurify(): Promise<DOMPurifyModule> {
  if (cachedDOMPurify) return Promise.resolve(cachedDOMPurify);
  if (!pendingDOMPurify) {
    pendingDOMPurify = import('dompurify')
      .then((module) => {
        cachedDOMPurify = module.default;
        return cachedDOMPurify;
      })
      .catch((error) => {
        pendingDOMPurify = null;
        throw error;
      });
  }
  return pendingDOMPurify;
}

function defaultThemeTemplateFragment(): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = DEFAULT_THEME_TEMPLATE;
  return template.content;
}

function validateThemeFragment(fragment: DocumentFragment): DocumentFragment {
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
  return fragment;
}

function parseCustomThemeTemplateSync(
  html: string,
  DOMPurify: DOMPurifyModule
): {
  fragment: DocumentFragment;
  strippedCount: number;
} {
  const template = document.createElement('template');
  template.innerHTML = html;
  const fragment = DOMPurify.sanitize(template.content, {
    RETURN_DOM_FRAGMENT: true,
    SANITIZE_DOM: false,
    ADD_TAGS: ['slot', 'style'],
    ADD_ATTR: ['name'],
    ALLOW_DATA_ATTR: true,
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'link', 'base', 'meta', 'form'],
  });
  const strippedCount = DOMPurify.removed.length;
  return { fragment: validateThemeFragment(fragment), strippedCount };
}

export async function parseThemeTemplate(html: string): Promise<{
  fragment: DocumentFragment;
  strippedCount: number;
}> {
  if (!html || html === DEFAULT_THEME_TEMPLATE) {
    return { fragment: validateThemeFragment(defaultThemeTemplateFragment()), strippedCount: 0 };
  }
  const DOMPurify = await loadDOMPurify();
  return parseCustomThemeTemplateSync(html, DOMPurify);
}

export async function themeTemplate(html: string): Promise<DocumentFragment> {
  return (await parseThemeTemplate(html)).fragment;
}
export function ThemeFrame({
  children,
  portrait,
  requestPersona,
  theme: themeOverride,
}: {
  children: ReactNode;
  portrait?: ReactNode;
  requestPersona?: ReactNode;
  theme?: Theme;
}) {
  const bodyLabel = '장면 본문';
  const contextTheme = useContext(ThemeContext)?.active;
  const theme = themeOverride ?? contextTheme;
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [hasPortrait, setHasPortrait] = useState(false);
  const [hasRequestPersona, setHasRequestPersona] = useState(false);
  const html = theme?.templateHtml ?? '';
  const css = theme?.templateCss ?? '';
  useLayoutEffect(() => {
    const hostEl = host.current;
    if (!hostEl) return;
    const root = hostEl.shadowRoot ?? hostEl.attachShadow({ mode: 'open' });
    let cancelled = false;
    let cleanupBodyScroll: (() => void) | undefined;

    const applyBodyScroll = () => {
      cleanupBodyScroll?.();
      cleanupBodyScroll = undefined;
      const body = hostEl.querySelector<HTMLElement>('[slot="body"]');
      if (body && root.querySelector('slot[name="body"][data-uimori-body-scroll]')) {
        const previous = ['tabindex', 'role', 'aria-label'].map(
          (name) => [name, body.getAttribute(name)] as const
        );
        body.setAttribute('data-uimori-body-scroll', '');
        body.setAttribute('tabindex', '0');
        body.setAttribute('role', 'region');
        body.setAttribute('aria-label', '장면 본문');
        cleanupBodyScroll = () => {
          body.removeAttribute('data-uimori-body-scroll');
          for (const [name, value] of previous) {
            if (value === null) body.removeAttribute(name);
            else body.setAttribute(name, value);
          }
        };
      }
    };

    const applyParsed = (fragment: DocumentFragment, strippedCount: number) => {
      const style = document.createElement('style');
      style.textContent =
        ':host{display:block;min-width:0}slot{display:contents}::slotted(*){min-width:0}\n' + css;
      setHasPortrait(!!fragment.querySelector('slot[name="portrait"]'));
      setHasRequestPersona(!!fragment.querySelector('slot[name="request-persona"]'));
      root.replaceChildren(style, fragment);
      setError(null);
      setWarning(
        strippedCount > 0
          ? `테마 HTML에서 보안상 지원하지 않는 요소와 속성 ${strippedCount}개를 정리한 뒤 적용했어요.`
          : null
      );
      applyBodyScroll();
    };

    const applyFallbackError = (cause: unknown) => {
      const style = document.createElement('style');
      style.textContent = ':host{display:block;min-width:0}slot{display:contents}';
      setHasPortrait(false);
      setHasRequestPersona(false);
      root.replaceChildren(style, defaultThemeTemplateFragment());
      setWarning(null);
      setError(toUiMessage(cause));
      applyBodyScroll();
    };

    if (!html || html === DEFAULT_THEME_TEMPLATE) {
      applyParsed(defaultThemeTemplateFragment(), 0);
    } else if (cachedDOMPurify) {
      try {
        const { fragment, strippedCount } = parseCustomThemeTemplateSync(html, cachedDOMPurify);
        applyParsed(fragment, strippedCount);
      } catch (cause) {
        applyFallbackError(cause);
      }
    } else {
      if (!root.childNodes.length) {
        const style = document.createElement('style');
        style.textContent =
          ':host{display:block;min-width:0}slot{display:contents}::slotted(*){min-width:0}\n' + css;
        root.replaceChildren(style, defaultThemeTemplateFragment());
      }
      void loadDOMPurify().then(
        (DOMPurify) => {
          if (cancelled || !host.current) return;
          try {
            const { fragment, strippedCount } = parseCustomThemeTemplateSync(html, DOMPurify);
            applyParsed(fragment, strippedCount);
          } catch (cause) {
            applyFallbackError(cause);
          }
        },
        (cause) => {
          if (cancelled || !host.current) return;
          applyFallbackError(cause);
        }
      );
    }

    return () => {
      cancelled = true;
      cleanupBodyScroll?.();
    };
  }, [html, css]);
  useLayoutEffect(() => {
    host.current?.querySelector('[data-uimori-body-scroll]')?.setAttribute('aria-label', bodyLabel);
  }, []);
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
