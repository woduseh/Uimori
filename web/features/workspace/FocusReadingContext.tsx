import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { captureReaderAnchor } from '../reader/useReaderReflow.js';

export type FocusReadingValue = {
  focus: boolean;
  setFocus: (value: boolean) => void;
};

const FocusReadingContext = createContext<FocusReadingValue | null>(null);

export function FocusReadingProvider({ children }: { children: ReactNode }) {
  const [focus, setReading] = useState(false);
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const restore = useRef<(() => void) | null>(null);
  // Folding the request or switching overlay chrome can move the prose without resizing the column.
  const setFocus = useCallback((next: boolean) => {
    if (next === focusRef.current) return;
    const reader = document.querySelector<HTMLElement>('[data-reader-scrollport]');
    restore.current = reader?.scrollTop
      ? captureReaderAnchor(reader, undefined, { viewportRelative: true })
      : null;
    setReading(next);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Restore captured anchor only when focus mode flips.
  useLayoutEffect(() => {
    restore.current?.();
    restore.current = null;
  }, [focus]);
  const value = useMemo<FocusReadingValue>(() => ({ focus, setFocus }), [focus, setFocus]);
  return <FocusReadingContext value={value}>{children}</FocusReadingContext>;
}

export function useFocusReading(): FocusReadingValue {
  const value = useContext(FocusReadingContext);
  if (!value) throw new Error('useFocusReading must be used inside FocusReadingProvider');
  return value;
}
