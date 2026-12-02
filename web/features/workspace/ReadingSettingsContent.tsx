import { appearanceEndpoints } from '#contracts';
import { useState } from 'react';
import { THEME_PALETTE_ID } from '../../../core/theme-palettes.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Switch } from '../../ui/BooleanControls.js';
import { paletteText } from '../library/builtin-labels.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import type { ResponseDisplayMode } from '../settings/presentation-settings.js';
import { ReadabilitySettings } from '../reader/ReadabilitySettings.js';
import { ReadingSettingsSearch } from '../reader/ReadingSettingsSearch.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { useThemes } from '../settings/ThemeContext.js';
import { usePresentation } from './PresentationContext.js';

export function ReadingSettingsContent({ onStartFocus }: { onStartFocus?: () => void }) {
  const {
    fonts,
    font,
    setFont,
    fontSize,
    setFontSize,
    readingWidth,
    setReadingWidth,
    readerPageSize,
    setReaderPageSize,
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
  } = usePresentation();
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
          <label className="settings-row">
            <span className="settings-row-copy">
              <strong>{'색상 팔레트'}</strong>
            </span>
            <span className="settings-row-control">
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
            </span>
          </label>
          <div className="settings-row">
            <span className="settings-row-copy">
              <strong>{'본문 글꼴'}</strong>
              {registeredReaderFont && (
                <small>
                  {`등록 글꼴 ‘${registeredReaderFont.title}’이 먼저 적용돼요. 이 선택은 그 글꼴에 없는 글자에 쓰여요.`}
                </small>
              )}
            </span>
            <span className="settings-row-control">
              <SegmentedControl<'sans' | 'serif'>
                label={'본문 글꼴'}
                focusTargetAttr="font"
                value={font}
                options={[
                  { value: 'sans', label: '기본 고딕', style: { fontFamily: 'var(--font-sans)' } },
                  { value: 'serif', label: '명조', style: { fontFamily: 'var(--font-serif)' } },
                ]}
                onChange={(next) => reading.changeLayout(() => setFont(next))}
              />
            </span>
          </div>
          <label className="settings-row">
            <span className="settings-row-copy">
              <strong>{'본문 크기'}</strong>
            </span>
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
          <div className="settings-row">
            <span className="settings-row-copy">
              <strong>{'본문 폭'}</strong>
            </span>
            <span className="settings-row-control">
              <SegmentedControl<string>
                label={'본문 폭'}
                focusTargetAttr="width"
                value={String(readingWidth)}
                options={[
                  { value: '640', label: '좁게' },
                  { value: '720', label: '기본' },
                  { value: '880', label: '넓게' },
                ]}
                onChange={(next) => reading.changeLayout(() => setReadingWidth(Number(next)))}
              />
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-row-copy">
              <strong>{'한 페이지 장면 수'}</strong>
            </span>
            <span className="settings-row-control">
              <SegmentedControl<string>
                label={'한 페이지 장면 수'}
                focusTargetAttr="page-size"
                value={String(readerPageSize)}
                options={[
                  { value: '5', label: '5장면' },
                  { value: '15', label: '15장면' },
                  { value: '30', label: '30장면' },
                ]}
                onChange={(next) => {
                  const value = Number(next) as 5 | 15 | 30;
                  setReaderPageSize(value);
                  dispatchEvent(
                    new CustomEvent('uimori:reader-page-size-changed', { detail: value })
                  );
                }}
              />
            </span>
          </div>
          <label className="settings-row settings-row-toggle">
            <span className="settings-row-copy">
              <strong>{'장면 내비게이터'}</strong>
            </span>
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
            <span className="settings-row-copy">
              <strong>{'모바일 월드·모델 빠른 바'}</strong>
            </span>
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
          <div className="settings-row">
            <span className="settings-row-copy">
              <strong>{'응답 표시 방식'}</strong>
            </span>
            <span className="settings-row-control">
              <SegmentedControl<ResponseDisplayMode>
                label={'응답 표시 방식'}
                focusTargetAttr="response"
                value={responseDisplay}
                options={[
                  { value: 'stream', label: '실시간 표시' },
                  { value: 'complete', label: '완료 후 표시' },
                ]}
                onChange={setResponseDisplay}
              />
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-row-copy">
              <strong>{'새 원고의 기본 보기'}</strong>
            </span>
            <span className="settings-row-control">
              <SegmentedControl<'translation' | 'original'>
                label={'새 원고의 기본 보기'}
                focusTargetAttr="language"
                value={readingLanguage}
                options={[
                  { value: 'translation', label: '한국어 번역' },
                  { value: 'original', label: '원문' },
                ]}
                onChange={setReadingLanguage}
              />
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-row-copy">
              <strong>{'삽화 기본 표시'}</strong>
            </span>
            <span className="settings-row-control">
              <SegmentedControl<'false' | 'true'>
                label={'삽화 기본 표시'}
                focusTargetAttr="illustrations"
                value={String(illustrationsCollapsed)}
                options={[
                  { value: 'false', label: '펼쳐서 읽기' },
                  { value: 'true', label: '접어서 읽기' },
                ]}
                onChange={(next) => setIllustrationsCollapsed(next === 'true')}
              />
            </span>
          </div>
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
