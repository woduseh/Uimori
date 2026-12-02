import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { toUiMessage } from './api-errors.js';

export type ActionState =
  | { readonly status: 'idle'; readonly error: null }
  | { readonly status: 'pending'; readonly error: null }
  | { readonly status: 'error'; readonly error: string };

export type ActionErrorFormatter = (cause: unknown) => string;

export type ActionRunOptions = {
  fallbackError?: string;
  formatError?: ActionErrorFormatter;
  onError?: (message: string, cause: unknown) => void;
  rethrow?: boolean;
};

export type UseActionOptions = Omit<ActionRunOptions, 'rethrow'>;

export type ActionController = {
  readonly getSnapshot: () => ActionState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly mount: () => () => void;
  readonly isMounted: () => boolean;
  readonly isRunning: () => boolean;
  readonly run: <T>(
    work: () => Promise<T> | T,
    options?: ActionRunOptions
  ) => Promise<T | undefined>;
  readonly fail: (message: string) => void;
  readonly reset: () => void;
};

export type ActionHandle = {
  readonly state: ActionState;
  readonly status: ActionState['status'];
  readonly busy: boolean;
  readonly error: string | null;
  readonly isMounted: () => boolean;
  readonly isRunning: () => boolean;
  readonly run: <T>(
    work: () => Promise<T> | T,
    options?: ActionRunOptions
  ) => Promise<T | undefined>;
  readonly fail: (message: string) => void;
  readonly reset: () => void;
};

const IDLE_STATE: ActionState = Object.freeze({ status: 'idle', error: null });
const PENDING_STATE: ActionState = Object.freeze({ status: 'pending', error: null });

export function createActionController(): ActionController {
  let state: ActionState = IDLE_STATE;
  let inFlight = false;
  let mounted = true;
  let dirtyWhileUnmounted = false;
  let deferredError: string | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    if (!mounted) {
      dirtyWhileUnmounted = true;
      return;
    }
    for (const listener of [...listeners]) listener();
  };

  const setState = (next: ActionState) => {
    if (state.status === next.status && state.error === next.error) return;
    state = next;
    emit();
  };

  const formatMessage = (cause: unknown, options?: ActionRunOptions): string => {
    if (options?.formatError) {
      try {
        return options.formatError(cause);
      } catch {
        return toUiMessage(cause, options.fallbackError);
      }
    }
    return toUiMessage(cause, options?.fallbackError);
  };

  async function run<T>(
    work: () => Promise<T> | T,
    options?: ActionRunOptions
  ): Promise<T | undefined> {
    if (inFlight) return undefined;
    inFlight = true;
    deferredError = null;
    setState(PENDING_STATE);

    let succeeded = false;
    let caughtError: unknown;
    let result: T | undefined;
    try {
      result = await work();
      succeeded = true;
    } catch (cause) {
      caughtError = cause;
    } finally {
      inFlight = false;
    }

    if (succeeded) {
      const nextError = deferredError;
      deferredError = null;
      setState(nextError !== null ? { status: 'error', error: nextError } : IDLE_STATE);
      return result;
    }

    deferredError = null;
    const message = formatMessage(caughtError, options);
    setState({ status: 'error', error: message });
    if (mounted) options?.onError?.(message, caughtError);
    if (options?.rethrow) throw caughtError;
    return undefined;
  }

  function fail(message: string) {
    if (inFlight) {
      deferredError = message;
      return;
    }
    setState({ status: 'error', error: message });
  }

  function reset() {
    deferredError = null;
    if (inFlight) return;
    setState(IDLE_STATE);
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    mount() {
      mounted = true;
      if (dirtyWhileUnmounted) {
        dirtyWhileUnmounted = false;
        emit();
      }
      return () => {
        mounted = false;
      };
    },
    isMounted: () => mounted,
    isRunning: () => inFlight,
    run,
    fail,
    reset,
  };
}

export function useAction(options?: UseActionOptions): ActionHandle {
  const [controller] = useState(createActionController);
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );

  useEffect(() => controller.mount(), [controller]);

  const defaultFallback = options?.fallbackError;
  const defaultFormat = options?.formatError;
  const defaultOnError = options?.onError;

  const run = useCallback(
    <T>(work: () => Promise<T> | T, callOptions?: ActionRunOptions) => {
      const merged: ActionRunOptions | undefined =
        defaultFallback === undefined &&
        defaultFormat === undefined &&
        defaultOnError === undefined &&
        callOptions === undefined
          ? undefined
          : {
              fallbackError: callOptions?.fallbackError ?? defaultFallback,
              formatError: callOptions?.formatError ?? defaultFormat,
              onError: callOptions?.onError ?? defaultOnError,
              rethrow: callOptions?.rethrow,
            };
      return controller.run(work, merged);
    },
    [controller, defaultFallback, defaultFormat, defaultOnError]
  );

  return {
    state,
    status: state.status,
    busy: state.status === 'pending',
    error: state.error,
    isMounted: controller.isMounted,
    isRunning: controller.isRunning,
    run,
    fail: controller.fail,
    reset: controller.reset,
  };
}
