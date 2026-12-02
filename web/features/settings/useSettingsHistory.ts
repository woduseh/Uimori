import { useEffect, useEffectEvent, useRef } from 'react';
import { interceptAppHistory } from '../../lib/app-history.js';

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
  const handleBack = useEffectEvent((samePage: boolean) => Boolean(onBack?.(samePage)));
  const handleClose = useEffectEvent(() => onClose());
  const close = useRef<(fallback: () => void) => void>((fallback) => fallback());
  useEffect(() => {
    if (!active) {
      close.current = (fallback) => fallback();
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
      const keep = !closing && handleBack(samePage);
      if (keep) {
        if (!samePage) history.pushState(base, '', url);
        enter();
        return true;
      }
      handleClose();
      return samePage;
    };
    const stopIntercepting = interceptAppHistory(pop);
    close.current = (fallback) => {
      if (closing) return;
      if (owns()) {
        closing = true;
        history.back();
      } else fallback();
    };
    return () => {
      stopIntercepting();
      if (owns()) history.replaceState(base, '', url);
    };
  }, [active, stateKey]);
  return () => close.current(onClose);
}

export function useSettingsHistory(onBack: (samePage: boolean) => boolean, onClose: () => void) {
  return useHistoryLayer({ stateKey: 'uimoriSettings', onBack, onClose });
}
