import { AsyncLocalStorage } from 'node:async_hooks';
import { isMainThread } from 'node:worker_threads';
import type { ViewportDependency } from '#contracts';

type ViewportScope = { dependency: ViewportDependency; parent?: ViewportScope };

const DEPENDENCY_RANK: Record<ViewportDependency, number> = {
  none: 0,
  mobile: 1,
  exact: 2,
};

const scopes = new AsyncLocalStorage<ViewportScope>();
const workerFlag = Symbol.for('uimori.native-risu.viewportDependency');

export function mergeViewportDependency(
  a: ViewportDependency,
  b: ViewportDependency
): ViewportDependency {
  return DEPENDENCY_RANK[a] >= DEPENDENCY_RANK[b] ? a : b;
}

export function isViewportDependency(value: unknown): value is ViewportDependency {
  return value === 'none' || value === 'mobile' || value === 'exact';
}

export function recordNativeRisuViewportDependency(dependency: ViewportDependency): void {
  if (dependency === 'none') return;
  if (!isMainThread) {
    const current = (globalThis as Record<symbol, unknown>)[workerFlag];
    (globalThis as Record<symbol, unknown>)[workerFlag] = isViewportDependency(current)
      ? mergeViewportDependency(current, dependency)
      : dependency;
  }
  nativeRisuViewportDependencyMarker()(dependency);
}

export function nativeRisuViewportDependencyMarker(): (dependency: ViewportDependency) => void {
  const scope = scopes.getStore();
  return (dependency) => {
    if (dependency === 'none') return;
    for (let current = scope; current; current = current.parent) {
      current.dependency = mergeViewportDependency(current.dependency, dependency);
    }
  };
}

export async function trackNativeRisuViewportDependency<T>(
  work: () => Promise<T>
): Promise<{ value: T; viewportDependency: ViewportDependency }> {
  const scope: ViewportScope = { dependency: 'none', parent: scopes.getStore() };
  const value = await scopes.run(scope, work);
  return { value, viewportDependency: scope.dependency };
}
