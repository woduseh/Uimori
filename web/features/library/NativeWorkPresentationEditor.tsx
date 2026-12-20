import { useId, useState } from 'react';
import type { NarrativeEntity } from '../../../core/narrative-entities.js';
import { resolveWorkVisualPresentation } from '../../../core/native-visual-scene.js';
import {
  NATIVE_FIGURE_SCALES,
  NATIVE_FIGURE_STYLES,
  NATIVE_PROSE_DIALOGUES,
  NATIVE_PROSE_DIVIDERS,
  NATIVE_PROSE_FRAMES,
  NATIVE_PROSE_SURFACES,
  NATIVE_PROSE_TYPEFACES,
  NATIVE_STAGE_ASPECTS,
  NATIVE_STAGE_FRAMINGS,
  NATIVE_VISUAL_ATMOSPHERES,
  NATIVE_VISUAL_GUIDE_MAX_CHARS,
  type NativeFigureScale,
  type NativeFigureStyle,
  type NativeFigureStyleName,
  type NativeProseDialogue,
  type NativeProseDivider,
  type NativeProseFrame,
  type NativeProseStyle,
  type NativeProseSurface,
  type NativeProseTypeface,
  type NativeReaderPresentation,
  type NativeStageAspect,
  type NativeStageFraming,
  type NativeStageStyle,
  type NativeVisualAtmosphere,
  type NativeVisualDefinition,
  type NativeVisualDensity,
  type NativeVisualVariant,
  type NativeWork,
  type NativeWorkPresentation,
} from '../../../core/native-work.js';
import { DEFAULT_PALETTE_COLORS } from '../../../core/theme-palettes.js';
import {
  BUILTIN_THEME_IDS,
  THEME_COLOR_KEYS,
  type BuiltinThemeId,
  type ThemeColorKey,
} from '../../../core/themes.js';
import { formatNumber } from '../../lib/format.js';
import { Switch } from '../../ui/BooleanControls.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { AddIcon, MoonIcon, SunIcon } from '../../ui/ui-icons.js';
import '../reader/visuals/reader-visuals.css';
import { themeColorLabel, themeText } from './builtin-labels.js';
import { ColorTokenInput } from './ColorTokenInput.js';
import { NativeVisualPresetEditor } from './NativeVisualPresetEditor.js';
import { NativeExpressionAliases, NativeVisualVariants } from './NativeVisualRules.js';
import { NativeWorkPresentationPreview } from './NativeWorkPresentationPreview.js';
import {
  FIGURE_SCALE_LABELS,
  FIGURE_STYLE_LABELS,
  PROSE_DIALOGUE_LABELS,
  PROSE_DIVIDER_LABELS,
  PROSE_FRAME_LABELS,
  PROSE_SURFACE_LABELS,
  PROSE_TYPEFACE_LABELS,
  STAGE_ASPECT_LABELS,
  STAGE_FRAMING_LABELS,
  VISUAL_ATMOSPHERE_LABELS,
  VISUAL_DENSITY_LABELS,
} from './visual-labels.js';

function cleanProseStyle(prose: NativeProseStyle | undefined): NativeProseStyle | undefined {
  if (!prose) return undefined;
  const out: NativeProseStyle = {};
  if (prose.surface) out.surface = prose.surface;
  if (prose.typeface) out.typeface = prose.typeface;
  if (prose.frame) out.frame = prose.frame;
  if (prose.dialogue) out.dialogue = prose.dialogue;
  if (prose.divider) out.divider = prose.divider;
  if (prose.dropCap !== undefined) out.dropCap = prose.dropCap;
  return Object.keys(out).length > 0 ? out : undefined;
}

function cleanStageStyle(stage: NativeStageStyle | undefined): NativeStageStyle | undefined {
  if (!stage) return undefined;
  const out: NativeStageStyle = {};
  if (stage.aspect) out.aspect = stage.aspect;
  if (stage.framing) out.framing = stage.framing;
  if (stage.atmosphere) out.atmosphere = stage.atmosphere;
  return Object.keys(out).length > 0 ? out : undefined;
}

