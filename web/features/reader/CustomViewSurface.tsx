import type { StoryUiHostPanel } from '#story-ui/scan';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ALLOWED_CUSTOM_VIEW_TAGS,
  isSafeCustomViewUrl,
  renderCustomViewHtml,
  type NativeCustomViewDefinition,
  type ParsedCustomViewOccurrence,
} from '../../../core/custom-views.js';
import { sanitizeInlineCssDeclarations, sanitizeWorkCss } from '../../../core/package-media.js';
import {
  parseDeclarativeElementActions,
  validateWorkStateMutationOps,
  type WorkClientUiAction,
  type WorkStateMutationOp,
} from '../../../core/work-state-actions.js';
import { Dialog } from '../../ui/Dialog.js';
import { dispatchWorkAudioCommand } from './work-audio-events.js';

const BASE_SHADOW_RESET_CSS = `
:host {
  display: block;
  container-type: inline-size;
  box-sizing: border-box;
  margin: 0.75rem 0;
  color: var(--_cv-ink);
  font-family: inherit;
  line-height: 1.55;
  --_cv-paper: var(--paper, var(--panel, #faf8f4));
  --_cv-surface: var(--surface, #efeae0);
  --_cv-ink: var(--ink, var(--text, #1e222d));
  --_cv-muted: var(--muted, #585960);
  --_cv-border: var(--border, var(--line, #d5cec2));
  --_cv-accent: var(--accent, #273046);
  --_cv-accent-ink: var(--accent-ink, #fbf3e4);
}
:host([data-inline="true"]) {
  display: inline-block;
  container-type: normal;
  margin: 0 0.15rem;
  vertical-align: middle;
}
:host([data-placement="pin"]) {
  margin: 0.65rem 0;
  border-inline-start: 3px solid var(--_cv-accent);
  padding-inline-start: 0.65rem;
}
*, *::before, *::after {
  box-sizing: border-box;
}
button, input, select, textarea {
  font: inherit;
  color: inherit;
}
button {
  cursor: pointer;
}
button:disabled {
  cursor: not-allowed;
  opacity: 0.58;
}
img, svg {
  max-width: 100%;
}
[hidden], [data-ui-tab-panel][hidden], [data-ui-modal]:not([open]):not(dialog) {
  display: none !important;
}
dialog[data-ui-modal] {
  border: 1px solid var(--_cv-border);
  border-radius: 12px;
  background: var(--_cv-paper);
  color: var(--_cv-ink);
  padding: 1rem 1.2rem;
  max-width: min(36rem, 92vw);
  overscroll-behavior: contain;
  box-shadow: 0 18px 42px rgba(0, 0, 0, 0.22);
}
dialog[data-ui-modal]::backdrop {
  background: rgba(10, 12, 18, 0.48);
  overscroll-behavior: contain;
}
`;

const ACTION_ATTR_SELECTOR = [
  '[data-ui-action]',
  '[data-ui-set-state]',
  '[data-ui-toggle-state]',
  '[data-ui-inc-state]',
  '[data-ui-set-control]',
  '[data-ui-toggle-control]',
  '[data-ui-roll-dice]',
  '[data-ui-sfx]',
  '[data-ui-bgm]',
  '[data-ui-open-modal]',
  '[data-ui-close-modal]',
  '[data-ui-tab]',
  '[data-ui-open-panel]',
  '[data-ui-prefill]',
].join(',');

const FORBIDDEN_FORM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_DOM_ATTRS = new Set([
  'srcdoc',
  'formaction',
  'action',
  'ping',
  'attributionsrc',
  'srcset',
  'imagesrcset',
  'background',
  'dynsrc',
  'lowsrc',
  'is',
  'xlink:actuate',
  'autofocus',
]);
const SVG_NS = 'http://www.w3.org/2000/svg';

const sheetCache = new Map<string, CSSStyleSheet>();
const SUPPORTS_ADOPTED_SHEETS =
  typeof CSSStyleSheet !== 'undefined' &&
  typeof Document !== 'undefined' &&
  'adoptedStyleSheets' in Document.prototype &&
  'replaceSync' in CSSStyleSheet.prototype;

