import { useRef, useState } from 'react';

export function usePendingActions() {
  const locks = useRef(new Set<string>());
  const [pending, setPending] = useState<string[]>([]);
  function acquire(key: string) {
    if (locks.current.has(key)) return false;
    locks.current.add(key);
    setPending([...locks.current]);
    return true;
  }
  function release(key: string) {
    locks.current.delete(key);
    setPending([...locks.current]);
  }
  return { locks, pending, acquire, release };
}
