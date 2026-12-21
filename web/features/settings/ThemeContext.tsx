import { useQuery } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { appearanceEndpoints, type AppearanceTarget } from '#contracts';
import { BUILTIN_PALETTES } from '../../../core/theme-palettes.js';
import {
  DEFAULT_BUILTIN_THEME,
  defaultThemePreferences,
  isBuiltinThemeId,
  resolveTheme,
  THEME_COLOR_KEYS,
  themeWrapsBody,
  type Theme,
  type ThemeCatalog,
  type ThemeDefinition,
  type ThemeScope,
} from '../../../core/themes.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { sanitizeUntrustedCss } from '../../lib/css-sanitizer.js';
import { queryKeys } from '../../lib/query-client.js';
import { readOptionalStorage, writeOptionalStorage } from '../../lib/optional-storage.js';
import { useShortcut } from '../../lib/shortcuts.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { applyThemeAssets } from './theme-assets.js';
import { updateMessageTheme } from './theme-message-style.js';

const initial: ThemeCatalog = {
  themes: [DEFAULT_BUILTIN_THEME],
  palettes: BUILTIN_PALETTES,
  preferences: defaultThemePreferences(),
};
type ThemeState = {
  catalog: ThemeCatalog;
  active: Theme;
  scope: ThemeScope;
  loading: boolean;
  error: string | null;
  setScope: (scope: ThemeScope) => void;
  refresh: () => Promise<void>;
  preview: ThemeDefinition | null;
  setPreview: (theme: ThemeDefinition | null) => void;
  disabled: boolean;
  setDisabled: (value: boolean) => void;
};
export const ThemeContext = createContext<ThemeState | null>(null);
export function appearanceTarget(
  scope: AppearanceTarget['scope'],
  { botId, chatId }: ThemeScope
): AppearanceTarget {
  const targetId = scope === 'bot' ? botId : scope === 'chat' ? chatId : undefined;
  return scope !== 'global' && targetId ? { scope, targetId } : { scope: 'global' };
}
export function useThemes(): ThemeState {
  const state = useContext(ThemeContext);
  if (!state) throw new Error('ThemeProvider is missing');
  return state;
}
function scopeKey(scope: ThemeScope): string {
  return JSON.stringify([scope.chatId ?? '', scope.botId ?? '', scope.workPresentation ?? null]);
}

function themeEffectKey(theme: Theme): string {
  return JSON.stringify([
    theme.id,
    theme.revision,
    theme.appCss,
    theme.messageCss,
    theme.templateHtml,
    theme.templateCss,
    theme.colors,
    theme.assets ?? null,
    theme.storyUi ?? null,
  ]);
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [scope, setScopeState] = useState<ThemeScope>({});
  const scopeKeyRef = useRef<string>(scopeKey({}));
  const setScope = useCallback((next: ThemeScope) => {
    const nextKey = scopeKey(next);
    if (nextKey === scopeKeyRef.current) return;
    scopeKeyRef.current = nextKey;
    setScopeState(next);
  }, []);
  const [preview, setPreview] = useState<ThemeDefinition | null>(null);
  const [disabled, setDisabledState] = useState(() => {
    if (new URLSearchParams(location.search).get('theme-safe') === '1') {
      writeOptionalStorage('session', storageKeys.themeDisabled, '1');
      return true;
    }
    return readOptionalStorage('session', storageKeys.themeDisabled) === '1';
  });
  const {
    data,
    isPending,
    error: queryError,
    refetch,
  } = useQuery({
    queryKey: queryKeys.themes,
    queryFn: ({ signal }) => callEndpoint(appearanceEndpoints.readThemes, {}, signal),
  });
  const catalog = data ?? initial;
  const refresh = useCallback(async () => {
    await refetch();
  }, [refetch]);
  const setDisabled = useCallback((value: boolean) => {
    setDisabledState(value);
    setPreview(null);
    writeOptionalStorage('session', storageKeys.themeDisabled, value ? '1' : '0');
  }, []);
  useShortcut('theme.safeMode', () => setDisabled(!disabled));
  const stableActiveRef = useRef<{ key: string; theme: Theme } | null>(null);
  const active = useMemo(() => {
    const resolved = disabled
      ? DEFAULT_BUILTIN_THEME
      : preview
        ? { ...preview, id: 'preview', revision: 0 }
        : resolveTheme(catalog, scope);
    const key = themeEffectKey(resolved);
    if (stableActiveRef.current && stableActiveRef.current.key === key) {
      return stableActiveRef.current.theme;
    }
    stableActiveRef.current = { key, theme: resolved };
    return resolved;
  }, [disabled, preview, catalog, scope]);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.uimoriTheme = active.id;
    if (themeWrapsBody(active)) root.dataset.uimoriThemeFramed = 'true';
    else delete root.dataset.uimoriThemeFramed;
    const applyColors = () => {
      const colors = active.colors[root.dataset.theme === 'dark' ? 'dark' : 'light'];
      for (const key of THEME_COLOR_KEYS) {
        if (colors[key]) root.style.setProperty(`--${key}`, colors[key]!);
        else root.style.removeProperty(`--${key}`);
      }
    };
    const syncBrowserThemeColor = () => {
      const background = getComputedStyle(document.body).backgroundColor;
      if (background !== 'rgba(0, 0, 0, 0)')
        document.querySelector('meta[name="theme-color"]')?.setAttribute('content', background);
    };
    applyColors();
    const observer = new MutationObserver(() => {
      applyColors();
      syncBrowserThemeColor();
    });
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    const isBuiltin = isBuiltinThemeId(active.id);
    const style = document.createElement('style');
    style.id = 'uimori-theme-css';
    style.textContent = isBuiltin ? active.appCss : sanitizeUntrustedCss(active.appCss);
    document.head.append(style);
    syncBrowserThemeColor();
    updateMessageTheme(
      document,
      isBuiltin ? active.messageCss : sanitizeUntrustedCss(active.messageCss)
    );
    const removeAssets = applyThemeAssets(root, active.assets);
    return () => {
      removeAssets();
      observer.disconnect();
      style.remove();
      updateMessageTheme(document, '');
      for (const key of THEME_COLOR_KEYS) root.style.removeProperty(`--${key}`);
      delete root.dataset.uimoriTheme;
    };
  }, [active]);
  const value = {
    catalog,
    active,
    scope,
    setScope,
    loading: isPending,
    error: queryError ? toUiMessage(queryError) : null,
    refresh,
    preview,
    setPreview,
    disabled,
    setDisabled,
  };
  return <ThemeContext value={value}>{children}</ThemeContext>;
}