function getConstructableSheet(cssText: string): CSSStyleSheet | null {
  if (!SUPPORTS_ADOPTED_SHEETS) return null;
  let sheet = sheetCache.get(cssText);
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    if (sheetCache.size > 256) {
      const oldest = sheetCache.keys().next().value;
      if (oldest !== undefined) sheetCache.delete(oldest);
    }
    sheetCache.set(cssText, sheet);
  }
  return sheet;
}

/**
 * Parses HTML via inert `<template>` and walks the live DOM tree with an explicit
 * tag + attribute allowlist before mounting via `replaceChildren(tpl.content)`.
 * Prevents parser-differential mXSS without re-serializing strings (Modern Web Guidance).
 */
function mountSanitizedShadowFragment(
  root: HTMLElement,
  html: string,
  disableBotAssets: boolean
): void {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;

  const sanitizeNode = (parent: Node) => {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) {
        child.parentNode?.removeChild(child);
        continue;
      }
      const el = child as Element;
      const lowerTag = el.localName.toLowerCase();
      if (!ALLOWED_CUSTOM_VIEW_TAGS.has(lowerTag)) {
        el.remove();
        continue;
      }
      // Forbid `<style>` inside SVG namespace (eliminates SVG foreign-content mXSS)
      if (lowerTag === 'style') {
        if (el.namespaceURI === SVG_NS || el.closest('svg')) {
          el.remove();
          continue;
        }
        const safeCss = sanitizeWorkCss(el.textContent ?? '', undefined, {
          disableAssets: disableBotAssets,
        });
        if (!safeCss) {
          el.remove();
        } else {
          el.textContent = safeCss;
        }
        continue;
      }

      for (const attr of Array.from(el.attributes)) {
        const lowerName = attr.name.toLowerCase();
        const localLower = attr.localName.toLowerCase();
        if (
          lowerName.startsWith('on') ||
          localLower.startsWith('on') ||
          FORBIDDEN_DOM_ATTRS.has(lowerName) ||
          FORBIDDEN_DOM_ATTRS.has(localLower)
        ) {
          el.removeAttributeNode(attr);
          continue;
        }
        if (
          lowerName === 'src' ||
          lowerName === 'href' ||
          lowerName === 'xlink:href' ||
          localLower === 'href' ||
          lowerName === 'poster'
        ) {
          const checkKey = lowerName === 'src' || lowerName === 'poster' ? lowerName : 'href';
          if (!isSafeCustomViewUrl(checkKey, attr.value, { disableAssets: disableBotAssets })) {
            el.removeAttributeNode(attr);
          }
          continue;
        }
        if (lowerName === 'style') {
          const cleanStyle = sanitizeInlineCssDeclarations(attr.value, {
            disableAssets: disableBotAssets,
          });
          if (!cleanStyle) el.removeAttributeNode(attr);
          else attr.value = cleanStyle;
        }
      }

      sanitizeNode(el);
    }
  };

  sanitizeNode(tpl.content);
  root.replaceChildren(tpl.content);
}

function readElementAttributes(
  el: Element,
  valueReplacement?: string
): Record<string, string | undefined> {
  const attrs: Record<string, string | undefined> = {};
  for (const attr of Array.from(el.attributes)) {
    let val = attr.value;
    if (
      valueReplacement !== undefined &&
      (attr.name === 'data-ui-set-state' || attr.name === 'data-ui-set-control') &&
      val.includes('$value')
    ) {
      val = val.replaceAll('$value', valueReplacement);
    }
    attrs[attr.name] = val;
  }
  return attrs;
}

function flattenClientActions(actions: readonly WorkClientUiAction[]): WorkClientUiAction[] {
  const out: WorkClientUiAction[] = [];
  for (const action of actions) {
    if (action.type === 'batch') {
      out.push(...flattenClientActions(action.actions));
    } else {
      out.push(action);
    }
  }
  return out;
}

