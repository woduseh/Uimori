import { createContext } from 'react';

export const ReaderEditingContext = createContext<(id: string, editing: boolean) => void>(() => {});
