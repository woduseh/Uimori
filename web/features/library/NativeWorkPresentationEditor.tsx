import { storyUiStyles } from '#story-ui/scan';
import { useId, useState } from 'react';
import type { NarrativeEntity } from '../../../core/narrative-entities.js';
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
  NATIVE_WORK_STARTER_PINS_MAX,
  NATIVE_WORK_STORY_UI_GUIDE_MAX_CHARS,
  NATIVE_WORK_STORY_UI_MAX_LOOKS,
  WORK_LOOK_NAME_PATTERN,
  WORK_SURFACE_PALETTE_KEYS,
  WORK_SURFACE_RADIUS_MAX,
  WORK_SURFACE_RADIUS_MIN,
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
  type NativeStoryUiPresentation,
  type NativeVisualAtmosphere,
  type NativeVisualDefinition,
  type NativeVisualDensity,
  type NativeWork,
  type NativeWorkPresentation,
  type WorkSurfacePalette,
  type WorkSurfacePaletteKey,
  type WorkSurfaceTokens,
} from '../../../core/native-work.js';
import { DEFAULT_PALETTE_COLORS } from '../../../core/theme-palettes.js';
import {
  BUILTIN_THEME_IDS,
  isSafeThemeColor,
  THEME_COLOR_KEYS,
  type BuiltinThemeId,
  type ThemeColorKey,
} from '../../../core/themes.js';
import { formatNumber } from '../../lib/format.js';
import { Switch } from '../../ui/BooleanControls.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { AddIcon, DeleteIcon, MoonIcon, SunIcon } from '../../ui/ui-icons.js';
import { StoryUiPreviewBlock } from '../reader/StoryUiPreviewBlock.js';
import '../reader/visuals/reader-visuals.css';
import { storyUiStyleLabel, themeColorLabel, themeText } from './builtin-labels.js';
import { ColorTokenInput } from './ColorTokenInput.js';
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

const SURFACE_PALETTE_LABELS: Record<WorkSurfacePaletteKey, string> = {
  paper: '바탕',
  surface: '보조 표면',
  ink: '본문 글자',
  muted: '보조 글자',
  border: '테두리',
  accent: '강조색',
  accentInk: '강조 위 글자',
};

const SURFACE_FALLBACK_HEX: Record<'light' | 'dark', Record<WorkSurfacePaletteKey, string>> = {
  light: {
    paper: '#faf8f4',
    surface: '#efeae0',
    ink: '#1e222d',
    muted: '#585960',
    border: '#d5cec2',
    accent: '#273046',
    accentInk: '#fbf3e4',
  },
  dark: {
    paper: '#20232d',
    surface: '#262a36',
    ink: '#ebe7df',
    muted: '#aaa6a0',
    border: '#353a47',
    accent: '#ecd3ad',
    accentInk: '#181b24',
  },
};