function isServerMutationAction(action: WorkClientUiAction): action is WorkStateMutationOp {
  switch (action.type) {
    case 'setControl':
    case 'toggleControl':
    case 'setState':
    case 'patchState':
    case 'incrementState':
    case 'toggleState':
    case 'rollDice':
    case 'setBgm':
    case 'setOutfit':
      return true;
    default:
      return false;
  }
}

function applyShadowUiState(
  root: HTMLElement,
  activeTabs: ReadonlyMap<string, string>,
  openModals: ReadonlySet<string>
): void {
  for (const [group, activeTabId] of activeTabs.entries()) {
    const panels = root.querySelectorAll<HTMLElement>('[data-ui-tab-panel]');
    for (const panel of Array.from(panels)) {
      const panelGroup = panel.getAttribute('data-ui-tab-group') || 'default';
      if (panelGroup !== group) continue;
      const panelId = panel.getAttribute('data-ui-tab-panel') || '';
      if (panelId === activeTabId) {
        panel.removeAttribute('hidden');
      } else {
        panel.setAttribute('hidden', '');
      }
    }
    const triggers = root.querySelectorAll<HTMLElement>('[data-ui-tab]');
    for (const trigger of Array.from(triggers)) {
      const rawSpec = trigger.getAttribute('data-ui-tab') || '';
      const explicitGroup = trigger.getAttribute('data-ui-tab-group')?.trim();
      const colon = rawSpec.indexOf(':');
      const triggerGroup =
        explicitGroup || (colon > 0 ? rawSpec.slice(0, colon).trim() : 'default');
      const triggerTab =
        !explicitGroup && colon > 0 ? rawSpec.slice(colon + 1).trim() : rawSpec.trim();
      if (triggerGroup !== group) continue;
      const selected = triggerTab === activeTabId;
      trigger.setAttribute('aria-selected', selected ? 'true' : 'false');
      trigger.toggleAttribute('data-active', selected);
    }
  }

  const modals = root.querySelectorAll<HTMLElement>('[data-ui-modal]');
  for (const modal of Array.from(modals)) {
    const id = modal.getAttribute('data-ui-modal') || '';
    if (!id) continue;
    const shouldOpen = openModals.has(id);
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
    } else if (shouldOpen) {
      modal.setAttribute('open', '');
      modal.removeAttribute('hidden');
    } else {
      modal.removeAttribute('open');
      modal.setAttribute('hidden', '');
    }
  }
}

