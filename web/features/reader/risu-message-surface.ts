import type { AlignmentBlockInput, AlignmentHints } from '../../../core/anchor-alignment.js';
import {
  insertSlotAtPoint,
  listSafeInsertionBoundaries,
  resolveBlockElementsInDom,
  resolveDomIllustrationSlots,
  type DomIllustrationTarget,
  type DomSlotFailureReason,
  type SafeBoundaryCandidate,
} from '../../lib/dom-anchor-resolver.js';
import { createReadingDecorator } from './reading-dom.js';
import type { ReadabilitySettings } from './reading-preferences.js';
import { attachRisuFixedChromeAvoidance } from './risu-fixed-chrome-avoidance.js';
import { risuActionKey, type PreparedRisuMessage } from './risu-message.js';
import surfaceCss from './risu-message-surface.css?inline';
import { themeMessageSheet, wrapMessageThemeLayer } from '../settings/theme-message-style.js';

export type RisuAction = (
  kind: 'trigger' | 'button' | 'form',
  name: string,
  payload?: { data?: Record<string, string | string[]>; triggerId?: string }
) => Promise<void> | Promise<undefined | { unchanged: true }>;
export type RisuActionState = { busy: boolean; issue: string | null };
export type IllustrationSlotStatus =
  | { status: 'placed' }
  | { status: 'failed'; reason: DomSlotFailureReason };
export type IllustrationSlotResolution = Record<string, IllustrationSlotStatus>;

const styles = new WeakMap<Document, CSSStyleSheet>();

type CardControl = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLDetailsElement;
function authoredControls(content: HTMLElement) {
  const controls = new Map<string, { node: CardControl; defaults: string }>();
  const duplicates = new Set<string>();
  let anonymousDetailsIndex = 0;
  for (const node of content.querySelectorAll<CardControl>('input,textarea,select,details')) {
    const id = node.id || node.getAttribute('risu-id');
    const name = node.getAttribute('name');
    const isAnonDetails = !id && !name && node instanceof HTMLDetailsElement;
    if (!id && !name && !isAnonDetails) continue;
    if (node instanceof HTMLInputElement && node.type === 'file') continue;
    const key = JSON.stringify([
      node.tagName,
      id
        ? ['id', id]
        : name
          ? ['name', name]
          : [
              'details',
              anonymousDetailsIndex++,
              node.querySelector('summary')?.textContent?.trim() ?? '',
            ],
      node instanceof HTMLInputElement ? node.type : '',
      node instanceof HTMLInputElement && (node.type === 'radio' || node.type === 'checkbox')
        ? node.value
        : '',
    ]);
    const defaults = JSON.stringify(
      node instanceof HTMLInputElement
        ? [node.defaultValue, node.defaultChecked]
        : node instanceof HTMLTextAreaElement
          ? node.defaultValue
          : node instanceof HTMLSelectElement
            ? [
                node.multiple,
                [...node.options].map((option) => [option.value, option.defaultSelected]),
              ]
            : node.open
    );
    if (controls.has(key) || duplicates.has(key)) {
      controls.delete(key);
      duplicates.add(key);
    } else controls.set(key, { node, defaults });
  }
  return controls;
}

