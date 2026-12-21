import type { AcpStreamEvent } from '../../../core/acp.js';

export type AcpBufferedDelta = {
  text: string;
  thought: string;
};

export type AcpNonDeltaStreamEvent = Exclude<
  AcpStreamEvent,
  { type: 'message.delta' } | { type: 'thought.delta' }
>;

export type AcpStreamBatcherDeps = {
  scheduleFrame?: (callback: () => void) => number;
  cancelFrame?: (handle: number) => void;
};

export type AcpStreamBatcher = {
  push: (event: AcpStreamEvent) => void;
  flush: () => void;
  cancel: () => void;
  hasPending: () => boolean;
};

export function createAcpStreamBatcher(options: {
  onFlush: (delta: AcpBufferedDelta) => void;
  onEvent: (event: AcpNonDeltaStreamEvent, pendingDelta: AcpBufferedDelta | null) => void;
  deps?: AcpStreamBatcherDeps;
}): AcpStreamBatcher {
  const scheduleFrame =
    options.deps?.scheduleFrame ?? ((callback) => requestAnimationFrame(callback));
  const cancelFrame = options.deps?.cancelFrame ?? ((handle) => cancelAnimationFrame(handle));

  let pendingText = '';
  let pendingThought = '';
  let frame = 0;

  const takePending = (): AcpBufferedDelta | null => {
    if (!pendingText && !pendingThought) return null;
    const delta: AcpBufferedDelta = {
      text: pendingText,
      thought: pendingThought,
    };
    pendingText = '';
    pendingThought = '';
    return delta;
  };

  const cancelScheduledFrame = () => {
    if (frame) {
      cancelFrame(frame);
      frame = 0;
    }
  };

  const flush = () => {
    cancelScheduledFrame();
    const delta = takePending();
    if (delta) options.onFlush(delta);
  };

  const push = (event: AcpStreamEvent) => {
    if (event.type === 'message.delta') {
      if (!event.text) return;
      pendingText += event.text;
      if (!frame) frame = scheduleFrame(flush);
      return;
    }
    if (event.type === 'thought.delta') {
      if (!event.text) return;
      pendingThought += event.text;
      if (!frame) frame = scheduleFrame(flush);
      return;
    }
    cancelScheduledFrame();
    const delta = takePending();
    options.onEvent(event, delta);
  };

  const cancel = () => {
    cancelScheduledFrame();
    pendingText = '';
    pendingThought = '';
  };

  return {
    push,
    flush,
    cancel,
    hasPending: () => Boolean(pendingText || pendingThought),
  };
}
