import { themeBodyScroll } from '../settings/theme-body-scroll.js';

const SCROLL_KEYS = new Set(['PageDown', 'PageUp', 'Home', 'End', 'ArrowDown', 'ArrowUp', ' ']);
const EDITABLE = 'input,textarea,select,[contenteditable]';

type SceneInteraction = {
  onInteract: () => void;
  onVisibilityChange: (visible: boolean) => void;
  toggleTranslation: () => void;
};

type SceneEntry = SceneInteraction & {
  node: HTMLElement;
  visible: boolean;
};

type ScrollportHub = {
  entries: Map<HTMLElement, SceneEntry>;
  observer: IntersectionObserver;
  teardown: () => void;
};

const hubs = new WeakMap<HTMLElement, ScrollportHub>();

function getOrCreateHub(scrollport: HTMLElement): ScrollportHub {
  const existing = hubs.get(scrollport);
  if (existing) return existing;

  const entries = new Map<HTMLElement, SceneEntry>();
  const observer = new IntersectionObserver(
    (records) => {
      for (const record of records) {
        const entry = entries.get(record.target as HTMLElement);
        if (entry) {
          entry.visible = record.isIntersecting;
          entry.onVisibilityChange(record.isIntersecting);
        }
      }
    },
    { root: scrollport }
  );

  const markVisible = () => {
    for (const entry of entries.values()) {
      if (entry.visible) entry.onInteract();
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      SCROLL_KEYS.has(event.key) &&
      !(event.target instanceof Element && event.target.closest(EDITABLE))
    ) {
      markVisible();
    }
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.target === scrollport) {
      markVisible();
      return;
    }
    for (const entry of entries.values()) {
      if (entry.visible && event.target === themeBodyScroll(entry.node)) {
        entry.onInteract();
      }
    }
  };

  const onSelectionChange = () => {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    for (const { node, onInteract } of entries.values()) {
      if (node.contains(range.startContainer) || node.contains(range.endContainer)) onInteract();
    }
  };

  scrollport.addEventListener('wheel', markVisible, { passive: true });
  scrollport.addEventListener('touchmove', markVisible, { passive: true });
  scrollport.addEventListener('keydown', onKeyDown);
  scrollport.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('selectionchange', onSelectionChange);

  const hub: ScrollportHub = {
    entries,
    observer,
    teardown: () => {
      observer.disconnect();
      scrollport.removeEventListener('wheel', markVisible);
      scrollport.removeEventListener('touchmove', markVisible);
      scrollport.removeEventListener('keydown', onKeyDown);
      scrollport.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('selectionchange', onSelectionChange);
      hubs.delete(scrollport);
    },
  };
  hubs.set(scrollport, hub);
  return hub;
}

export function registerSceneInteraction(
  scrollport: HTMLElement,
  node: HTMLElement,
  handlers: SceneInteraction
): () => void {
  const hub = getOrCreateHub(scrollport);
  const entry: SceneEntry = { node, ...handlers, visible: false };
  hub.entries.set(node, entry);
  hub.observer.observe(node);
  return () => {
    hub.observer.unobserve(node);
    hub.entries.delete(node);
    if (hub.entries.size === 0) hub.teardown();
  };
}

export function toggleSceneTranslation(scrollport: HTMLElement | null, sourceId: string) {
  if (!scrollport) return;
  const source = document.getElementById('source-' + sourceId);
  if (source) hubs.get(scrollport)?.entries.get(source)?.toggleTranslation();
}
