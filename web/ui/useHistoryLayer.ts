import { useCallback, useEffect, useEffectEvent, useRef } from 'react';
import { interceptAppHistory } from '../lib/app-history.js';

type ReleasedLayer = {
  token: string;
  base: unknown;
  url: string;
  timer: ReturnType<typeof setTimeout>;
};

const REUSE_WINDOW_MS = 250;
const releasedLayers = new Map<string, ReleasedLayer>();

export function useHistoryLayer({
  active = true,
  stateKey,
  reuse = false,
  onBack,
  onClose,
}: {
  active?: boolean;
  stateKey: string;
  reuse?: boolean;
  onBack?: (samePage: boolean) => boolean;
  onClose: () => void;
}) {
  const handleBack = useEffectEvent((samePage: boolean) => Boolean(onBack?.(samePage)));
  const handleClose = useEffectEvent(() => onClose());
  const close = useRef<(afterClose?: () => void) => void>((afterClose) => {
    handleClose();
    afterClose?.();
  });

  useEffect(() => {
    if (!active) {
      close.current = (afterClose) => {
        handleClose();
        afterClose?.();
      };
      return;
    }

    const token = crypto.randomUUID();
    const url = location.href;
    const released = reuse ? releasedLayers.get(stateKey) : undefined;
    const reusing =
      !!released && history.state?.[stateKey] === released.token && location.href === released.url;
    if (released) {
      clearTimeout(released.timer);
      releasedLayers.delete(stateKey);
    }

    const base = reusing ? released.base : history.state;
    let closing = false;
    let pendingAfterClose: (() => void) | undefined;

    const enter = () => history.pushState({ ...base, [stateKey]: token }, '', url);
    const owns = () => history.state?.[stateKey] === token;

    if (reusing) history.replaceState({ ...base, [stateKey]: token }, '', url);
    else enter();

    const pop = () => {
      if (owns()) return true;
      const samePage = location.href === url;
      const keep = !closing && handleBack(samePage);
      if (keep) {
        if (!samePage) history.pushState(base, '', url);
        enter();
        return true;
      }
      const afterClose = pendingAfterClose;
      pendingAfterClose = undefined;
      handleClose();
      afterClose?.();
      return samePage;
    };

    const stopIntercepting = interceptAppHistory(pop);
    close.current = (afterClose) => {
      if (closing) return;
      if (owns()) {
        closing = true;
        pendingAfterClose = afterClose;
        history.back();
      } else {
        handleClose();
        afterClose?.();
      }
    };

    return () => {
      stopIntercepting();
      pendingAfterClose = undefined;
      if (!owns()) return;
      if (reuse) {
        const timer = setTimeout(() => {
          if (releasedLayers.get(stateKey)?.token !== token) return;
          releasedLayers.delete(stateKey);
          if (owns()) history.replaceState(base, '', url);
        }, REUSE_WINDOW_MS);
        releasedLayers.set(stateKey, { token, base, url, timer });
      } else {
        history.replaceState(base, '', url);
      }
    };
  }, [active, stateKey, reuse]);

  return useCallback((afterClose?: () => void) => close.current(afterClose), []);
}