function cleanPalette(palette: WorkSurfacePalette | undefined): WorkSurfacePalette | undefined {
  if (!palette) return undefined;
  const out: WorkSurfacePalette = {};
  for (const key of WORK_SURFACE_PALETTE_KEYS) {
    const value = palette[key]?.trim();
    if (value) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function cleanTokens(tokens: WorkSurfaceTokens | undefined): WorkSurfaceTokens | undefined {
  if (!tokens) return undefined;
  const light = cleanPalette(tokens.light);
  const dark = cleanPalette(tokens.dark);
  const radius =
    typeof tokens.radius === 'number' && Number.isSafeInteger(tokens.radius)
      ? tokens.radius
      : undefined;
  if (!light && !dark && radius === undefined) return undefined;
  return {
    ...(light ? { light } : {}),
    ...(dark ? { dark } : {}),
    ...(radius !== undefined ? { radius } : {}),
  };
}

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

function cleanStoryUi(
  storyUi: NativeStoryUiPresentation | undefined
): NativeStoryUiPresentation | undefined {
  if (!storyUi) return undefined;
  const guideMd =
    storyUi.guideMd && storyUi.guideMd.trim().length > 0 ? storyUi.guideMd : undefined;
  const baseStyle = storyUi.baseStyle;
  const tokens = cleanTokens(storyUi.tokens);
  const looks: Record<string, WorkSurfaceTokens> = {};
  for (const [name, value] of Object.entries(storyUi.looks ?? {})) {
    const cleaned = cleanTokens(value);
    if (cleaned) looks[name] = cleaned;
  }
  const hasLooks = Object.keys(looks).length > 0;
  const starterPins = storyUi.starterPins?.length ? storyUi.starterPins : undefined;
  if (!guideMd && !baseStyle && !tokens && !hasLooks && !starterPins) return undefined;
  return {
    ...(guideMd !== undefined ? { guideMd } : {}),
    ...(baseStyle ? { baseStyle } : {}),
    ...(tokens ? { tokens } : {}),
    ...(hasLooks ? { looks } : {}),
    ...(starterPins ? { starterPins } : {}),
  };
}

function cleanPresentation(
  presentation: NativeWorkPresentation | undefined
): NativeWorkPresentation | undefined {
  if (!presentation) return undefined;
  const reader = cleanReader(presentation.reader);
  const storyUi = cleanStoryUi(presentation.storyUi);
  if (!reader && !storyUi) return undefined;
  return {
    ...(reader ? { reader } : {}),
    ...(storyUi ? { storyUi } : {}),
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

function countPaletteKeys(tokens: WorkSurfaceTokens | undefined): number {
  if (!tokens) return 0;
  return Object.keys(tokens.light ?? {}).length + Object.keys(tokens.dark ?? {}).length;
}

function SurfaceTokensEditor({
  title,
  tokens,
  mode,
  onChangeMode,
  disabled,
  onChange,
}: {
  title: string;
  tokens: WorkSurfaceTokens | undefined;
  mode: 'light' | 'dark';
  onChangeMode: (next: 'light' | 'dark') => void;
  disabled: boolean;
  onChange: (next: WorkSurfaceTokens | undefined) => void;
}) {
  const radiusId = useId();
  const updateMode = (targetMode: 'light' | 'dark', key: WorkSurfacePaletteKey, value: string) => {
    const current = tokens ?? {};
    const nextMode: WorkSurfacePalette = { ...(current[targetMode] ?? {}) };
    if (value.trim()) nextMode[key] = value;
    else delete nextMode[key];
    onChange(cleanTokens({ ...current, [targetMode]: nextMode }));
  };

  const lightCount = Object.keys(tokens?.light ?? {}).length;
  const darkCount = Object.keys(tokens?.dark ?? {}).length;

  return (
    <div className="native-presentation-tokens">
      <div className="studio-surface-tokens-bar">
        <SegmentedControl<'light' | 'dark'>
          label={`${title} 색상 모드`}
          size="compact"
          value={mode}
          options={[
            {
              value: 'light',
              label: '라이트',
              icon: SunIcon,
              count: lightCount > 0 ? lightCount : undefined,
            },
            {
              value: 'dark',
              label: '다크',
              icon: MoonIcon,
              count: darkCount > 0 ? darkCount : undefined,
            },
          ]}
          onChange={onChangeMode}
        />
        <div className="studio-radius-control">
          <label htmlFor={radiusId}>{'모서리 반경'}</label>
          <input
            id={radiusId}
            type="number"
            min={WORK_SURFACE_RADIUS_MIN}
            max={WORK_SURFACE_RADIUS_MAX}
            step={1}
            placeholder="기본"
            disabled={disabled}
            value={tokens?.radius ?? ''}
            onChange={(event) => {
              const raw = event.target.value.trim();
              const current = tokens ?? {};
              if (!raw) {
                const { radius: _removed, ...rest } = current;
                onChange(cleanTokens(rest));
                return;
              }
              const parsed = Number(raw);
              if (Number.isSafeInteger(parsed)) {
                onChange({
                  ...current,
                  radius: Math.max(
                    WORK_SURFACE_RADIUS_MIN,
                    Math.min(WORK_SURFACE_RADIUS_MAX, parsed)
                  ),
                });
              }
            }}
          />
          <span className="studio-radius-unit" aria-hidden="true">
            {'px'}
          </span>
        </div>
      </div>

      <div className="studio-color-token-list">
        {WORK_SURFACE_PALETTE_KEYS.map((key) => {
          const val = tokens?.[mode]?.[key] ?? '';
          return (
            <ColorTokenInput
              key={`${mode}:${key}`}
              label={SURFACE_PALETTE_LABELS[key]}
              tokenKey={key}
              value={val}
              fallbackHex={SURFACE_FALLBACK_HEX[mode][key]}
              disabled={disabled}
              onChange={(nextValue) => updateMode(mode, key, nextValue)}
              onRemove={val ? () => updateMode(mode, key, '') : undefined}
              removeLabel={`${SURFACE_PALETTE_LABELS[key]} 초기화`}
            />
          );
        })}
      </div>
    </div>
  );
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
  const guideId = useId();
  const visualGuideId = useId();
  const presentation = work.presentation;
  const reader = presentation?.reader;
  const storyUi = presentation?.storyUi;
  const visuals = work.visuals;
  const initialThemeMode = (): 'light' | 'dark' =>
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'
      ? 'dark'
      : 'light';
  const [readerColorMode, setReaderColorMode] = useState<'light' | 'dark'>(initialThemeMode);
  const [surfaceColorMode, setSurfaceColorMode] = useState<'light' | 'dark'>(initialThemeMode);
  const [previewMode, setPreviewMode] = useState<'light' | 'dark'>(initialThemeMode);
  const [previewLook, setPreviewLook] = useState<string>('');
  const [newReaderKey, setNewReaderKey] = useState<ThemeColorKey>('bg');
  const [newLookName, setNewLookName] = useState('');
  const [lookError, setLookError] = useState<string | null>(null);

  const updatePresentation = (
    updater: (current: NativeWorkPresentation) => NativeWorkPresentation
  ) => {
    onChangeWork((current) => {
      const nextPres = cleanPresentation(updater(current.presentation ?? {}));
      const next: NativeWork = { ...current };
      if (nextPres) next.presentation = nextPres;
      else delete next.presentation;
      return next;
    });
  };

  const updateVisuals = (updater: (current: NativeVisualDefinition) => NativeVisualDefinition) => {
    onChangeWork((current) => {
      const nextVisuals = cleanVisuals(updater(current.visuals ?? {}));
      const next: NativeWork = { ...current };
      if (nextVisuals) next.visuals = nextVisuals;
      else delete next.visuals;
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

  const addLook = () => {
    const name = newLookName.trim().toLowerCase();
    const existing = storyUi?.looks ?? {};
    if (!WORK_LOOK_NAME_PATTERN.test(name)) {
      setLookError('영문 소문자로 시작하는 1~32자(소문자, 숫자, 하이픈)로 입력해 주세요.');
      return;
    }
    if (Object.hasOwn(existing, name)) {
      setLookError('이미 같은 이름의 look이 있어요.');
      return;
    }
    if (Object.keys(existing).length >= NATIVE_WORK_STORY_UI_MAX_LOOKS) {
      setLookError(`look은 최대 ${NATIVE_WORK_STORY_UI_MAX_LOOKS}개까지 추가할 수 있어요.`);
      return;
    }
    setLookError(null);
    setNewLookName('');
    setPreviewLook(name);
    onChangeWork((current) => ({
      ...current,
      presentation: {
        ...(current.presentation ?? {}),
        storyUi: {
          ...(current.presentation?.storyUi ?? {}),
          looks: {
            ...(current.presentation?.storyUi?.looks ?? {}),
            [name]: { light: { accent: '#2c385c' } },
          },
        },
      },
    }));
  };

  const addStarterPin = () => {
    const currentPins = storyUi?.starterPins ?? [];
    if (currentPins.length >= NATIVE_WORK_STARTER_PINS_MAX) return;
    const slot = currentPins.length === 0 ? 'status' : `panel-${currentPins.length + 1}`;
    const template = `<a2ui>\n$/_uimori/pin = "${slot}"\nroot = Frame(Column([\n  Text("초기 상태를 적어 주세요.")\n]), "현황판", kind="system")\n</a2ui>`;
    onChangeWork((current) => ({
      ...current,
      presentation: {
        ...(current.presentation ?? {}),
        storyUi: {
          ...(current.presentation?.storyUi ?? {}),
          starterPins: [...(current.presentation?.storyUi?.starterPins ?? []), template],
        },
      },
    }));
  };

  const looksEntries = Object.entries(storyUi?.looks ?? {});
  const starterPins = storyUi?.starterPins ?? [];
  const readerLightCount = Object.keys(reader?.colors?.light ?? {}).length;
  const readerDarkCount = Object.keys(reader?.colors?.dark ?? {}).length;
  const totalReaderOverrides = readerLightCount + readerDarkCount;
  const currentReaderEntries = Object.entries(reader?.colors?.[readerColorMode] ?? {}) as [
    ThemeColorKey,
    string,
  ][];
  const activeLookName =
    previewLook && Object.hasOwn(storyUi?.looks ?? {}, previewLook) ? previewLook : '';
  const selectedThemeInfo = reader?.baseThemeId
    ? themeText({ id: reader.baseThemeId, title: reader.baseThemeId })
    : null;
  const tokenSummaryCount = countPaletteKeys(storyUi?.tokens);
  const proseStyle = reader?.prose;
  const figureStyle = reader?.figure;
  const stageStyle = reader?.stage;

  return (
    <div className="native-section-body studio-wide-canvas studio-presentation-workbench">
      <div className="studio-presentation-author">
        <section className="studio-presentation-section" aria-label="리더 기본 표현">
          <div className="studio-section-head">
            <h3>{'리더 기본 표현'}</h3>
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
              <option value="">{'앱 기본값 따름'}</option>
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
              value={visuals?.defaultDensity ?? ''}
              options={[
                { value: '', label: '자동' },
                { value: 'off', label: VISUAL_DENSITY_LABELS.off },
                { value: 'subtle', label: VISUAL_DENSITY_LABELS.subtle },
                { value: 'expressive', label: VISUAL_DENSITY_LABELS.expressive },
                { value: 'vn', label: VISUAL_DENSITY_LABELS.vn },
              ]}
              onChange={(nextDensity) => {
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
                value={proseStyle?.surface === 'plain' ? '' : (proseStyle?.surface ?? '')}
                onChange={(event) => {
                  const value = event.target.value as NativeProseSurface | '';
                  updateReaderProse((current) => {
                    if (value) current.surface = value;
                    else delete current.surface;
                    return current;
                  });
                }}
              >
                <option value="">{PROSE_SURFACE_LABELS.plain}</option>
                {NATIVE_PROSE_SURFACES.filter((item) => item !== 'plain').map((surface) => (
                  <option key={surface} value={surface}>
                    {PROSE_SURFACE_LABELS[surface]}
                  </option>
                ))}
              </select>
            </label>

            <label>
              <span>{'서체'}</span>
              <select
                aria-label="서체"
                disabled={disabled}
                value={proseStyle?.typeface === 'reader' ? '' : (proseStyle?.typeface ?? '')}
                onChange={(event) => {
                  const value = event.target.value as NativeProseTypeface | '';
                  updateReaderProse((current) => {
                    if (value) current.typeface = value;
                    else delete current.typeface;
                    return current;
                  });
                }}
              >
                <option value="">{PROSE_TYPEFACE_LABELS.reader}</option>
                {NATIVE_PROSE_TYPEFACES.filter((item) => item !== 'reader').map((typeface) => (
                  <option key={typeface} value={typeface}>
                    {PROSE_TYPEFACE_LABELS[typeface]}
                  </option>
                ))}
              </select>
            </label>

            <label>
              <span>{'프레임'}</span>
              <select
                aria-label="프레임"
                disabled={disabled}
                value={proseStyle?.frame === 'none' ? '' : (proseStyle?.frame ?? '')}
                onChange={(event) => {
                  const value = event.target.value as NativeProseFrame | '';
                  updateReaderProse((current) => {
                    if (value) current.frame = value;
                    else delete current.frame;
                    return current;
                  });
                }}
              >
                <option value="">{PROSE_FRAME_LABELS.none}</option>
                {NATIVE_PROSE_FRAMES.filter((item) => item !== 'none').map((frame) => (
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
                value={proseStyle?.dialogue === 'plain' ? '' : (proseStyle?.dialogue ?? '')}
                onChange={(event) => {
                  const value = event.target.value as NativeProseDialogue | '';
                  updateReaderProse((current) => {
                    if (value) current.dialogue = value;
                    else delete current.dialogue;
                    return current;
                  });
                }}
              >
                <option value="">{PROSE_DIALOGUE_LABELS.plain}</option>
                {NATIVE_PROSE_DIALOGUES.filter((item) => item !== 'plain').map((dialogue) => (
                  <option key={dialogue} value={dialogue}>
                    {PROSE_DIALOGUE_LABELS[dialogue]}
                  </option>
                ))}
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
                <option value="">{'기본'}</option>
                {NATIVE_PROSE_DIVIDERS.map((divider) => (
                  <option key={divider} value={divider}>
                    {PROSE_DIVIDER_LABELS[divider]}
                  </option>
                ))}
              </select>
            </label>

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
                value={figureStyle?.style === 'plain' ? '' : (figureStyle?.style ?? '')}
                onChange={(event) => {
                  const value = event.target.value as NativeFigureStyleName | '';
                  updateReaderFigure((current) => {
                    if (value) current.style = value;
                    else delete current.style;
                    return current;
                  });
                }}
              >
                <option value="">{FIGURE_STYLE_LABELS.plain}</option>
                {NATIVE_FIGURE_STYLES.filter((item) => item !== 'plain').map((styleName) => (
                  <option key={styleName} value={styleName}>
                    {FIGURE_STYLE_LABELS[styleName]}
                  </option>
                ))}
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
                <option value="">{'기본 (보통)'}</option>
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
                <option value="">{'기본 (16:9)'}</option>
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
                <option value="">{'기본 (무릎 위)'}</option>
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
                <option value="">{'기본 (맑음)'}</option>
                {NATIVE_VISUAL_ATMOSPHERES.map((atmosphere) => (
                  <option key={atmosphere} value={atmosphere}>
                    {VISUAL_ATMOSPHERE_LABELS[atmosphere]}
                  </option>
                ))}
              </select>
            </label>
          </div>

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

        <section
          className="studio-presentation-section studio-presentation-divider"
          aria-label="작품 이야기 UI"
        >
          <div className="studio-section-head">
            <h3>{'작품 이야기 UI (<a2ui>)'}</h3>
            <p className="entity-helper-text">
              {
                '이야기 UI가 켜진 채팅에만 가이드와 시작 현황판이 반영돼요. 이야기 UI를 끄면 가이드 0토큰으로 순수 산문만 진행해요.'
              }
            </p>
          </div>

          <label>
            <span>{'기본 이야기 UI 스타일'}</span>
            <select
              disabled={disabled}
              value={storyUi?.baseStyle ?? ''}
              onChange={(event) => {
                const value = event.target.value as NativeStoryUiPresentation['baseStyle'] | '';
                updatePresentation((current) => {
                  const nextStoryUi = { ...(current.storyUi ?? {}) };
                  if (value) nextStoryUi.baseStyle = value;
                  else delete nextStoryUi.baseStyle;
                  return { ...current, storyUi: nextStoryUi };
                });
              }}
            >
              <option value="">{'자동 (모델 선택)'}</option>
              {storyUiStyles.map((style) => (
                <option key={style} value={style}>
                  {storyUiStyleLabel(style)}
                </option>
              ))}
            </select>
          </label>

          <div className="studio-prose-block">
            <div className="studio-field-head">
              <label htmlFor={guideId} className="studio-field-label">
                {'작품 이야기 UI 가이드'}
              </label>
              <span className="studio-char-count" aria-hidden="true">
                {`${formatNumber((storyUi?.guideMd ?? '').length)} / ${formatNumber(NATIVE_WORK_STORY_UI_GUIDE_MAX_CHARS)}`}
              </span>
            </div>
            <textarea
              id={guideId}
              className="studio-prose-area"
              rows={7}
              maxLength={NATIVE_WORK_STORY_UI_GUIDE_MAX_CHARS}
              disabled={disabled}
              placeholder="이 작품에서 사용할 <a2ui> 화면 구성, 고정 슬롯(pin), look 이름 규칙을 마크다운으로 적어 보세요."
              value={storyUi?.guideMd ?? ''}
              onChange={(event) => {
                const nextGuide = event.target.value;
                onChangeWork((current) => {
                  const nextStoryUi = { ...(current.presentation?.storyUi ?? {}) };
                  if (nextGuide) nextStoryUi.guideMd = nextGuide;
                  else delete nextStoryUi.guideMd;
                  const nextPres = cleanPresentation({
                    ...(current.presentation ?? {}),
                    storyUi: nextStoryUi,
                  });
                  const next: NativeWork = { ...current };
                  if (nextPres) next.presentation = nextPres;
                  else delete next.presentation;
                  return next;
                });
              }}
            />
          </div>

          <details className="native-advanced studio-disclosure">
            <summary>
              <span>{'이야기 UI 색상과 모서리 토큰'}</span>
              {(tokenSummaryCount > 0 || storyUi?.tokens?.radius !== undefined) && (
                <span className="studio-summary-meta">
                  {[
                    tokenSummaryCount > 0 ? `색상 ${formatNumber(tokenSummaryCount)}개` : '',
                    storyUi?.tokens?.radius !== undefined ? `${storyUi.tokens.radius}px` : '',
                  ]
                    .filter(Boolean)
                    .join(' / ')}
                </span>
              )}
            </summary>
            <SurfaceTokensEditor
              title="기본 표면 토큰"
              tokens={storyUi?.tokens}
              mode={surfaceColorMode}
              onChangeMode={(nextMode) => {
                setSurfaceColorMode(nextMode);
                setPreviewMode(nextMode);
              }}
              disabled={disabled}
              onChange={(nextTokens) =>
                updatePresentation((current) => {
                  const nextStoryUi = { ...(current.storyUi ?? {}) };
                  if (nextTokens) nextStoryUi.tokens = nextTokens;
                  else delete nextStoryUi.tokens;
                  return { ...current, storyUi: nextStoryUi };
                })
              }
            />
          </details>

          <details className="native-advanced studio-disclosure">
            <summary>
              <span>{'작품 전용 look 팔레트'}</span>
              <span className="studio-summary-meta">
                {`${formatNumber(looksEntries.length)} / ${formatNumber(NATIVE_WORK_STORY_UI_MAX_LOOKS)}`}
              </span>
            </summary>
            <div className="entity-disclosure-body">
              <div className="native-presentation-add-row">
                <input
                  type="text"
                  disabled={disabled}
                  placeholder="look 이름 (예: club, union, fanzine)"
                  aria-label="새 look 이름"
                  value={newLookName}
                  onChange={(event) => setNewLookName(event.target.value)}
                />
                <button
                  type="button"
                  className="secondary"
                  disabled={disabled || !newLookName.trim()}
                  onClick={addLook}
                >
                  <AddIcon size={16} aria-hidden="true" />
                  {'look 추가'}
                </button>
              </div>
              {lookError && (
                <p className="error" role="alert">
                  {lookError}
                </p>
              )}
              {looksEntries.map(([name, lookTokens]) => {
                const swatches = [
                  lookTokens[surfaceColorMode]?.paper,
                  lookTokens[surfaceColorMode]?.surface,
                  lookTokens[surfaceColorMode]?.accent,
                  lookTokens[surfaceColorMode]?.ink,
                ].filter((c): c is string => Boolean(c && isSafeThemeColor(c)));
                return (
                  <div key={name} className="native-presentation-card studio-look-card">
                    <div className="native-presentation-card-head">
                      <div className="studio-look-head-meta">
                        <code>{`look="${name}"`}</code>
                        {swatches.length > 0 && (
                          <span className="studio-swatch-dots" aria-hidden="true">
                            {swatches.map((color, idx) => (
                              <span
                                key={idx}
                                className="studio-swatch-dot"
                                style={{ backgroundColor: color }}
                              />
                            ))}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="ghost"
                        disabled={disabled}
                        onClick={() =>
                          updatePresentation((current) => {
                            const nextLooks = { ...(current.storyUi?.looks ?? {}) };
                            delete nextLooks[name];
                            const nextStoryUi = { ...(current.storyUi ?? {}) };
                            if (Object.keys(nextLooks).length > 0) nextStoryUi.looks = nextLooks;
                            else delete nextStoryUi.looks;
                            return { ...current, storyUi: nextStoryUi };
                          })
                        }
                      >
                        <DeleteIcon size={16} aria-hidden="true" />
                        {'삭제'}
                      </button>
                    </div>
                    <SurfaceTokensEditor
                      title={`.look-${name}`}
                      tokens={lookTokens}
                      mode={surfaceColorMode}
                      onChangeMode={(nextMode) => {
                        setSurfaceColorMode(nextMode);
                        setPreviewMode(nextMode);
                        setPreviewLook(name);
                      }}
                      disabled={disabled}
                      onChange={(nextTokens) =>
                        updatePresentation((current) => {
                          const nextLooks = { ...(current.storyUi?.looks ?? {}) };
                          if (nextTokens) nextLooks[name] = nextTokens;
                          else delete nextLooks[name];
                          return {
                            ...current,
                            storyUi: {
                              ...(current.storyUi ?? {}),
                              looks: nextLooks,
                            },
                          };
                        })
                      }
                    />
                  </div>
                );
              })}
            </div>
          </details>

          <div className="studio-starter-pins-section">
            <div className="native-presentation-card-head">
              <div>
                <div className="studio-assets-title-row">
                  <strong>{'시작 현황판'}</strong>
                  <span className="studio-tabular-count">
                    {`${formatNumber(starterPins.length)} / ${formatNumber(NATIVE_WORK_STARTER_PINS_MAX)}`}
                  </span>
                </div>
                <p className="entity-helper-text">
                  {
                    '0턴부터 디렉팅 보드 현황판에 보여 줄 읽기 전용 <a2ui> 블록이에요. 각 블록은 고유한 $/_uimori/pin = "slot" 이름을 가져야 해요.'
                  }
                </p>
              </div>
              <button
                type="button"
                className="secondary"
                disabled={disabled || starterPins.length >= NATIVE_WORK_STARTER_PINS_MAX}
                onClick={addStarterPin}
              >
                <AddIcon size={16} aria-hidden="true" />
                {'시작 현황판 추가'}
              </button>
            </div>
            {starterPins.length === 0 ? (
              <EmptyState title="등록된 시작 현황판이 없어요">
                {'장면이 시작되기 전에도 보여 줄 상태판이나 안내 보드를 <a2ui>로 추가해 보세요.'}
              </EmptyState>
            ) : (
              starterPins.map((pin, index) => (
                <div key={index} className="native-presentation-card">
                  <div className="native-presentation-card-head">
                    <strong>{`시작 현황판 #${index + 1}`}</strong>
                    <button
                      type="button"
                      className="ghost"
                      disabled={disabled}
                      onClick={() =>
                        updatePresentation((current) => {
                          const nextPins = (current.storyUi?.starterPins ?? []).filter(
                            (_item, i) => i !== index
                          );
                          const nextStoryUi = { ...(current.storyUi ?? {}) };
                          if (nextPins.length > 0) nextStoryUi.starterPins = nextPins;
                          else delete nextStoryUi.starterPins;
                          return { ...current, storyUi: nextStoryUi };
                        })
                      }
                    >
                      <DeleteIcon size={16} aria-hidden="true" />
                      {'삭제'}
                    </button>
                  </div>
                  <textarea
                    rows={6}
                    spellCheck={false}
                    disabled={disabled}
                    aria-label={`시작 현황판 ${index + 1} A2UI`}
                    value={pin}
                    onChange={(event) => {
                      const value = event.target.value;
                      onChangeWork((current) => {
                        const nextPins = [...(current.presentation?.storyUi?.starterPins ?? [])];
                        nextPins[index] = value;
                        return {
                          ...current,
                          presentation: {
                            ...(current.presentation ?? {}),
                            storyUi: {
                              ...(current.presentation?.storyUi ?? {}),
                              starterPins: nextPins,
                            },
                          },
                        };
                      });
                    }}
                  />
                  {pin.trim().startsWith('<a2ui>') && pin.trim().endsWith('</a2ui>') && (
                    <div className="story-ui-preview-stage">
                      <StoryUiPreviewBlock
                        text={pin.trim()}
                        workStoryUi={storyUi}
                        disableVariableSync
                        allowRegex={false}
                        actionNote={'시작 현황판은 읽기 전용이에요.'}
                        failed={
                          <p className="muted" role="status">
                            {'미리보기를 렌더링할 수 없어요. <a2ui> 문법을 확인해 주세요.'}
                          </p>
                        }
                      />
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      <NativeWorkPresentationPreview
        work={work}
        entities={entities}
        previewMode={previewMode}
        activeLookName={activeLookName}
        looksNames={looksEntries.map(([name]) => name)}
        onChangeMode={(nextMode) => {
          setPreviewMode(nextMode);
          setReaderColorMode(nextMode);
          setSurfaceColorMode(nextMode);
        }}
        onChangeLook={setPreviewLook}
      />
    </div>
  );
}
