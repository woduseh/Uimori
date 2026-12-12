export function createTextStore() {
  let text = '';
  const listeners = new Set<() => void>();
  return {
    read: () => text,
    write(next: string) {
      if (next === text) return;
      text = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
