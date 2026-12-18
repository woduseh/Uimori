import type { StoryUiHostPanel } from '#story-ui/scan';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ALLOWED_CUSTOM_VIEW_TAGS,
  isSafeCustomViewUrl,
  resolveCustomViewProps,
  sanitizeSvgReferenceAttr,
  SVG_URL_REF_ATTRS,
  type CustomViewMetaContext,
  type NativeCustomViewDefinition,
  type ParsedCustomViewOccurrence,
} from '../../../core/custom-views.js';
import { sanitizeInlineCssDeclarations, sanitizeWorkCss } from '../../../core/package-media.js';
import type {
  CustomViewRenderSurface,
  ReaderWorkScriptBundle,
  ScriptRenderViewPayload,
  WorkScriptAudioSummary,
  WorkScriptEntitySummary,
  WorkScriptImageEntry,
  WorkScriptOpeningSummary,
  WorkScriptUiEffect,
} from '../../../core/work-script-types.js';
import {
  parseDeclarativeElementActions,
  type WorkClientUiAction,
} from '../../../core/work-state-actions.js';
import { Dialog } from '../../ui/Dialog.js';
import { dispatchWorkAudioCommand } from './work-audio-events.js';
import { dispatchWorkDockCommand } from './work-dock-events.js';
import {
  buildRenderViewCacheKey,
  readCachedWorkViewRender,
  renderWorkViewInWorker,
} from './work-script-client.js';

export type WorkScriptActionCall = {
  action: string;
  payload?: unknown;
  form?: Record<string, unknown>;
  viewTag?: string;
  dataset?: Record<string, string>;
};

export type WorkScriptActionCallResult = {
  uiEffects: WorkScriptUiEffect[];
  notice?: string;
  error?: string;
};

export type CustomViewScriptRuntimeEnv = {
  workId: string;
  workTitle: string;
  bundle?: ReaderWorkScriptBundle;
  images?: readonly WorkScriptImageEntry[];
  audio?: WorkScriptAudioSummary;
  entities?: readonly WorkScriptEntitySummary[];
  openings?: readonly WorkScriptOpeningSummary[];
};

export type CustomViewRenderMeta = {
  hasCloseDockControl: boolean;
};

export type CustomViewTriggerState = {
  ready: boolean;
  handlesBadge: boolean;
};

const TRIGGER_SHADOW_RESET_CSS = `
:host {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  max-width: 100%;
  max-height: 100%;
  color: var(--_cv-ink);
  font-family: inherit;
  line-height: 1.25;
  --_cv-paper: var(--paper, var(--panel, #faf8f4));
  --_cv-surface: var(--surface, #efeae0);
  --_cv-ink: var(--ink, var(--text, #1e222d));
  --_cv-muted: var(--muted, #585960);
  --_cv-border: var(--border, var(--line, #d5cec2));
  --_cv-accent: var(--accent, #273046);
  --_cv-accent-ink: var(--accent-ink, #fbf3e4);
}
*, *::before, *::after {
  box-sizing: border-box;
}
[data-cv-trigger-root] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  max-width: 100%;
  max-height: 100%;
}
img, svg {
  display: block;
  max-width: 100%;
}
a, button, input, select, textarea {
  pointer-events: none;
}
`;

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
:host([data-placement="dock"]) {
  margin: 0;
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
  '[data-ui-script]',
  '[data-ui-sfx]',
  '[data-ui-open-modal]',
  '[data-ui-close-modal]',
  '[data-ui-tab]',
  '[data-ui-open-dock]',
  '[data-ui-close-dock]',
  '[data-ui-toggle-dock]',
].join(',');

const HOVER_SFX_COOLDOWN_MS = 60;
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
        if (SVG_URL_REF_ATTRS.has(lowerName) || SVG_URL_REF_ATTRS.has(localLower)) {
          const safeRef = sanitizeSvgReferenceAttr(attr.value);
          if (safeRef === null) {
            el.removeAttributeNode(attr);
          } else if (safeRef !== attr.value) {
            attr.value = safeRef;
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
      attr.name === 'data-ui-payload' &&
      val.includes('$value')
    ) {
      val = val.replaceAll('$value', valueReplacement);
    }
    attrs[attr.name] = val;
  }
  return attrs;
}

