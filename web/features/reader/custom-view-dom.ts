import { sanitizeShadowFragment } from './shadow-sanitizer.js';

// The browser opens live dialogs and the drag controller annotates dock edges.
// Other attributes must match, and form defaults are applied as a single unit.
function sameContainer(live: HTMLElement, next: HTMLElement): boolean {
  if (
    live.localName !== next.localName ||
    live instanceof HTMLTextAreaElement ||
    live instanceof HTMLSelectElement
  )
    return false;
  const modalOpen =
    live instanceof HTMLDialogElement &&
    live.open &&
    live.hasAttribute('data-ui-modal') &&
    !next.hasAttribute('open');
  const dragEdge =
    live.hasAttribute('data-edge') &&
    live.hasAttribute('data-ui-draggable') &&
    !next.hasAttribute('data-edge');
  if (live.attributes.length !== next.attributes.length + Number(modalOpen) + Number(dragEdge))
    return false;
  for (const attr of next.attributes) {
    if (live.getAttributeNS(attr.namespaceURI, attr.localName) !== attr.value) return false;
  }
  return true;
}

// Keep exactly matching siblings in place when a badge, caption or nested list
// changes. Only descend through unchanged HTML containers, never copy attributes
// onto live elements or reconstruct HTML from strings.
function refreshChildren(live: HTMLElement, incoming: HTMLElement | DocumentFragment) {
  if (live.childNodes.length !== incoming.childNodes.length) {
    if (incoming instanceof DocumentFragment) live.replaceChildren(incoming);
    else live.replaceChildren(...incoming.childNodes);
    return;
  }
  const children = Array.from(incoming.childNodes);
  for (const [index, next] of children.entries()) {
    const current = live.childNodes[index]!;
    if (current.isEqualNode(next)) continue;
    if (current.nodeType === Node.TEXT_NODE && next.nodeType === Node.TEXT_NODE) {
      current.nodeValue = next.nodeValue;
      continue;
    }
    if (
      current instanceof HTMLElement &&
      next instanceof HTMLElement &&
      sameContainer(current, next)
    ) {
      refreshChildren(current, next);
    } else {
      live.replaceChild(next, current);
    }
  }
}

export function setCustomViewHtml(
  root: HTMLElement,
  html: string,
  disableBotAssets: boolean,
  activeTabs: ReadonlyMap<string, string>
) {
  if (!html) {
    if (root.hasChildNodes()) root.replaceChildren();
    return;
  }
  const fragment = sanitizeShadowFragment(html, disableBotAssets);
  applyTabs(fragment, activeTabs);
  refreshChildren(root, fragment);
}

export function applyTabs(root: ParentNode, activeTabs: ReadonlyMap<string, string>) {
  if (!activeTabs.size) return;
  for (const panel of root.querySelectorAll('[data-ui-tab-panel]')) {
    const group = panel.getAttribute('data-ui-tab-group') || 'default';
    const active = activeTabs.get(group);
    if (active !== undefined)
      panel.toggleAttribute('hidden', panel.getAttribute('data-ui-tab-panel') !== active);
  }
  for (const trigger of root.querySelectorAll('[data-ui-tab]')) {
    const rawSpec = trigger.getAttribute('data-ui-tab') || '';
    const explicitGroup = trigger.getAttribute('data-ui-tab-group')?.trim();
    const colon = rawSpec.indexOf(':');
    const triggerGroup = explicitGroup || (colon > 0 ? rawSpec.slice(0, colon).trim() : 'default');
    const triggerTab =
      !explicitGroup && colon > 0 ? rawSpec.slice(colon + 1).trim() : rawSpec.trim();
    const active = activeTabs.get(triggerGroup);
    if (active === undefined) continue;
    const selected = triggerTab === active;
    if (trigger.getAttribute('aria-selected') !== String(selected)) {
      trigger.setAttribute('aria-selected', String(selected));
    }
    trigger.toggleAttribute('data-active', selected);
  }
}

export function applyModals(root: HTMLElement, openModals: ReadonlySet<string>) {
  const modals = root.querySelectorAll<HTMLElement>('[data-ui-modal]');
  let anyOpen = false;
  for (const modal of modals) {
    const id = modal.getAttribute('data-ui-modal') || '';
    if (!id) continue;
    const shouldOpen = openModals.has(id);
    if (shouldOpen) anyOpen = true;
    if (modal instanceof HTMLDialogElement) {
      if (shouldOpen && !modal.open) {
        try {
          modal.showModal();
        } catch {
          modal.setAttribute('open', '');
        }
      } else if (!shouldOpen && modal.open) {
        try {
          modal.close();
        } catch {
          modal.removeAttribute('open');
        }
      }
    } else {
      modal.toggleAttribute('open', shouldOpen);
      modal.toggleAttribute('hidden', !shouldOpen);
    }
  }
  root.toggleAttribute('data-modal-open', anyOpen);
}
