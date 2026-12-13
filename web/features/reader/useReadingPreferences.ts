import {
  readingScrollport,
  readerLocation,
  THEME_BODY_SCROLL_SELECTOR,
} from '../settings/theme-body-scroll.js';
import { useCallback, useLayoutEffect, useRef } from 'react';
import { readingPositionElements } from './reader-dom.js';
import { READING_LAYOUT_CHANGE_EVENT } from './reading-dom.js';
import {
  readPresentationSetting,
  usePresentationSetting,
} from '../../lib/presentation-settings.js';
import { defaultAppFont } from '../../../core/fonts.js';
import { tryParseJson } from '../../lib/json.js';
import {
  normalizeReadability,
  READABILITY_STORAGE_KEY,
  type ReadabilitySettings,
} from './reading-preferences.js';

function readPreferences() {
  return normalizeReadability(tryParseJson(readPresentationSetting(READABILITY_STORAGE_KEY), null));
}

type ReadingPosition = { element: HTMLElement; scrollport: HTMLElement; top: number };
function readingPositions(): ReadingPosition[] {
  return [
    ...document.querySelectorAll<HTMLElement>(
      `[data-reader-scrollport], .helper-messages, ${THEME_BODY_SCROLL_SELECTOR}`
    ),
  ]
    .filter((scrollport) => scrollport.getClientRects().length > 0)
    .flatMap((scrollport) => {
      const viewport = scrollport.getBoundingClientRect();
      const element =
        readingPositionElements(scrollport).find((candidate) => {
          const rect = candidate.getBoundingClientRect();
          return (
            readingScrollport(candidate) === scrollport &&
            rect.bottom > viewport.top &&
            rect.top < viewport.bottom
          );
        }) ??
        (scrollport.matches('[data-reader-scrollport]') &&
        scrollport.querySelector(THEME_BODY_SCROLL_SELECTOR)
          ? readerLocation(scrollport)?.source
          : undefined);
      return element ? [{ element, scrollport, top: element.getBoundingClientRect().top }] : [];
    });
}

export function useReadingPreferences(
  font: string,
  fontSize: number,
  width: number,
  {
    appFamily = null,
    readerFamily = null,
  }: { appFamily?: string | null; readerFamily?: string | null } = {}
) {
  const positions = useRef<ReadingPosition[]>([]);
  const changeLayout = useCallback((change: () => void) => {
    positions.current = readingPositions();
    change();
  }, []);
  const [settings, setSettings] = usePresentationSetting(READABILITY_STORAGE_KEY, readPreferences, {
    serialize: JSON.stringify,
    receive: changeLayout,
  });
  const update = useCallback(
    (next: ReadabilitySettings) => changeLayout(() => setSettings(normalizeReadability(next))),
    [changeLayout, setSettings]
  );
  useLayoutEffect(() => {
    const root = document.documentElement;
    const anchors = positions.current.length ? positions.current : readingPositions();
    root.style.setProperty(
      '--app-font-family',
      appFamily ? `${appFamily}, ${defaultAppFont}` : defaultAppFont
    );
    if (appFamily) {
      root.style.setProperty('--font-display-family', `${appFamily}, ${defaultAppFont}`);
    } else {
      root.style.removeProperty('--font-display-family');
    }
    root.dataset.readingFont = font;
    root.style.setProperty(
      '--reading-font-family',
      readerFamily
        ? `${readerFamily}, ${font === 'serif' ? 'Georgia, "Batang", "Noto Serif CJK KR", serif' : defaultAppFont}`
        : font === 'serif'
          ? 'Georgia, "Batang", "Noto Serif CJK KR", serif'
          : defaultAppFont
    );
    root.style.setProperty('--reading', `${fontSize}px`);
    root.style.setProperty('--reading-width', `${width}px`);
    if (settings.lineHeight === null) root.style.removeProperty('--reading-line-height');
    else root.style.setProperty('--reading-line-height', String(settings.lineHeight));
    if (settings.paragraphSpacing === null) {
      root.style.removeProperty('--reading-paragraph-gap');
      delete root.dataset.readingParagraphSpacing;
    } else {
      root.style.setProperty('--reading-paragraph-gap', `${settings.paragraphSpacing}em`);
      root.dataset.readingParagraphSpacing = 'custom';
    }
    for (const { element, scrollport, top } of anchors) {
      if (element.isConnected && scrollport.isConnected)
        scrollport.scrollTop += element.getBoundingClientRect().top - top;
    }
    positions.current = [];
    window.dispatchEvent(new Event(READING_LAYOUT_CHANGE_EVENT));
  }, [font, fontSize, width, settings, appFamily, readerFamily]);
  return { settings, update, changeLayout };
}
