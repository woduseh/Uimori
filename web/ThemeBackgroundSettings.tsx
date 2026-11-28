import { formatNumber } from './format.js';

import { toUiMessage } from './api-errors.js';
import { TransientNotice } from './TransientNotice.js';
import { NoticeBanner } from './NoticeBanner.js';
import { useEffect, useRef, useState } from 'react';
import { PACKAGE_IMAGE_MIMES } from '../core/package-images.js';
import {
  defaultThemeBackground,
  resolveThemeBackground,
  type ThemeBackground,
} from '../core/theme-background.js';
import { appearanceEndpoints, type AppearanceTarget } from '#contracts';
import { ApiError, callEndpoint } from './api.js';
import { useThemes } from './ThemeContext.js';
import { uploadPackageImage } from './package-image-upload.js';
import { backgroundStyle } from './ThemeBackground.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import { IconButton } from './IconButton.js';
import { SaveButton } from './SaveButton.js';
import { ResetIcon, UndoIcon } from './ui-icons.js';

export function ThemeBackgroundSettings({
  target,
  disabled = false,
  onDirtyChange,
  onSaveHandlerChange,
}: {
  target: AppearanceTarget;
  disabled?: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange: SettingsSaveRegistration;
}) {
  const state = useThemes();
  const p = state.catalog.preferences;
  const selected =
    target.scope === 'global'
      ? p.defaultBackground
      : (target.scope === 'bot' ? p.botBackgrounds : p.chatBackgrounds)?.[target.targetId];
  const inherited = resolveThemeBackground(
    p,
    target.scope === 'global'
      ? {}
      : target.scope === 'bot'
        ? { botId: target.targetId }
        : state.scope
  );
  const [draft, setDraft] = useState<ThemeBackground>(selected ?? inherited);
  const [operation, setOperation] = useState<'save' | 'upload' | null>(null);
  const busy = operation !== null;
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const upload = useRef<AbortController | null>(null);
  const alive = useRef(true);
  const locked = useRef(false);
  const [baseline, setBaseline] = useState(JSON.stringify(selected ?? inherited));
  const dirty = JSON.stringify(draft) !== baseline;
  const inheriting = target.scope !== 'global' && !selected;
  useEffect(() => {
    if (!dirty && !busy) {
      setDraft(selected ?? inherited);
      setBaseline(JSON.stringify(selected ?? inherited));
    }
  }, [selected, inherited, dirty, busy]);
  useEffect(() => {
    onDirtyChange(dirty || busy);
  }, [dirty, busy, onDirtyChange]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      upload.current?.abort();
      onDirtyChange(false);
    };
  }, [onDirtyChange]);
  async function saveValue(background: ThemeBackground | null): Promise<boolean> {
    if (disabled || locked.current) return false;
    locked.current = true;
    setOperation('save');
    setError(null);
    setNotice(null);
    try {
      await callEndpoint(appearanceEndpoints.selectThemeBackground, {
        ...target,
        background,
        expectedRevision: p.revision,
      });
      if (alive.current) {
        setBaseline(JSON.stringify(background ?? inherited));
        setDraft(background ?? inherited);
      }
      await state.refresh();
      if (alive.current) setNotice('배경 설정을 저장했어요.');
      return true;
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) await state.refresh();
      if (alive.current) setError(toUiMessage(cause));
      return false;
    } finally {
      locked.current = false;
      if (alive.current) setOperation(null);
    }
  }
  useSettingsSaveHandler(onSaveHandlerChange, () =>
    dirty ? saveValue(draft) : Promise.resolve(!busy)
  );
  async function chooseFile(file: File) {
    if (disabled || locked.current) return;
    locked.current = true;
    const controller = new AbortController();
    upload.current = controller;
    setOperation('upload');
    setError(null);
    setNotice(null);
    try {
      const image = await uploadPackageImage(file, controller.signal, 'profile');
      if (alive.current && !controller.signal.aborted)
        setDraft((value) => ({ ...value, imageHash: image.blobHash }));
    } catch (cause) {
      if (alive.current && !controller.signal.aborted) setError(toUiMessage(cause));
    } finally {
      if (upload.current === controller) upload.current = null;
      locked.current = false;
      if (alive.current) setOperation(null);
    }
  }
  return (
    <section className="theme-dimension" aria-labelledby="theme-background-heading">
      <div className="theme-dimension-heading">
        <div>
          <h3 id="theme-background-heading">{'본문 바깥 배경'}</h3>
          <small role="status">{dirty && '미저장 변경'}</small>
        </div>
        {target.scope !== 'global' && (
          <button
            disabled={disabled || busy || state.loading || !selected}
            onClick={() => void saveValue(null)}
          >
            {'배경 상위 설정 따르기'}
          </button>
        )}
      </div>
      {inheriting && <p className="theme-inherited">{'이 범위의 배경은 상위 설정을 따라요.'}</p>}
      {draft.imageHash && (
        <div
          className="theme-background-preview"
          aria-label={'배경 이미지 미리보기'}
          style={backgroundStyle(draft)}
        />
      )}
      {!draft.imageHash && !inheriting && <p className="theme-inherited">{'배경 이미지 없음'}</p>}
      <fieldset className="theme-background-controls" disabled={disabled || busy || state.loading}>
        <label className="settings-row theme-background-file">
          <span className="settings-row-copy">
            <strong>{'배경 이미지 선택'}</strong>
          </span>
          <input
            type="file"
            aria-label={'배경 이미지 선택'}
            accept={PACKAGE_IMAGE_MIMES.join(',')}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void chooseFile(file);
            }}
          />
        </label>
        {draft.imageHash && (
          <div className="theme-background-sliders" role="group" aria-label={'배경 효과'}>
            <label>
              {`배경 흐림: ${formatNumber(draft.blur)}px`}
              <input
                aria-label={'배경 흐림'}
                type="range"
                min="0"
                max="30"
                value={draft.blur}
                onChange={(event) => setDraft({ ...draft, blur: Number(event.target.value) })}
              />
            </label>
            <label>
              {`밝은 모드 흰 덮개: ${formatNumber(draft.lightOverlay)}%`}
              <input
                aria-label={'밝은 모드 배경 오버레이'}
                type="range"
                min="0"
                max="100"
                value={draft.lightOverlay}
                onChange={(event) =>
                  setDraft({ ...draft, lightOverlay: Number(event.target.value) })
                }
              />
            </label>
            <label>
              {`어두운 모드 검은 덮개: ${formatNumber(draft.darkOverlay)}%`}
              <input
                aria-label={'어두운 모드 배경 오버레이'}
                type="range"
                min="0"
                max="100"
                value={draft.darkOverlay}
                onChange={(event) =>
                  setDraft({ ...draft, darkOverlay: Number(event.target.value) })
                }
              />
            </label>
          </div>
        )}
      </fieldset>
      <div className="theme-toolbar theme-background-actions">
        <SaveButton
          type="button"
          label={'배경 저장'}
          aria-busy={operation === 'save'}
          disabled={disabled || busy || state.loading || !dirty}
          onClick={() => void saveValue(draft)}
        />
        <button
          className="theme-background-reset"
          aria-label={'배경 초기화'}
          title={'배경 이미지와 효과 초기화'}
          disabled={disabled || busy || state.loading || !draft.imageHash}
          onClick={() => setDraft({ ...defaultThemeBackground })}
        >
          <ResetIcon size={18} aria-hidden="true" />
          {'초기화'}
        </button>
        {dirty && (
          <IconButton
            label={'배경 변경 취소'}
            icon={UndoIcon}
            disabled={disabled || busy}
            onClick={() => {
              setDraft(selected ?? inherited);
              setBaseline(JSON.stringify(selected ?? inherited));
            }}
          />
        )}
      </div>
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      <TransientNotice content={notice} />
    </section>
  );
}