function cleanFigureStyle(figure: NativeFigureStyle | undefined): NativeFigureStyle | undefined {
  if (!figure) return undefined;
  const out: NativeFigureStyle = {};
  if (figure.style) out.style = figure.style;
  if (figure.defaultScale) out.defaultScale = figure.defaultScale;
  return Object.keys(out).length > 0 ? out : undefined;
}

function cleanReader(
  reader: NativeReaderPresentation | undefined
): NativeReaderPresentation | undefined {
  if (!reader) return undefined;
  const light: Partial<Record<ThemeColorKey, string>> = {};
  const dark: Partial<Record<ThemeColorKey, string>> = {};
  for (const [key, value] of Object.entries(reader.colors?.light ?? {})) {
    if (typeof value === 'string' && value.trim()) light[key as ThemeColorKey] = value;
  }
  for (const [key, value] of Object.entries(reader.colors?.dark ?? {})) {
    if (typeof value === 'string' && value.trim()) dark[key as ThemeColorKey] = value;
  }
  const hasColors = Object.keys(light).length > 0 || Object.keys(dark).length > 0;
  const prose = cleanProseStyle(reader.prose);
  const stage = cleanStageStyle(reader.stage);
  const figure = cleanFigureStyle(reader.figure);
  if (!reader.baseThemeId && !hasColors && !prose && !stage && !figure) return undefined;
  return {
    ...(reader.baseThemeId ? { baseThemeId: reader.baseThemeId } : {}),
    ...(hasColors ? { colors: { light, dark } } : {}),
    ...(prose ? { prose } : {}),
    ...(stage ? { stage } : {}),
    ...(figure ? { figure } : {}),
  };
}

function cleanPresentation(
  presentation: NativeWorkPresentation | undefined
): NativeWorkPresentation | undefined {
  if (!presentation) return undefined;
  const reader = cleanReader(presentation.reader);
  const css =
    presentation.css && (presentation.css.readerCss?.trim() || presentation.css.viewCss?.trim())
      ? presentation.css
      : undefined;
  if (!reader && !css) return undefined;
  return {
    ...(reader ? { reader } : {}),
    ...(css ? { css } : {}),
  };
}

