import { useLayoutEffect, type RefObject } from 'react';

export type WorkspaceChromeInsets = {
  top: number;
  right: number;
  bottom: number;
  left: number;
};

export const WORKSPACE_CHROME_INSETS_EVENT = 'uimori:chrome-insets';

const ZERO_INSETS: WorkspaceChromeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
type CachedLayout = { insets: WorkspaceChromeInsets; width: number; height: number };
const cachedLayout = new WeakMap<HTMLElement, CachedLayout>();

function sameInsets(a: WorkspaceChromeInsets, b: WorkspaceChromeInsets): boolean {
  return a.top === b.top && a.right === b.right && a.bottom === b.bottom && a.left === b.left;
}

function viewportSize(workspace: HTMLElement) {
  const docEl = workspace.ownerDocument.documentElement;
  const win = workspace.ownerDocument.defaultView;
  return {
    width: docEl.clientWidth || win?.innerWidth || 0,
    height: docEl.clientHeight || win?.innerHeight || 0,
  };
}

export function measureWorkspaceChromeInsets(workspace: HTMLElement): WorkspaceChromeInsets {
  if (workspace.hidden) return cachedLayout.get(workspace)?.insets ?? ZERO_INSETS;
  const stage = workspace.querySelector<HTMLElement>('.reader-stage');
  if (!stage) return ZERO_INSETS;
  const rect = stage.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return cachedLayout.get(workspace)?.insets ?? ZERO_INSETS;
  }
  const viewport = viewportSize(workspace);
  return {
    top: Math.max(0, Math.round(rect.top)),
    right: Math.max(0, Math.round(viewport.width - rect.right)),
    bottom: Math.max(0, Math.round(viewport.height - rect.bottom)),
    left: Math.max(0, Math.round(rect.left)),
  };
}

const CHROME_INSET_TARGETS = '.risu-message-surface, .work-stage-layer';

export function writeChromeInsetsToElement(element: HTMLElement, insets: WorkspaceChromeInsets) {
  element.style.setProperty('--uimori-chrome-top', `${insets.top}px`);
  element.style.setProperty('--uimori-chrome-right', `${insets.right}px`);
  element.style.setProperty('--uimori-chrome-bottom', `${insets.bottom}px`);
  element.style.setProperty('--uimori-chrome-left', `${insets.left}px`);
}

function applyWorkspaceChromeInsets(
  workspace: HTMLElement,
  insets: WorkspaceChromeInsets,
  notify = true
) {
  const previous = cachedLayout.get(workspace);
  const viewport = viewportSize(workspace);
  const insetsChanged = !previous || !sameInsets(previous.insets, insets);
  const viewportChanged =
    !previous || previous.width !== viewport.width || previous.height !== viewport.height;
  if (!insetsChanged && !viewportChanged) return;
  cachedLayout.set(workspace, { insets, width: viewport.width, height: viewport.height });
  if (insetsChanged) {
    // Scope --uimori-chrome-* strictly to Shadow DOM / stage consumers instead of
    // mutating inherited custom properties on .story-workspace (which would force
    // style recalculation across thousands of native prose nodes).
    for (const target of workspace.querySelectorAll<HTMLElement>(CHROME_INSET_TARGETS)) {
      writeChromeInsetsToElement(target, insets);
    }
  }
  if (notify) {
    workspace.dispatchEvent(
      new CustomEvent<WorkspaceChromeInsets>(WORKSPACE_CHROME_INSETS_EVENT, { detail: insets })
    );
  }
}

export function readWorkspaceChromeInsets(workspace: HTMLElement): WorkspaceChromeInsets {
  const cached = cachedLayout.get(workspace);
  if (cached) return cached.insets;
  const measured = measureWorkspaceChromeInsets(workspace);
  applyWorkspaceChromeInsets(workspace, measured, false);
  return measured;
}

export function useWorkspaceChromeInsets(
  workspaceRef: RefObject<HTMLElement | null>,
  active: boolean,
  layoutKey = ''
) {
  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace) return;
    if (!active) {
      applyWorkspaceChromeInsets(workspace, ZERO_INSETS);
      return;
    }

    let frame = 0;
    const sync = () => {
      frame = 0;
      applyWorkspaceChromeInsets(workspace, measureWorkspaceChromeInsets(workspace));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(sync);
    };

    const resizeObserver =
      typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    const observed = new Set<Element>();
    const syncObservedChildren = () => {
      if (!resizeObserver) return;
      const targets = new Set<Element>([workspace, ...workspace.children]);
      for (const el of observed) {
        if (!targets.has(el)) {
          resizeObserver.unobserve(el);
          observed.delete(el);
        }
      }
      for (const el of targets) {
        if (!observed.has(el)) {
          resizeObserver.observe(el);
          observed.add(el);
        }
      }
    };

    syncObservedChildren();
    sync();

    const mutationObserver =
      typeof MutationObserver === 'function'
        ? new MutationObserver(() => {
            syncObservedChildren();
            schedule();
          })
        : null;
    mutationObserver?.observe(workspace, { childList: true });

    const win = workspace.ownerDocument.defaultView;
    win?.addEventListener('resize', schedule);
    win?.visualViewport?.addEventListener('resize', schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
      win?.removeEventListener('resize', schedule);
      win?.visualViewport?.removeEventListener('resize', schedule);
    };
  }, [workspaceRef, active]);

  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace || !active || !layoutKey) return;
    applyWorkspaceChromeInsets(workspace, measureWorkspaceChromeInsets(workspace));
  }, [workspaceRef, active, layoutKey]);
}