const ShadowHostBody = memo(function ShadowHostBody({
  view,
  html,
  workViewCss,
  disableBotAssets = false,
  interactive,
  chatId,
  onExecuteMutations,
  onOpenDirectingPanel,
  readComposerDraft,
  onApplyComposerPrefill,
  onRequestPrefillConfirm,
  onActionNotice,
}: {
  view: NativeCustomViewDefinition;
  html: string;
  workViewCss?: string;
  disableBotAssets?: boolean;
  interactive: boolean;
  chatId?: string;
  onExecuteMutations?: (ops: WorkStateMutationOp[]) => Promise<void>;
  onOpenDirectingPanel?: (panel: StoryUiHostPanel, pinSlot?: string) => void;
  readComposerDraft?: () => string;
  onApplyComposerPrefill?: (mode: 'insert' | 'replace', text: string) => void;
  onRequestPrefillConfirm?: (text: string) => void;
  onActionNotice?: (notice: string | null) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const contentRootRef = useRef<HTMLDivElement | null>(null);
  const fallbackStyleRef = useRef<HTMLStyleElement | null>(null);
  const activeTabsRef = useRef<Map<string, string>>(new Map());
  const openModalsRef = useRef<Set<string>>(new Set());
  const lastPointerDownTargetRef = useRef<EventTarget | null>(null);
  const busyRef = useRef(false);

  const sanitizedWorkViewCss = useMemo(
    () => sanitizeWorkCss(workViewCss, undefined, { disableAssets: disableBotAssets }),
    [workViewCss, disableBotAssets]
  );
  const sanitizedOwnCss = useMemo(
    () => sanitizeWorkCss(view.css, undefined, { disableAssets: disableBotAssets }),
    [view.css, disableBotAssets]
  );

  const executeActions = useCallback(
    async (rawActions: readonly WorkClientUiAction[]) => {
      const flat = flattenClientActions(rawActions);
      if (flat.length === 0) return;
      onActionNotice?.(null);

      const mutations: WorkStateMutationOp[] = [];
      let uiUpdated = false;

      for (const action of flat) {
        if (isServerMutationAction(action)) {
          mutations.push(action);
          continue;
        }
        switch (action.type) {
          case 'switchTab': {
            activeTabsRef.current.set(action.group || 'default', action.tabId);
            uiUpdated = true;
            break;
          }
          case 'openModal': {
            openModalsRef.current.add(action.modalId);
            uiUpdated = true;
            break;
          }
          case 'closeModal': {
            if (action.modalId) openModalsRef.current.delete(action.modalId);
            else openModalsRef.current.clear();
            uiUpdated = true;
            break;
          }
          case 'playSfx': {
            if (!disableBotAssets) {
              dispatchWorkAudioCommand({ type: 'playSfx', chatId, track: action.track });
            }
            break;
          }
          case 'playBgm': {
            if (!disableBotAssets) {
              dispatchWorkAudioCommand({ type: 'playBgm', chatId, track: action.track });
            }
            if (action.persist !== false) {
              mutations.push({ type: 'setBgm', bgm: action.track });
            }
            break;
          }
          case 'openPanel': {
            const panelMap: Record<'directing' | 'controls' | 'narrative', StoryUiHostPanel> = {
              directing: 'notes',
              controls: 'work',
              narrative: 'notes',
            };
            onOpenDirectingPanel?.(panelMap[action.panel]);
            break;
          }
          case 'prefillComposer': {
            const requestedMode = action.mode ?? 'replace';
            const existingDraft = readComposerDraft?.() ?? '';
            if (requestedMode === 'replace' && existingDraft.trim().length > 0) {
              if (onRequestPrefillConfirm) {
                onRequestPrefillConfirm(action.text);
              } else {
                onApplyComposerPrefill?.('insert', action.text);
                onActionNotice?.('기존 초안 뒤에 내용을 덧붙였어요.');
              }
            } else {
              onApplyComposerPrefill?.(requestedMode, action.text);
              onActionNotice?.('입력창에 초안을 채웠어요. 확인한 뒤 보내세요.');
            }
            break;
          }
          case 'batch':
            break;
        }
      }

      if (uiUpdated && contentRootRef.current) {
        applyShadowUiState(contentRootRef.current, activeTabsRef.current, openModalsRef.current);
      }

      if (mutations.length > 0) {
        if (!interactive || !onExecuteMutations) {
          onActionNotice?.('응답 생성 중에는 상태를 바꿀 수 없어요.');
          return;
        }
        if (busyRef.current) return;
        busyRef.current = true;
        try {
          const validated = validateWorkStateMutationOps(mutations);
          await onExecuteMutations(validated);
        } catch (err) {
          onActionNotice?.(err instanceof Error ? err.message : '상태를 변경하지 못했어요.');
        } finally {
          busyRef.current = false;
        }
      }
    },
    [
      chatId,
      disableBotAssets,
      interactive,
      onActionNotice,
      onApplyComposerPrefill,
      onExecuteMutations,
      onOpenDirectingPanel,
      onRequestPrefillConfirm,
      readComposerDraft,
    ]
  );

  const executeRef = useRef(executeActions);
  executeRef.current = executeActions;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    let root = shadow.querySelector<HTMLDivElement>('[data-cv-root]');
    if (!root) {
      if (!SUPPORTS_ADOPTED_SHEETS) {
        const styleEl = document.createElement('style');
        shadow.appendChild(styleEl);
        fallbackStyleRef.current = styleEl;
      }
      root = document.createElement('div');
      root.setAttribute('data-cv-root', view.tag);
      shadow.appendChild(root);
    }
    contentRootRef.current = root;

    const handlePointerDown = (event: PointerEvent) => {
      lastPointerDownTargetRef.current = event.target;
    };

    const handleDialogClose = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLDialogElement) {
        const modalId = target.getAttribute('data-ui-modal');
        if (modalId) openModalsRef.current.delete(modalId);
      }
    };

    const handleClick = (event: MouseEvent) => {
      const path = event.composedPath();
      for (const target of path) {
        if (target === root || target === shadow || target === host) break;
        if (!(target instanceof Element)) continue;
        if (target.localName.toLowerCase() === 'a') {
          const href = target.getAttribute('href') ?? target.getAttribute('xlink:href') ?? '';
          if (!href.startsWith('#')) {
            event.preventDefault();
          }
        }
        if (
          target instanceof HTMLDialogElement &&
          event.target === target &&
          lastPointerDownTargetRef.current === target
        ) {
          const rect = target.getBoundingClientRect();
          const inside =
            event.clientX >= rect.left &&
            event.clientX <= rect.right &&
            event.clientY >= rect.top &&
            event.clientY <= rect.bottom;
          if (!inside) {
            const modalId = target.getAttribute('data-ui-modal');
            void executeRef.current([{ type: 'closeModal', ...(modalId ? { modalId } : {}) }]);
            return;
          }
        }
        if (!target.matches(ACTION_ATTR_SELECTOR)) continue;
        if (
          (target instanceof HTMLButtonElement || target instanceof HTMLInputElement) &&
          target.disabled
        ) {
          return;
        }
        if (
          (target instanceof HTMLInputElement ||
            target instanceof HTMLSelectElement ||
            target instanceof HTMLTextAreaElement) &&
          target.type !== 'button' &&
          target.type !== 'submit' &&
          target.type !== 'checkbox' &&
          target.type !== 'radio'
        ) {
          continue;
        }
        const checkRadioVal =
          target instanceof HTMLInputElement && target.type === 'checkbox'
            ? String(target.checked)
            : target instanceof HTMLInputElement && target.type === 'radio'
              ? target.value
              : undefined;
        const parsed = parseDeclarativeElementActions(readElementAttributes(target, checkRadioVal));
        if (parsed.length > 0) {
          if (
            !(
              target instanceof HTMLInputElement &&
              (target.type === 'checkbox' || target.type === 'radio')
            )
          ) {
            event.preventDefault();
          }
          void executeRef.current(parsed);
          return;
        }
      }
    };

    const handleChange = (event: Event) => {
      const target = event.target;
      if (
        !(
          target instanceof HTMLSelectElement ||
          target instanceof HTMLTextAreaElement ||
          (target instanceof HTMLInputElement &&
            target.type !== 'button' &&
            target.type !== 'submit' &&
            target.type !== 'checkbox' &&
            target.type !== 'radio')
        )
      ) {
        return;
      }
      if (!target.matches(ACTION_ATTR_SELECTOR)) return;
      const parsed = parseDeclarativeElementActions(readElementAttributes(target, target.value));
      if (parsed.length > 0) {
        void executeRef.current(parsed);
      }
    };

    const handleSubmit = (event: SubmitEvent) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      if (form.getAttribute('method')?.toLowerCase() === 'dialog') return;
      event.preventDefault();
      const formData = new FormData(form);
      const patch: Record<string, string | number | boolean> = {};
      for (const [key, rawVal] of formData.entries()) {
        if (
          typeof rawVal !== 'string' ||
          !/^[A-Za-z0-9_.-]{1,100}$/u.test(key) ||
          FORBIDDEN_FORM_KEYS.has(key)
        ) {
          continue;
        }
        const trimmed = rawVal.trim();
        if (trimmed === 'true') patch[key] = true;
        else if (trimmed === 'false') patch[key] = false;
        else if (trimmed !== '' && Number.isFinite(Number(trimmed))) patch[key] = Number(trimmed);
        else patch[key] = rawVal;
      }
      const actions: WorkClientUiAction[] = [];
      if (Object.keys(patch).length > 0 && form.hasAttribute('data-ui-form')) {
        actions.push({ type: 'patchState', patch });
      }
      const declared = parseDeclarativeElementActions(readElementAttributes(form));
      actions.push(...declared);
      if (actions.length > 0) {
        void executeRef.current(actions);
      }
    };

    root.addEventListener('pointerdown', handlePointerDown);
    root.addEventListener('close', handleDialogClose, true);
    root.addEventListener('click', handleClick);
    root.addEventListener('change', handleChange);
    root.addEventListener('submit', handleSubmit);
    return () => {
      root.removeEventListener('pointerdown', handlePointerDown);
      root.removeEventListener('close', handleDialogClose, true);
      root.removeEventListener('click', handleClick);
      root.removeEventListener('change', handleChange);
      root.removeEventListener('submit', handleSubmit);
    };
  }, [view.tag]);

  useEffect(() => {
    const shadow = hostRef.current?.shadowRoot;
    if (!shadow) return;
    if (SUPPORTS_ADOPTED_SHEETS) {
      const sheets: CSSStyleSheet[] = [];
      const base = getConstructableSheet(BASE_SHADOW_RESET_CSS);
      if (base) sheets.push(base);
      if (sanitizedWorkViewCss) {
        const workSheet = getConstructableSheet(sanitizedWorkViewCss);
        if (workSheet) sheets.push(workSheet);
      }
      if (sanitizedOwnCss) {
        const ownSheet = getConstructableSheet(sanitizedOwnCss);
        if (ownSheet) sheets.push(ownSheet);
      }
      shadow.adoptedStyleSheets = sheets;
    } else if (fallbackStyleRef.current) {
      fallbackStyleRef.current.textContent = [
        BASE_SHADOW_RESET_CSS,
        sanitizedWorkViewCss,
        sanitizedOwnCss,
      ]
        .filter(Boolean)
        .join('\n\n');
    }
  }, [sanitizedWorkViewCss, sanitizedOwnCss]);

  useEffect(() => {
    const root = contentRootRef.current;
    if (!root) return;
    mountSanitizedShadowFragment(root, html, disableBotAssets);
    applyShadowUiState(root, activeTabsRef.current, openModalsRef.current);
  }, [html, disableBotAssets]);

  const placement = view.placement ?? 'block';
  const isInline = placement === 'inline';
  return (
    <div
      ref={hostRef}
      className={`custom-view-host custom-view-${placement}`}
      data-custom-view={view.tag}
      data-placement={placement}
      data-inline={isInline ? 'true' : undefined}
    />
  );
});

