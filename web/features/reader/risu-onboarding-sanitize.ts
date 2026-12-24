import DOMPurify from 'dompurify';
import {
  RISU_ONBOARDING_ACTION_ATTR,
  RISU_ONBOARDING_VAR_MODE_ATTR,
  RISU_ONBOARDING_VAR_NAME_ATTR,
  RISU_ONBOARDING_VAR_VALUE_ATTR,
} from '../../../core/risu-onboarding.js';

const ONBOARDING_HTML_MAX_CHARS = 4_000_000;

/**
 * Sanitizes Risu character onboarding HTML (modal body or custom floating button) using
 * DOMPurify while preserving creator `<style>` blocks via placeholder substitution (preventing
 * DOMPurify from stripping SVG data URIs or `<` inside CSS) and allowing only the onboarding
 * binding attributes (`risu-change-var-*`, `risu-onboarding-action`) in this dedicated surface.
 */
export function sanitizeRisuOnboardingHtml(html: string): string {
  if (!html) return '';
  if (html.length > ONBOARDING_HTML_MAX_CHARS) {
    throw new Error('RISU_NATIVE_MESSAGE_LIMIT');
  }
  const template = document.createElement('template');
  template.innerHTML = `<div>${html}</div>`;
  const styles = new Map<string, string>();
  for (const node of template.content.querySelectorAll('style')) {
    const key = crypto.randomUUID();
    const placeholder = document.createElement('span');
    styles.set(key, node.textContent ?? '');
    placeholder.dataset.risuOnboardingStyle = key;
    node.replaceWith(placeholder);
  }
  template.innerHTML = DOMPurify.sanitize(template.innerHTML, {
    ADD_ATTR: [
      RISU_ONBOARDING_VAR_NAME_ATTR,
      RISU_ONBOARDING_VAR_VALUE_ATTR,
      RISU_ONBOARDING_VAR_MODE_ATTR,
      RISU_ONBOARDING_ACTION_ATTR,
      'risu-id',
      'risu-mark',
      'data-risu-onboarding-style',
    ],
    ADD_URI_SAFE_ATTR: [
      RISU_ONBOARDING_VAR_NAME_ATTR,
      RISU_ONBOARDING_VAR_VALUE_ATTR,
      RISU_ONBOARDING_VAR_MODE_ATTR,
      RISU_ONBOARDING_ACTION_ATTR,
      'risu-id',
      'risu-mark',
    ],
    ALLOW_DATA_ATTR: true,
    ALLOW_ARIA_ATTR: true,
    SANITIZE_DOM: false,
    FORBID_TAGS: ['script', 'iframe', 'frame', 'object', 'embed', 'base', 'meta', 'link'],
    FORBID_ATTR: ['srcdoc', 'formaction', 'action', 'autofocus', 'nonce'],
    RETURN_TRUSTED_TYPE: false,
  });
  for (const node of template.content.querySelectorAll('[data-risu-onboarding-style]')) {
    const key = Element.prototype.getAttribute.call(node, 'data-risu-onboarding-style') ?? '';
    const value = styles.get(key);
    if (value === undefined) {
      Element.prototype.remove.call(node);
      continue;
    }
    const style = document.createElement('style');
    style.textContent = value.replace(/<\/(?=style)/giu, '<\\/');
    Element.prototype.replaceWith.call(node, style);
  }
  const wrapper = template.content.firstElementChild;
  return wrapper ? wrapper.innerHTML : template.innerHTML;
}
