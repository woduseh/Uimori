import { createContext, useContext, useLayoutEffect } from 'react';

export const ReaderEditingContext = createContext<(id: string, editing: boolean) => void>(() => {});

export function useReaderEditing(id: string, editing: boolean) {
  const register = useContext(ReaderEditingContext);
  useLayoutEffect(() => {
    if (!editing) return;
    register(id, true);
    return () => register(id, false);
  }, [id, editing, register]);
}