function readElementDatasetMap(el: Element): Record<string, string> {
  const map: Record<string, string> = {};
  for (const attr of Array.from(el.attributes)) {
    if (!attr.name.toLowerCase().startsWith('data-')) continue;
    const key = attr.name
      .slice(5)
      .toLowerCase()
      .replace(/-([a-z0-9])/gu, (_, ch: string) => ch.toUpperCase());
    if (!FORBIDDEN_FORM_KEYS.has(key)) {
      map[key] = attr.value;
    }
  }
  return map;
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

function uiEffectsToClientActions(effects: readonly WorkScriptUiEffect[]): {
  actions: WorkClientUiAction[];
  notices: string[];
} {
  const actions: WorkClientUiAction[] = [];
  const notices: string[] = [];
  for (const effect of effects) {
    if (effect.type === 'notify') {
      if (effect.message.trim()) notices.push(effect.message.trim());
    } else {
      actions.push(effect);
    }
  }
  return { actions, notices };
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
  scriptCss,
  workViewCss,
  disableBotAssets = false,
  interactive,
  chatId,
  onRunScriptAction,
  onOpenDirectingPanel,
  readComposerDraft,
  onApplyComposerPrefill,
  onRequestPrefillConfirm,
  onActionNotice,
  onRenderMeta,
}: {
  view: NativeCustomViewDefinition;
  html: string;
  scriptCss?: string;
  workViewCss?: string;
  disableBotAssets?: boolean;
  interactive: boolean;
  chatId?: string;
  onRunScriptAction?: (
    call: WorkScriptActionCall
  ) => Promise<WorkScriptActionCallResult | undefined>;
  onOpenDirectingPanel?: (panel: StoryUiHostPanel, pinSlot?: string) => void;
  readComposerDraft?: () => string;
  onApplyComposerPrefill?: (mode: 'insert' | 'replace', text: string) => void;
  onRequestPrefillConfirm?: (text: string) => void;
  onActionNotice?: (notice: string | null) => void;
  onRenderMeta?: (meta: CustomViewRenderMeta) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const contentRootRef = useRef<HTMLDivElement | null>(null);
  const fallbackStyleRef = useRef<HTMLStyleElement | null>(null);
  const activeTabsRef = useRef<Map<string, string>>(new Map());
  const openModalsRef = useRef<Set<string>>(new Set());
  const lastPointerDownTargetRef = useRef<EventTarget | null>(null);
  const lastHoverSfxElRef = useRef<Element | null>(null);
  const lastMicroSfxAtRef = useRef<number>(0);
  const busyRef = useRef(false);

  const sanitizedWorkViewCss = useMemo(
    () => sanitizeWorkCss(workViewCss, undefined, { disableAssets: disableBotAssets }),
    [workViewCss, disableBotAssets]
  );
  const sanitizedOwnCss = useMemo(
    () => sanitizeWorkCss(view.css, undefined, { disableAssets: disableBotAssets }),
    [view.css, disableBotAssets]
  );
  const sanitizedScriptCss = useMemo(
    () => sanitizeWorkCss(scriptCss, undefined, { disableAssets: disableBotAssets }),
    [scriptCss, disableBotAssets]
  );

  const executeActions = useCallback(
    async (
      rawActions: readonly WorkClientUiAction[],
      metaContext?: { form?: Record<string, unknown>; dataset?: Record<string, string> }
    ) => {
      const flat = flattenClientActions(rawActions);
      if (flat.length === 0) return;
      onActionNotice?.(null);

      const scriptCalls: { action: string; payload?: unknown }[] = [];
      let uiUpdated = false;

      const applyLocalAction = (action: WorkClientUiAction) => {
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
          case 'openDock': {
            dispatchWorkDockCommand({ type: 'openDock', chatId, tag: action.tag });
            break;
          }
          case 'closeDock': {
            dispatchWorkDockCommand({
              type: 'closeDock',
              chatId,
              ...(action.tag ? { tag: action.tag } : {}),
            });
            break;
          }
          case 'toggleDock': {
            dispatchWorkDockCommand({ type: 'toggleDock', chatId, tag: action.tag });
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
          case 'scriptAction': {
            scriptCalls.push({ action: action.action, payload: action.payload });
            break;
          }
          default:
            break;
        }
      };

      for (const action of flat) {
        applyLocalAction(action);
      }

      if (uiUpdated && contentRootRef.current) {
        applyShadowUiState(contentRootRef.current, activeTabsRef.current, openModalsRef.current);
      }

      if (scriptCalls.length > 0) {
        if (!interactive || !onRunScriptAction) {
          onActionNotice?.('응답 생성 중에는 스크립트 액션을 실행할 수 없어요.');
          return;
        }
        if (busyRef.current) return;
        busyRef.current = true;
        try {
          for (const call of scriptCalls) {
            const res = await onRunScriptAction({
              action: call.action,
              ...(call.payload !== undefined ? { payload: call.payload } : {}),
              ...(metaContext?.form ? { form: metaContext.form } : {}),
              viewTag: view.tag,
              ...(metaContext?.dataset ? { dataset: metaContext.dataset } : {}),
            });
            if (!res) continue;
            if (res.uiEffects.length > 0) {
              const converted = uiEffectsToClientActions(res.uiEffects);
              uiUpdated = false;
              for (const eff of converted.actions) {
                applyLocalAction(eff);
              }
              if (uiUpdated && contentRootRef.current) {
                applyShadowUiState(
                  contentRootRef.current,
                  activeTabsRef.current,
                  openModalsRef.current
                );
              }
              if (converted.notices.length > 0) {
                onActionNotice?.(converted.notices.at(-1)!);
              }
            }
            if (res.error) {
              onActionNotice?.(res.error);
            } else if (res.notice) {
              onActionNotice?.(res.notice);
            }
          }
        } catch (err) {
          onActionNotice?.(
            err instanceof Error ? err.message : '스크립트 액션을 실행하지 못했어요.'
          );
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
      onOpenDirectingPanel,
      onRequestPrefillConfirm,
      onRunScriptAction,
      readComposerDraft,
      view.tag,
    ]
  );

  const executeRef = useRef(executeActions);
  executeRef.current = executeActions;

  const disableBotAssetsRef = useRef(disableBotAssets);
  disableBotAssetsRef.current = disableBotAssets;

  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;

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

    const triggerMicroSfx = (track: string | null) => {
      if (disableBotAssetsRef.current || !track) return;
      const trimmed = track.trim();
      if (!trimmed) return;
      const now = performance.now();
      if (now - lastMicroSfxAtRef.current < HOVER_SFX_COOLDOWN_MS) return;
      lastMicroSfxAtRef.current = now;
      dispatchWorkAudioCommand({ type: 'playSfx', chatId: chatIdRef.current, track: trimmed });
    };

    const handlePointerOver = (event: PointerEvent) => {
      if (disableBotAssetsRef.current) return;
      const target =
        event.target instanceof Element ? event.target.closest('[data-ui-hover-sfx]') : null;
      if (!target) {
        lastHoverSfxElRef.current = null;
        return;
      }
      if (target === lastHoverSfxElRef.current) return;
      lastHoverSfxElRef.current = target;
      triggerMicroSfx(target.getAttribute('data-ui-hover-sfx'));
    };

    const handlePointerLeave = () => {
      lastHoverSfxElRef.current = null;
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (disableBotAssetsRef.current) return;
      const target =
        event.target instanceof Element ? event.target.closest('[data-ui-focus-sfx]') : null;
      if (!target) return;
      triggerMicroSfx(target.getAttribute('data-ui-focus-sfx'));
    };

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
          void executeRef.current(parsed, { dataset: readElementDatasetMap(target) });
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
        void executeRef.current(parsed, { dataset: readElementDatasetMap(target) });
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
      const actions = parseDeclarativeElementActions(readElementAttributes(form));
      if (actions.length > 0) {
        void executeRef.current(actions, {
          form: patch,
          dataset: readElementDatasetMap(form),
        });
      }
    };

    root.addEventListener('pointerover', handlePointerOver);
    root.addEventListener('pointerleave', handlePointerLeave);
    root.addEventListener('focusin', handleFocusIn);
    root.addEventListener('pointerdown', handlePointerDown);
    root.addEventListener('close', handleDialogClose, true);
    root.addEventListener('click', handleClick);
    root.addEventListener('change', handleChange);
    root.addEventListener('submit', handleSubmit);
    return () => {
      root.removeEventListener('pointerover', handlePointerOver);
      root.removeEventListener('pointerleave', handlePointerLeave);
      root.removeEventListener('focusin', handleFocusIn);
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
      if (sanitizedScriptCss) {
        const dynSheet = getConstructableSheet(sanitizedScriptCss);
        if (dynSheet) sheets.push(dynSheet);
      }
      shadow.adoptedStyleSheets = sheets;
    } else if (fallbackStyleRef.current) {
      fallbackStyleRef.current.textContent = [
        BASE_SHADOW_RESET_CSS,
        sanitizedWorkViewCss,
        sanitizedOwnCss,
        sanitizedScriptCss,
      ]
        .filter(Boolean)
        .join('\n\n');
    }
  }, [sanitizedWorkViewCss, sanitizedOwnCss, sanitizedScriptCss]);

  const onRenderMetaRef = useRef(onRenderMeta);
  onRenderMetaRef.current = onRenderMeta;

  useEffect(() => {
    const root = contentRootRef.current;
    if (!root) return;
    mountSanitizedShadowFragment(root, html, disableBotAssets);
    applyShadowUiState(root, activeTabsRef.current, openModalsRef.current);
    onRenderMetaRef.current?.({
      hasCloseDockControl: Boolean(root.querySelector('[data-ui-close-dock]')),
    });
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

const EMPTY_IMAGES: readonly WorkScriptImageEntry[] = [];
const EMPTY_ENTITIES: readonly WorkScriptEntitySummary[] = [];
const EMPTY_OPENINGS: readonly WorkScriptOpeningSummary[] = [];
const EMPTY_AUDIO: WorkScriptAudioSummary = { tracks: [], themes: {} };

function buildScriptRenderPayload(params: {
  view: NativeCustomViewDefinition;
  surface: CustomViewRenderSurface;
  attrs: Record<string, string>;
  slots: Record<string, string>;
  workState?: Record<string, unknown> | null;
  workControls?: Record<string, unknown> | null;
  viewMeta?: CustomViewMetaContext;
  scriptRuntime?: CustomViewScriptRuntimeEnv;
  imageAliases?: Readonly<Record<string, string | null | undefined>>;
  disableBotAssets: boolean;
  chatId?: string;
}): ScriptRenderViewPayload | null {
  const { scriptRuntime, disableBotAssets, imageAliases, view, viewMeta, chatId } = params;
  if (!scriptRuntime?.bundle?.modules.length) return null;
  const cleanAliases: Record<string, string> = {};
  if (!disableBotAssets && imageAliases) {
    for (const [k, v] of Object.entries(imageAliases)) {
      if (typeof v === 'string') cleanAliases[k] = v;
    }
  }
  const openings = scriptRuntime.openings ?? EMPTY_OPENINGS;
  return {
    tag: view.tag,
    placement: view.placement ?? 'block',
    surface: params.surface,
    props: resolveCustomViewProps(view, params.attrs),
    slots: { ...params.slots },
    state: params.workState ?? {},
    controls: params.workControls ?? {},
    meta: {
      ...(chatId ? { chatId } : {}),
      canChangeOpening: Boolean(viewMeta?.canChangeOpening),
      openingId: viewMeta?.openingId ?? null,
      openingTitle: viewMeta?.openingTitle ?? null,
      userName: viewMeta?.userName || 'User',
      sceneCount: viewMeta?.sceneCount ?? 0,
      turnNumber: viewMeta?.turnNumber ?? 0,
      bgm: viewMeta?.bgm ?? null,
      openings: [...openings],
    },
    work: {
      id: scriptRuntime.workId,
      title: scriptRuntime.workTitle,
      openingIds: openings.map((o) => o.id),
      openings: [...openings],
    },
    imageAliases: cleanAliases,
    images: disableBotAssets ? [] : [...(scriptRuntime.images ?? EMPTY_IMAGES)],
    audio: scriptRuntime.audio ?? EMPTY_AUDIO,
    entities: [...(scriptRuntime.entities ?? EMPTY_ENTITIES)],
  };
}

export const CustomViewTriggerSurface = memo(function CustomViewTriggerSurface({
  view,
  workViewCss,
  workControls,
  workState,
  viewMeta,
  scriptRuntime,
  imageAliases,
  disableBotAssets = false,
  chatId,
  onTriggerStateChange,
}: {
  view: NativeCustomViewDefinition;
  workViewCss?: string;
  workControls?: Record<string, unknown> | null;
  workState?: Record<string, unknown> | null;
  viewMeta?: CustomViewMetaContext;
  scriptRuntime?: CustomViewScriptRuntimeEnv;
  imageAliases?: Readonly<Record<string, string | null | undefined>>;
  disableBotAssets?: boolean;
  chatId?: string;
  onTriggerStateChange?: (state: CustomViewTriggerState) => void;
}) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const contentRootRef = useRef<HTMLSpanElement | null>(null);
  const fallbackStyleRef = useRef<HTMLStyleElement | null>(null);
  const onStateRef = useRef(onTriggerStateChange);
  onStateRef.current = onTriggerStateChange;

  const hasScriptBundle = Boolean(scriptRuntime?.bundle?.modules.length);

  const scriptPayload = useMemo(
    () =>
      buildScriptRenderPayload({
        view,
        surface: 'trigger',
        attrs: {},
        slots: {},
        workState,
        workControls,
        viewMeta,
        scriptRuntime,
        imageAliases,
        disableBotAssets,
        chatId,
      }),
    [view, workState, workControls, viewMeta, scriptRuntime, imageAliases, disableBotAssets, chatId]
  );

  const cacheKey = useMemo(
    () =>
      scriptPayload && scriptRuntime?.bundle
        ? buildRenderViewCacheKey(scriptRuntime.bundle.digest, scriptPayload, disableBotAssets)
        : null,
    [scriptPayload, scriptRuntime?.bundle, disableBotAssets]
  );

  const renderScope = `${chatId ?? ''}:${view.tag}:trigger`;

  const [workerRender, setWorkerRender] = useState<{
    key: string;
    scope: string;
    html: string | null;
    css?: string;
  } | null>(() => {
    if (!cacheKey) return null;
    const hit = readCachedWorkViewRender(cacheKey);
    if (!hit || !hit.ok) return null;
    return {
      key: cacheKey,
      scope: renderScope,
      html: hit.html,
      ...(hit.css ? { css: hit.css } : {}),
    };
  });

  useEffect(() => {
    if (!hasScriptBundle || !scriptRuntime?.bundle || !scriptPayload || !cacheKey) {
      onStateRef.current?.({ ready: false, handlesBadge: false });
      return;
    }
    const hit = readCachedWorkViewRender(cacheKey);
    if (hit && hit.ok) {
      setWorkerRender({
        key: cacheKey,
        scope: renderScope,
        html: hit.html,
        ...(hit.css ? { css: hit.css } : {}),
      });
      return;
    }
    let cancelled = false;
    void renderWorkViewInWorker({
      bundle: scriptRuntime.bundle,
      payload: scriptPayload,
      disableBotAssets,
      cacheKey,
    }).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setWorkerRender({
          key: cacheKey,
          scope: renderScope,
          html: res.html,
          ...(res.css ? { css: res.css } : {}),
        });
      } else {
        setWorkerRender({ key: cacheKey, scope: renderScope, html: null });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    hasScriptBundle,
    scriptRuntime?.bundle,
    scriptPayload,
    cacheKey,
    disableBotAssets,
    renderScope,
  ]);

  const activeWorkerRender =
    hasScriptBundle && workerRender?.scope === renderScope ? workerRender : null;
  const renderedHtml = activeWorkerRender?.html ?? '';
  const renderedScriptCss = activeWorkerRender?.css;

  const sanitizedWorkViewCss = useMemo(
    () => sanitizeWorkCss(workViewCss, undefined, { disableAssets: disableBotAssets }),
    [workViewCss, disableBotAssets]
  );
  const sanitizedOwnCss = useMemo(
    () => sanitizeWorkCss(view.css, undefined, { disableAssets: disableBotAssets }),
    [view.css, disableBotAssets]
  );
  const sanitizedScriptCss = useMemo(
    () => sanitizeWorkCss(renderedScriptCss, undefined, { disableAssets: disableBotAssets }),
    [renderedScriptCss, disableBotAssets]
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    let root = shadow.querySelector<HTMLSpanElement>('[data-cv-trigger-root]');
    if (!root) {
      if (!SUPPORTS_ADOPTED_SHEETS) {
        const styleEl = document.createElement('style');
        shadow.appendChild(styleEl);
        fallbackStyleRef.current = styleEl;
      }
      root = document.createElement('span');
      root.setAttribute('data-cv-trigger-root', view.tag);
      shadow.appendChild(root);
    }
    contentRootRef.current = root;
  }, [view.tag]);

  useEffect(() => {
    const shadow = hostRef.current?.shadowRoot;
    if (!shadow) return;
    if (SUPPORTS_ADOPTED_SHEETS) {
      const sheets: CSSStyleSheet[] = [];
      const base = getConstructableSheet(TRIGGER_SHADOW_RESET_CSS);
      if (base) sheets.push(base);
      if (sanitizedWorkViewCss) {
        const workSheet = getConstructableSheet(sanitizedWorkViewCss);
        if (workSheet) sheets.push(workSheet);
      }
      if (sanitizedOwnCss) {
        const ownSheet = getConstructableSheet(sanitizedOwnCss);
        if (ownSheet) sheets.push(ownSheet);
      }
      if (sanitizedScriptCss) {
        const dynSheet = getConstructableSheet(sanitizedScriptCss);
        if (dynSheet) sheets.push(dynSheet);
      }
      shadow.adoptedStyleSheets = sheets;
    } else if (fallbackStyleRef.current) {
      fallbackStyleRef.current.textContent = [
        TRIGGER_SHADOW_RESET_CSS,
        sanitizedWorkViewCss,
        sanitizedOwnCss,
        sanitizedScriptCss,
      ]
        .filter(Boolean)
        .join('\n\n');
    }
  }, [sanitizedWorkViewCss, sanitizedOwnCss, sanitizedScriptCss]);

  useEffect(() => {
    const root = contentRootRef.current;
    if (!root) return;
    mountSanitizedShadowFragment(root, renderedHtml, disableBotAssets);
    const hasContent = root.childNodes.length > 0 && renderedHtml.trim().length > 0;
    const handlesBadge = hasContent && Boolean(root.querySelector('[data-dock-badge-self]'));
    onStateRef.current?.({ ready: hasContent, handlesBadge });
  }, [renderedHtml, disableBotAssets]);

  return (
    <span
      ref={hostRef}
      className="work-dock-custom-trigger-host"
      data-custom-view-trigger={view.tag}
      aria-hidden="true"
    />
  );
});

export const CustomViewSurface = memo(function CustomViewSurface({
  view,
  occurrence,
  workViewCss,
  workControls,
  workState,
  viewMeta,
  scriptRuntime,
  imageAliases,
  disableBotAssets = false,
  interactive = true,
  chatId,
  onRunScriptAction,
  onOpenDirectingPanel,
  readComposerDraft,
  onApplyComposerPrefill,
  onRenderMeta,
}: {
  view: NativeCustomViewDefinition;
  occurrence: ParsedCustomViewOccurrence;
  workViewCss?: string;
  workControls?: Record<string, unknown> | null;
  workState?: Record<string, unknown> | null;
  viewMeta?: CustomViewMetaContext;
  scriptRuntime?: CustomViewScriptRuntimeEnv;
  imageAliases?: Readonly<Record<string, string | null | undefined>>;
  disableBotAssets?: boolean;
  interactive?: boolean;
  chatId?: string;
  onRunScriptAction?: (
    call: WorkScriptActionCall
  ) => Promise<WorkScriptActionCallResult | undefined>;
  onOpenDirectingPanel?: (panel: StoryUiHostPanel, pinSlot?: string) => void;
  readComposerDraft?: () => string;
  onApplyComposerPrefill?: (mode: 'insert' | 'replace', text: string) => void;
  onRenderMeta?: (meta: CustomViewRenderMeta) => void;
}) {
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingPrefill, setPendingPrefill] = useState<string | null>(null);

  const hasScriptBundle = Boolean(scriptRuntime?.bundle?.modules.length);

  const scriptPayload = useMemo<ScriptRenderViewPayload | null>(
    () =>
      buildScriptRenderPayload({
        view,
        surface: 'panel',
        attrs: occurrence.attrs,
        slots: occurrence.slots,
        workState,
        workControls,
        viewMeta,
        scriptRuntime,
        imageAliases,
        disableBotAssets,
        chatId,
      }),
    [
      scriptRuntime,
      disableBotAssets,
      imageAliases,
      view,
      occurrence.attrs,
      occurrence.slots,
      workState,
      workControls,
      chatId,
      viewMeta,
    ]
  );

  const cacheKey = useMemo(
    () =>
      scriptPayload && scriptRuntime?.bundle
        ? buildRenderViewCacheKey(scriptRuntime.bundle.digest, scriptPayload, disableBotAssets)
        : null,
    [scriptPayload, scriptRuntime?.bundle, disableBotAssets]
  );

  const [workerRender, setWorkerRender] = useState<{
    key: string;
    scope: string;
    html: string | null;
    css?: string;
    error?: string;
  } | null>(() => {
    if (!cacheKey) return null;
    const hit = readCachedWorkViewRender(cacheKey);
    if (!hit || !hit.ok) return null;
    return {
      key: cacheKey,
      scope: `${chatId ?? ''}:${view.tag}`,
      html: hit.html,
      ...(hit.css ? { css: hit.css } : {}),
    };
  });

  const renderScope = `${chatId ?? ''}:${view.tag}`;

  useEffect(() => {
    if (!hasScriptBundle || !scriptRuntime?.bundle || !scriptPayload || !cacheKey) return;
    const hit = readCachedWorkViewRender(cacheKey);
    if (hit && hit.ok) {
      setWorkerRender({
        key: cacheKey,
        scope: renderScope,
        html: hit.html,
        ...(hit.css ? { css: hit.css } : {}),
      });
      return;
    }
    let cancelled = false;
    void renderWorkViewInWorker({
      bundle: scriptRuntime.bundle,
      payload: scriptPayload,
      disableBotAssets,
      cacheKey,
    }).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setWorkerRender({
          key: cacheKey,
          scope: renderScope,
          html: res.html,
          ...(res.css ? { css: res.css } : {}),
        });
      } else {
        setWorkerRender({ key: cacheKey, scope: renderScope, html: null, error: res.message });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    hasScriptBundle,
    scriptRuntime?.bundle,
    scriptPayload,
    cacheKey,
    disableBotAssets,
    renderScope,
  ]);

  const activeWorkerRender =
    hasScriptBundle && workerRender?.scope === renderScope ? workerRender : null;
  const renderedHtml = activeWorkerRender?.html ?? '';
  const renderedScriptCss = activeWorkerRender?.css;
  const effectiveNotice =
    notice ?? (activeWorkerRender?.key === cacheKey ? activeWorkerRender.error : undefined) ?? null;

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
            scriptCss={renderedScriptCss}
            workViewCss={workViewCss}
            disableBotAssets={disableBotAssets}
            interactive={interactive}
            chatId={chatId}
            onRunScriptAction={onRunScriptAction}
            onOpenDirectingPanel={onOpenDirectingPanel}
            readComposerDraft={readComposerDraft}
            onApplyComposerPrefill={onApplyComposerPrefill}
            onRequestPrefillConfirm={setPendingPrefill}
            onActionNotice={setNotice}
          />
          {renderPrefillConfirm()}
          {effectiveNotice && (
            <p className="muted ui-meta-row" role="status">
              {effectiveNotice}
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
          scriptCss={renderedScriptCss}
          workViewCss={workViewCss}
          disableBotAssets={disableBotAssets}
          interactive={interactive}
          chatId={chatId}
          onRunScriptAction={onRunScriptAction}
          onOpenDirectingPanel={onOpenDirectingPanel}
          readComposerDraft={readComposerDraft}
          onApplyComposerPrefill={onApplyComposerPrefill}
          onRequestPrefillConfirm={setPendingPrefill}
          onActionNotice={setNotice}
        />
        {renderPrefillConfirm()}
        {effectiveNotice && (
          <span className="muted custom-view-notice" role="status">
            {` (${effectiveNotice})`}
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
        scriptCss={renderedScriptCss}
        workViewCss={workViewCss}
        disableBotAssets={disableBotAssets}
        interactive={interactive}
        chatId={chatId}
        onRunScriptAction={onRunScriptAction}
        onOpenDirectingPanel={onOpenDirectingPanel}
        readComposerDraft={readComposerDraft}
        onApplyComposerPrefill={onApplyComposerPrefill}
        onRequestPrefillConfirm={setPendingPrefill}
        onActionNotice={setNotice}
        onRenderMeta={onRenderMeta}
      />
      {renderPrefillConfirm()}
      {effectiveNotice && (
        <p className="muted ui-meta-row custom-view-notice" role="status">
          {effectiveNotice}
        </p>
      )}
    </div>
  );
});
