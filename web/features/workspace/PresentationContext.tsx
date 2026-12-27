import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import type { NativeFigureScale } from '../../../core/native-work.js';
import { useFonts } from '../settings/FontContext.js';
import {
  type ResponseDisplayMode,
  readFontSize,
  readPresentationChoice,
  readPresentationSetting,
  readReadingLanguage,
  usePresentationSetting,
  writePresentationSetting,
} from '../../lib/presentation-settings.js';
import {
  type ReaderVisualDensityChoice,
  VISUAL_DENSITY_CHOICES,
  VISUAL_SCALE_CHOICES,
} from '../reader/visuals/visual-state.js';
import { ReadingPreferencesContext } from '../reader/ReadingPreferencesContext.js';
import type { ReaderMode } from '../reader/scene-text-draft.js';
import {
  MIN_CENTER_WIDTH,
  preferredReaderWidth,
  readSidebarWidth,
  readSidePanelWidth,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_WIDE_WIDTH,
} from '../../ui/side-panel.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { subscribeVisualViewport, syncRootViewportMetrics } from '../../lib/visual-viewport.js';
import { useCompactLayout } from '../../ui/useCompactLayout.js';
import { useReadingPreferences } from '../reader/useReadingPreferences.js';
import { useTestMode } from '../../lib/useTestMode.js';
import { PreferenceSyncContext, useUserPreferencesSync } from './user-preferences-sync.js';

export const READING_WIDTHS = [640, 720, 880];
export const READER_PAGE_SIZES = [5, 15, 30] as const;
export type ReaderPageSize = (typeof READER_PAGE_SIZES)[number];

export type ThemeChoice = 'system' | 'dark' | 'light';

export type PresentationState = {
  theme: ThemeChoice;
  setTheme: (value: ThemeChoice) => void;
  font: string;
  setFont: (value: string) => void;
  fontSize: number;
  setFontSize: (value: number) => void;
  readingWidth: number;
  setReadingWidth: (value: number) => void;
  readerPageSize: ReaderPageSize;
  setReaderPageSize: (value: ReaderPageSize) => void;
  enterSend: boolean;
  setEnterSend: (value: boolean) => void;
  readingLanguage: ReaderMode;
  setReadingLanguage: (value: ReaderMode) => void;
  illustrationsCollapsed: boolean;
  setIllustrationsCollapsed: (value: boolean) => void;
  visualDensity: ReaderVisualDensityChoice;
  setVisualDensity: (value: ReaderVisualDensityChoice) => void;
  visualScale: NativeFigureScale;
  setVisualScale: (value: NativeFigureScale) => void;
  hasExplicitVisualScale: boolean;
  workDesignEnabled: boolean;
  setWorkDesignEnabled: (value: boolean) => void;
  visualStageSize: NativeFigureScale;
  setVisualStageSize: (value: NativeFigureScale) => void;
  visualStageCollapsed: boolean;
  setVisualStageCollapsed: (value: boolean) => void;
  responseDisplay: ResponseDisplayMode;
  setResponseDisplay: (value: ResponseDisplayMode) => void;
  sceneNavigatorEnabled: boolean;
  setSceneNavigatorEnabled: (value: boolean) => void;
  fonts: ReturnType<typeof useFonts>;
  reading: ReturnType<typeof useReadingPreferences>;
  compact: boolean;
  testMode: boolean;
};

export type ShellLayoutState = {
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (value: boolean) => void;
  sidebarWidth: number;
  setSidebarWidth: (value: number) => void;
  panelWidth: number;
  setPanelWidth: (value: number) => void;
  viewportWidth: number;
  desktopSidebarWidth: number;
};

const PresentationContext = createContext<PresentationState | null>(null);
const ShellLayoutContext = createContext<ShellLayoutState | null>(null);

