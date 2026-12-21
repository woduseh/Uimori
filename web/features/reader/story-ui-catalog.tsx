import {
  type CSSProperties,
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  collectStoryUiDeclaredActions,
  isStoryUiImageUrl,
  nodePlainText,
  parseRollSpec,
  type StoryUiCanvasNode,
  type StoryUiDeclaredAction,
  type StoryUiDocument,
  type StoryUiElementNode,
  type StoryUiNode,
  storyUiImageName,
} from '#story-ui/scan';
import { compileReadingMarkdown } from '../../../core/reading-markdown.js';
import { getConstructableSheet, mountSanitizedShadowFragment } from './shadow-sanitizer.js';
import { NativeFigure } from './visuals/NativeFigure.js';
import './visuals/reader-visuals.css';

type NativeFigureFrame =
  | 'plain'
  | 'polaroid'
  | 'editorial'
  | 'manga'
  | 'cinema'
  | 'print'
  | 'paper';

const KO_TIMELINE_STATE: Record<string, string> = {
  done: '완료',
  current: '진행 중',
  pending: '예정',
  failed: '실패',
};

const VALID_FIGURE_FRAMES = new Set<NativeFigureFrame>([
  'plain',
  'polaroid',
  'editorial',
  'manga',
  'cinema',
  'print',
  'paper',
]);

const STORY_UI_PACKAGE_BLOB_URL_RE = /^\/api\/package-image-blobs\/[a-f0-9]{64}$/u;

export type StoryUiActionPayload = {
  name: string;
  sourceComponentId: string;
  context: Record<string, unknown>;
  label?: string;
};

export type StoryUiImagePolicy = {
  allowedUrls?: ReadonlySet<string>;
  disableBotAssets?: boolean;
};

export type StoryUiRenderContextValue = {
  imageUrls?: Record<string, string>;
  imagePolicy?: StoryUiImagePolicy;
  declaredActions: Map<string, StoryUiDeclaredAction>;
  onAction: (payload: StoryUiActionPayload) => void;
  fieldValues: Record<string, string>;
  setFieldValue: (name: string, value: string) => void;
  uiState: Map<string, unknown>;
  setUiState: (key: string, value: unknown) => void;
};

const StoryUiRenderContext = createContext<StoryUiRenderContextValue | null>(null);

export function isStoryUiImageUrlPermitted(
  url: unknown,
  policy: StoryUiImagePolicy | undefined
): url is string {
  if (!isStoryUiImageUrl(url)) return false;
  if (policy?.disableBotAssets && STORY_UI_PACKAGE_BLOB_URL_RE.test(url)) return false;
  if (policy?.allowedUrls) return policy.allowedUrls.has(url);
  return true;
}

export function resolveStoryUiImageUrl(
  value: unknown,
  urls: Record<string, string> | undefined,
  policy: StoryUiImagePolicy | undefined
): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (isStoryUiImageUrl(value)) {
    return isStoryUiImageUrlPermitted(value, policy) ? value : undefined;
  }
  const name = storyUiImageName(value);
  if (!name || !urls || !Object.hasOwn(urls, name)) return undefined;
  const resolved = urls[name];
  return isStoryUiImageUrlPermitted(resolved, policy) ? resolved : undefined;
}

const JUSTIFY: Record<string, string> = {
  start: 'flex-start',
  center: 'center',
  end: 'flex-end',
  spaceBetween: 'space-between',
  'space-between': 'space-between',
  spaceAround: 'space-around',
  'space-around': 'space-around',
  spaceEvenly: 'space-evenly',
  'space-evenly': 'space-evenly',
  stretch: 'stretch',
};

const ALIGN: Record<string, string> = {
  start: 'flex-start',
  center: 'center',
  end: 'flex-end',
  stretch: 'stretch',
};

const figure = (value: number) =>
  Number.isFinite(value) ? value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : '';

function lookClasses(look: string | undefined): string {
  if (!look) return '';
  return look
    .trim()
    .split(/\s+/u)
    .filter((token) => /^[a-z][a-z0-9-]{0,31}$/u.test(token))
    .slice(0, 4)
    .map((token) => `look-${token}`)
    .join(' ');
}

function joinClasses(...parts: (string | undefined | false)[]): string {
  return parts.filter(Boolean).join(' ');
}

function flexStyle(weight: string | undefined): CSSProperties | undefined {
  if (!weight) return undefined;
  const n = Number(weight);
  return Number.isFinite(n) && n > 0 ? { flex: `${n} 1 0%`, minWidth: 0 } : undefined;
}

function MarkdownBlock({ text, className }: { text: string; className: string }) {
  const html = useMemo(() => compileReadingMarkdown(text).html, [text]);
  // biome-ignore lint/security/noDangerouslySetInnerHtml: compileReadingMarkdown escapes all raw HTML
  return <div className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}

function Portrait({ label, url, size }: { label: string; url?: string; size?: string }) {
  return (
    <span className="story-ui-avatar" data-size={size}>
      {isStoryUiImageUrl(url) ? <img src={url} alt={label} /> : [...label.trim()][0] || '?'}
    </span>
  );
}

/**
 * Shadow DOM base reset for `<Canvas>` blocks (Modern Web Guidance: styling-web-components).
 * Does NOT redefine public `--story-*` custom properties on `:host` so they inherit cleanly
 * from `.story-ui` (including all built-in styles and 27+ user themes).
 */