export const CustomViewSurface = memo(function CustomViewSurface({
  view,
  occurrence,
  workViewCss,
  workControls,
  workState,
  imageAliases,
  disableBotAssets = false,
  interactive = true,
  chatId,
  onExecuteMutations,
  onOpenDirectingPanel,
  readComposerDraft,
  onApplyComposerPrefill,
}: {
  view: NativeCustomViewDefinition;
  occurrence: ParsedCustomViewOccurrence;
  workViewCss?: string;
  workControls?: Record<string, unknown> | null;
  workState?: Record<string, unknown> | null;
  imageAliases?: Readonly<Record<string, string | null | undefined>>;
  disableBotAssets?: boolean;
  interactive?: boolean;
  chatId?: string;
  onExecuteMutations?: (ops: WorkStateMutationOp[]) => Promise<void>;
  onOpenDirectingPanel?: (panel: StoryUiHostPanel, pinSlot?: string) => void;
  readComposerDraft?: () => string;
  onApplyComposerPrefill?: (mode: 'insert' | 'replace', text: string) => void;
}) {
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingPrefill, setPendingPrefill] = useState<string | null>(null);

  const renderedHtml = useMemo(
    () =>
      renderCustomViewHtml(view, occurrence, {
        workControls,
        workState,
        imageAliases,
        disableBotAssets,
      }),
    [view, occurrence, workControls, workState, imageAliases, disableBotAssets]
  );

  const renderPrefillConfirm = () =>
    pendingPrefill ? (
      <div className="form-actions" role="status">
        <span className="muted">{'입력창에 작성 중인 초안이 있어요.'}</span>
        <button
          type="button"
          className="secondary"
          onClick={() => {
            const text = pendingPrefill;
            setPendingPrefill(null);
            onApplyComposerPrefill?.('insert', text);
            setNotice('기존 초안 뒤에 내용을 덧붙였어요.');
          }}
        >
          {'이어붙이기'}
        </button>
        <button
          type="button"
          onClick={() => {
            const text = pendingPrefill;
            setPendingPrefill(null);
            onApplyComposerPrefill?.('replace', text);
            setNotice('입력창 초안을 바꿨어요.');
          }}
        >
          {'덮어쓰기'}
        </button>
        <button type="button" className="secondary" onClick={() => setPendingPrefill(null)}>
          {'취소'}
        </button>
      </div>
    ) : null;

  const placement = view.placement ?? 'block';

  if (placement === 'overlay') {
    const triggerLabel =
      (typeof occurrence.attrs.label === 'string' && occurrence.attrs.label.trim()) ||
      view.title ||
      view.tag;
    return (
      <div className="custom-view-overlay-trigger-wrap" data-custom-view-overlay={view.tag}>
        <button
          type="button"
          className="secondary custom-view-overlay-trigger"
          onClick={() => setOverlayOpen(true)}
        >
          {triggerLabel}
        </button>
        <Dialog
          open={overlayOpen}
          title={view.title || triggerLabel}
          onClose={() => setOverlayOpen(false)}
          wide
        >
          <ShadowHostBody
            view={view}
            html={renderedHtml}
            workViewCss={workViewCss}
            disableBotAssets={disableBotAssets}
            interactive={interactive}
            chatId={chatId}
            onExecuteMutations={onExecuteMutations}
            onOpenDirectingPanel={onOpenDirectingPanel}
            readComposerDraft={readComposerDraft}
            onApplyComposerPrefill={onApplyComposerPrefill}
            onRequestPrefillConfirm={setPendingPrefill}
            onActionNotice={setNotice}
          />
          {renderPrefillConfirm()}
          {notice && (
            <p className="muted ui-meta-row" role="status">
              {notice}
            </p>
          )}
        </Dialog>
      </div>
    );
  }

  if (placement === 'inline') {
    return (
      <>
        <ShadowHostBody
          view={view}
          html={renderedHtml}
          workViewCss={workViewCss}
          disableBotAssets={disableBotAssets}
          interactive={interactive}
          chatId={chatId}
          onExecuteMutations={onExecuteMutations}
          onOpenDirectingPanel={onOpenDirectingPanel}
          readComposerDraft={readComposerDraft}
          onApplyComposerPrefill={onApplyComposerPrefill}
          onRequestPrefillConfirm={setPendingPrefill}
          onActionNotice={setNotice}
        />
        {renderPrefillConfirm()}
        {notice && (
          <span className="muted custom-view-notice" role="status">
            {` (${notice})`}
          </span>
        )}
      </>
    );
  }

  return (
    <div className="custom-view-surface-wrap" data-custom-view-surface={view.tag}>
      <ShadowHostBody
        view={view}
        html={renderedHtml}
        workViewCss={workViewCss}
        disableBotAssets={disableBotAssets}
        interactive={interactive}
        chatId={chatId}
        onExecuteMutations={onExecuteMutations}
        onOpenDirectingPanel={onOpenDirectingPanel}
        readComposerDraft={readComposerDraft}
        onApplyComposerPrefill={onApplyComposerPrefill}
        onRequestPrefillConfirm={setPendingPrefill}
        onActionNotice={setNotice}
      />
      {renderPrefillConfirm()}
      {notice && (
        <p className="muted ui-meta-row custom-view-notice" role="status">
          {notice}
        </p>
      )}
    </div>
  );
});
