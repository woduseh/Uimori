import { useState } from 'react';
import { appearanceEndpoints } from '#contracts';
import { THEME_PALETTE_ID } from '../../../core/theme-palettes.js';
import { callEndpoint } from '../../api.js';
import { toUiMessage } from '../../api-errors.js';
import { Switch } from '../../BooleanControls.js';
import { paletteText } from '../../builtin-labels.js';
import type { useFonts } from '../../FontContext.js';
import { NoticeBanner } from '../../NoticeBanner.js';
import type { ResponseDisplayMode } from '../../presentation-settings.js';
import { ReadabilitySettings } from '../../ReadabilitySettings.js';
import { ReadingSettingsSearch } from '../../ReadingSettingsSearch.js';
import { useThemes } from '../../ThemeContext.js';
import type { useReadingPreferences } from '../../useReadingPreferences.js';

export function ReadingSettingsContent({
  fonts,
  font,
  setFont,
  fontSize,
  setFontSize,
  readingWidth,
  setReadingWidth,
  sceneNavigatorEnabled,
  setSceneNavigatorEnabled,
  mobileStatusBarEnabled,
  setMobileStatusBarEnabled,
  responseDisplay,
  setResponseDisplay,
  readingLanguage,
  setReadingLanguage,
  illustrationsCollapsed,
  setIllustrationsCollapsed,
  reading,
  onStartFocus,
}: {
  fonts: ReturnType<typeof useFonts>;
  font: string;
  setFont: (value: string) => void;
  fontSize: number;
  setFontSize: (value: number) => void;
  readingWidth: number;
  setReadingWidth: (value: number) => void;
  sceneNavigatorEnabled: boolean;
  setSceneNavigatorEnabled: (value: boolean) => void;
  mobileStatusBarEnabled: boolean;
  setMobileStatusBarEnabled: (value: boolean) => void;
  responseDisplay: ResponseDisplayMode;
  setResponseDisplay: (value: ResponseDisplayMode) => void;
  readingLanguage: string;
  setReadingLanguage: (value: string) => void;
  illustrationsCollapsed: boolean;
  setIllustrationsCollapsed: (value: boolean) => void;
  reading: ReturnType<typeof useReadingPreferences>;
  onStartFocus?: () => void;
}) {
  const themes = useThemes();
  const [paletteBusy, setPaletteBusy] = useState(false);
  const [paletteError, setPaletteError] = useState<string | null>(null);
  const selectedPaletteId = themes.catalog.preferences.defaultPaletteId ?? THEME_PALETTE_ID;
  const registeredReaderFont = fonts.catalog?.fonts.find(
    (item) => item.id === fonts.catalog?.preferences.readerFontId
  );
  async function selectPalette(paletteId: string) {
    if (paletteBusy) return;
    setPaletteBusy(true);
    setPaletteError(null);
    try {
      await callEndpoint(appearanceEndpoints.selectTheme, {
        dimension: 'palette',
        scope: 'global',
        paletteId,
        expectedRevision: themes.catalog.preferences.revision,
      });
      await themes.refresh();
    } catch (caught) {
      setPaletteError(toUiMessage(caught, '색상 팔레트를 바꾸지 못했어요.'));
    } finally {
      setPaletteBusy(false);
    }
  }
  return (
    <ReadingSettingsSearch searchable={!!onStartFocus}>
      <section className="settings-group reading-settings-group" aria-label={'기본 보기'}>
        <header className="settings-group-heading">
          <h4>{'기본 보기'}</h4>
        </header>
        {paletteError && <NoticeBanner tone="error">{paletteError}</NoticeBanner>}
        <div className="settings-group-body reading-settings-rows">
          <label>
            {'색상 팔레트'}
            <select
              aria-label={'색상 팔레트'}
              data-reading-setting="palette"
              value={selectedPaletteId}
              disabled={themes.disabled || themes.loading || paletteBusy}
              onChange={(event) => void selectPalette(event.target.value)}
            >
              <option value={THEME_PALETTE_ID}>{'테마 기본 색상 · 고서관 (우이)'}</option>
              {themes.catalog.palettes.map((item) => (
                <option key={item.id} value={item.id}>
                  {paletteText(item).title}
                </option>
              ))}
            </select>
          </label>
          <label>
            {'본문 글꼴'}
            <select
              aria-label={'본문 글꼴'}
              data-reading-setting="font"
              value={font}
              onChange={(event) => reading.changeLayout(() => setFont(event.target.value))}
            >
              <option value="sans">{'기본 고딕'}</option>
              <option value="serif">{'명조'}</option>
            </select>
            {registeredReaderFont && (
              <small className="muted">
                {`등록 글꼴 ‘${registeredReaderFont.title}’이 먼저 적용돼요. 이 선택은 그 글꼴에 없는 글자에 쓰여요.`}
              </small>
            )}
          </label>
          <label>
            {'본문 크기'}
            <span className="reading-range-control">
              <input
                aria-label={'본문 크기'}
                data-reading-setting="size"
                type="range"
                min={9}
                max={28}
                step={1}
                value={fontSize}
                onChange={(event) =>
                  reading.changeLayout(() => setFontSize(Number(event.target.value)))
                }
              />
              <output>{fontSize}px</output>
            </span>
          </label>
          <label>
            {'본문 폭'}
            <select
              aria-label={'본문 폭'}
              data-reading-setting="width"
              value={readingWidth}
              onChange={(event) =>
                reading.changeLayout(() => setReadingWidth(Number(event.target.value)))
              }
            >
              <option value={640}>{'좁게'}</option>
              <option value={720}>{'기본'}</option>
              <option value={880}>{'넓게'}</option>
            </select>
          </label>
          <label className="settings-row settings-row-toggle">
            <span>{'장면 내비게이터'}</span>
            <span className="settings-row-control">
              <Switch
                aria-label={'장면 내비게이터 표시'}
                data-reading-setting="navigator"
                checked={sceneNavigatorEnabled}
                onChange={(event) => setSceneNavigatorEnabled(event.target.checked)}
              />
            </span>
          </label>
          <label className="settings-row settings-row-toggle">
            <span>{'모바일 월드·모델 빠른 바'}</span>
            <span className="settings-row-control">
              <Switch
                aria-label={'모바일 월드·모델 빠른 바 표시'}
                data-reading-setting="mobile-status-bar"
                checked={mobileStatusBarEnabled}
                onChange={(event) => setMobileStatusBarEnabled(event.target.checked)}
              />
            </span>
          </label>
        </div>
      </section>

      <section className="settings-group reading-settings-group" aria-label={'응답 표시'}>
        <header className="settings-group-heading">
          <h4>{'응답 표시'}</h4>
        </header>
        <div className="settings-group-body reading-settings-rows">
          <label>
            {'응답 표시 방식'}
            <select
              aria-label={'응답 표시 방식'}
              data-reading-setting="response"
              value={responseDisplay}
              onChange={(event) => setResponseDisplay(event.target.value as ResponseDisplayMode)}
            >
              <option value="stream">{'실시간 표시'}</option>
              <option value="complete">{'완료 후 한 번에 표시'}</option>
            </select>
          </label>
          <label>
            {'새 원고의 기본 보기'}
            <select
              aria-label={'새 원고의 기본 보기'}
              data-reading-setting="language"
              value={readingLanguage}
              onChange={(event) => setReadingLanguage(event.target.value)}
            >
              <option value="translation">{'한국어 번역'}</option>
              <option value="original">{'원문'}</option>
            </select>
          </label>
          <label>
            {'삽화 기본 표시'}
            <select
              aria-label={'삽화 기본 표시'}
              data-reading-setting="illustrations"
              value={String(illustrationsCollapsed)}
              onChange={(event) => setIllustrationsCollapsed(event.target.value === 'true')}
            >
              <option value="false">{'펼쳐서 읽기'}</option>
              <option value="true">{'접어서 읽기'}</option>
            </select>
          </label>
        </div>
      </section>
      <ReadabilitySettings value={reading.settings} onChange={reading.update} />
      {onStartFocus && (
        <button className="secondary reading-focus-start" onClick={onStartFocus}>
          {'집중 읽기 시작'}
        </button>
      )}
    </ReadingSettingsSearch>
  );
}