function rememberControls(previous: ReturnType<typeof authoredControls>, focused: Element | null) {
  const snapshots = [...previous].map(([key, saved]) => ({
    key,
    ...saved,
    value:
      saved.node instanceof HTMLInputElement || saved.node instanceof HTMLTextAreaElement
        ? saved.node.value
        : '',
    checked: saved.node instanceof HTMLInputElement ? saved.node.checked : false,
    selected:
      saved.node instanceof HTMLSelectElement
        ? [...saved.node.options].map((option) => option.selected)
        : null,
    open: saved.node instanceof HTMLDetailsElement ? saved.node.open : false,
    scrollTop: saved.node.scrollTop,
    scrollLeft: saved.node.scrollLeft,
    selection:
      saved.node instanceof HTMLInputElement || saved.node instanceof HTMLTextAreaElement
        ? ([
            saved.node.selectionStart,
            saved.node.selectionEnd,
            saved.node.selectionDirection,
          ] as const)
        : null,
  }));
  return (next: ReturnType<typeof authoredControls>) => {
    for (const saved of snapshots) {
      const { key } = saved;
      const replacement = next.get(key);
      if (!replacement || replacement.defaults !== saved.defaults) continue;
      const old = saved.node;
      const node = replacement.node;
      if (old instanceof HTMLInputElement && node instanceof HTMLInputElement) {
        node.value = saved.value;
        node.checked = saved.checked;
      } else if (old instanceof HTMLTextAreaElement && node instanceof HTMLTextAreaElement) {
        node.value = saved.value;
      } else if (
        old instanceof HTMLSelectElement &&
        node instanceof HTMLSelectElement &&
        saved.selected
      ) {
        saved.selected.forEach((selected, index) => {
          if (node.options[index]) node.options[index].selected = selected;
        });
      } else if (old instanceof HTMLDetailsElement && node instanceof HTMLDetailsElement) {
        node.open = saved.open;
      }
      if (old === focused) {
        node.focus({ preventScroll: true });
        if (
          (old instanceof HTMLInputElement || old instanceof HTMLTextAreaElement) &&
          (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) &&
          saved.selection?.[0] !== null &&
          saved.selection
        ) {
          node.setSelectionRange(
            saved.selection[0],
            saved.selection[1],
            saved.selection[2] ?? undefined
          );
        }
      }
      node.scrollTop = saved.scrollTop;
      node.scrollLeft = saved.scrollLeft;
    }
  };
}

const elementAttributesGetter =
  typeof Element !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Element.prototype, 'attributes')?.get
    : undefined;
const elementTagNameGetter =
  typeof Element !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')?.get
    : undefined;
const nodeFirstChildGetter =
  typeof Node !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Node.prototype, 'firstChild')?.get
    : undefined;
const nodeNextSiblingGetter =
  typeof Node !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Node.prototype, 'nextSibling')?.get
    : undefined;
const nodeTypeGetter =
  typeof Node !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Node.prototype, 'nodeType')?.get
    : undefined;
const nodeNameGetter =
  typeof Node !== 'undefined'
    ? Object.getOwnPropertyDescriptor(Node.prototype, 'nodeName')?.get
    : undefined;

const getFirstChild = (node: Node): ChildNode | null =>
  (nodeFirstChildGetter ? nodeFirstChildGetter.call(node) : node.firstChild) as ChildNode | null;
const getNextSibling = (node: Node): ChildNode | null =>
  (nodeNextSiblingGetter ? nodeNextSiblingGetter.call(node) : node.nextSibling) as ChildNode | null;
const getNodeType = (node: Node): number =>
  Number(nodeTypeGetter ? nodeTypeGetter.call(node) : node.nodeType);
const getNodeName = (node: Node): string =>
  String(nodeNameGetter ? nodeNameGetter.call(node) : node.nodeName);
const getTagName = (el: Element): string =>
  String(elementTagNameGetter ? elementTagNameGetter.call(el) : el.tagName);

function getElementAttributes(el: Element): Attr[] {
  const map = elementAttributesGetter ? elementAttributesGetter.call(el) : el.attributes;
  return map ? [...(map as NamedNodeMap)] : [];
}

function syncAttributes(target: Element, source: Element) {
  for (const attr of getElementAttributes(target)) {
    if (!Element.prototype.hasAttribute.call(source, attr.name)) {
      Element.prototype.removeAttribute.call(target, attr.name);
    }
  }
  for (const attr of getElementAttributes(source)) {
    if (Element.prototype.getAttribute.call(target, attr.name) !== attr.value) {
      Element.prototype.setAttribute.call(target, attr.name, attr.value);
    }
  }
}

