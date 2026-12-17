import { storyUiStyles } from '#story-ui/scan';
import { useId, useMemo, useState, type CSSProperties } from 'react';
import {
  NATIVE_WORK_STARTER_PINS_MAX,
  NATIVE_WORK_STORY_UI_GUIDE_MAX_CHARS,
  NATIVE_WORK_STORY_UI_MAX_LOOKS,
  WORK_LOOK_NAME_PATTERN,
  WORK_SURFACE_PALETTE_KEYS,
  WORK_SURFACE_RADIUS_MAX,
  WORK_SURFACE_RADIUS_MIN,
  type NativeReaderPresentation,
  type NativeStoryUiPresentation,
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
import { Chip } from '../../ui/Chip.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { AddIcon, DeleteIcon, MoonIcon, SunIcon } from '../../ui/ui-icons.js';
import { StoryUiPreviewBlock } from '../reader/StoryUiPreviewBlock.js';
import { storyUiStyleLabel, themeColorLabel, themeText } from './builtin-labels.js';
import { ColorTokenInput } from './ColorTokenInput.js';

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

function safeColor(value: string | undefined, fallback: string): string {
  return value && isSafeThemeColor(value.trim()) ? value.trim() : fallback;
}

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
  if (!reader.baseThemeId && !hasColors) return undefined;
  return {
    ...(reader.baseThemeId ? { baseThemeId: reader.baseThemeId } : {}),
    ...(hasColors ? { colors: { light, dark } } : {}),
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
  disabled,
  onChangeWork,
}: {
  work: NativeWork;
  disabled: boolean;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const guideId = useId();
  const presentation = work.presentation;
  const reader = presentation?.reader;
  const storyUi = presentation?.storyUi;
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

  const previewStyles = useMemo(() => {
    const basePalette = DEFAULT_PALETTE_COLORS[previewMode];
    const readerOverrides = reader?.colors?.[previewMode] ?? {};
    const resolvedBg = safeColor(readerOverrides.bg, basePalette.bg);
    const resolvedPanel = safeColor(readerOverrides.panel, basePalette.panel);
    const resolvedText = safeColor(readerOverrides.text, basePalette.text);
    const resolvedMuted = safeColor(readerOverrides.muted, basePalette.muted);
    const resolvedLine = safeColor(readerOverrides.line, basePalette.line);
    const resolvedAccent = safeColor(readerOverrides.accent, basePalette.accent);
    const resolvedAccentInk = safeColor(readerOverrides['accent-ink'], basePalette['accent-ink']);

    const baseSurface = storyUi?.tokens?.[previewMode];
    const lookSurface = activeLookName
      ? storyUi?.looks?.[activeLookName]?.[previewMode]
      : undefined;
    const mergedSurface: WorkSurfacePalette = {
      ...(baseSurface ?? {}),
      ...(lookSurface ?? {}),
    };
    const radius =
      (activeLookName ? storyUi?.looks?.[activeLookName]?.radius : undefined) ??
      storyUi?.tokens?.radius ??
      10;

    const storyPaper = safeColor(mergedSurface.paper, resolvedPanel);
    const storySurface = safeColor(mergedSurface.surface, basePalette.surface);
    const storyInk = safeColor(mergedSurface.ink, resolvedText);
    const storyMuted = safeColor(mergedSurface.muted, resolvedMuted);
    const storyBorder = safeColor(mergedSurface.border, resolvedLine);
    const storyAccent = safeColor(mergedSurface.accent, resolvedAccent);
    const storyAccentInk = safeColor(mergedSurface.accentInk, resolvedAccentInk);

    return {
      readerStyle: {
        '--preview-bg': resolvedBg,
        '--preview-panel': resolvedPanel,
        '--preview-text': resolvedText,
        '--preview-muted': resolvedMuted,
        '--preview-line': resolvedLine,
        '--preview-accent': resolvedAccent,
        '--preview-accent-ink': resolvedAccentInk,
      } as CSSProperties,
      storyStyle: {
        '--preview-story-paper': storyPaper,
        '--preview-story-surface': storySurface,
        '--preview-story-ink': storyInk,
        '--preview-story-muted': storyMuted,
        '--preview-story-border': storyBorder,
        '--preview-story-accent': storyAccent,
        '--preview-story-accent-ink': storyAccentInk,
        '--preview-story-radius': `${radius}px`,
      } as CSSProperties,
    };
  }, [previewMode, reader?.colors, storyUi?.tokens, storyUi?.looks, activeLookName]);

  return (
    <div className="native-section-body studio-wide-canvas studio-presentation-workbench">
      <div className="studio-presentation-author">
        <section className="studio-presentation-section" aria-label="리더 기본 표현">
          <div className="studio-section-head">
            <h3>{'리더 기본 표현'}</h3>
            <p className="entity-helper-text">
              {
                '채팅이나 봇에 별도 테마를 지정하지 않았을 때 기본으로 적용되는 내장 레이아웃과 색상이에요. 사용자 테마나 안전 모드가 항상 우선해요.'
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

      <aside
        className="studio-preview-rail"
        aria-label="리더와 이야기 UI 실시간 미리보기"
        data-testid="presentation-live-preview"
      >
        <div className="studio-preview-card">
          <div className="studio-preview-card-head">
            <div className="studio-preview-card-title">
              <span className="studio-preview-kicker">{'실시간 테마 미리보기'}</span>
              <span className="studio-preview-sub">
                {'레이아웃과 색상 토큰 변경이 즉시 반영돼요.'}
              </span>
            </div>
            <SegmentedControl<'light' | 'dark'>
              label="미리보기 테마 모드"
              size="compact"
              value={previewMode}
              options={[
                { value: 'light', label: '라이트', icon: SunIcon },
                { value: 'dark', label: '다크', icon: MoonIcon },
              ]}
              onChange={(nextMode) => {
                setPreviewMode(nextMode);
                setReaderColorMode(nextMode);
                setSurfaceColorMode(nextMode);
              }}
            />
          </div>

          {looksEntries.length > 0 && (
            <div className="studio-preview-looks" role="group" aria-label="미리보기 look 선택">
              <Chip aria-pressed={activeLookName === ''} onClick={() => setPreviewLook('')}>
                {'기본 표면'}
              </Chip>
              {looksEntries.map(([name]) => (
                <Chip
                  key={name}
                  aria-pressed={activeLookName === name}
                  onClick={() => setPreviewLook(name)}
                >
                  {`look="${name}"`}
                </Chip>
              ))}
            </div>
          )}

          <div
            className="studio-theme-stage"
            data-preview-theme={previewMode}
            style={previewStyles.readerStyle}
          >
            <div className="studio-theme-stage-bar">
              <span className="studio-theme-stage-pill">
                {selectedThemeInfo?.title ?? '앱 기본 레이아웃'}
              </span>
              <span className="studio-theme-stage-meta">
                {storyUi?.baseStyle ? storyUiStyleLabel(storyUi.baseStyle) : '이야기 UI 자동'}
              </span>
            </div>

            <div className="studio-theme-prose-sample">
              <p className="studio-theme-prose-line">
                {'오후 여덟 시, 유리문에 매달린 황동 종이 잔잔히 울렸다.'}
              </p>
              <p className="studio-theme-prose-quote">
                {'“우산은 문 앞에 두시면 됩니다. 오늘은 안개가 유난히 짙네요.”'}
              </p>
            </div>

            <div className="studio-preview-story-frame" style={previewStyles.storyStyle}>
              <div className="studio-preview-story-head">
                <strong>{'현황판'}</strong>
                <span className="studio-preview-story-chip">
                  {activeLookName ? `look="${activeLookName}"` : '기본 표면'}
                </span>
              </div>
              <div className="studio-preview-story-grid">
                <div className="studio-preview-story-cell">
                  <small>{'장소'}</small>
                  <span>{'구도심 서점'}</span>
                </div>
                <div className="studio-preview-story-cell">
                  <small>{'시간대'}</small>
                  <span>{'비 오는 저녁'}</span>
                </div>
              </div>
              <div className="studio-preview-story-footer">
                <span className="studio-preview-story-pill">{'강조 포인트'}</span>
                <small>{'보조 안내 문구'}</small>
              </div>
            </div>
          </div>
        </div>
      </aside>
    </div>
  );
}
