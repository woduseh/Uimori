import { useEffect, useRef } from 'react';
import { interceptAppHistory } from './app-history.js';

export function useHistoryLayer({
  active = true,
  stateKey,
  onBack,
  onClose,
}: {
  active?: boolean;
  stateKey: string;
  onBack?: (samePage: boolean) => boolean;
  onClose: () => void;
}) {
  const handlers = useRef({ onBack, onClose });
  handlers.current = { onBack, onClose };
  const close = useRef(() => handlers.current.onClose());
  useEffect(() => {
    if (!active) {
      close.current = () => handlers.current.onClose();
      return;
    }
    const token = crypto.randomUUID();
    const base = history.state;
    const url = location.href;
    let closing = false;
    const enter = () => history.pushState({ ...base, [stateKey]: token }, '', url);
    const owns = () => history.state?.[stateKey] === token;
    enter();
    const pop = () => {
      if (owns()) return true;
      const samePage = location.href === url;
      const keep = !closing && Boolean(handlers.current.onBack?.(samePage));
      if (keep) {
        if (!samePage) history.pushState(base, '', url);
        enter();
        return true;
      }
      handlers.current.onClose();
      return samePage;
    };
    const stopIntercepting = interceptAppHistory(pop);
    close.current = () => {
      if (closing) return;
      if (owns()) {
        closing = true;
        history.back();
      } else handlers.current.onClose();
    };
    return () => {
      stopIntercepting();
      if (owns()) history.replaceState(base, '', url);
    };
  }, [active, stateKey]);
  return () => close.current();
}

export function useSettingsHistory(onBack: (samePage: boolean) => boolean, onClose: () => void) {
  return useHistoryLayer({ stateKey: 'uimoriSettings', onBack, onClose });
}