const CANVAS_SHADOW_BASE_CSS = `
:host {
  display: block;
  container-type: inline-size;
  box-sizing: border-box;
  color: var(--story-ink, inherit);
  font-family: var(--story-font, inherit);
  line-height: 1.55;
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
img, svg {
  max-width: 100%;
  height: auto;
}
[hidden], [data-ui-tab-panel][hidden], [data-ui-modal]:not([open]):not(dialog) {
  display: none !important;
}
:where(dialog[data-ui-modal]) {
  border: 1px solid var(--story-border, currentColor);
  border-radius: var(--story-radius, 12px);
  background: var(--story-paper, Canvas);
  color: var(--story-ink, CanvasText);
  padding: 1rem 1.2rem;
  max-width: min(36rem, 92vw);
}
`;

function collectCanvasFormInputs(form: HTMLFormElement): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const data = new FormData(form);
  for (const [key, value] of data.entries()) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (typeof value !== 'string') continue;
    if (Object.hasOwn(out, key)) {
      const prev = out[key];
      out[key] = Array.isArray(prev) ? [...prev, value] : [prev, value];
    } else {
      out[key] = value;
    }
  }
  return out;
}

function readCanvasElementAttrs(el: Element): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const attr of Array.from(el.attributes)) {
    attrs[attr.name.toLowerCase()] = attr.value;
  }
  return attrs;
}

