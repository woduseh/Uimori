import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { appearanceEndpoints } from '#contracts';
import { fontFamily, type FontCatalog } from '../../../core/fonts.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { useThemes } from './ThemeContext.js';

export {
  fontFamily,
  type FontAsset,
  type FontCatalog,
  type FontPreferences,
} from '../../../core/fonts.js';

type FontState = {
  catalog: FontCatalog | null;
  loading: boolean;
  error: string | null;
  runtimeError: boolean;
  appFamily: string | null;
  readerFamily: string | null;
  refresh: () => Promise<void>;
  accept: (catalog: FontCatalog) => void;
};
const FontContext = createContext<FontState | null>(null);
export function useFonts() {
  const state = useContext(FontContext);
  if (!state) throw new Error('FontProvider is missing');
  return state;
}
export function FontProvider({ children }: { children: ReactNode }) {
  const { disabled } = useThemes();
  const queryClient = useQueryClient();
  const [loaded, setLoaded] = useState<string[]>([]);
  const [runtimeError, setRuntimeError] = useState(false);
  const faces = useRef(new Map<string, FontFace>());
  const {
    data,
    isPending,
    error: queryError,
    refetch,
  } = useQuery({
    queryKey: queryKeys.fonts,
    queryFn: ({ signal }) => callEndpoint(appearanceEndpoints.listFonts, {}, signal),
  });
  const catalog = data ?? null;
  const refresh = useCallback(async () => {
    await refetch();
  }, [refetch]);
  const accept = useCallback(
    (next: FontCatalog) => {
      queryClient.setQueryData(queryKeys.fonts, next);
    },
    [queryClient]
  );
  useEffect(() => {
    let active = true;
    const prune = requestAnimationFrame(() => {
      if (!catalog) return;
      const retained = new Set(catalog.fonts.map((font) => font.id));
      for (const [id, face] of faces.current) {
        if (retained.has(id)) continue;
        document.fonts.delete(face);
        faces.current.delete(id);
      }
    });
    setRuntimeError(false);
    if (!disabled && catalog) {
      for (const font of catalog.fonts) {
        const previous = faces.current.get(font.id);
        if (previous && previous.status !== 'error') continue;
        if (previous) document.fonts.delete(previous);
        const face = new FontFace(
          fontFamily(font.id),
          `url("/api/fonts/${encodeURIComponent(font.id)}/file")`,
          { weight: '100 900', display: 'swap' }
        );
        document.fonts.add(face);
        faces.current.set(font.id, face);
      }
      const selected = [
        ...new Set([catalog.preferences.appFontId, catalog.preferences.readerFontId]),
      ].filter((id): id is string => !!id);
      void Promise.all(
        selected.map(async (id) => {
          const face = faces.current.get(id);
          if (!face) return null;
          try {
            await face.load();
            if (active) return id;
          } catch {
            if (active) setRuntimeError(true);
          }
          return null;
        })
      ).then((ids) => {
        if (active) setLoaded(ids.filter((id): id is string => id !== null));
      });
    }
    return () => {
      active = false;
      cancelAnimationFrame(prune);
    };
  }, [catalog, disabled]);
  useEffect(
    () => () => {
      for (const face of faces.current.values()) document.fonts.delete(face);
    },
    []
  );
  const appFontId = catalog?.preferences.appFontId;
  const readerFontId = catalog?.preferences.readerFontId;
  const appFamily =
    !disabled && appFontId && loaded.includes(appFontId) ? `"${fontFamily(appFontId)}"` : null;
  const readerFamily =
    !disabled && readerFontId && loaded.includes(readerFontId)
      ? `"${fontFamily(readerFontId)}"`
      : null;
  const error = queryError ? toUiMessage(queryError) : null;
  const value = useMemo(
    () => ({
      catalog,
      loading: isPending,
      error,
      runtimeError,
      refresh,
      accept,
      appFamily,
      readerFamily,
    }),
    [catalog, isPending, error, runtimeError, refresh, accept, appFamily, readerFamily]
  );
  return <FontContext value={value}>{children}</FontContext>;
}
