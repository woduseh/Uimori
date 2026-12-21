import { useLayoutEffect, useState } from 'react';
import { THEME_COLOR_KEYS, type Theme } from '../../../core/themes.js';
import { RisuMessageSurface } from '../reader/LazyRisuMessageSurface.js';
import { readingSample, readingSampleCredit } from '../reader/reading-sample.js';
import { ThemeFrame } from './ThemeFrame.js';
import { applyThemeAssets } from './theme-assets.js';
import { baselineThemeColors } from './theme-color-input.js';

const sampleHtml = () =>
  `<div class="risu-chat-text">${readingSample
    .split('\n\n')
    .map((paragraph) => `<p data-uimori-prose>${paragraph}</p>`)
    .join(
      ''
    )}<small>${readingSampleCredit}</small></div><details><summary>${'봇이 만든 상태창'}</summary><label>${'메모'} <input aria-label="${'테마 예문 메모'}" placeholder="${'테마를 바꿔도 유지돼요'}" /></label></details>`;

export function ThemeSamplePreview({
  headingId,
  title,
  beside,
  isolatedTheme,
}: {
  headingId: string;
  title: string;
  beside: boolean;
  isolatedTheme?: Theme;
}) {
  const [sampleHost, setSampleHost] = useState<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!sampleHost || !isolatedTheme) return;
    const rootEl = document.documentElement;
    const applyColors = () => {
      const appMode = rootEl.dataset.theme === 'dark' ? 'dark' : 'light';
      const colors = isolatedTheme.colors[appMode];
      const fallback = baselineThemeColors[appMode];
      for (const key of THEME_COLOR_KEYS) {
        const value = colors[key] ?? fallback[key];
        if (value) sampleHost.style.setProperty(`--${key}`, value);
        else sampleHost.style.removeProperty(`--${key}`);
      }
      const lineValue = colors.line ?? fallback.line;
      if (lineValue) sampleHost.style.setProperty('--border', lineValue);
      else sampleHost.style.removeProperty('--border');
    };
    applyColors();
    const observer = new MutationObserver(applyColors);
    observer.observe(rootEl, { attributes: true, attributeFilter: ['data-theme'] });
    const removeAssets = applyThemeAssets(sampleHost, isolatedTheme.assets);
    return () => {
      removeAssets();
      observer.disconnect();
      for (const key of THEME_COLOR_KEYS) sampleHost.style.removeProperty(`--${key}`);
      sampleHost.style.removeProperty('--border');
    };
  }, [sampleHost, isolatedTheme]);

  const content = (
    <div ref={setSampleHost} className={isolatedTheme ? 'theme-sample-isolated' : undefined}>
      <ThemeFrame theme={isolatedTheme}>
        <div slot="request">{'조용한 도서관에서 이야기를 시작해줘.'}</div>
        <div slot="heading" className="scene-header">
          <strong>{'첫 번째 장면'}</strong>
          <span>{'원문과 번역'}</span>
        </div>
        <div slot="body">
          <RisuMessageSurface
            html={sampleHtml()}
            themeCss={isolatedTheme ? isolatedTheme.messageCss : undefined}
            onAction={async () => {}}
            disabled
          />
        </div>
        <div slot="actions" className="source-actions">
          <button type="button">{'본문 작업 예시'}</button>
        </div>
      </ThemeFrame>
    </div>
  );

  return beside ? (
    <section className="theme-sample theme-preview" aria-labelledby={headingId}>
      <h3 id={headingId}>{title}</h3>
      {content}
    </section>
  ) : (
    <details className="theme-sample">
      <summary>{title}</summary>
      {content}
    </details>
  );
}
