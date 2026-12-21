import { useId, useRef, useState } from 'react';
import { storyUiStyles, type StoryUiStyle } from '#story-ui/scan';
import { THEME_COLOR_KEYS, validateTheme, type ThemeDefinition } from '../../../core/themes.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Switch } from '../../ui/BooleanControls.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { IconButton } from '../../ui/IconButton.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { CloseIcon, DisplayIcon, ResetIcon, StopIcon } from '../../ui/ui-icons.js';
import { storyUiStyleLabel, themeColorLabel } from '../library/builtin-labels.js';
import { StoryUiThemePreview } from '../reader/StoryUiThemePreview.js';
import { ThemeAssetEditor } from './ThemeAssetEditor.js';
import { themeTemplate } from './ThemeFrame.js';
import { baselineThemeColors, colorInputValue } from './theme-color-input.js';

export type ThemeDraft = {
  id: string | null;
  revision?: number;
  model: ThemeDefinition;
  storyUiFocused: boolean;
  sessionKey: number;
};

export function ThemeEditor({
  draft,
  dirty,
  mode,
  onModeChange,
  busy,
  saving,
  disabled,
  previewing,
  onPatch,
  onSave,
  onPreview,
  onStopPreview,
  onClose,
  onError,
}: {
  draft: ThemeDraft;
  dirty: boolean;
  mode: 'light' | 'dark';
  onModeChange: (next: 'light' | 'dark') => void;
  busy: boolean;
  saving: boolean;
  disabled: boolean;
  previewing: boolean;
  onPatch: (next: Partial<ThemeDefinition>) => void;
  onSave: () => Promise<boolean>;
  onPreview: (theme: ThemeDefinition) => void;
  onStopPreview: () => void;
  onClose: () => void;
  onError: (error: string | null) => void;
}) {
  const colorIdPrefix = useId();
  const storyUiBackup = useRef<ThemeDefinition['storyUi']>(draft.model.storyUi);
  const [closingDraft, setClosingDraft] = useState(false);

  const appColorControls = (
    <>
      <label className="theme-color-mode">
        {'편집할 색상'}
        <select
          aria-label={'편집할 색상'}
          value={mode}
          onChange={(event) => onModeChange(event.target.value as 'light' | 'dark')}
        >
          <option value="light">{'밝은 색'}</option>
          <option value="dark">{'어두운 색'}</option>
        </select>
      </label>
      <div className="theme-colors">
        {THEME_COLOR_KEYS.map((key) => {
          const inputId = `${colorIdPrefix}-${mode}-${key}`;
          return (
            <div key={key} className="theme-color-field">
              <label htmlFor={inputId}>{themeColorLabel(key)}</label>
              <div className="theme-color-control">
                <input
                  id={inputId}
                  type="color"
                  aria-label={`${mode === 'light' ? '밝은 색' : '어두운 색'} ${themeColorLabel(key)} 색상`}
                  value={colorInputValue(
                    draft.model.colors[mode][key] ?? baselineThemeColors[mode][key]
                  )}
                  onChange={(event) =>
                    onPatch({
                      colors: {
                        ...draft.model.colors,
                        [mode]: {
                          ...draft.model.colors[mode],
                          [key]: event.target.value,
                        },
                      },
                    })
                  }
                />
                <IconButton
                  icon={ResetIcon}
                  title={'기본 색상으로 되돌리기'}
                  label={`${
                    mode === 'light' ? '밝은 색' : '어두운 색'
                  } ${themeColorLabel(key)} 기본 색상으로 되돌리기`}
                  disabled={!draft.model.colors[mode][key]}
                  onClick={() => {
                    const colors = { ...draft.model.colors[mode] };
                    delete colors[key];
                    onPatch({ colors: { ...draft.model.colors, [mode]: colors } });
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
      <ThemeAssetEditor
        assets={draft.model.assets ?? []}
        onChange={(assets) => onPatch({ assets: assets.length ? assets : undefined })}
        onError={onError}
      />
    </>
  );

  return (
    <>
      <section className="theme-editor" aria-label={'커스텀 테마 편집기'}>
        <div className="theme-editor-heading">
          <h3>{draft.id ? '테마 편집' : '새 테마 만들기'}</h3>
          <span className="muted">{dirty ? '저장하지 않은 변경 사항' : '저장됨'}</span>
        </div>
        <fieldset disabled={disabled}>
          <label>
            {'테마 이름'}{' '}
            <input
              aria-label={'테마 이름'}
              value={draft.model.title}
              maxLength={100}
              onChange={(event) => onPatch({ title: event.target.value })}
            />
          </label>
          <label>
            {'설명'}{' '}
            <input
              aria-label={'테마 설명'}
              value={draft.model.description}
              onChange={(event) => onPatch({ description: event.target.value })}
            />
          </label>
          <div className="theme-code">
            <label className="theme-story-ui-toggle">
              <span>{'이야기 UI 테마 포함'}</span>
              <Switch
                checked={!!draft.model.storyUi}
                onChange={(event) => {
                  if (event.target.checked) {
                    onPatch({
                      storyUi: storyUiBackup.current ?? { baseStyle: 'default', css: '' },
                    });
                  } else {
                    storyUiBackup.current = draft.model.storyUi;
                    onPatch({ storyUi: undefined });
                  }
                }}
              />
            </label>
            {draft.model.storyUi && (
              <>
                <label>
                  {'기본 스타일'}
                  <select
                    aria-label={'기본 스타일'}
                    value={draft.model.storyUi.baseStyle}
                    onChange={(event) =>
                      onPatch({
                        storyUi: {
                          ...draft.model.storyUi!,
                          baseStyle: event.target.value as StoryUiStyle,
                        },
                      })
                    }
                  >
                    {storyUiStyles.map((style) => (
                      <option key={style} value={style}>
                        {storyUiStyleLabel(style)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {'이야기 UI CSS'}
                  <textarea
                    aria-label={'이야기 UI CSS'}
                    rows={7}
                    placeholder={
                      '& { --story-paper: #f8f2e4; }\n.story-ui-tabs button { border-radius: 6px; }'
                    }
                    spellCheck={false}
                    value={draft.model.storyUi.css}
                    onChange={(event) =>
                      onPatch({ storyUi: { ...draft.model.storyUi!, css: event.target.value } })
                    }
                  />
                </label>
                <label>
                  {'현황 패널 CSS'}
                  <textarea
                    aria-label={'현황 패널 CSS'}
                    rows={5}
                    placeholder={
                      '& { --board-paper: linear-gradient(#2a2d35, #202228); --board-ink: #ececec; }'
                    }
                    spellCheck={false}
                    value={draft.model.storyUi.boardCss ?? ''}
                    onChange={(event) => {
                      const nextBoardCss = event.target.value;
                      const { boardCss: _removed, ...rest } = draft.model.storyUi!;
                      onPatch({
                        storyUi: nextBoardCss ? { ...rest, boardCss: nextBoardCss } : rest,
                      });
                    }}
                  />
                </label>
                <div className="theme-story-ui-preview">
                  <div className="theme-story-ui-preview-head">
                    <strong>{'미리보기'}</strong>
                    <label className="theme-story-ui-preview-mode">
                      <span>{'배경 모드'}</span>
                      <select
                        aria-label={'이야기 UI 미리보기 모드'}
                        value={mode}
                        onChange={(event) => onModeChange(event.target.value as 'light' | 'dark')}
                      >
                        <option value="light">{'밝은 모드'}</option>
                        <option value="dark">{'어두운 모드'}</option>
                      </select>
                    </label>
                  </div>
                  <StoryUiThemePreview storyUi={draft.model.storyUi} mode={mode} />
                </div>
              </>
            )}
          </div>
          {draft.storyUiFocused && draft.model.storyUi ? (
            <details className="theme-code">
              <summary>{'앱 색상과 자료 파일 (선택)'}</summary>
              {appColorControls}
            </details>
          ) : (
            appColorControls
          )}
          <details className="theme-code">
            <summary>{'CSS와 HTML 직접 편집'}</summary>
            {(
              [
                ['appCss', '앱 CSS'],
                ['messageCss', '본문 CSS'],
                ['templateHtml', '레이아웃 HTML'],
                ['templateCss', '레이아웃 CSS'],
              ] as const
            ).map(([key, label]) => (
              <label key={key}>
                {label}
                <textarea
                  aria-label={label}
                  rows={7}
                  spellCheck={false}
                  value={draft.model[key]}
                  onChange={(event) => onPatch({ [key]: event.target.value })}
                />
              </label>
            ))}
          </details>
        </fieldset>
        <div className="theme-toolbar theme-editor-actions">
          <SaveButton
            type="button"
            label={'테마 저장'}
            aria-busy={saving}
            disabled={busy || !dirty}
            onClick={() => void onSave()}
          />
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              try {
                const validated = validateTheme(draft.model);
                themeTemplate(validated.templateHtml);
                onPreview(validated);
                onError(null);
              } catch (cause) {
                onError(toUiMessage(cause));
              }
            }}
          >
            <DisplayIcon size={18} aria-hidden="true" /> {'미리 적용'}{' '}
          </button>
          {previewing && (
            <IconButton label={'미리보기 끝내기'} icon={StopIcon} onClick={onStopPreview} />
          )}
          <IconButton
            label={'편집 취소'}
            icon={CloseIcon}
            disabled={disabled}
            onClick={() => (dirty ? setClosingDraft(true) : onClose())}
          />
        </div>
      </section>
      <Dialog
        open={closingDraft}
        title={'저장하지 않은 변경 내용을 버릴까요?'}
        variant="confirmation"
        onClose={() => setClosingDraft(false)}
      >
        <DraftDiscardActions
          open={closingDraft}
          onContinue={() => setClosingDraft(false)}
          onDiscard={() => {
            setClosingDraft(false);
            onClose();
          }}
          discardLabel={'변경 내용 버리고 닫기'}
        />
      </Dialog>
    </>
  );
}
