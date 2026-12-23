import { afterEach, describe, expect, test, vi } from 'vitest';
import { isPopoverBackdropClick, observeOutsideDismiss } from '../web/ui/popover.js';

type ListenerEntry = {
  type: string;
  listener: EventListenerOrEventListenerObject;
  capture: boolean;
};

function createFakeWindow() {
  const entries: ListenerEntry[] = [];
  const win = {
    addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions
    ) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      entries.push({ type, listener, capture });
    },
    removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions
    ) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const index = entries.findIndex(
        (entry) => entry.type === type && entry.listener === listener && entry.capture === capture
      );
      if (index >= 0) entries.splice(index, 1);
    },
    dispatch(type: string, event: Record<string, unknown>) {
      let defaultPrevented = false;
      let propagationStopped = false;
      const synthetic = {
        type,
        pointerId: 1,
        clientX: 0,
        clientY: 0,
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {
          propagationStopped = true;
        },
        get defaultPrevented() {
          return defaultPrevented;
        },
        get propagationStopped() {
          return propagationStopped;
        },
        ...event,
      };
      for (const entry of [...entries]) {
        if (entry.type !== type) continue;
        if (typeof entry.listener === 'function') {
          entry.listener(synthetic as unknown as Event);
        } else {
          entry.listener.handleEvent(synthetic as unknown as Event);
        }
      }
      return synthetic;
    },
    listenerCount(type?: string) {
      return type ? entries.filter((entry) => entry.type === type).length : entries.length;
    },
  };
  return win;
}

const originalWindow = globalThis.window;

afterEach(() => {
  vi.useRealTimers();
  if (originalWindow === undefined) {
    delete (globalThis as Record<string, unknown>).window;
  } else {
    globalThis.window = originalWindow;
  }
});

describe('isPopoverBackdropClick', () => {
  test('accepts both PointerEvent and MouseEvent coordinates outside the open popover rect', () => {
    const popoverEl = {
      matches: (selector: string) => selector === ':popover-open',
      getBoundingClientRect: () => ({ left: 100, right: 300, top: 200, bottom: 400 }),
    } as unknown as HTMLElement;

    const outsidePointer = {
      target: popoverEl,
      clientX: 50,
      clientY: 150,
    } as unknown as PointerEvent;
    const outsideMouse = {
      target: popoverEl,
      clientX: 350,
      clientY: 250,
    } as unknown as MouseEvent;
    const insideMouse = {
      target: popoverEl,
      clientX: 150,
      clientY: 250,
    } as unknown as MouseEvent;
    const childEvent = {
      target: {} as EventTarget,
      clientX: 50,
      clientY: 50,
    } as unknown as PointerEvent;

    expect(isPopoverBackdropClick(outsidePointer, popoverEl)).toBe(true);
    expect(isPopoverBackdropClick(outsideMouse, popoverEl)).toBe(true);
    expect(isPopoverBackdropClick(insideMouse, popoverEl)).toBe(false);
    expect(isPopoverBackdropClick(childEvent, popoverEl)).toBe(false);
    expect(isPopoverBackdropClick(outsidePointer, null)).toBe(false);
  });
});

