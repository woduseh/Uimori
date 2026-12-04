import { useEffect, useSyncExternalStore } from 'react';
import { liveStream } from './live-stream.js';

declare const __UIMORI_BUILD_ID__: string;

export type DeployedUpdateState = {
  available: boolean;
  version: string | null;
  serverBuildId: string | null;
  reason: 'build-mismatch' | 'preload-error' | null;
};

const EMPTY_STATE: DeployedUpdateState = {
  available: false,
  version: null,
  serverBuildId: null,
  reason: null,
};

export function createDeployedUpdateMonitor(initialClientBuildId: string) {
  const clientBuildId = initialClientBuildId.trim();
  const listeners = new Set<() => void>();
  let state: DeployedUpdateState = EMPTY_STATE;
  let dismissedBuildId: string | null = null;

  const emit = (next: DeployedUpdateState) => {
    if (
      state.available === next.available &&
      state.version === next.version &&
      state.serverBuildId === next.serverBuildId &&
      state.reason === next.reason
    )
      return;
    state = next;
    for (const listener of [...listeners]) listener();
  };

  return {
    clientBuildId,
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    observeBuild(info: { buildId?: string | null; version?: string | null }) {
      const serverBuildId = info.buildId?.trim() ?? '';
      if (!clientBuildId || !serverBuildId) return;
      if (serverBuildId === clientBuildId) {
        if (state.reason === 'build-mismatch') emit(EMPTY_STATE);
        return;
      }
      if (dismissedBuildId === serverBuildId && state.reason !== 'preload-error') return;
      emit({
        available: true,
        version: info.version?.trim() || null,
        serverBuildId,
        reason: state.reason === 'preload-error' ? 'preload-error' : 'build-mismatch',
      });
    },
    reportPreloadError() {
      dismissedBuildId = null;
      emit({
        available: true,
        version: state.version,
        serverBuildId: state.serverBuildId,
        reason: 'preload-error',
      });
    },
    dismiss() {
      if (state.serverBuildId) dismissedBuildId = state.serverBuildId;
      emit(EMPTY_STATE);
    },
  };
}

const runtimeBuildId = typeof __UIMORI_BUILD_ID__ === 'string' ? __UIMORI_BUILD_ID__ : '';

export const deployedUpdateMonitor = createDeployedUpdateMonitor(runtimeBuildId);

let trackingStarted = false;

export function startDeployedUpdateTracking() {
  if (trackingStarted || typeof window === 'undefined') return;
  trackingStarted = true;
  liveStream().watchBuild((build) => deployedUpdateMonitor.observeBuild(build));
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    deployedUpdateMonitor.reportPreloadError();
  });
}

export function useDeployedUpdate() {
  useEffect(() => {
    startDeployedUpdateTracking();
  }, []);
  const state = useSyncExternalStore(
    deployedUpdateMonitor.subscribe,
    deployedUpdateMonitor.snapshot,
    () => EMPTY_STATE
  );
  return {
    ...state,
    dismiss: deployedUpdateMonitor.dismiss,
  };
}
