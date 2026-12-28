import { settingFields, SettingLabel } from '../settings/setting-fields.js';
import type { SettingTarget } from '../settings/settings-categories.js';
import { appearanceEndpoints } from '#contracts';
import { useState } from 'react';
import { THEME_PALETTE_ID } from '../../../core/theme-palettes.js';
import { resolvePaletteId } from '../../../core/themes.js';
import type { NativeFigureScale } from '../../../core/native-work.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Switch } from '../../ui/BooleanControls.js';
import { paletteText } from '../library/builtin-labels.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import type { ResponseDisplayMode } from '../../lib/presentation-settings.js';
import { ReadabilitySettings } from '../reader/ReadabilitySettings.js';
import type { ReaderVisualDensityChoice } from '../reader/visuals/visual-state.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { useThemes } from '../settings/ThemeContext.js';
import { usePresentation } from './PresentationContext.js';

export function ReadingSettingsContent({
  onStartFocus,
  onOpenThemes,
}: {
  onStartFocus?: () => void;
  onOpenThemes?: (target?: SettingTarget, scope?: 'chat' | 'bot') => void;
}) {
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
    responseDisplay,
    setResponseDisplay,
    readingLanguage,
    setReadingLanguage,
    illustrationsCollapsed,
    setIllustrationsCollapsed,
    visualDensity,
    setVisualDensity,
    visualScale,
    setVisualScale,
    workDesignEnabled,
    setWorkDesignEnabled,
    reading,
  } = usePresentation();
  const themes = useThemes();
  const [paletteBusy, setPaletteBusy] = useState(false);
  const [paletteError, setPaletteError] = useState<string | null>(null);
  const [fontBusy, setFontBusy] = useState(false);
  const [fontError, setFontError] = useState<string | null>(null);
  const selectedPaletteId = themes.catalog.preferences.defaultPaletteId ?? THEME_PALETTE_ID;
  const activePaletteId = resolvePaletteId(themes.catalog, themes.scope);
  const activePaletteOverride = activePaletteId !== selectedPaletteId;
  const activePaletteScope: 'chat' | 'bot' | null =
    themes.scope.chatId && themes.catalog.preferences.chatPalettes?.[themes.scope.chatId]
      ? 'chat'
      : themes.scope.botId && themes.catalog.preferences.botPalettes?.[themes.scope.botId]
        ? 'bot'
        : null;
  const activePaletteSource =
    activePaletteScope === 'chat' ? '현재 채팅' : activePaletteScope === 'bot' ? '현재 봇' : null;
  const activePaletteTitle =
    activePaletteId === THEME_PALETTE_ID
      ? '레이아웃 원래 색상'
      : (() => {
          const found = themes.catalog.palettes.find((item) => item.id === activePaletteId);
          return found ? paletteText(found).title : '개별 색상 팔레트';
        })();
  const registeredFonts = fonts.catalog?.fonts ?? [];
  const registeredReaderFont = registeredFonts.find(
    (item) => item.id === fonts.catalog?.preferences.readerFontId
  );

  const activeReaderFont = fonts.readerFamily ? registeredReaderFont : undefined;

  async function selectReaderFont(readerFontId: string | null) {
    if (fontBusy || !fonts.catalog) return;
    setFontBusy(true);
    setFontError(null);
    try {
      const preferences = await callEndpoint(appearanceEndpoints.selectFonts, {
        appFontId: fonts.catalog.preferences.appFontId,
        readerFontId,
      });
      fonts.accept({ ...fonts.catalog, preferences });
    } catch (caught) {
      setFontError(toUiMessage(caught, '본문 등록 글꼴을 바꾸지 못했어요.'));
    } finally {
      setFontBusy(false);
    }
  }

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
    <div className="settings-stack reading-preferences">
      <section className="settings-group reading-settings-group" aria-label={'기본 보기'}>
        <header className="settings-group-heading">
          <h3 data-setting="basicView">{'기본 보기'}</h3>
        </header>
        {paletteError && <NoticeBanner tone="error">{paletteError}</NoticeBanner>}
        {fontError && <NoticeBanner tone="error">{fontError}</NoticeBanner>}
        <div className="settings-group-body reading-settings-rows">
          <label className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="palette" />
              {activePaletteOverride && activePaletteSource && (
                <small role="status">
                  {`${activePaletteSource}에 ‘${activePaletteTitle}’ 팔레트가 따로 지정되어 우선 적용 중이에요. `}
                  {onOpenThemes && (
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onOpenThemes('palette', activePaletteScope ?? undefined)}
                    >
                      {'테마와 색상에서 변경'}
                    </button>
                  )}
                </small>
              )}
            </span>
            <span className="settings-row-control">
              <select
                aria-label={'색상 팔레트'}
                value={selectedPaletteId}
                disabled={themes.disabled || themes.loading || paletteBusy}
                onChange={(event) => void selectPalette(event.target.value)}
              >
                <option value={THEME_PALETTE_ID}>{'레이아웃 원래 색상'}</option>
                {themes.catalog.palettes.map((item) => (
                  <option key={item.id} value={item.id}>
                    {paletteText(item).title}
                  </option>
                ))}
              </select>
            </span>
          </label>
          {registeredFonts.length > 0 && (
            <label className="settings-row">
              <span className="settings-row-copy">
                <span className="setting-label">{'본문 등록 글꼴'}</span>
                <small>{'등록한 글꼴을 바로 적용하거나 기본 글꼴로 되돌려요.'}</small>
              </span>
              <span className="settings-row-control">
                <select
                  aria-label={'본문 등록 글꼴'}
                  value={fonts.catalog?.preferences.readerFontId ?? ''}
                  disabled={themes.disabled || fonts.loading || fontBusy}
                  onChange={(event) => void selectReaderFont(event.target.value || null)}
                >
                  <option value="">{'기본 글꼴'}</option>
                  {registeredFonts.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title}
                    </option>
                  ))}
                </select>
              </span>
            </label>
          )}
          <div className="settings-row reading-font-row">
            <span className="settings-row-copy">
              <span className="reading-font-title">
                <SettingLabel name="font" />
                {activeReaderFont && <strong>{activeReaderFont.title}</strong>}
              </span>
              {activeReaderFont ? (
                <small>
                  {'이 글꼴에 없는 글자에 쓸 보조 글꼴을 골라 주세요.'}
                  {onOpenThemes && (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => onOpenThemes('fonts')}
                      >
                        {'글꼴 관리'}
                      </button>
                    </>
                  )}
                </small>
              ) : registeredReaderFont && themes.disabled ? (
                <small>{'사용자 테마를 끈 동안에는 등록 글꼴을 적용하지 않아요.'}</small>
              ) : registeredReaderFont && fonts.runtimeError ? (
                <small>{'등록 글꼴을 불러오지 못해 선택한 기본 글꼴을 사용해요.'}</small>
              ) : onOpenThemes ? (
                <small>
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => onOpenThemes('fonts')}
                  >
                    {'글꼴 등록과 관리'}
                  </button>
                </small>
              ) : null}
            </span>
            <span className="settings-row-control">
              <SegmentedControl<'sans' | 'serif'>
                label={activeReaderFont ? '본문 글꼴에 없는 글자' : '본문 글꼴'}
                value={font}
                options={[
                  { value: 'sans', label: '기본 고딕', style: { fontFamily: 'var(--font-sans)' } },
                  { value: 'serif', label: '명조', style: { fontFamily: 'var(--font-serif)' } },
                ]}
                onChange={(next) => reading.changeLayout(() => setFont(next))}
              />
            </span>
            <div
              className="reading-font-preview prose"
              role="group"
              aria-label={'본문 글꼴 미리보기'}
            >
              {'해 질 무렵, 등대에 불이 켜졌다.'}
              <br />
              {'“오늘은 편지가 왔을까?”'}
            </div>
          </div>
          <label className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="fontSize" />
            </span>
            <span className="reading-range-control">
              <input
                aria-label={'본문 크기'}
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
              <SettingLabel name="width" />
            </span>
            <span className="settings-row-control">
              <SegmentedControl<string>
                label={'본문 폭'}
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
              <SettingLabel name="pageSize" />
            </span>
            <span className="settings-row-control">
              <SegmentedControl<string>
                label={'한 페이지 장면 수'}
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
              <SettingLabel name="navigator" />
            </span>
            <span className="settings-row-control">
              <Switch
                aria-label={'장면 내비게이터 표시'}
                checked={sceneNavigatorEnabled}
                onChange={(event) => setSceneNavigatorEnabled(event.target.checked)}
              />
            </span>
          </label>
        </div>
      </section>

      <section className="settings-group reading-settings-group" aria-label={'화면 연출'}>
        <header className="settings-group-heading">
          <h3>{'화면 연출'}</h3>
        </header>
        <div className="settings-group-body reading-settings-rows">
          <div className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="visual" />
              <small>{'재생성 없이 지나간 장면까지 즉시 바뀌어요.'}</small>
            </span>
            <span className="settings-row-control">
              <SegmentedControl<ReaderVisualDensityChoice>
                label={'화면 연출'}
                testId="reading-visual-density"
                scroll
                size="compact"
                value={visualDensity}
                options={[
                  { value: 'work', label: '작품 기본' },
                  { value: 'off', label: '끄기' },
                  { value: 'subtle', label: '은은하게' },
                  { value: 'expressive', label: '풍부하게' },
                  { value: 'vn', label: 'VN 무대' },
                ]}
                onChange={setVisualDensity}
              />
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="scale" />
            </span>
            <span className="settings-row-control">
              <SegmentedControl<NativeFigureScale>
                label={'이미지 크기'}
                testId="reading-visual-scale"
                size="compact"
                value={visualScale}
                options={[
                  { value: 'sm', label: '작게' },
                  { value: 'md', label: '보통' },
                  { value: 'lg', label: '크게' },
                ]}
                onChange={setVisualScale}
              />
            </span>
          </div>
          <label className="settings-row settings-row-toggle">
            <span className="settings-row-copy">
              <SettingLabel name="workDesign" />
              <small>{'작품의 종이 질감, 구분선, 액자, 색상 분위기를 함께 보여줘요.'}</small>
            </span>
            <span className="settings-row-control">
              <Switch
                aria-label={'작품 고유 디자인'}
                data-testid="reading-work-design-toggle"
                checked={workDesignEnabled}
                onChange={(event) => setWorkDesignEnabled(event.target.checked)}
              />
            </span>
          </label>
        </div>
      </section>

      <section className="settings-group reading-settings-group" aria-label={'응답 표시'}>
        <header className="settings-group-heading">
          <h3>{'응답 표시'}</h3>
        </header>
        <div className="settings-group-body reading-settings-rows">
          <div className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="response" />
            </span>
            <span className="settings-row-control">
              <SegmentedControl<ResponseDisplayMode>
                label={'응답 표시 방식'}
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
              <SettingLabel name="language" />
              <small>{'열어 둔 채팅에도 적용돼요. 이 탭에서 장면별로 고른 보기는 유지해요.'}</small>
            </span>
            <span className="settings-row-control">
              <SegmentedControl<'translation' | 'original'>
                label={settingFields.language[0]}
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
              <SettingLabel name="collapse" />
            </span>
            <span className="settings-row-control">
              <SegmentedControl<'false' | 'true'>
                label={'삽화 기본 표시'}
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
        <button type="button" className="secondary reading-focus-start" onClick={onStartFocus}>
          {'집중 읽기 시작'}
        </button>
      )}
    </div>
  );
}