function morphChildren(target: Node, source: Node, preserveControls: boolean) {
  let targetChild = getFirstChild(target);
  let sourceChild = getFirstChild(source);
  while (sourceChild) {
    const nextSource = getNextSibling(sourceChild);
    if (!targetChild) {
      Node.prototype.appendChild.call(target, sourceChild);
      sourceChild = nextSource;
      continue;
    }
    if (
      targetChild instanceof Element &&
      (Element.prototype.hasAttribute.call(targetChild, 'data-uimori-illustration-slot') ||
        Element.prototype.hasAttribute.call(targetChild, 'data-uimori-pin-picker'))
    ) {
      targetChild = getNextSibling(targetChild);
      continue;
    }
    if (
      getNodeType(targetChild) === getNodeType(sourceChild) &&
      getNodeName(targetChild) === getNodeName(sourceChild)
    ) {
      if (getNodeType(targetChild) === Node.TEXT_NODE) {
        if (targetChild.textContent !== sourceChild.textContent)
          targetChild.textContent = sourceChild.textContent;
      } else if (targetChild instanceof Element && sourceChild instanceof Element) {
        if (getTagName(targetChild) === 'STYLE') {
          if (targetChild.textContent !== sourceChild.textContent)
            targetChild.textContent = sourceChild.textContent;
        } else if (
          Element.prototype.hasAttribute.call(targetChild, 'data-uimori-story-ui') &&
          Element.prototype.getAttribute.call(targetChild, 'data-uimori-story-ui') ===
            Element.prototype.getAttribute.call(sourceChild, 'data-uimori-story-ui')
        ) {
          syncAttributes(targetChild, sourceChild);
        } else {
          const wasOpen = targetChild instanceof HTMLDetailsElement ? targetChild.open : false;
          const hadOpenAttr = Element.prototype.hasAttribute.call(targetChild, 'open');
          const hadCheckedAttr =
            targetChild instanceof HTMLInputElement
              ? Element.prototype.hasAttribute.call(targetChild, 'checked')
              : false;
          const hadValueAttr =
            targetChild instanceof HTMLInputElement
              ? Element.prototype.getAttribute.call(targetChild, 'value')
              : null;
          const hadSelectedAttr =
            targetChild instanceof HTMLOptionElement
              ? Element.prototype.hasAttribute.call(targetChild, 'selected')
              : false;
          const prevTextareaDefault =
            targetChild instanceof HTMLTextAreaElement ? targetChild.defaultValue : null;
          const nextTextareaDefault =
            sourceChild instanceof HTMLTextAreaElement ? sourceChild.defaultValue : null;

          syncAttributes(targetChild, sourceChild);

          if (
            targetChild instanceof HTMLDetailsElement &&
            preserveControls &&
            wasOpen &&
            !hadOpenAttr &&
            !Element.prototype.hasAttribute.call(sourceChild, 'open')
          ) {
            targetChild.open = true;
          }

          if (targetChild instanceof HTMLInputElement && sourceChild instanceof HTMLInputElement) {
            if (targetChild.type === 'checkbox' || targetChild.type === 'radio') {
              const willChecked = Element.prototype.hasAttribute.call(sourceChild, 'checked');
              if (!preserveControls || willChecked || hadCheckedAttr) {
                targetChild.checked = willChecked;
              }
            } else if (targetChild.type !== 'file') {
              const willValueAttr = Element.prototype.getAttribute.call(sourceChild, 'value');
              if (!preserveControls || hadValueAttr !== willValueAttr) {
                targetChild.value = sourceChild.defaultValue;
              }
            }
          } else if (
            targetChild instanceof HTMLOptionElement &&
            sourceChild instanceof HTMLOptionElement
          ) {
            const willSelected = Element.prototype.hasAttribute.call(sourceChild, 'selected');
            if (!preserveControls || hadSelectedAttr !== willSelected) {
              targetChild.selected = willSelected;
            }
          }

          morphChildren(targetChild, sourceChild, preserveControls);

          if (
            targetChild instanceof HTMLTextAreaElement &&
            nextTextareaDefault !== null &&
            (!preserveControls || prevTextareaDefault !== nextTextareaDefault)
          ) {
            targetChild.value = nextTextareaDefault;
          }
        }
      }
      targetChild = getNextSibling(targetChild);
    } else {
      const nextTarget = getNextSibling(targetChild);
      Node.prototype.replaceChild.call(target, sourceChild, targetChild);
      targetChild = nextTarget;
    }
    sourceChild = nextSource;
  }
  while (targetChild) {
    const nextTarget = getNextSibling(targetChild);
    if (
      !(
        targetChild instanceof Element &&
        (Element.prototype.hasAttribute.call(targetChild, 'data-uimori-illustration-slot') ||
          Element.prototype.hasAttribute.call(targetChild, 'data-uimori-pin-picker'))
      )
    ) {
      Node.prototype.removeChild.call(target, targetChild);
    }
    targetChild = nextTarget;
  }
}

