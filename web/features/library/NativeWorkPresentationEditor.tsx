import { storyUiStyles } from '#story-ui/scan';
import { useState } from 'react';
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
import {
  BUILTIN_THEME_IDS,
  THEME_COLOR_KEYS,
  type BuiltinThemeId,
  type ThemeColorKey,
} from '../../../core/themes.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { AddIcon, DeleteIcon } from '../../ui/ui-icons.js';
import { StoryUiPreviewBlock } from '../reader/StoryUiPreviewBlock.js';
import { storyUiStyleLabel, themeColorLabel, themeText } from './builtin-labels.js';

const SURFACE_PALETTE_LABELS: Record<WorkSurfacePaletteKey, string> = {
  paper: '바탕 (paper)',
  surface: '보조 표면 (surface)',
  ink: '본문 글자 (ink)',
  muted: '보조 글자 (muted)',
  border: '테두리 (border)',
  accent: '강조색 (accent)',
  accentInk: '강조 위 글자 (accentInk)',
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

function SurfaceTokensEditor({
  title,
  tokens,
  disabled,
  onChange,
}: {
  title: string;
  tokens: WorkSurfaceTokens | undefined;
  disabled: boolean;
  onChange: (next: WorkSurfaceTokens | undefined) => void;
}) {
  const updateMode = (mode: 'light' | 'dark', key: WorkSurfacePaletteKey, value: string) => {
    const current = tokens ?? {};
    const nextMode: WorkSurfacePalette = { ...(current[mode] ?? {}) };
    if (value.trim()) nextMode[key] = value;
    else delete nextMode[key];
    onChange(cleanTokens({ ...current, [mode]: nextMode }));
  };

  return (
    <div className="native-presentation-tokens">
      <div className="native-presentation-row">
        <strong>{title}</strong>
        <label className="native-presentation-radius">
          <span>{'모서리 반경 (px, 0~32)'}</span>
          <input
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
        </label>
      </div>
      <div className="native-presentation-modes">
        {(['light', 'dark'] as const).map((mode) => (
          <fieldset key={mode} className="native-presentation-mode-box">
            <legend>{mode === 'light' ? '라이트 모드' : '다크 모드'}</legend>
            <div className="native-presentation-palette-grid">
              {WORK_SURFACE_PALETTE_KEYS.map((key) => (
                <label key={key}>
                  <span>{SURFACE_PALETTE_LABELS[key]}</span>
                  <input
                    type="text"
                    placeholder="#RRGGBB 또는 oklch(...)"
                    disabled={disabled}
                    value={tokens?.[mode]?.[key] ?? ''}
                    onChange={(event) => updateMode(mode, key, event.target.value)}
                  />
                </label>
              ))}
            </div>
          </fieldset>
        ))}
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
  const presentation = work.presentation;
  const reader = presentation?.reader;
  const storyUi = presentation?.storyUi;
  const [newLightKey, setNewLightKey] = useState<ThemeColorKey>('bg');
  const [newDarkKey, setNewDarkKey] = useState<ThemeColorKey>('bg');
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

  return (
    <div className="native-section-body">
      <section className="native-form-stack" aria-label="리더 기본 표현">
        <h3>{'리더 기본 표현'}</h3>
        <p className="entity-helper-text">
          {
            '채팅이나 봇에 별도 테마를 지정하지 않았을 때 기본으로 적용되는 내장 레이아웃과 색상이에요. 사용자 테마나 안전 모드가 항상 우선해요.'
          }
        </p>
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
        </label>

        <details className="native-advanced">
          <summary>{'리더 색상 토큰 덮어쓰기 (선택)'}</summary>
          <div className="native-presentation-modes">
            {(['light', 'dark'] as const).map((mode) => {
              const entries = Object.entries(reader?.colors?.[mode] ?? {}) as [
                ThemeColorKey,
                string,
              ][];
              const pickerValue = mode === 'light' ? newLightKey : newDarkKey;
              const setPickerValue = mode === 'light' ? setNewLightKey : setNewDarkKey;
              return (
                <fieldset key={mode} className="native-presentation-mode-box">
                  <legend>{mode === 'light' ? '라이트 색상' : '다크 색상'}</legend>
                  <div className="native-presentation-add-row">
                    <select
                      aria-label={
                        mode === 'light' ? '추가할 라이트 색상 키' : '추가할 다크 색상 키'
                      }
                      disabled={disabled}
                      value={pickerValue}
                      onChange={(event) => setPickerValue(event.target.value as ThemeColorKey)}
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
                        if (!Object.hasOwn(reader?.colors?.[mode] ?? {}, pickerValue)) {
                          updateReaderColor(
                            mode,
                            pickerValue,
                            mode === 'light' ? '#f5f2eb' : '#171920'
                          );
                        }
                      }}
                    >
                      <AddIcon size={16} aria-hidden="true" />
                      {'추가'}
                    </button>
                  </div>
                  {entries.length > 0 && (
                    <div className="native-presentation-color-list">
                      {entries.map(([key, color]) => (
                        <div key={key} className="native-presentation-color-item">
                          <label>
                            <span>{`${themeColorLabel(key)} (${key})`}</span>
                            <input
                              type="text"
                              disabled={disabled}
                              value={color}
                              onChange={(event) => updateReaderColor(mode, key, event.target.value)}
                            />
                          </label>
                          <button
                            type="button"
                            className="ghost"
                            disabled={disabled}
                            aria-label={`${key} 색상 삭제`}
                            onClick={() => updateReaderColor(mode, key, null)}
                          >
                            <DeleteIcon size={16} aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </fieldset>
              );
            })}
          </div>
        </details>
      </section>

      <section className="native-form-stack native-advanced" aria-label="작품 이야기 UI">
        <h3>{'작품 이야기 UI (<a2ui>)'}</h3>
        <p className="entity-helper-text">
          {
            '이야기 UI가 켜진 채팅에만 가이드와 시작 현황판이 반영돼요. 이야기 UI를 끄면 가이드 0토큰으로 순수 산문만 진행해요.'
          }
        </p>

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

        <label>
          <span>{'작품 이야기 UI 가이드 (guideMd)'}</span>
          <textarea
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
        </label>

        <details className="native-advanced">
          <summary>{'이야기 UI 색상과 모서리 토큰'}</summary>
          <SurfaceTokensEditor
            title="기본 표면 토큰"
            tokens={storyUi?.tokens}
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

        <details className="native-advanced">
          <summary>{`작품 전용 look 팔레트 (${looksEntries.length}/${NATIVE_WORK_STORY_UI_MAX_LOOKS})`}</summary>
          <div className="native-form-stack">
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
            {looksEntries.map(([name, lookTokens]) => (
              <div key={name} className="native-presentation-card">
                <div className="native-presentation-card-head">
                  <code>{`look="${name}"`}</code>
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
            ))}
          </div>
        </details>

        <div className="native-form-stack native-advanced">
          <div className="native-presentation-card-head">
            <div>
              <strong>{`시작 현황판 (${starterPins.length}/${NATIVE_WORK_STARTER_PINS_MAX})`}</strong>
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
  );
}
