import { UiError } from '../../lib/ui-error.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { sanitizeUntrustedCss, withResourceSanitizeHook } from '../../lib/css-sanitizer.js';
import DOMPurify from 'dompurify';
import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  DEFAULT_THEME_TEMPLATE,
  isBuiltinThemeId,
  THEME_SLOTS,
  type Theme,
} from '../../../core/themes.js';
import { ThemeContext } from './ThemeContext.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';

export function parseThemeTemplate(html: string): {
  fragment: DocumentFragment;
  strippedCount: number;
} {
  const template = document.createElement('template');
  template.innerHTML = html || DEFAULT_THEME_TEMPLATE;
  const fragment = withResourceSanitizeHook(DOMPurify, () =>
    DOMPurify.sanitize(template.content, {
      RETURN_DOM_FRAGMENT: true,
      SANITIZE_DOM: false,
      ADD_TAGS: ['slot', 'style'],
      ADD_ATTR: ['name'],
      ALLOW_DATA_ATTR: true,
      FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'link', 'base', 'meta', 'form'],
      FORBID_ATTR: ['srcdoc', 'formaction', 'action', 'autofocus', 'nonce', 'ping'],
    })
  );
  const strippedCount = DOMPurify.removed.length;
  for (const styleEl of fragment.querySelectorAll('style')) {
    const sanitized = sanitizeUntrustedCss(styleEl.textContent ?? '');
    if (!sanitized) {
      styleEl.remove();
    } else {
      styleEl.textContent = sanitized;
    }
  }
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
  return { fragment, strippedCount };
}

export function themeTemplate(html: string): DocumentFragment {
  return parseThemeTemplate(html).fragment;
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
  const rawCss = theme?.templateCss ?? '';
  const css = theme && isBuiltinThemeId(theme.id) ? rawCss : sanitizeUntrustedCss(rawCss);
  useLayoutEffect(() => {
    if (!host.current) return;
    const root = host.current.shadowRoot ?? host.current.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent =
      ':host{display:block;min-width:0}slot{display:contents}::slotted(*){min-width:0}\n' + css;
    try {
      const { fragment, strippedCount } = parseThemeTemplate(html);
      setHasPortrait(!!fragment.querySelector('slot[name="portrait"]'));
      setHasRequestPersona(!!fragment.querySelector('slot[name="request-persona"]'));
      root.replaceChildren(style, fragment);
      setError(null);
      setWarning(
        strippedCount > 0
          ? `테마 HTML에서 보안상 지원하지 않는 요소와 속성 ${strippedCount}개를 정리한 뒤 적용했어요.`
          : null
      );
    } catch (cause) {
      style.textContent = ':host{display:block;min-width:0}slot{display:contents}';
      setHasPortrait(false);
      setHasRequestPersona(false);
      root.replaceChildren(style, themeTemplate(''));
      setWarning(null);
      setError(toUiMessage(cause));
    }
    const body = host.current.querySelector<HTMLElement>('[slot="body"]');
    if (body && root.querySelector('slot[name="body"][data-uimori-body-scroll]')) {
      const previous = ['tabindex', 'role', 'aria-label'].map(
        (name) => [name, body.getAttribute(name)] as const
      );
      body.setAttribute('data-uimori-body-scroll', '');
      body.setAttribute('tabindex', '0');
      body.setAttribute('role', 'region');
      body.setAttribute('aria-label', '장면 본문');
      return () => {
        body.removeAttribute('data-uimori-body-scroll');
        for (const [name, value] of previous) {
          if (value === null) body.removeAttribute(name);
          else body.setAttribute(name, value);
        }
      };
    }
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
