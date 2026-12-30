import { UiError } from '../../lib/ui-error.js';

import { toUiMessage } from '../../lib/api-errors.js';
import DOMPurify from 'dompurify';
import { useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { DEFAULT_THEME_TEMPLATE, THEME_SLOTS, type Theme } from '../../../core/themes.js';
import { ThemeContext } from './ThemeContext.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';

const BASE_SHADOW_CSS =
  ':host{display:block;min-width:0}slot{display:contents}::slotted(*){min-width:0}';
const FALLBACK_SHADOW_CSS = ':host{display:block;min-width:0}slot{display:contents}';

function createDefaultTemplateFragment(): DocumentFragment {
  const fragment = document.createDocumentFragment();
  for (const name of THEME_SLOTS) {
    const slot = document.createElement('slot');
    slot.name = name;
    fragment.append(slot);
  }
  fragment.append(document.createElement('slot'));
  return fragment;
}

export function parseThemeTemplate(html: string): {
  fragment: DocumentFragment;
  strippedCount: number;
} {
  if (!html || html === DEFAULT_THEME_TEMPLATE) {
    return { fragment: createDefaultTemplateFragment(), strippedCount: 0 };
  }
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
      const parsed = parseThemeTemplate(html);
      return {
        fragment: parsed.fragment,
        hasPortrait: !!parsed.fragment.querySelector('slot[name="portrait"]'),
        hasRequestPersona: !!parsed.fragment.querySelector('slot[name="request-persona"]'),
        error: null as string | null,
        warning:
          parsed.strippedCount > 0
            ? `테마 HTML에서 보안상 지원하지 않는 요소와 속성 ${parsed.strippedCount}개를 정리한 뒤 적용했어요.`
            : null,
      };
    } catch (cause) {
      return {
        fragment: null as DocumentFragment | null,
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
    const style = document.createElement('style');
    style.textContent = resolved.fragment
      ? css
        ? `${BASE_SHADOW_CSS}\n${css}`
        : BASE_SHADOW_CSS
      : FALLBACK_SHADOW_CSS;
    const fragment = resolved.fragment
      ? (resolved.fragment.cloneNode(true) as DocumentFragment)
      : createDefaultTemplateFragment();
    root.replaceChildren(style, fragment);
    const body = host.current.querySelector<HTMLElement>('[slot="body"]');
    if (body && root.querySelector('slot[name="body"][data-uimori-body-scroll]')) {
      const scene = host.current.closest<HTMLElement>('[data-uimori-part="scene"]');
      const previous = ['tabindex', 'role', 'aria-label'].map(
        (name) => [name, body.getAttribute(name)] as const
      );
      body.setAttribute('data-uimori-body-scroll', '');
      body.setAttribute('tabindex', '0');
      body.setAttribute('role', 'region');
      body.setAttribute('aria-label', bodyLabel);
      scene?.setAttribute('data-has-body-scroll', 'true');
      return () => {
        body.removeAttribute('data-uimori-body-scroll');
        scene?.removeAttribute('data-has-body-scroll');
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