function StoryUiCanvas({ node, canvasIndex }: { node: StoryUiCanvasNode; canvasIndex: number }) {
  const ctx = useContext(StoryUiRenderContext)!;
  const hostRef = useRef<HTMLDivElement>(null);
  const shadowRef = useRef<ShadowRoot | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const imageResolutionKey = useMemo(() => {
    const disabled = ctx.imagePolicy?.disableBotAssets ? '1' : '0';
    const allowed = ctx.imagePolicy?.allowedUrls
      ? [...ctx.imagePolicy.allowedUrls].sort().join('\n')
      : '*';
    const aliases = ctx.imageUrls
      ? Object.entries(ctx.imageUrls)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${v}`)
          .join('\n')
      : '';
    return `${disabled}|${allowed}|${aliases}`;
  }, [ctx.imagePolicy, ctx.imageUrls]);
  const latestImageConfigRef = useRef({
    imageUrls: ctx.imageUrls,
    imagePolicy: ctx.imagePolicy,
  });
  latestImageConfigRef.current = {
    imageUrls: ctx.imageUrls,
    imagePolicy: ctx.imagePolicy,
  };
  const stableImageConfig = useMemo(() => {
    void imageResolutionKey;
    return latestImageConfigRef.current;
  }, [imageResolutionKey]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let shadow = shadowRef.current;
    if (!shadow) {
      shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
      shadowRef.current = shadow;
      const baseSheet = getConstructableSheet(CANVAS_SHADOW_BASE_CSS);
      if (baseSheet && 'adoptedStyleSheets' in shadow) {
        shadow.adoptedStyleSheets = [baseSheet];
      } else {
        const styleEl = document.createElement('style');
        styleEl.textContent = CANVAS_SHADOW_BASE_CSS;
        shadow.appendChild(styleEl);
      }
      const root = document.createElement('div');
      root.className = 'story-ui-canvas-root';
      shadow.appendChild(root);
      rootRef.current = root;
    }

    const root = rootRef.current;
    if (!root) return;

    mountSanitizedShadowFragment(root, node.html, {
      disableBotAssets: stableImageConfig.imagePolicy?.disableBotAssets,
      resolveImageUrl: (raw) =>
        resolveStoryUiImageUrl(raw, stableImageConfig.imageUrls, stableImageConfig.imagePolicy),
    });

    // Assign stable deterministic action IDs matching `scanCanvasDeclaredActions`
    let actIdx = 0;
    const triggers = root.querySelectorAll(
      '[data-action],[data-roll],[data-prefill],[data-panel],[data-state]'
    );
    for (const el of Array.from(triggers)) {
      const explicitId = el.getAttribute('id')?.trim();
      const cid = explicitId
        ? `canvas-${canvasIndex}-${explicitId}`
        : `canvas-${canvasIndex}-act-${actIdx}`;
      actIdx++;
      el.setAttribute('data-uimori-cid', cid);
    }

    const dispatchTrigger = (triggerEl: Element, extraForm?: Record<string, unknown>) => {
      const attrs = readCanvasElementAttrs(triggerEl);
      const cid = triggerEl.getAttribute('data-uimori-cid') ?? `canvas-${canvasIndex}-act-0`;
      const declared = ctxRef.current.declaredActions.get(cid);
      const label =
        declared?.label ||
        triggerEl.getAttribute('aria-label')?.trim() ||
        triggerEl.textContent?.replace(/\s+/gu, ' ').trim() ||
        undefined;

      if (attrs['data-prefill'] !== undefined) {
        ctxRef.current.onAction({
          name: 'uimori.prefillComposer',
          sourceComponentId: cid,
          context: { text: attrs['data-prefill'] },
          label,
        });
        return;
      }
      if (attrs['data-panel']) {
        ctxRef.current.onAction({
          name: 'uimori.openPanel',
          sourceComponentId: cid,
          context: { panel: attrs['data-panel'] },
          label,
        });
        return;
      }
      if (attrs['data-state']) {
        let context: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(attrs['data-state']);
          if (Array.isArray(parsed)) context = { operations: parsed };
          else if (parsed && typeof parsed === 'object')
            context = parsed as Record<string, unknown>;
        } catch {}
        ctxRef.current.onAction({
          name: 'uimori.state',
          sourceComponentId: cid,
          context,
          label,
        });
        return;
      }

      const roll = parseRollSpec(attrs);
      const actionName = attrs['data-action']?.trim();
      if (roll && (!actionName || actionName === 'roll')) {
        ctxRef.current.onAction({
          name: 'roll',
          sourceComponentId: cid,
          context: { ...(declared?.context ?? {}), sides: roll.sides, count: roll.count },
          label,
        });
        return;
      }
      if (actionName) {
        const merged = {
          ...(declared?.context ?? {}),
          ...(extraForm ?? {}),
        };
        ctxRef.current.onAction({
          name: actionName,
          sourceComponentId: cid,
          context: merged,
          label,
        });
      }
    };

    const handleClick = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;

      // Zero-latency local tabs inside Canvas
      const tabBtn = target.closest('[data-ui-tab]');
      if (tabBtn) {
        const tabId = tabBtn.getAttribute('data-ui-tab');
        const group = tabBtn.getAttribute('data-ui-tab-group') ?? '';
        const scope = tabBtn.closest('[data-ui-tabs]') ?? root;
        for (const btn of Array.from(scope.querySelectorAll('[data-ui-tab]'))) {
          if ((btn.getAttribute('data-ui-tab-group') ?? '') !== group) continue;
          const active = btn.getAttribute('data-ui-tab') === tabId;
          btn.setAttribute('aria-selected', String(active));
          btn.setAttribute('data-active', active ? 'true' : 'false');
        }
        for (const panel of Array.from(scope.querySelectorAll('[data-ui-tab-panel]'))) {
          if ((panel.getAttribute('data-ui-tab-group') ?? '') !== group) continue;
          const match = panel.getAttribute('data-ui-tab-panel') === tabId;
          if (match) panel.removeAttribute('hidden');
          else panel.setAttribute('hidden', '');
        }
        return;
      }

      // Zero-latency local modal open/close inside Canvas
      const openModalBtn = target.closest('[data-ui-open-modal]');
      if (openModalBtn) {
        const modalId = openModalBtn.getAttribute('data-ui-open-modal');
        const modal = modalId
          ? root.querySelector(`[data-ui-modal="${CSS.escape(modalId)}"]`)
          : null;
        if (modal instanceof HTMLDialogElement) {
          if (!modal.open) modal.showModal();
        } else if (modal) {
          modal.setAttribute('open', '');
        }
        return;
      }
      const closeModalBtn = target.closest('[data-ui-close-modal]');
      if (closeModalBtn) {
        const modal = closeModalBtn.closest('[data-ui-modal]');
        if (modal instanceof HTMLDialogElement) modal.close();
        else modal?.removeAttribute('open');
        return;
      }

      const actionEl = target.closest(
        '[data-action]:not(form),[data-roll],[data-prefill],[data-panel],[data-state]'
      );
      if (actionEl) {
        event.preventDefault();
        dispatchTrigger(actionEl);
      }
    };

    // Ensure Canvas modals have an accessible name and non-native modal triggers are keyboard accessible
    let modalIdx = 0;
    for (const modalEl of Array.from(root.querySelectorAll('[data-ui-modal]'))) {
      const idx = modalIdx++;
      if (!modalEl.hasAttribute('aria-label') && !modalEl.hasAttribute('aria-labelledby')) {
        const heading = modalEl.querySelector('h1,h2,h3,h4,h5,h6,[data-ui-modal-title]');
        if (heading && heading.textContent?.trim()) {
          if (!heading.id) heading.id = `canvas-${canvasIndex}-modal-title-${idx}`;
          modalEl.setAttribute('aria-labelledby', heading.id);
        } else {
          const fallbackName =
            modalEl.getAttribute('data-title')?.trim() ||
            modalEl.getAttribute('title')?.trim() ||
            '대화상자';
          modalEl.setAttribute('aria-label', fallbackName);
        }
      }
    }
    for (const triggerEl of Array.from(
      root.querySelectorAll('[data-ui-open-modal],[data-ui-close-modal]')
    )) {
      if (!triggerEl.matches('button,a[href],summary,input')) {
        if (!triggerEl.hasAttribute('role')) triggerEl.setAttribute('role', 'button');
        if (!triggerEl.hasAttribute('tabindex')) triggerEl.setAttribute('tabindex', '0');
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const modalTrigger = target.closest('[data-ui-open-modal],[data-ui-close-modal]');
      if (!modalTrigger || modalTrigger.matches('button,a[href],summary,input')) return;
      event.preventDefault();
      if (modalTrigger instanceof HTMLElement) modalTrigger.click();
    };

    const handleSubmit = (event: Event) => {
      const form = event.target instanceof HTMLFormElement ? event.target : null;
      if (!form || !form.hasAttribute('data-action')) return;
      event.preventDefault();
      dispatchTrigger(form, collectCanvasFormInputs(form));
    };

    root.addEventListener('click', handleClick);
    root.addEventListener('keydown', handleKeyDown);
    root.addEventListener('submit', handleSubmit);
    return () => {
      root.removeEventListener('click', handleClick);
      root.removeEventListener('keydown', handleKeyDown);
      root.removeEventListener('submit', handleSubmit);
    };
  }, [node.html, canvasIndex, stableImageConfig]);

  const title = node.attrs.title?.trim();
  const subtitle = node.attrs.subtitle?.trim();

  if (title || subtitle) {
    return (
      <section
        className={joinClasses(
          'story-ui-frame story-ui-canvas-frame',
          lookClasses(node.attrs.look)
        )}
        data-kind={node.attrs.kind ?? 'panel'}
        data-accent={node.attrs.accent}
        data-surface={node.attrs.surface}
      >
        <header className="story-ui-frame-head">
          {title && <span className="story-ui-frame-title">{title}</span>}
          {subtitle && <span className="story-ui-frame-subtitle">{subtitle}</span>}
        </header>
        <div className="story-ui-frame-body">
          <div ref={hostRef} className="story-ui-canvas-host" />
        </div>
      </section>
    );
  }

  return (
    <div
      ref={hostRef}
      className={joinClasses('story-ui-canvas-host', lookClasses(node.attrs.look))}
      data-inline={node.attrs.inline}
    />
  );
}

function StoryUiTabs({
  node,
  pathKey,
  renderChildren,
}: {
  node: StoryUiElementNode;
  pathKey: string;
  renderChildren: (nodes: readonly StoryUiNode[], parentPath: string) => ReactNode;
}) {
  const ctx = useContext(StoryUiRenderContext)!;
  const tabIdBase = useId();
  const tabNodes = node.children.filter(
    (child): child is StoryUiElementNode => child.kind === 'element' && child.tag === 'Tab'
  );
  const stored = ctx.uiState.get(pathKey);
  const [selected, setSelectedState] = useState<number>(typeof stored === 'number' ? stored : 0);

  const selectTab = (index: number) => {
    setSelectedState(index);
    ctx.setUiState(pathKey, index);
  };

  if (tabNodes.length === 0) return null;
  const current = Math.min(Math.max(0, selected), tabNodes.length - 1);

  return (
    <div
      className={joinClasses('story-ui-tabset', lookClasses(node.attrs.look))}
      style={flexStyle(node.attrs.weight)}
    >
      <div role="tablist" className="story-ui-tabs" aria-label={node.attrs.title || '탭 목록'}>
        {tabNodes.map((tab, index) => (
          <button
            key={index}
            id={`${tabIdBase}-tab-${index}`}
            type="button"
            role="tab"
            aria-selected={index === current}
            aria-controls={index === current ? `${tabIdBase}-panel-${index}` : undefined}
            tabIndex={index === current ? 0 : -1}
            onClick={(event) => {
              selectTab(index);
              event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }}
            onKeyDown={(event) => {
              const next =
                event.key === 'ArrowRight'
                  ? (index + 1) % tabNodes.length
                  : event.key === 'ArrowLeft'
                    ? (index + tabNodes.length - 1) % tabNodes.length
                    : event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? tabNodes.length - 1
                        : -1;
              if (next >= 0) {
                event.preventDefault();
                selectTab(next);
                const targetBtn = event.currentTarget.parentElement?.children[next] as
                  | HTMLElement
                  | undefined;
                targetBtn?.focus();
                targetBtn?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
              }
            }}
          >
            {tab.attrs.title || `탭 ${index + 1}`}
          </button>
        ))}
      </div>
      {tabNodes[current] && (
        <div
          role="tabpanel"
          id={`${tabIdBase}-panel-${current}`}
          aria-labelledby={`${tabIdBase}-tab-${current}`}
          className="story-ui-tabpanel"
        >
          {renderChildren(tabNodes[current]!.children, `${pathKey}/tab-${current}`)}
        </div>
      )}
    </div>
  );
}

function StoryUiDetails({
  node,
  pathKey,
  renderChildren,
}: {
  node: StoryUiElementNode;
  pathKey: string;
  renderChildren: (nodes: readonly StoryUiNode[], parentPath: string) => ReactNode;
}) {
  const ctx = useContext(StoryUiRenderContext)!;
  const stored = ctx.uiState.get(pathKey);
  const initialOpen =
    typeof stored === 'boolean'
      ? stored
      : node.attrs.open !== undefined && node.attrs.open !== 'false';
  const [open, setOpen] = useState(initialOpen);

  return (
    <details
      className={joinClasses('story-ui-details', lookClasses(node.attrs.look))}
      open={open}
      style={flexStyle(node.attrs.weight)}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        setOpen(next);
        ctx.setUiState(pathKey, next);
      }}
    >
      <summary>{node.attrs.title || node.attrs.summary || '자세히 보기'}</summary>
      <div className="story-ui-details-body">
        {renderChildren(node.children, `${pathKey}/body`)}
      </div>
    </details>
  );
}

function StoryUiField({ node }: { node: StoryUiElementNode }) {
  const ctx = useContext(StoryUiRenderContext)!;
  const id = useId();
  const fieldType = (node.attrs.type || 'text').toLowerCase();
  const name = node.attrs.name?.trim() || node.attrs.label?.trim() || id;
  const label = node.attrs.label || node.attrs.placeholder || name;
  const currentValue = Object.hasOwn(ctx.fieldValues, name)
    ? ctx.fieldValues[name]!
    : (node.attrs.value ?? '');

  if (fieldType === 'checkbox') {
    const checked = currentValue === 'true' || currentValue === '1';
    return (
      <div
        className={joinClasses('story-ui-check', lookClasses(node.attrs.look))}
        style={flexStyle(node.attrs.weight)}
      >
        <label>
          <input
            type="checkbox"
            checked={checked}
            onChange={(event) => ctx.setFieldValue(name, event.target.checked ? 'true' : 'false')}
          />
          <span>{label}</span>
        </label>
      </div>
    );
  }

  if (fieldType === 'slider' || fieldType === 'range') {
    const min = Number(node.attrs.min ?? 0);
    const max = Number(node.attrs.max ?? 100);
    const step = node.attrs.step ? Number(node.attrs.step) : undefined;
    const numeric =
      Number.isFinite(Number(currentValue)) && currentValue !== '' ? Number(currentValue) : min;
    return (
      <div
        className={joinClasses('story-ui-slider', lookClasses(node.attrs.look))}
        style={flexStyle(node.attrs.weight)}
      >
        <div className="story-ui-slider-head">
          <label htmlFor={id}>{label}</label>
          <output htmlFor={id}>{String(numeric)}</output>
        </div>
        <input
          id={id}
          type="range"
          min={min}
          max={max}
          step={step}
          value={numeric}
          onChange={(event) => ctx.setFieldValue(name, event.target.value)}
        />
      </div>
    );
  }

  if (fieldType === 'choice' || fieldType === 'select') {
    const childOptions = node.children
      .filter(
        (child): child is StoryUiElementNode => child.kind === 'element' && child.tag === 'Option'
      )
      .map((opt) => {
        const text = nodePlainText(opt.children);
        const val = opt.attrs.value || text;
        return { label: opt.attrs.label || text || val, value: val };
      });
    const attrOptions = (node.attrs.options ?? '')
      .split(/[|,]/u)
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => ({ label: item, value: item }));
    const options = childOptions.length > 0 ? childOptions : attrOptions;
    const multiple = node.attrs.multiple !== undefined && node.attrs.multiple !== 'false';
    const selected = currentValue
      ? multiple
        ? currentValue
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [currentValue]
      : [];

    const toggle = (val: string) => {
      if (!multiple) {
        ctx.setFieldValue(name, val);
      } else {
        const next = selected.includes(val)
          ? selected.filter((item) => item !== val)
          : [...selected, val];
        ctx.setFieldValue(name, next.join(','));
      }
    };

    return (
      <fieldset
        className={joinClasses('story-ui-choice', lookClasses(node.attrs.look))}
        style={flexStyle(node.attrs.weight)}
      >
        {node.attrs.label && <legend>{node.attrs.label}</legend>}
        <div className="story-ui-choice-options" data-display="chips">
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              className="story-ui-chip"
              aria-pressed={selected.includes(option.value)}
              onClick={() => toggle(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </fieldset>
    );
  }

  return (
    <div
      className={joinClasses('story-ui-field', lookClasses(node.attrs.look))}
      style={flexStyle(node.attrs.weight)}
    >
      <label htmlFor={id}>{label}</label>
      {fieldType === 'textarea' || fieldType === 'longtext' ? (
        <textarea
          id={id}
          value={currentValue}
          placeholder={node.attrs.placeholder}
          onChange={(event) => ctx.setFieldValue(name, event.target.value)}
        />
      ) : (
        <input
          id={id}
          type={fieldType === 'number' ? 'number' : fieldType === 'password' ? 'password' : 'text'}
          value={currentValue}
          placeholder={node.attrs.placeholder}
          onChange={(event) => ctx.setFieldValue(name, event.target.value)}
        />
      )}
    </div>
  );
}

function parseKeyValueItems(node: StoryUiElementNode): { label: string; value: string }[] {
  const items: { label: string; value: string }[] = [];
  for (const child of node.children) {
    if (child.kind === 'element' && child.tag === 'Item') {
      const label = child.attrs.label || child.attrs.title || '';
      const value = child.attrs.value || nodePlainText(child.children);
      if (label || value) items.push({ label, value });
    } else if (child.kind === 'text') {
      for (const line of child.text.split(/\r?\n/u)) {
        const trimmed = line.replace(/^\s*[-*•]\s*/u, '').trim();
        if (!trimmed) continue;
        const colon = trimmed.indexOf(':');
        if (colon > 0) {
          items.push({
            label: trimmed.slice(0, colon).trim(),
            value: trimmed.slice(colon + 1).trim(),
          });
        }
      }
    }
  }
  return items;
}

function parseTimelineItems(
  node: StoryUiElementNode
): { title: string; text?: string; time?: string; state?: string }[] {
  const items: { title: string; text?: string; time?: string; state?: string }[] = [];
  for (const child of node.children) {
    if (child.kind === 'element' && child.tag === 'Item') {
      const bodyText = nodePlainText(child.children);
      const title = child.attrs.title || child.attrs.label || bodyText;
      const text = child.attrs.text || (child.attrs.title ? bodyText : undefined);
      if (title) {
        items.push({
          title,
          ...(text ? { text } : {}),
          ...(child.attrs.time ? { time: child.attrs.time } : {}),
          ...(child.attrs.state ? { state: child.attrs.state } : {}),
        });
      }
    }
  }
  return items;
}

function renderNodeTree(
  nodes: readonly StoryUiNode[],
  parentPath: string,
  ctx: StoryUiRenderContextValue,
  counters: { button: number; canvas: number },
  isRootLevel = false
): ReactNode {
  return nodes.map((node, index) => {
    const pathKey = `${parentPath}/${index}`;
    if (node.kind === 'text') {
      const trimmed = node.text.trim();
      if (!trimmed) return null;
      return <MarkdownBlock key={pathKey} text={trimmed} className="story-ui-prose" />;
    }
    if (node.kind === 'canvas') {
      const cIdx = counters.canvas++;
      return <StoryUiCanvas key={pathKey} node={node} canvasIndex={cIdx} />;
    }

    const attrs = node.attrs;
    const look = lookClasses(attrs.look);
    const weightStyle = flexStyle(attrs.weight);
    const renderKids = (kids: readonly StoryUiNode[], subPath: string) =>
      renderNodeTree(kids, subPath, ctx, counters, false);
    const resolveImg = (raw: string | undefined) =>
      resolveStoryUiImageUrl(raw, ctx.imageUrls, ctx.imagePolicy);

    switch (node.tag) {
      case 'Frame': {
        const backdrop = resolveImg(attrs.backdrop);
        return (
          <section
            key={pathKey}
            className={joinClasses('story-ui-frame', look)}
            data-root={isRootLevel || undefined}
            data-kind={attrs.kind ?? 'panel'}
            data-accent={attrs.accent}
            data-surface={attrs.surface}
            data-ornament={attrs.ornament}
            data-backdrop={Boolean(backdrop) || undefined}
            style={weightStyle}
          >
            {backdrop && <img className="story-ui-frame-backdrop" src={backdrop} alt="" />}
            {(attrs.title || attrs.subtitle) && (
              <header className="story-ui-frame-head">
                {attrs.title && <span className="story-ui-frame-title">{attrs.title}</span>}
                {attrs.subtitle && (
                  <span className="story-ui-frame-subtitle">{attrs.subtitle}</span>
                )}
              </header>
            )}
            <div className="story-ui-frame-body">{renderKids(node.children, pathKey)}</div>
          </section>
        );
      }

      case 'Card':
        return (
          <div
            key={pathKey}
            className={joinClasses('story-ui-card', look)}
            data-surface={attrs.surface}
            data-accent={attrs.accent}
            style={weightStyle}
          >
            {(attrs.title || attrs.subtitle) && (
              <div className="story-ui-card-head">
                {attrs.title && <strong className="story-ui-card-title">{attrs.title}</strong>}
                {attrs.subtitle && <span className="story-ui-card-subtitle">{attrs.subtitle}</span>}
              </div>
            )}
            {renderKids(node.children, pathKey)}
          </div>
        );

      case 'Row': {
        const scroll = attrs.scroll !== undefined && attrs.scroll !== 'false';
        return (
          <div
            key={pathKey}
            className={joinClasses('story-ui-row', look)}
            data-scroll={scroll || undefined}
            style={{
              ...weightStyle,
              justifyContent: attrs.justify ? JUSTIFY[attrs.justify] : undefined,
              alignItems: attrs.align ? ALIGN[attrs.align] : undefined,
            }}
          >
            {renderKids(node.children, pathKey)}
          </div>
        );
      }

      case 'Column':
        return (
          <div
            key={pathKey}
            className={joinClasses('story-ui-column', look)}
            style={{
              ...weightStyle,
              justifyContent: attrs.justify ? JUSTIFY[attrs.justify] : undefined,
              alignItems: attrs.align ? ALIGN[attrs.align] : undefined,
            }}
          >
            {renderKids(node.children, pathKey)}
          </div>
        );

      case 'Grid': {
        const cols = Math.min(4, Math.max(1, Number.parseInt(attrs.columns ?? '2', 10) || 2));
        return (
          <div
            key={pathKey}
            className={joinClasses('story-ui-grid', look)}
            style={{ ...weightStyle, '--story-columns': cols } as CSSProperties}
          >
            {renderKids(node.children, pathKey)}
          </div>
        );
      }

      case 'Divider':
        return (
          <hr
            key={pathKey}
            className={joinClasses('story-ui-divider', look)}
            data-axis={attrs.axis ?? 'horizontal'}
          />
        );

      case 'Tabs':
        return (
          <StoryUiTabs key={pathKey} node={node} pathKey={pathKey} renderChildren={renderKids} />
        );

      case 'Details':
        return (
          <StoryUiDetails key={pathKey} node={node} pathKey={pathKey} renderChildren={renderKids} />
        );

      case 'Text': {
        const variant = attrs.variant ?? 'body';
        const text = attrs.text ?? nodePlainText(node.children);
        const shared = {
          className: joinClasses('story-ui-text', `story-ui-text-${variant}`, look),
          'data-tone': attrs.tone,
          style: {
            ...weightStyle,
            textAlign: attrs.align as CSSProperties['textAlign'],
          },
        };
        if (variant === 'body' || variant === 'quote') {
          return (
            <div key={pathKey} {...shared}>
              <MarkdownBlock text={text} className="story-ui-prose" />
            </div>
          );
        }
        if (variant === 'headline' || variant === 'display')
          return (
            <h3 key={pathKey} {...shared}>
              {text}
            </h3>
          );
        if (variant === 'title')
          return (
            <h4 key={pathKey} {...shared}>
              {text}
            </h4>
          );
        return (
          <p key={pathKey} {...shared}>
            {text}
          </p>
        );
      }

      case 'Badge':
        return (
          <span
            key={pathKey}
            className={joinClasses('story-ui-badge', look)}
            data-tone={attrs.tone}
          >
            {attrs.text || nodePlainText(node.children)}
          </span>
        );

      case 'Image': {
        const src = resolveImg(attrs.src ?? attrs.url ?? attrs.image);
        if (!src) return null;
        const rawFrame = attrs.frame as NativeFigureFrame | undefined;
        const frame = rawFrame && VALID_FIGURE_FRAMES.has(rawFrame) ? rawFrame : undefined;
        if (frame || attrs.caption) {
          return (
            <NativeFigure
              key={pathKey}
              className={joinClasses('story-ui-figure', look)}
              src={src}
              alt={attrs.alt || attrs.description || attrs.caption || ''}
              caption={attrs.caption}
              frame={frame ?? 'plain'}
              scale="md"
              fit={attrs.fit === 'cover' ? 'cover' : 'contain'}
              collapsible={false}
              style={weightStyle}
            />
          );
        }
        return (
          <img
            key={pathKey}
            className={joinClasses('story-ui-image', look)}
            src={src}
            alt={attrs.alt || attrs.description || ''}
            style={{
              ...weightStyle,
              objectFit: (attrs.fit as CSSProperties['objectFit']) ?? 'cover',
            }}
          />
        );
      }

      case 'Message': {
        const side = attrs.side ?? 'left';
        const text = attrs.text ?? nodePlainText(node.children);
        if (side === 'center') {
          return (
            <p
              key={pathKey}
              className={joinClasses('story-ui-message', look)}
              data-side="center"
              style={weightStyle}
            >
              <span>{text}</span>
            </p>
          );
        }
        const sender = attrs.sender ?? '';
        const avatar = resolveImg(attrs.avatar);
        return (
          <div
            key={pathKey}
            className={joinClasses('story-ui-message', look)}
            data-side={side}
            style={weightStyle}
          >
            {side === 'left' && (sender || avatar) && <Portrait label={sender} url={avatar} />}
            <div className="story-ui-message-main">
              {sender && <span className="story-ui-message-sender">{sender}</span>}
              <div className="story-ui-message-line">
                <p className="story-ui-bubble">{text}</p>
                {(attrs.status || attrs.time) && (
                  <span className="story-ui-message-meta">
                    {attrs.status && <span>{attrs.status}</span>}
                    {attrs.time && <time>{attrs.time}</time>}
                  </span>
                )}
              </div>
            </div>
          </div>
        );
      }

      case 'Post': {
        const variant = attrs.variant ?? 'post';
        const author = attrs.author ?? '';
        const avatar = resolveImg(attrs.avatar);
        const replies = node.children.filter(
          (child): child is StoryUiElementNode => child.kind === 'element' && child.tag === 'Post'
        );
        const bodyNodes = node.children.filter(
          (child) => !(child.kind === 'element' && child.tag === 'Post')
        );
        const byline = (author || attrs.time) && (
          <p className="story-ui-post-byline">
            {author && <span className="story-ui-post-author">{author}</span>}
            {attrs.time && <time>{attrs.time}</time>}
          </p>
        );
        return (
          <article
            key={pathKey}
            className={joinClasses('story-ui-post', look)}
            data-variant={variant}
            style={weightStyle}
          >
            {variant === 'article' ? (
              <header className="story-ui-post-head">
                {attrs.tag && <p className="story-ui-post-kicker">{attrs.tag}</p>}
                {attrs.title && <h3 className="story-ui-post-title">{attrs.title}</h3>}
                {byline}
              </header>
            ) : (
              <>
                <header className="story-ui-post-head">
                  {(author || avatar) && <Portrait label={author} url={avatar} size="small" />}
                  {byline}
                  {attrs.tag && <span className="story-ui-badge">{attrs.tag}</span>}
                </header>
                {attrs.title && <h4 className="story-ui-post-title">{attrs.title}</h4>}
              </>
            )}
            <div className="story-ui-post-body">
              {attrs.text && <MarkdownBlock text={attrs.text} className="story-ui-prose" />}
              {renderKids(bodyNodes, `${pathKey}/body`)}
            </div>
            {attrs.meta && <p className="story-ui-post-meta">{attrs.meta}</p>}
            {replies.length > 0 && (
              <div className="story-ui-post-replies">
                {renderKids(replies, `${pathKey}/replies`)}
              </div>
            )}
          </article>
        );
      }

      case 'Notice': {
        const bodyText = attrs.text ?? nodePlainText(node.children);
        return (
          <aside
            key={pathKey}
            className={joinClasses('story-ui-notice', look)}
            data-tone={attrs.tone ?? 'accent'}
            style={weightStyle}
          >
            <div>
              {attrs.title && <p className="story-ui-notice-title">{attrs.title}</p>}
              {bodyText && <MarkdownBlock text={bodyText} className="story-ui-prose" />}
            </div>
          </aside>
        );
      }

      case 'Stat': {
        const val = attrs.value ?? nodePlainText(node.children);
        return (
          <div
            key={pathKey}
            className={joinClasses('story-ui-stat', look)}
            data-tone={attrs.tone}
            style={weightStyle}
          >
            {attrs.label && <span className="story-ui-stat-label">{attrs.label}</span>}
            <span className="story-ui-stat-value">{val}</span>
            {attrs.hint && <span className="story-ui-stat-hint">{attrs.hint}</span>}
          </div>
        );
      }

      case 'Gauge': {
        const min = Number(attrs.min ?? 0);
        const max = Number(attrs.max ?? 100);
        const value = Number(attrs.value ?? 0);
        const safeMin = Number.isFinite(min) ? min : 0;
        const safeMax = Number.isFinite(max) && max !== safeMin ? max : safeMin + 100;
        const safeVal = Number.isFinite(value) ? value : safeMin;
        const ratio = Math.min(1, Math.max(0, (safeVal - safeMin) / (safeMax - safeMin)));
        const label = attrs.label ?? '';

        if (attrs.variant === 'ring') {
          const share = ratio * 100;
          return (
            <div
              key={pathKey}
              className={joinClasses('story-ui-ring', look)}
              data-tone={attrs.tone}
              style={weightStyle}
            >
              <div
                className="story-ui-ring-dial"
                role="meter"
                aria-label={label}
                aria-valuemin={safeMin}
                aria-valuemax={safeMax}
                aria-valuenow={safeVal}
              >
                <svg viewBox="0 0 42 42" aria-hidden="true" focusable="false">
                  <circle className="story-ui-ring-track" cx="21" cy="21" r="15.9155" />
                  <circle
                    className="story-ui-ring-fill"
                    cx="21"
                    cy="21"
                    r="15.9155"
                    strokeDasharray={`${share} ${100 - share}`}
                    strokeDashoffset="25"
                  />
                </svg>
                <span className="story-ui-ring-value">
                  <b>{figure(safeVal)}</b>
                  {attrs.unit && <span>{attrs.unit}</span>}
                </span>
              </div>
              {label && <span className="story-ui-ring-label">{label}</span>}
            </div>
          );
        }

        return (
          <div
            key={pathKey}
            className={joinClasses('story-ui-gauge', look)}
            data-tone={attrs.tone}
            style={weightStyle}
          >
            <div className="story-ui-gauge-head">
              <span className="story-ui-gauge-label">{label}</span>
              <span className="story-ui-gauge-value">
                <b>{figure(safeVal)}</b>
                <span>/ {figure(safeMax)}</span>
                {attrs.unit && <span>{attrs.unit}</span>}
              </span>
            </div>
            <div
              className="story-ui-gauge-track"
              role="meter"
              aria-label={label}
              aria-valuemin={safeMin}
              aria-valuemax={safeMax}
              aria-valuenow={safeVal}
            >
              <span style={{ inlineSize: `${ratio * 100}%` }} />
            </div>
          </div>
        );
      }

      case 'KeyValue': {
        const items = parseKeyValueItems(node);
        return (
          <figure
            key={pathKey}
            className={joinClasses('story-ui-keyvalue', look)}
            style={weightStyle}
          >
            {attrs.title && <figcaption>{attrs.title}</figcaption>}
            <dl>
              {items.map((item, i) => (
                <div key={i}>
                  <dt>{item.label}</dt>
                  <dd>{item.value}</dd>
                </div>
              ))}
            </dl>
          </figure>
        );
      }

      case 'Timeline': {
        const items = parseTimelineItems(node);
        const horizontal = attrs.direction === 'horizontal';
        return (
          <figure
            key={pathKey}
            className={joinClasses('story-ui-timeline', look)}
            data-direction={horizontal ? 'horizontal' : 'vertical'}
            style={weightStyle}
          >
            {attrs.title && <figcaption>{attrs.title}</figcaption>}
            <ol>
              {items.map((item, i) => (
                <li key={i} data-state={item.state}>
                  <span
                    className="story-ui-timeline-mark"
                    role={item.state ? 'img' : undefined}
                    aria-label={
                      item.state ? (KO_TIMELINE_STATE[item.state] ?? item.state) : undefined
                    }
                  />
                  <div>
                    <p className="story-ui-timeline-title">
                      <span>{item.title}</span>
                      {item.time && <time>{item.time}</time>}
                    </p>
                    {item.text && <p className="story-ui-timeline-text">{item.text}</p>}
                  </div>
                </li>
              ))}
            </ol>
          </figure>
        );
      }

      case 'Table': {
        const mdText = node.children
          .map((child) => (child.kind === 'text' ? child.text : nodePlainText([child])))
          .join('\n')
          .trim();
        return (
          <figure
            key={pathKey}
            className={joinClasses('story-ui-table-wrap', look)}
            style={weightStyle}
          >
            {attrs.title && <figcaption>{attrs.title}</figcaption>}
            <div className="story-ui-table">
              <MarkdownBlock text={mdText} className="story-ui-prose" />
            </div>
          </figure>
        );
      }

      case 'Button': {
        const cid = attrs.id?.trim() || `btn-${counters.button}`;
        counters.button++;
        const declared = ctx.declaredActions.get(cid);
        const label = declared?.label || nodePlainText(node.children) || attrs.label || '선택';
        return (
          <button
            key={pathKey}
            type="button"
            className={joinClasses('story-ui-button', look)}
            data-variant={attrs.variant ?? 'default'}
            style={weightStyle}
            onClick={() => {
              if (!declared) return;
              ctx.onAction({
                name: declared.name,
                sourceComponentId: cid,
                context: { ...declared.context },
                label,
              });
            }}
          >
            {label}
          </button>
        );
      }

      case 'Field':
        return <StoryUiField key={pathKey} node={node} />;

      default:
        // Lenient fallback for unknown tags or plain structural HTML containers
        return (
          <div key={pathKey} className={joinClasses('story-ui-generic', look)} style={weightStyle}>
            {renderKids(node.children, pathKey)}
          </div>
        );
    }
  });
}

export function StoryUiSurface({
  doc,
  imageUrls,
  imagePolicy,
  onAction,
  fieldValues,
  setFieldValue,
  uiState,
  setUiState,
}: {
  doc: StoryUiDocument;
  imageUrls?: Record<string, string>;
  imagePolicy?: StoryUiImagePolicy;
  onAction: (payload: StoryUiActionPayload) => void;
  fieldValues: Record<string, string>;
  setFieldValue: (name: string, value: string) => void;
  uiState: Map<string, unknown>;
  setUiState: (key: string, value: unknown) => void;
}) {
  const declaredActions = useMemo(() => {
    const map = new Map<string, StoryUiDeclaredAction>();
    for (const action of collectStoryUiDeclaredActions(doc).actions) {
      map.set(action.componentId, action);
    }
    return map;
  }, [doc]);

  const value = useMemo<StoryUiRenderContextValue>(
    () => ({
      imageUrls,
      imagePolicy,
      declaredActions,
      onAction,
      fieldValues,
      setFieldValue,
      uiState,
      setUiState,
    }),
    [
      imageUrls,
      imagePolicy,
      declaredActions,
      onAction,
      fieldValues,
      setFieldValue,
      uiState,
      setUiState,
    ]
  );

  const counters = { button: 0, canvas: 0 };
  return (
    <StoryUiRenderContext.Provider value={value}>
      <Fragment>{renderNodeTree(doc.nodes, 'root', value, counters, true)}</Fragment>
    </StoryUiRenderContext.Provider>
  );
}