export function PresentationProvider({ children }: { children: ReactNode }) {
  const testMode = useTestMode();
  const compact = useCompactLayout();
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);

  const [sceneNavigatorEnabled, setSceneNavigatorEnabled] = usePresentationSetting(
    storageKeys.sceneNavigator,
    () => readPresentationChoice(storageKeys.sceneNavigator, ['true', 'false'], 'true') === 'true'
  );
  const [sidebarCollapsed, setSidebarCollapsed] = usePresentationSetting(
    storageKeys.sidebarCollapsed,
    () =>
      readPresentationChoice(storageKeys.sidebarCollapsed, ['true', 'false'], 'false') === 'true',
    { follow: false }
  );
  const [readingWidth, setReadingWidth] = usePresentationSetting(storageKeys.readingWidth, () =>
    readPresentationChoice(storageKeys.readingWidth, READING_WIDTHS, 720)
  );
  const [readerPageSize, setReaderPageSize] = usePresentationSetting<ReaderPageSize>(
    storageKeys.readerPageSize,
    () => readPresentationChoice(storageKeys.readerPageSize, READER_PAGE_SIZES, 5)
  );
  const [panelWidth, setPanelWidth] = usePresentationSetting(
    storageKeys.panelWidth,
    readSidePanelWidth,
    { follow: false }
  );
  const [sidebarWidth, setSidebarWidth] = usePresentationSetting(
    storageKeys.sidebarWidth,
    readSidebarWidth
  );
  const [theme, setTheme] = usePresentationSetting(storageKeys.theme, () =>
    readPresentationChoice(storageKeys.theme, ['system', 'dark', 'light'] as const, 'system')
  );
  const [explicitFont, setExplicitFont] = useState(
    () => readPresentationSetting(storageKeys.font) !== null
  );
  const [font, setFontState] = usePresentationSetting<string>(
    storageKeys.font,
    () => readPresentationChoice(storageKeys.font, ['sans', 'serif'], 'sans'),
    {
      receive: (apply) => {
        setExplicitFont(readPresentationSetting(storageKeys.font) !== null);
        apply();
      },
    }
  );
  const setFont = useCallback(
    (next: string) => {
      writePresentationSetting(storageKeys.font, next);
      setExplicitFont(true);
      setFontState(next);
    },
    [setFontState]
  );
  const [fontSize, setFontSize] = usePresentationSetting(storageKeys.fontSize, readFontSize);
  const [enterSend, setEnterSend] = usePresentationSetting(
    storageKeys.enterSend,
    () => readPresentationChoice(storageKeys.enterSend, ['true', 'false'], 'false') === 'true'
  );
  const [readingLanguage, setReadingLanguage] = usePresentationSetting<ReaderMode>(
    storageKeys.readingLanguage,
    readReadingLanguage
  );
  const [illustrationsCollapsed, setIllustrationsCollapsed] = usePresentationSetting(
    storageKeys.illustrationsCollapsed,
    () =>
      readPresentationChoice(storageKeys.illustrationsCollapsed, ['true', 'false'], 'false') ===
      'true'
  );
  const [visualDensity, setVisualDensity] = usePresentationSetting<ReaderVisualDensityChoice>(
    storageKeys.visualDensity,
    () => readPresentationChoice(storageKeys.visualDensity, VISUAL_DENSITY_CHOICES, 'work')
  );
  const [hasExplicitVisualScale, setHasExplicitVisualScale] = useState(
    () => readPresentationSetting(storageKeys.visualScale) !== null
  );
  const [visualScale, setVisualScaleState] = usePresentationSetting<NativeFigureScale>(
    storageKeys.visualScale,
    () => readPresentationChoice(storageKeys.visualScale, VISUAL_SCALE_CHOICES, 'md'),
    {
      receive: (apply) => {
        setHasExplicitVisualScale(readPresentationSetting(storageKeys.visualScale) !== null);
        apply();
      },
    }
  );
  const setVisualScale = useCallback(
    (next: NativeFigureScale) => {
      writePresentationSetting(storageKeys.visualScale, next);
      setHasExplicitVisualScale(true);
      setVisualScaleState(next);
    },
    [setVisualScaleState]
  );
  const [workDesignEnabled, setWorkDesignEnabled] = usePresentationSetting(
    storageKeys.workDesignEnabled,
    () =>
      readPresentationChoice(storageKeys.workDesignEnabled, ['true', 'false'], 'true') === 'true'
  );
  const [visualStageSize, setVisualStageSize] = usePresentationSetting<NativeFigureScale>(
    storageKeys.visualStageSize,
    () => readPresentationChoice(storageKeys.visualStageSize, VISUAL_SCALE_CHOICES, 'md')
  );
  const [visualStageCollapsed, setVisualStageCollapsed] = usePresentationSetting(
    storageKeys.visualStageCollapsed,
    () =>
      readPresentationChoice(storageKeys.visualStageCollapsed, ['true', 'false'], 'false') ===
      'true'
  );
  const [responseDisplay, setResponseDisplay] = usePresentationSetting<ResponseDisplayMode>(
    storageKeys.responseDisplay,
    () =>
      readPresentationChoice(storageKeys.responseDisplay, ['stream', 'complete'] as const, 'stream')
  );

  const fonts = useFonts();
  const reading = useReadingPreferences(font, fontSize, readingWidth, {
    ...fonts,
    explicitFont,
  });
  // Subscribe to the presentation keys before applying a cached server response.
  const preferenceSync = useUserPreferencesSync();
  const desktopSidebarWidth = Math.min(
    sidebarWidth ||
      (viewportWidth >=
      SIDEBAR_WIDE_WIDTH + preferredReaderWidth(readingWidth, sceneNavigatorEnabled)
        ? SIDEBAR_WIDE_WIDTH
        : SIDEBAR_MIN_WIDTH),
    Math.max(SIDEBAR_MIN_WIDTH, viewportWidth - MIN_CENTER_WIDTH)
  );

  useEffect(() => {
    const resize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      document.documentElement.dataset.theme =
        theme === 'system' ? (media.matches ? 'dark' : 'light') : theme;
    };
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);

  useEffect(() => {
    const update = () => syncRootViewportMetrics(document.documentElement);
    update();
    return subscribeVisualViewport(update, undefined, { scroll: false });
  }, []);

  const presentationValue = useMemo<PresentationState>(
    () => ({
      theme,
      setTheme,
      font,
      setFont,
      fontSize,
      setFontSize,
      readingWidth,
      setReadingWidth,
      readerPageSize,
      setReaderPageSize,
      enterSend,
      setEnterSend,
      readingLanguage,
      setReadingLanguage,
      illustrationsCollapsed,
      setIllustrationsCollapsed,
      visualDensity,
      setVisualDensity,
      visualScale,
      setVisualScale,
      hasExplicitVisualScale,
      workDesignEnabled,
      setWorkDesignEnabled,
      visualStageSize,
      setVisualStageSize,
      visualStageCollapsed,
      setVisualStageCollapsed,
      responseDisplay,
      setResponseDisplay,
      sceneNavigatorEnabled,
      setSceneNavigatorEnabled,
      fonts,
      reading,
      compact,
      testMode,
    }),
    [
      theme,
      setTheme,
      font,
      setFont,
      fontSize,
      setFontSize,
      readingWidth,
      setReadingWidth,
      readerPageSize,
      setReaderPageSize,
      enterSend,
      setEnterSend,
      readingLanguage,
      setReadingLanguage,
      illustrationsCollapsed,
      setIllustrationsCollapsed,
      visualDensity,
      setVisualDensity,
      visualScale,
      setVisualScale,
      hasExplicitVisualScale,
      workDesignEnabled,
      setWorkDesignEnabled,
      visualStageSize,
      setVisualStageSize,
      visualStageCollapsed,
      setVisualStageCollapsed,
      responseDisplay,
      setResponseDisplay,
      sceneNavigatorEnabled,
      setSceneNavigatorEnabled,
      fonts,
      reading,
      compact,
      testMode,
    ]
  );

  const shellLayoutValue = useMemo<ShellLayoutState>(
    () => ({
      sidebarCollapsed,
      setSidebarCollapsed,
      sidebarWidth,
      setSidebarWidth,
      panelWidth,
      setPanelWidth,
      viewportWidth,
      desktopSidebarWidth,
    }),
    [
      sidebarCollapsed,
      setSidebarCollapsed,
      sidebarWidth,
      setSidebarWidth,
      panelWidth,
      setPanelWidth,
      viewportWidth,
      desktopSidebarWidth,
    ]
  );

  return (
    <PresentationContext value={presentationValue}>
      <ShellLayoutContext value={shellLayoutValue}>
        <PreferenceSyncContext value={preferenceSync}>
          <ReadingPreferencesContext value={reading.settings}>{children}</ReadingPreferencesContext>
        </PreferenceSyncContext>
      </ShellLayoutContext>
    </PresentationContext>
  );
}

export function usePresentation(): PresentationState {
  const value = useContext(PresentationContext);
  if (!value) throw new Error('usePresentation must be used inside PresentationProvider');
  return value;
}

export function useOptionalPresentation(): PresentationState | null {
  return useContext(PresentationContext);
}

export function useShellLayout(): ShellLayoutState {
  const value = useContext(ShellLayoutContext);
  if (!value) throw new Error('useShellLayout must be used inside PresentationProvider');
  return value;
}
