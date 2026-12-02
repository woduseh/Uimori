import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react';
import { useFonts } from '../settings/FontContext.js';
import {
  type ResponseDisplayMode,
  readFontSize,
  readPresentationChoice,
  usePresentationSetting,
} from '../settings/presentation-settings.js';
import { ReadingPreferencesContext } from '../reader/ReadingPreferencesContext.js';
import { MIN_CENTER_WIDTH, readSidePanelWidth } from '../../ui/side-panel.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { useCompactLayout } from '../../ui/useCompactLayout.js';
import { useReadingPreferences } from '../reader/useReadingPreferences.js';
import { useTestMode } from '../../lib/useTestMode.js';

export const READING_WIDTHS = [640, 720, 880];
export const READER_PAGE_SIZES = [5, 15, 30] as const;
export type ReaderPageSize = (typeof READER_PAGE_SIZES)[number];
export const SIDEBAR_WIDTH = 248;
export const SIDEBAR_WIDTHS = [SIDEBAR_WIDTH, 320, 400];
export const RAIL_WIDTH = 56;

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
  readingLanguage: string;
  setReadingLanguage: (value: string) => void;
  illustrationsCollapsed: boolean;
  setIllustrationsCollapsed: (value: boolean) => void;
  mobileStatusBarEnabled: boolean;
  setMobileStatusBarEnabled: (value: boolean) => void;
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
  const [sidebarWidth, setSidebarWidth] = usePresentationSetting(storageKeys.sidebarWidth, () =>
    readPresentationChoice(storageKeys.sidebarWidth, SIDEBAR_WIDTHS, SIDEBAR_WIDTH)
  );
  const [theme, setTheme] = usePresentationSetting(storageKeys.theme, () =>
    readPresentationChoice(storageKeys.theme, ['system', 'dark', 'light'] as const, 'system')
  );
  const [font, setFont] = usePresentationSetting<string>(storageKeys.font, () =>
    readPresentationChoice(storageKeys.font, ['sans', 'serif'], 'sans')
  );
  const [fontSize, setFontSize] = usePresentationSetting(storageKeys.fontSize, readFontSize);
  const [enterSend, setEnterSend] = usePresentationSetting(
    storageKeys.enterSend,
    () => readPresentationChoice(storageKeys.enterSend, ['true', 'false'], 'false') === 'true'
  );
  const [readingLanguage, setReadingLanguage] = usePresentationSetting<string>(
    storageKeys.readingLanguage,
    () =>
      readPresentationChoice(
        storageKeys.readingLanguage,
        ['translation', 'original'],
        'translation'
      )
  );
  const [illustrationsCollapsed, setIllustrationsCollapsed] = usePresentationSetting(
    storageKeys.illustrationsCollapsed,
    () =>
      readPresentationChoice(storageKeys.illustrationsCollapsed, ['true', 'false'], 'false') ===
      'true'
  );
  const [mobileStatusBarEnabled, setMobileStatusBarEnabled] = usePresentationSetting(
    storageKeys.mobileStatusBar,
    () => readPresentationChoice(storageKeys.mobileStatusBar, ['true', 'false'], 'false') === 'true'
  );
  const [responseDisplay, setResponseDisplay] = usePresentationSetting<ResponseDisplayMode>(
    storageKeys.responseDisplay,
    () =>
      readPresentationChoice(storageKeys.responseDisplay, ['stream', 'complete'] as const, 'stream')
  );

  const fonts = useFonts();
  const reading = useReadingPreferences(font, fontSize, readingWidth, fonts);
  const desktopSidebarWidth = Math.min(
    sidebarWidth,
    Math.max(SIDEBAR_WIDTH, viewportWidth - MIN_CENTER_WIDTH)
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
    document.documentElement.style.setProperty('--sidebar-w', `${desktopSidebarWidth}px`);
  }, [desktopSidebarWidth]);

  useEffect(() => {
    const viewport = visualViewport;
    const update = () =>
      document.documentElement.style.setProperty(
        '--app-height',
        `${viewport?.height ?? innerHeight}px`
      );
    update();
    viewport?.addEventListener('resize', update);
    return () => viewport?.removeEventListener('resize', update);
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
      mobileStatusBarEnabled,
      setMobileStatusBarEnabled,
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
      mobileStatusBarEnabled,
      setMobileStatusBarEnabled,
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
        <ReadingPreferencesContext value={reading.settings}>{children}</ReadingPreferencesContext>
      </ShellLayoutContext>
    </PresentationContext>
  );
}

export function usePresentation(): PresentationState {
  const value = useContext(PresentationContext);
  if (!value) throw new Error('usePresentation must be used inside PresentationProvider');
  return value;
}

export function useShellLayout(): ShellLayoutState {
  const value = useContext(ShellLayoutContext);
  if (!value) throw new Error('useShellLayout must be used inside PresentationProvider');
  return value;
}