function cleanVisuals(
  visuals: NativeVisualDefinition | undefined
): NativeVisualDefinition | undefined {
  if (!visuals) return undefined;
  const out: NativeVisualDefinition = {};
  if (visuals.guideMd && visuals.guideMd.trim().length > 0) out.guideMd = visuals.guideMd;
  if (visuals.defaultDensity) out.defaultDensity = visuals.defaultDensity;
  if (visuals.assets && Object.keys(visuals.assets).length > 0) out.assets = visuals.assets;
  if (visuals.expressionAliases && Object.keys(visuals.expressionAliases).length > 0) {
    out.expressionAliases = visuals.expressionAliases;
  }
  if (visuals.presets && Object.keys(visuals.presets).length > 0) out.presets = visuals.presets;
  if (visuals.variants && visuals.variants.length > 0) out.variants = visuals.variants;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function NativeWorkPresentationEditor({
  work,
  entities = [],
  disabled,
  onChangeWork,
}: {
  work: NativeWork;
  entities?: readonly NarrativeEntity[];
  disabled: boolean;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const visualGuideId = useId();
  const visuals = work.visuals;
  const [variantIndex, setVariantIndex] = useState(-1);
  const variant = visuals?.variants?.[variantIndex];
  const reader = variant ? variant.reader : work.presentation?.reader;
  const density = variant ? variant.defaultDensity : visuals?.defaultDensity;
  const inherited = '작품 기본값';
  const preview = variant
    ? resolveWorkVisualPresentation({
        presentation: work.presentation,
        visuals: { defaultDensity: visuals?.defaultDensity, variants: [variant] },
        workValues: { [variant.when.field]: variant.when.equals },
      })
    : null;
  const initialThemeMode = (): 'light' | 'dark' =>
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'
      ? 'dark'
      : 'light';
  const [readerColorMode, setReaderColorMode] = useState<'light' | 'dark'>(initialThemeMode);
  const [previewMode, setPreviewMode] = useState<'light' | 'dark'>(initialThemeMode);
  const [newReaderKey, setNewReaderKey] = useState<ThemeColorKey>('bg');

  const updateVisuals = (updater: (current: NativeVisualDefinition) => NativeVisualDefinition) => {
    onChangeWork((current) => {
      const nextVisuals = cleanVisuals(updater(current.visuals ?? {}));
      const next: NativeWork = { ...current };
      if (nextVisuals) next.visuals = nextVisuals;
      else delete next.visuals;
      return next;
    });
  };

  const updateVariant = (updater: (next: NativeVisualVariant) => void) => {
    updateVisuals((current) => {
      const selected = current.variants?.[variantIndex];
      if (!selected) return current;
      const next = { ...selected };
      updater(next);
      return { ...current, variants: current.variants!.with(variantIndex, next) };
    });
  };

  const updatePresentation = (
    updater: (current: NativeWorkPresentation) => NativeWorkPresentation
  ) => {
    if (variant) {
      updateVariant((next) => {
        const updated = cleanReader(updater({ reader: next.reader }).reader);
        if (updated) next.reader = updated;
        else delete next.reader;
      });
      return;
    }
    onChangeWork((current) => {
      const nextPres = cleanPresentation(updater(current.presentation ?? {}));
      const next: NativeWork = { ...current };
      if (nextPres) next.presentation = nextPres;
      else delete next.presentation;
      return next;
    });
  };

  const updateReaderProse = (updater: (prose: NativeProseStyle) => NativeProseStyle) => {
    updatePresentation((current) => {
      const nextProse = cleanProseStyle(updater({ ...(current.reader?.prose ?? {}) }));
      const nextReader: NativeReaderPresentation = { ...(current.reader ?? {}) };
      if (nextProse) nextReader.prose = nextProse;
      else delete nextReader.prose;
      return { ...current, reader: nextReader };
    });
  };

  const updateReaderFigure = (updater: (figure: NativeFigureStyle) => NativeFigureStyle) => {
    updatePresentation((current) => {
      const nextFigure = cleanFigureStyle(updater({ ...(current.reader?.figure ?? {}) }));
      const nextReader: NativeReaderPresentation = { ...(current.reader ?? {}) };
      if (nextFigure) nextReader.figure = nextFigure;
      else delete nextReader.figure;
      return { ...current, reader: nextReader };
    });
  };

  const updateReaderStage = (updater: (stage: NativeStageStyle) => NativeStageStyle) => {
    updatePresentation((current) => {
      const nextStage = cleanStageStyle(updater({ ...(current.reader?.stage ?? {}) }));
      const nextReader: NativeReaderPresentation = { ...(current.reader ?? {}) };
      if (nextStage) nextReader.stage = nextStage;
      else delete nextReader.stage;
      return { ...current, reader: nextReader };
    });
  };

  const updateReaderColor = (mode: 'light' | 'dark', key: ThemeColorKey, value: string | null) => {
    updatePresentation((current) => {
      const prevReader = current.reader ?? {};
      const prevColors = prevReader.colors ?? { light: {}, dark: {} };
      const nextMode = { ...prevColors[mode] };
      if (value === null) delete nextMode[key];
      else nextMode[key] = value;
      return {
        ...current,
        reader: {
          ...prevReader,
          colors: { ...prevColors, [mode]: nextMode },
        },
      };
    });
  };

  const readerLightCount = Object.keys(reader?.colors?.light ?? {}).length;
  const readerDarkCount = Object.keys(reader?.colors?.dark ?? {}).length;
  const totalReaderOverrides = readerLightCount + readerDarkCount;
  const currentReaderEntries = Object.entries(reader?.colors?.[readerColorMode] ?? {}) as [
    ThemeColorKey,
    string,
  ][];
  const selectedThemeInfo = reader?.baseThemeId
    ? themeText({ id: reader.baseThemeId, title: reader.baseThemeId })
    : null;
  const proseStyle = reader?.prose;
  const figureStyle = reader?.figure;
  const stageStyle = reader?.stage;

  return (
    <div className="native-section-body studio-wide-canvas studio-presentation-workbench">
      <div className="studio-presentation-author">
        <NativeVisualVariants
          controls={work.controls}
          variants={visuals?.variants}
          index={variantIndex}
          onSelect={setVariantIndex}
          disabled={disabled}
          onChange={(variants) => updateVisuals((current) => ({ ...current, variants }))}
        />
        <section className="studio-presentation-section" aria-label="리더 기본 표현">
          <div className="studio-section-head">
            <h3>{variant ? '조건별 리더 표현' : '리더 기본 표현'}</h3>
            <p className="entity-helper-text">
              {
                '채팅이나 봇에 별도 테마를 지정하지 않았을 때 기본으로 적용되는 내장 레이아웃, 화면 연출 밀도, 색상이에요. 사용자 설정이 항상 우선해요.'
              }
            </p>
          </div>

          <label>
            <span>{'기반 내장 레이아웃'}</span>
            <select
              disabled={disabled}
              value={reader?.baseThemeId ?? ''}
              onChange={(event) => {
                const value = event.target.value as BuiltinThemeId | '';
                updatePresentation((current) => {
                  const nextReader = { ...(current.reader ?? {}) };
                  if (value) nextReader.baseThemeId = value;
                  else delete nextReader.baseThemeId;
                  return { ...current, reader: nextReader };
                });
              }}
            >
              <option value="">{variant ? inherited : '앱 기본값 따름'}</option>
              {BUILTIN_THEME_IDS.map((id) => (
                <option key={id} value={id}>
                  {themeText({ id, title: id }).title}
                </option>
              ))}
            </select>
            {selectedThemeInfo?.description && (
              <span className="entity-helper-text">{selectedThemeInfo.description}</span>
            )}
          </label>

          <div className="studio-visual-density-row">
            <span className="studio-field-label">{'기본 화면 연출'}</span>
            <SegmentedControl<NativeVisualDensity | ''>
              label="기본 화면 연출"
              testId="studio-default-visual-density"
              size="compact"
              scroll
              disabled={disabled}
              value={density ?? ''}
              options={[
                { value: '', label: variant ? inherited : '자동' },
                { value: 'off', label: VISUAL_DENSITY_LABELS.off },
                { value: 'subtle', label: VISUAL_DENSITY_LABELS.subtle },
                { value: 'expressive', label: VISUAL_DENSITY_LABELS.expressive },
                { value: 'vn', label: VISUAL_DENSITY_LABELS.vn },
              ]}
              onChange={(nextDensity) => {
                if (variant) {
                  updateVariant((next) => {
                    if (nextDensity) next.defaultDensity = nextDensity;
                    else delete next.defaultDensity;
                  });
                  return;
                }
                updateVisuals((current) => {
                  const next = { ...current };
                  if (nextDensity) next.defaultDensity = nextDensity;
                  else delete next.defaultDensity;
                  return next;
                });
              }}
            />
            <span className="entity-helper-text">
              {
                '작품의 기본 비주얼 표현 방식을 정해요. 독자는 읽기 화면에서 재생성 없이 언제든 모드를 바꿀 수 있어요.'
              }
            </span>
          </div>

          <details className="native-advanced studio-disclosure">
            <summary>
              <span>{'리더 색상 토큰 덮어쓰기'}</span>
              {totalReaderOverrides > 0 && (
                <span className="studio-summary-meta">
                  {`${formatNumber(totalReaderOverrides)}개 지정`}
                </span>
              )}
            </summary>
            <div className="entity-disclosure-body">
              <div className="studio-surface-tokens-bar">
                <SegmentedControl<'light' | 'dark'>
                  label="리더 색상 모드"
                  size="compact"
                  value={readerColorMode}
                  options={[
                    {
                      value: 'light',
                      label: '라이트',
                      icon: SunIcon,
                      count: readerLightCount > 0 ? readerLightCount : undefined,
                    },
                    {
                      value: 'dark',
                      label: '다크',
                      icon: MoonIcon,
                      count: readerDarkCount > 0 ? readerDarkCount : undefined,
                    },
                  ]}
                  onChange={(nextMode) => {
                    setReaderColorMode(nextMode);
                    setPreviewMode(nextMode);
                  }}
                />
              </div>

              <div className="native-presentation-add-row">
                <select
                  aria-label={
                    readerColorMode === 'light' ? '추가할 라이트 색상 키' : '추가할 다크 색상 키'
                  }
                  disabled={disabled}
                  value={newReaderKey}
                  onChange={(event) => setNewReaderKey(event.target.value as ThemeColorKey)}
                >
                  {THEME_COLOR_KEYS.map((key) => (
                    <option key={key} value={key}>
                      {`${themeColorLabel(key)} (${key})`}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="secondary"
                  disabled={disabled}
                  onClick={() => {
                    if (!Object.hasOwn(reader?.colors?.[readerColorMode] ?? {}, newReaderKey)) {
                      updateReaderColor(
                        readerColorMode,
                        newReaderKey,
                        DEFAULT_PALETTE_COLORS[readerColorMode][newReaderKey]
                      );
                    }
                  }}
                >
                  <AddIcon size={16} aria-hidden="true" />
                  {'추가'}
                </button>
              </div>

              {currentReaderEntries.length === 0 ? (
                <p className="entity-helper-text">
                  {'지정한 색상 덮어쓰기가 없어요. 위에서 바꿀 색상 키를 골라 추가해 보세요.'}
                </p>
              ) : (
                <div className="studio-color-token-list">
                  {currentReaderEntries.map(([key, color]) => (
                    <ColorTokenInput
                      key={`${readerColorMode}:${key}`}
                      label={themeColorLabel(key)}
                      tokenKey={key}
                      value={color}
                      fallbackHex={DEFAULT_PALETTE_COLORS[readerColorMode][key]}
                      disabled={disabled}
                      onChange={(nextValue) => updateReaderColor(readerColorMode, key, nextValue)}
                      onRemove={() => updateReaderColor(readerColorMode, key, null)}
                      removeLabel={`${key} 색상 삭제`}
                    />
                  ))}
                </div>
              )}
            </div>
          </details>
        </section>

        <section
          className="studio-presentation-section studio-presentation-divider"
          aria-label="본문 분위기 및 디자인"
        >
          <div className="studio-section-head">
            <h3>{'본문 분위기 및 디자인'}</h3>
            <p className="entity-helper-text">
              {
                '이미지 태그가 하나도 없어도 작품의 질감, 서체, 대사 강조, 장면 구분선으로 고유한 책 분위기를 만들어요.'
              }
            </p>
          </div>

          <div className="native-work-grid-2">
            <label>
              <span>{'표면 질감'}</span>
              <select
                aria-label="표면 질감"
                disabled={disabled}
                value={
                  !variant && proseStyle?.surface === 'plain' ? '' : (proseStyle?.surface ?? '')
                }
                onChange={(event) => {
                  const value = event.target.value as NativeProseSurface | '';
                  updateReaderProse((current) => {
                    if (value) current.surface = value;
                    else delete current.surface;
                    return current;
                  });
                }}
              >
                <option value="">{variant ? inherited : PROSE_SURFACE_LABELS.plain}</option>
                {NATIVE_PROSE_SURFACES.filter((item) => variant || item !== 'plain').map(
                  (surface) => (
                    <option key={surface} value={surface}>
                      {PROSE_SURFACE_LABELS[surface]}
                    </option>
                  )
                )}
              </select>
            </label>

            <label>
              <span>{'서체'}</span>
              <select
                aria-label="서체"
                disabled={disabled}
                value={
                  !variant && proseStyle?.typeface === 'reader' ? '' : (proseStyle?.typeface ?? '')
                }
                onChange={(event) => {
                  const value = event.target.value as NativeProseTypeface | '';
                  updateReaderProse((current) => {
                    if (value) current.typeface = value;
                    else delete current.typeface;
                    return current;
                  });
                }}
              >
                <option value="">{variant ? inherited : PROSE_TYPEFACE_LABELS.reader}</option>
                {NATIVE_PROSE_TYPEFACES.filter((item) => variant || item !== 'reader').map(
                  (typeface) => (
                    <option key={typeface} value={typeface}>
                      {PROSE_TYPEFACE_LABELS[typeface]}
                    </option>
                  )
                )}
              </select>
            </label>

            <label>
              <span>{'프레임'}</span>
              <select
                aria-label="프레임"
                disabled={disabled}
                value={!variant && proseStyle?.frame === 'none' ? '' : (proseStyle?.frame ?? '')}
                onChange={(event) => {
                  const value = event.target.value as NativeProseFrame | '';
                  updateReaderProse((current) => {
                    if (value) current.frame = value;
                    else delete current.frame;
                    return current;
                  });
                }}
              >
                <option value="">{variant ? inherited : PROSE_FRAME_LABELS.none}</option>
                {NATIVE_PROSE_FRAMES.filter((item) => variant || item !== 'none').map((frame) => (
                  <option key={frame} value={frame}>
                    {PROSE_FRAME_LABELS[frame]}
                  </option>
                ))}
              </select>
            </label>

            <label>
              <span>{'대사 강조'}</span>
              <select
                aria-label="대사 강조"
                disabled={disabled}
                value={
                  !variant && proseStyle?.dialogue === 'plain' ? '' : (proseStyle?.dialogue ?? '')
                }
                onChange={(event) => {
                  const value = event.target.value as NativeProseDialogue | '';
                  updateReaderProse((current) => {
                    if (value) current.dialogue = value;
                    else delete current.dialogue;
                    return current;
                  });
                }}
              >
                <option value="">{variant ? inherited : PROSE_DIALOGUE_LABELS.plain}</option>
                {NATIVE_PROSE_DIALOGUES.filter((item) => variant || item !== 'plain').map(
                  (dialogue) => (
                    <option key={dialogue} value={dialogue}>
                      {PROSE_DIALOGUE_LABELS[dialogue]}
                    </option>
                  )
                )}
              </select>
            </label>

            <label>
              <span>{'장면 구분선'}</span>
              <select
                aria-label="장면 구분선"
                disabled={disabled}
                value={proseStyle?.divider ?? ''}
                onChange={(event) => {
                  const value = event.target.value as NativeProseDivider | '';
                  updateReaderProse((current) => {
                    if (value) current.divider = value;
                    else delete current.divider;
                    return current;
                  });
                }}
              >
                <option value="">{variant ? inherited : '기본'}</option>
                {NATIVE_PROSE_DIVIDERS.map((divider) => (
                  <option key={divider} value={divider}>
                    {PROSE_DIVIDER_LABELS[divider]}
                  </option>
                ))}
              </select>
            </label>

            {variant ? (
              <label>
                <span>{'첫 글자 장식'}</span>
                <select
                  value={proseStyle?.dropCap === undefined ? '' : String(proseStyle.dropCap)}
                  disabled={disabled}
                  onChange={(event) => {
                    const value = event.target.value;
                    updateReaderProse((current) => {
                      if (value) current.dropCap = value === 'true';
                      else delete current.dropCap;
                      return current;
                    });
                  }}
                >
                  <option value="">{inherited}</option>
                  <option value="true">{'켜기'}</option>
                  <option value="false">{'끄기'}</option>
                </select>
              </label>
            ) : (
              <label className="check native-work-switch-row studio-dropcap-switch">
                <span>{'첫 글자 장식'}</span>
                <Switch
                  aria-label="첫 글자 장식"
                  disabled={disabled}
                  checked={proseStyle?.dropCap === true}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    updateReaderProse((current) => {
                      if (checked) current.dropCap = true;
                      else delete current.dropCap;
                      return current;
                    });
                  }}
                />
              </label>
            )}
          </div>
        </section>

        <section
          className="studio-presentation-section studio-presentation-divider"
          aria-label="삽화 액자 및 무대 기본값"
        >
          <div className="studio-section-head">
            <h3>{'삽화 액자 및 무대 기본값'}</h3>
            <p className="entity-helper-text">
              {
                '본문 삽화의 액자 장식과 크기, VN 무대의 비율과 인물 구도, 기본 조명 분위기를 설정해요.'
              }
            </p>
          </div>

          <div className="native-work-grid-2">
            <label>
              <span>{'삽화 액자'}</span>
              <select
                aria-label="삽화 액자"
                disabled={disabled}
                value={!variant && figureStyle?.style === 'plain' ? '' : (figureStyle?.style ?? '')}
                onChange={(event) => {
                  const value = event.target.value as NativeFigureStyleName | '';
                  updateReaderFigure((current) => {
                    if (value) current.style = value;
                    else delete current.style;
                    return current;
                  });
                }}
              >
                <option value="">{variant ? inherited : FIGURE_STYLE_LABELS.plain}</option>
                {NATIVE_FIGURE_STYLES.filter((item) => variant || item !== 'plain').map(
                  (styleName) => (
                    <option key={styleName} value={styleName}>
                      {FIGURE_STYLE_LABELS[styleName]}
                    </option>
                  )
                )}
              </select>
            </label>

            <label>
              <span>{'삽화 기본 크기'}</span>
              <select
                aria-label="삽화 기본 크기"
                disabled={disabled}
                value={figureStyle?.defaultScale ?? ''}
                onChange={(event) => {
                  const value = event.target.value as NativeFigureScale | '';
                  updateReaderFigure((current) => {
                    if (value) current.defaultScale = value;
                    else delete current.defaultScale;
                    return current;
                  });
                }}
              >
                <option value="">{variant ? inherited : '기본 (보통)'}</option>
                {NATIVE_FIGURE_SCALES.map((scale) => (
                  <option key={scale} value={scale}>
                    {FIGURE_SCALE_LABELS[scale]}
                  </option>
                ))}
              </select>
            </label>

            <label>
              <span>{'무대 비율'}</span>
              <select
                aria-label="무대 비율"
                disabled={disabled}
                value={stageStyle?.aspect ?? ''}
                onChange={(event) => {
                  const value = event.target.value as NativeStageAspect | '';
                  updateReaderStage((current) => {
                    if (value) current.aspect = value;
                    else delete current.aspect;
                    return current;
                  });
                }}
              >
                <option value="">{variant ? inherited : '기본 (16:9)'}</option>
                {NATIVE_STAGE_ASPECTS.map((aspect) => (
                  <option key={aspect} value={aspect}>
                    {STAGE_ASPECT_LABELS[aspect]}
                  </option>
                ))}
              </select>
            </label>

            <label>
              <span>{'스탠딩 구도'}</span>
              <select
                aria-label="스탠딩 구도"
                disabled={disabled}
                value={stageStyle?.framing ?? ''}
                onChange={(event) => {
                  const value = event.target.value as NativeStageFraming | '';
                  updateReaderStage((current) => {
                    if (value) current.framing = value;
                    else delete current.framing;
                    return current;
                  });
                }}
              >
                <option value="">{variant ? inherited : '기본 (무릎 위)'}</option>
                {NATIVE_STAGE_FRAMINGS.map((framing) => (
                  <option key={framing} value={framing}>
                    {STAGE_FRAMING_LABELS[framing]}
                  </option>
                ))}
              </select>
            </label>

            <label>
              <span>{'무대 분위기'}</span>
              <select
                aria-label="무대 분위기"
                disabled={disabled}
                value={stageStyle?.atmosphere ?? ''}
                onChange={(event) => {
                  const value = event.target.value as NativeVisualAtmosphere | '';
                  updateReaderStage((current) => {
                    if (value) current.atmosphere = value;
                    else delete current.atmosphere;
                    return current;
                  });
                }}
              >
                <option value="">{variant ? inherited : '기본 (맑음)'}</option>
                {NATIVE_VISUAL_ATMOSPHERES.map((atmosphere) => (
                  <option key={atmosphere} value={atmosphere}>
                    {VISUAL_ATMOSPHERE_LABELS[atmosphere]}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </section>

        <section className="studio-presentation-section" aria-label="공통 연출 설정">
          <div className="studio-section-head">
            <h3>{'공통 연출 설정'}</h3>
          </div>
          <NativeVisualPresetEditor
            work={work}
            entities={entities}
            disabled={disabled}
            onChange={(presets) => updateVisuals((current) => ({ ...current, presets }))}
          />
          <NativeExpressionAliases
            aliases={visuals?.expressionAliases}
            disabled={disabled}
            onChange={(expressionAliases) =>
              updateVisuals((current) => ({ ...current, expressionAliases }))
            }
          />
          <details
            className="native-advanced studio-disclosure"
            open={Boolean(visuals?.guideMd?.trim())}
            data-testid="visual-guide-disclosure"
          >
            <summary>
              <span>{'작문 모델 비주얼 연출 안내'}</span>
              {visuals?.guideMd?.trim() && (
                <span className="studio-summary-meta">
                  {`${formatNumber(visuals.guideMd.length)}자`}
                </span>
              )}
            </summary>
            <div className="entity-disclosure-body">
              <div className="studio-prose-block">
                <div className="studio-field-head">
                  <label htmlFor={visualGuideId} className="studio-field-label">
                    {'비주얼 연출 지침'}
                  </label>
                  <span className="studio-char-count" aria-hidden="true">
                    {`${formatNumber((visuals?.guideMd ?? '').length)} / ${formatNumber(NATIVE_VISUAL_GUIDE_MAX_CHARS)}`}
                  </span>
                </div>
                <textarea
                  id={visualGuideId}
                  className="studio-prose-area studio-prose-area-sm"
                  rows={4}
                  maxLength={NATIVE_VISUAL_GUIDE_MAX_CHARS}
                  disabled={disabled}
                  placeholder="예: 표정 변화나 장소 전환이 돋보이는 순간에만 {{img::...}} 한 줄을 넣고, 조용한 심리 묘사는 순수 산문으로 남겨 주세요."
                  value={visuals?.guideMd ?? ''}
                  onChange={(event) => {
                    const nextGuide = event.target.value;
                    onChangeWork((current) => {
                      const nextVisuals: NativeVisualDefinition = { ...(current.visuals ?? {}) };
                      if (nextGuide) nextVisuals.guideMd = nextGuide;
                      else delete nextVisuals.guideMd;
                      const cleaned = cleanVisuals(nextVisuals);
                      const next: NativeWork = { ...current };
                      if (cleaned) next.visuals = cleaned;
                      else delete next.visuals;
                      return next;
                    });
                  }}
                />
                <span className="entity-helper-text">
                  {
                    '봇 에셋이 켜진 채팅의 고정 작품 설정(Zone 2)에 짧은 연출 원칙과 함께 주입돼요. 이야기 UI를 꺼도 작동해요.'
                  }
                </span>
              </div>
            </div>
          </details>
        </section>
      </div>

      <NativeWorkPresentationPreview
        work={
          preview
            ? {
                ...work,
                presentation: { ...work.presentation, reader: preview.resolvedReaderPresentation },
                visuals: { ...visuals, defaultDensity: preview.defaultDensity },
              }
            : work
        }
        entities={entities}
        previewMode={previewMode}
        onChangeMode={(nextMode) => {
          setPreviewMode(nextMode);
          setReaderColorMode(nextMode);
        }}
      />
    </div>
  );
}
