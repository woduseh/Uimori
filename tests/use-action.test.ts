import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import { UiError } from '../web/lib/ui-error.js';
import { createActionController, useAction } from '../web/lib/useAction.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useAction / createActionController', () => {
  test('enforces synchronous single-flight execution and zero automatic retries', async () => {
    const action = createActionController();
    const transitions: string[] = [];
    action.subscribe(() => transitions.push(action.getSnapshot().status));

    const gate = deferred<string>();
    const work = vi.fn(() => gate.promise);

    expect(action.getSnapshot()).toEqual({ status: 'idle', error: null });
    expect(action.isRunning()).toBe(false);

    const first = action.run(work);
    expect(action.isRunning()).toBe(true);
    expect(action.getSnapshot()).toEqual({ status: 'pending', error: null });

    const second = action.run(work);
    const third = action.run(work);
    expect(work).toHaveBeenCalledTimes(1);
    expect(await second).toBeUndefined();
    expect(await third).toBeUndefined();

    gate.resolve('ok');
    expect(await first).toBe('ok');
    expect(action.isRunning()).toBe(false);
    expect(action.getSnapshot()).toEqual({ status: 'idle', error: null });
    expect(transitions).toEqual(['pending', 'idle']);
    expect(work).toHaveBeenCalledTimes(1);
  });

  test('transitions from async error to recovery without automatic retries', async () => {
    const action = createActionController();
    const onError = vi.fn();
    const failingWork = vi.fn(async () => {
      throw new UiError('저장할 수 없어요.');
    });

    const failedResult = await action.run(failingWork, { onError });
    expect(failedResult).toBeUndefined();
    expect(failingWork).toHaveBeenCalledTimes(1);
    expect(action.isRunning()).toBe(false);
    expect(action.getSnapshot()).toEqual({ status: 'error', error: '저장할 수 없어요.' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('저장할 수 없어요.', expect.any(UiError));

    const recovered = await action.run(async () => 42);
    expect(recovered).toBe(42);
    expect(action.isRunning()).toBe(false);
    expect(action.getSnapshot()).toEqual({ status: 'idle', error: null });
  });

  test('never gets stuck in pending on synchronous throws or failing formatters', async () => {
    const action = createActionController();

    const syncResult = await action.run(() => {
      throw new UiError('즉시 실패했어요.');
    });
    expect(syncResult).toBeUndefined();
    expect(action.isRunning()).toBe(false);
    expect(action.getSnapshot()).toEqual({ status: 'error', error: '즉시 실패했어요.' });

    await action.run(
      async () => {
        throw new Error('raw internal failure');
      },
      {
        fallbackError: '기본 실패 문구',
        formatError: () => {
          throw new Error('formatter crashed');
        },
      }
    );
    expect(action.isRunning()).toBe(false);
    expect(action.getSnapshot()).toEqual({ status: 'error', error: '기본 실패 문구' });
  });

  test('supports reset, manual fail, deferred mid-flight fail, and rethrow', async () => {
    const action = createActionController();

    action.fail('직접 설정한 오류');
    expect(action.getSnapshot()).toEqual({ status: 'error', error: '직접 설정한 오류' });
    action.reset();
    expect(action.getSnapshot()).toEqual({ status: 'idle', error: null });

    const gate = deferred<void>();
    const pending = action.run(async () => {
      await gate.promise;
      action.fail('목록 새로고침에 실패했어요.');
      return true;
    });
    // reset() while in-flight must never clear pending state or unlock single-flight
    action.reset();
    expect(action.getSnapshot()).toEqual({ status: 'pending', error: null });
    expect(action.isRunning()).toBe(true);

    gate.resolve();
    expect(await pending).toBe(true);
    expect(action.isRunning()).toBe(false);
    expect(action.getSnapshot()).toEqual({
      status: 'error',
      error: '목록 새로고침에 실패했어요.',
    });

    await expect(
      action.run(
        async () => {
          throw new UiError('재전파 오류');
        },
        { rethrow: true }
      )
    ).rejects.toThrow('재전파 오류');
    expect(action.isRunning()).toBe(false);
    expect(action.getSnapshot()).toEqual({ status: 'error', error: '재전파 오류' });
  });

  test('suppresses subscriber notifications and onError after unmount while releasing the lock', async () => {
    const action = createActionController();
    const unmount = action.mount();
    const listener = vi.fn();
    const onError = vi.fn();
    action.subscribe(listener);

    const gate = deferred<never>();
    const pending = action.run(() => gate.promise, { onError });
    expect(listener).toHaveBeenCalledTimes(1);

    unmount();
    expect(action.isMounted()).toBe(false);

    gate.reject(new UiError('언마운트 이후 실패'));
    await pending;

    expect(action.isRunning()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    // StrictMode remount syncs any snapshot change that happened while unmounted
    const remountCleanup = action.mount();
    expect(action.isMounted()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(action.getSnapshot()).toEqual({ status: 'error', error: '언마운트 이후 실패' });
    remountCleanup();
  });

  test('renders initial idle state safely through useAction in React', () => {
    function Probe() {
      const action = useAction();
      return createElement(
        'output',
        null,
        `${action.status}:${action.busy}:${String(action.error)}`
      );
    }

    expect(renderToStaticMarkup(createElement(Probe))).toBe('<output>idle:false:null</output>');
  });
});