export function mountRisuMessageSurface(
  host: HTMLElement,
  initial: PreparedRisuMessage,
  onState: (state: RisuActionState) => void
) {
  let prepared = initial;
  const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  let sheet = styles.get(host.ownerDocument);
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(surfaceCss);
    styles.set(host.ownerDocument, sheet);
  }
  let localThemeSheet: CSSStyleSheet | null = null;
  let customThemeCss: string | undefined;
  root.adoptedStyleSheets = [sheet, themeMessageSheet(host.ownerDocument)];
  const authorStyle = document.createElement('style');
  authorStyle.textContent = prepared.css;
  const content = document.createElement('div');
  content.className = 'risu-message-content';
  content.dataset.risuDisabled = 'true';
  content.innerHTML = prepared.html;
  const installStoryUiSlots = () => {
    for (const node of content.querySelectorAll<HTMLElement>('div[data-uimori-story-ui]')) {
      if (node.childElementCount || (node.textContent ?? '').trim()) continue;
      const index = node.dataset.uimoriStoryUi ?? '';
      if (!/^(?:0|[1-9]\d*)$/u.test(index) || !Number.isSafeInteger(Number(index))) continue;
      const slot = document.createElement('slot');
      slot.name = `story-ui-${index}`;
      slot.setAttribute('data-uimori-story-ui-slot', index);
      node.replaceChildren(slot);
    }
  };
  installStoryUiSlots();
  root.replaceChildren(authorStyle, content);
  const chatRoot = () => content.querySelector<HTMLElement>('.risu-chat-text') ?? content;
  const slots = new Map<string, { slot: HTMLSlotElement; anchorNode: Node }>();
  const pinButtons: HTMLButtonElement[] = [];
  let pinCandidates: SafeBoundaryCandidate[] = [];
  let pinSelectHandler:
    | ((choice: { boundaryIndex: number; endExcerpt: string }) => void)
    | undefined;
  let pinModeActive = false;
  let controls = authoredControls(content);
  let reading = createReadingDecorator(content);
  let action: RisuAction | undefined;
  let disabled = true;
  let locked = false;
  let revision = '';
  let generation = 0;
  let alive = true;
  const clearPinButtons = () => {
    for (const button of pinButtons) button.remove();
    pinButtons.length = 0;
    pinCandidates = [];
  };
  const renderPinButtons = () => {
    clearPinButtons();
    if (!pinModeActive) return;
    pinCandidates = listSafeInsertionBoundaries(chatRoot());
    for (const candidate of pinCandidates) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('data-uimori-pin-picker', String(candidate.index));
      button.textContent = '여기에 삽화 놓기';
      button.setAttribute(
        'aria-label',
        candidate.previewText ? `‘${candidate.previewText}’ 아래에 삽화 놓기` : '여기에 삽화 놓기'
      );
      insertSlotAtPoint(candidate.insertion, button);
      pinButtons.push(button);
    }
  };
  const setDisabled = () => {
    content.dataset.risuDisabled = String(disabled || locked);
  };
  const runAction = (
    kind: 'trigger' | 'button' | 'form',
    name: string,
    payload?: Parameters<RisuAction>[2]
  ) => {
    if (!action || disabled || locked || !prepared.actions.has(risuActionKey(kind, name))) return;
    const execute = action;
    const current = generation;
    locked = true;
    setDisabled();
    onState({ busy: true, issue: null });
    void Promise.resolve()
      .then(async () => {
        if (alive && current === generation) return await execute(kind, name, payload);
      })
      .then((result) => {
        if (!result || !result.unchanged || !alive || current !== generation) return;
        locked = false;
        setDisabled();
        onState({ busy: false, issue: null });
      })
      .catch(() => {
        if (!alive || current !== generation) return;
        locked = false;
        setDisabled();
        onState({ busy: false, issue: '봇의 선택을 반영하지 못했어요. 다시 시도해 주세요.' });
      });
  };
  const click = (event: Event) => {
    const node = event.target instanceof Element ? event.target : null;
    const pinButton = node
      ? Element.prototype.closest.call(node, 'button[data-uimori-pin-picker]')
      : null;
    if (pinButton && content.contains(pinButton)) {
      event.preventDefault();
      event.stopPropagation();
      const idx = Number(pinButton.getAttribute('data-uimori-pin-picker'));
      const candidate = Number.isInteger(idx) ? pinCandidates[idx] : undefined;
      if (candidate && pinSelectHandler) {
        pinSelectHandler({
          boundaryIndex: candidate.index,
          endExcerpt: candidate.endExcerpt,
        });
      }
      return;
    }
    const target = node ? Element.prototype.closest.call(node, '[risu-trigger],[risu-btn]') : null;
    if (!target || !content.contains(target)) return;
    event.preventDefault();
    event.stopPropagation();
    const kind = Element.prototype.hasAttribute.call(target, 'risu-trigger') ? 'trigger' : 'button';
    const name =
      Element.prototype.getAttribute.call(
        target,
        kind === 'trigger' ? 'risu-trigger' : 'risu-btn'
      ) ?? '';
    const triggerId =
      kind === 'trigger' ? Element.prototype.getAttribute.call(target, 'risu-id') : null;
    runAction(kind, name, triggerId ? { triggerId } : undefined);
  };
  const submit = (event: Event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !content.contains(form)) return;
    event.preventDefault();
    event.stopPropagation();
    const name = Element.prototype.getAttribute.call(form, 'risu-form') ?? '';
    if (!action || disabled || locked || !prepared.actions.has(risuActionKey('form', name))) return;
    const submitter = event instanceof SubmitEvent ? event.submitter : null;
    const data: Record<string, string | string[]> = Object.create(null);
    for (const [key, value] of new FormData(form, submitter)) {
      if (typeof value !== 'string') {
        if (!value.name) continue;
        onState({
          busy: false,
          issue: '봇 양식에서는 파일을 보낼 수 없어요. 파일 선택을 해제해 주세요.',
        });
        return;
      }
      if (!Object.hasOwn(data, key)) data[key] = value;
      else if (Array.isArray(data[key])) (data[key] as string[]).push(value);
      else data[key] = [data[key] as string, value];
    }
    runAction('form', name, { data });
  };
  root.addEventListener('click', click, true);
  root.addEventListener('submit', submit, true);
  const fixedAvoidance = attachRisuFixedChromeAvoidance(host, root, authorStyle, content);
  return {
    root,
    content,
    updateMessage(next: PreparedRisuMessage, preserveControls: boolean) {
      fixedAvoidance.prepareForUpdate();
      const cssChanged = prepared.css !== next.css;
      authorStyle.textContent = next.css;
      if (!preserveControls || prepared.html !== next.html) {
        reading.clear();
        const restore = preserveControls
          ? rememberControls(controls, root.activeElement)
          : undefined;
        const template = document.createElement('template');
        template.innerHTML = next.html;
        morphChildren(content, template.content, preserveControls);
        installStoryUiSlots();
        const nextControls = authoredControls(content);
        restore?.(nextControls);
        controls = nextControls;
        for (const [key, entry] of slots) {
          if (!entry.slot.isConnected || !entry.anchorNode.isConnected) {
            entry.slot.remove();
            slots.delete(key);
          }
        }
        clearPinButtons();
        reading = createReadingDecorator(content);
        if (pinModeActive) renderPinButtons();
      } else if (cssChanged) {
        reading.remeasure();
      }
      prepared = next;
      fixedAvoidance.refreshAfterUpdate();
    },
    setPinMode(
      active: boolean,
      onSelect?: (choice: { boundaryIndex: number; endExcerpt: string }) => void
    ) {
      pinSelectHandler = onSelect;
      if (pinModeActive === active) return;
      pinModeActive = active;
      renderPinButtons();
    },
    resolveIllustrations(
      blocks: readonly AlignmentBlockInput[],
      targets: readonly DomIllustrationTarget[],
      hints?: AlignmentHints
    ): IllustrationSlotResolution {
      if (!targets.length) {
        for (const { slot } of slots.values()) slot.remove();
        slots.clear();
        return {};
      }
      const scope = chatRoot();
      const resolved = resolveDomIllustrationSlots(scope, blocks, targets, hints);
      const resolution: IllustrationSlotResolution = {};
      const desired = new Map<
        string,
        {
          anchor: string;
          anchorNode: Node;
          point: Extract<
            typeof resolved extends Map<string, infer V> ? V : never,
            { status: 'placed' }
          >['insertion'];
        }
      >();

      for (const target of targets) {
        const result = resolved.get(target.key);
        if (result?.status === 'placed') {
          resolution[target.key] = { status: 'placed' };
          const anchorNode =
            result.insertion.kind === 'after-br' ? result.insertion.br : result.insertion.element;
          desired.set(target.key, {
            anchor: target.anchor,
            anchorNode,
            point: result.insertion,
          });
        } else {
          resolution[target.key] = {
            status: 'failed',
            reason: result?.status === 'failed' ? result.reason : 'not-in-dom',
          };
        }
      }

      for (const [key, existing] of slots) {
        const next = desired.get(key);
        if (!next || existing.anchorNode !== next.anchorNode || !existing.slot.isConnected) {
          existing.slot.remove();
          slots.delete(key);
        }
      }

      const lastInsertedAt = new Map<Node, ChildNode>();
      for (const [key, item] of desired) {
        const existing = slots.get(key);
        if (existing && existing.anchorNode === item.anchorNode && existing.slot.isConnected) {
          existing.slot.setAttribute('data-uimori-illustration-slot', item.anchor);
          lastInsertedAt.set(item.anchorNode, existing.slot);
          continue;
        }
        const slot = document.createElement('slot');
        slot.name = `illustration-${key}`;
        slot.setAttribute('data-uimori-illustration-slot', item.anchor);
        const previousAtSame = lastInsertedAt.get(item.anchorNode);
        if (previousAtSame) previousAtSame.after(slot);
        else insertSlotAtPoint(item.point, slot);
        slots.set(key, { slot, anchorNode: item.anchorNode });
        lastInsertedAt.set(item.anchorNode, slot);
      }

      return resolution;
    },
    measureBlocks(blocks: readonly AlignmentBlockInput[], hints?: AlignmentHints) {
      return resolveBlockElementsInDom(chatRoot(), blocks, hints);
    },
    listSafeBoundaries(): SafeBoundaryCandidate[] {
      return listSafeInsertionBoundaries(chatRoot());
    },
    updateAction(next: { action: RisuAction; disabled: boolean; revision: string }) {
      action = next.action;
      disabled = next.disabled;
      if (revision !== next.revision) {
        revision = next.revision;
        generation++;
        locked = false;
        onState({ busy: false, issue: null });
      }
      setDisabled();
    },
    updateReading(settings: ReadabilitySettings) {
      if (settings.lineHeight === null) content.style.removeProperty('--reading-line-height');
      else content.style.setProperty('--reading-line-height', String(settings.lineHeight));
      if (settings.paragraphSpacing === null) {
        content.style.removeProperty('--reading-paragraph-gap');
        delete content.dataset.uimoriSpacing;
      } else {
        content.style.setProperty('--reading-paragraph-gap', `${settings.paragraphSpacing}em`);
        content.dataset.uimoriSpacing = 'custom';
      }
      reading.update(settings);
    },
    updateThemeCss(css: string | undefined) {
      if (css === customThemeCss) return;
      customThemeCss = css;
      if (css === undefined) {
        root.adoptedStyleSheets = [sheet, themeMessageSheet(host.ownerDocument)];
        fixedAvoidance.refreshAfterUpdate('');
        reading.remeasure();
        return;
      }
      if (!localThemeSheet) localThemeSheet = new CSSStyleSheet();
      localThemeSheet.replaceSync(wrapMessageThemeLayer(css));
      root.adoptedStyleSheets = [sheet, localThemeSheet];
      fixedAvoidance.refreshAfterUpdate(css);
      reading.remeasure();
    },
    destroy() {
      alive = false;
      generation++;
      reading.clear();
      fixedAvoidance.destroy();
      root.removeEventListener('click', click, true);
      root.removeEventListener('submit', submit, true);
    },
  };
}