describe('observeOutsideDismiss', () => {
  test('does not dismiss on pointerdown and dismisses on pointerup when both start and release are outside', () => {
    vi.useFakeTimers();
    const fakeWindow = createFakeWindow();
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;

    const outsideTarget = { id: 'outside' } as unknown as EventTarget;
    let open = true;
    const onDismiss = vi.fn(() => {
      open = false;
    });

    const controller = observeOutsideDismiss({
      isOpen: () => open,
      isOutside: (event) => event.target === outsideTarget,
      onDismiss,
    });

    fakeWindow.dispatch('pointerdown', { pointerId: 1, target: outsideTarget });
    expect(onDismiss).not.toHaveBeenCalled();
    expect(controller.isPointerActive()).toBe(true);

    fakeWindow.dispatch('pointerup', { pointerId: 1, target: outsideTarget });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(open).toBe(false);

    vi.runAllTimers();
    expect(controller.isPointerActive()).toBe(false);

    controller.dispose();
    expect(fakeWindow.listenerCount()).toBe(0);
  });

  test('aborts dismissal when pointerdown starts outside and pointerup lands inside the overlay', () => {
    vi.useFakeTimers();
    const fakeWindow = createFakeWindow();
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;

    const outsideTarget = { id: 'outside' } as unknown as EventTarget;
    const insideTarget = { id: 'inside' } as unknown as EventTarget;
    const onDismiss = vi.fn();
    const onAbort = vi.fn();

    const controller = observeOutsideDismiss({
      isOpen: () => true,
      isOutside: (event) => event.target === outsideTarget,
      onDismiss,
      onAbort,
    });

    fakeWindow.dispatch('pointerdown', { pointerId: 2, target: outsideTarget });
    expect(controller.isPointerActive()).toBe(true);
    fakeWindow.dispatch('pointerup', { pointerId: 2, target: insideTarget });
    expect(onDismiss).not.toHaveBeenCalled();
    expect(onAbort).toHaveBeenCalledTimes(1);

    vi.runAllTimers();
    expect(controller.isPointerActive()).toBe(false);
    controller.dispose();
  });

  test('aborts dismissal when pointerdown starts inside and pointerup lands outside', () => {
    vi.useFakeTimers();
    const fakeWindow = createFakeWindow();
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;

    const outsideTarget = { id: 'outside' } as unknown as EventTarget;
    const insideTarget = { id: 'inside' } as unknown as EventTarget;
    const onDismiss = vi.fn();

    const controller = observeOutsideDismiss({
      isOpen: () => true,
      isOutside: (event) => event.target === outsideTarget,
      onDismiss,
    });

    fakeWindow.dispatch('pointerdown', { pointerId: 3, target: insideTarget });
    fakeWindow.dispatch('pointerup', { pointerId: 3, target: outsideTarget });
    expect(onDismiss).not.toHaveBeenCalled();

    vi.runAllTimers();
    expect(controller.isPointerActive()).toBe(false);
    controller.dispose();
  });

  test('clears pending state on pointercancel without dismissing', () => {
    const fakeWindow = createFakeWindow();
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;

    const outsideTarget = { id: 'outside' } as unknown as EventTarget;
    const onDismiss = vi.fn();

    const controller = observeOutsideDismiss({
      isOpen: () => true,
      isOutside: (event) => event.target === outsideTarget,
      onDismiss,
    });

    fakeWindow.dispatch('pointerdown', { pointerId: 4, target: outsideTarget });
    expect(controller.isPointerActive()).toBe(true);
    fakeWindow.dispatch('pointercancel', { pointerId: 4, target: outsideTarget });
    expect(controller.isPointerActive()).toBe(false);

    fakeWindow.dispatch('pointerup', { pointerId: 4, target: outsideTarget });
    expect(onDismiss).not.toHaveBeenCalled();
    controller.dispose();
  });

  test('swallows trailing click and guards enclosing modal dialog cancel when requested', () => {
    vi.useFakeTimers();
    const fakeWindow = createFakeWindow();
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;

    const dialogTarget = { id: 'modal-dialog' } as unknown as HTMLDialogElement;
    let open = true;
    const onDismiss = vi.fn(() => {
      open = false;
    });

    const controller = observeOutsideDismiss({
      isOpen: () => open,
      isOutside: (event) => event.target === dialogTarget,
      onDismiss,
      shouldSwallowClick: () => true,
      getGuardedDialog: (event) => (event.target === dialogTarget ? dialogTarget : null),
    });

    fakeWindow.dispatch('pointerdown', { pointerId: 5, target: dialogTarget });
    const upEvent = fakeWindow.dispatch('pointerup', { pointerId: 5, target: dialogTarget });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(upEvent.defaultPrevented).toBe(true);
    expect(upEvent.propagationStopped).toBe(true);

    const cancelEvent = fakeWindow.dispatch('cancel', { target: dialogTarget });
    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(cancelEvent.propagationStopped).toBe(true);

    const clickEvent = fakeWindow.dispatch('click', { target: dialogTarget });
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(clickEvent.propagationStopped).toBe(true);

    vi.runAllTimers();
    const laterClick = fakeWindow.dispatch('click', { target: dialogTarget });
    expect(laterClick.defaultPrevented).toBe(false);
    controller.dispose();
  });
});
