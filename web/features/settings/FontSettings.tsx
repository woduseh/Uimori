import { ChevronRight } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import { appearanceEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { useFonts, type FontAsset } from './FontContext.js';
import { useThemes } from './ThemeContext.js';
import { UiError } from '../../lib/ui-error.js';
import { useAction } from '../../lib/useAction.js';

import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { Dialog } from '../../ui/Dialog.js';
import { DeleteIcon } from '../../ui/ui-icons.js';
import { IconButton } from '../../ui/IconButton.js';
import './fonts.css';
import { MAX_FONT_BYTES } from '../../../core/fonts.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { readingSample, readingSampleCredit } from '../reader/reading-sample.js';
import '../../ui/deletion.css';
export function FontSettings({
  onDirtyChange,
  onSaveHandlerChange,
  globalOnlyNote = false,
}: {
  onDirtyChange?: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  globalOnlyNote?: boolean;
}) {
  const id = useId();
  const state = useFonts();
  const { disabled } = useThemes();
  const [file, setFile] = useState<File | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const management = useRef<HTMLDetailsElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState('');
  const [previewTarget, setPreviewTarget] = useState<'app' | 'reader'>('reader');
  const [deleting, setDeleting] = useState<FontAsset | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const action = useAction({
    fallbackError: '글꼴 작업을 완료하지 못했어요.',
    onError: () => {
      void state.refresh();
    },
  });
  const { busy, error } = action;
  const dirty = !!file || !!title;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  async function operation(work: () => Promise<void>, success: string) {
    const ok = await action.run(async () => {
      await work();
      setNotice(success);
      return true;
    });
    return ok === true;
  }
  async function upload() {
    if (!dirty) return true;
    if (!file || !title.trim() || !form.current?.checkValidity()) {
      if (management.current) management.current.open = true;
      form.current?.reportValidity();
      if (!file) input.current?.focus();
      else if (!title.trim()) nameInput.current?.focus();
      return false;
    }
    if (file.size > MAX_FONT_BYTES) {
      if (management.current) management.current.open = true;
      action.fail('글꼴 파일은 20 MiB 이하여야 해요.');
      return false;
    }
    return operation(async () => {
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]!);
        reader.onerror = () =>
          reject(new UiError('파일을 읽지 못했어요. 다시 선택해 주세요.', { cause: reader.error }));
        reader.readAsDataURL(file);
      });
      await callEndpoint(appearanceEndpoints.uploadFont, { title: title.trim(), data });
      setFile(null);
      setTitle('');
      if (input.current) input.current.value = '';
      await state.refresh();
    }, '글꼴을 등록했어요.');
  }
  useSettingsSaveHandler(onSaveHandlerChange, upload);
  function select(
    appFontId: string | null,
    readerFontId: string | null,
    target: 'app' | 'reader' = previewTarget
  ) {
    if (!state.catalog) return;
    setPreviewTarget(target);
    void operation(async () => {
      const preferences = await callEndpoint(appearanceEndpoints.selectFonts, {
        appFontId,
        readerFontId,
      });
      state.accept({ ...state.catalog!, preferences });
    }, '글꼴 설정을 적용했어요.');
  }
  const catalog = state.catalog;
  const hasFonts = !!catalog?.fonts.length;
  return (
    <section className="font-settings" aria-label={'글꼴'}>
      <div className="font-settings-heading">
        <h3 id={`${id}-heading`} data-setting="fonts">
          {'글꼴'}
        </h3>
        {globalOnlyNote && <small>{'작업실 전체에 적용돼요.'}</small>}
      </div>
      <TransientNotice content={notice} />
      <LoadingState loading={state.loading} presentation="inline" />
      {(state.error || error) && (
        <NoticeBanner
          tone="error"
          actions={
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => void state.refresh()}
            >
              {'다시 시도'}
            </button>
          }
        >
          {error ?? state.error}
        </NoticeBanner>
      )}
      {state.runtimeError && (
        <NoticeBanner
          actions={
            <button type="button" className="secondary" onClick={() => void state.refresh()}>
              {'다시 시도'}
            </button>
          }
        >
          {'일부 글꼴을 불러오지 못해 기본 글꼴로 표시해요.'}
        </NoticeBanner>
      )}
      {disabled && (
        <NoticeBanner>
          {'이 탭에서 사용자 테마를 잠시 끈 동안에는 등록한 글꼴도 적용하지 않아요.'}
        </NoticeBanner>
      )}
      {hasFonts && (
        <>
          <div className="font-settings-choices">
            <label htmlFor={`${id}-app`}>
              {'앱 등록 글꼴'}
              <select
                id={`${id}-app`}
                disabled={busy || !catalog}
                value={catalog?.preferences.appFontId ?? ''}
                onChange={(event) =>
                  select(event.target.value || null, catalog!.preferences.readerFontId, 'app')
                }
              >
                <option value="">{'기본 글꼴'}</option>
                {catalog?.fonts.map((font) => (
                  <option key={font.id} value={font.id}>
                    {font.title}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor={`${id}-reader`}>
              {'본문 등록 글꼴'}
              <select
                id={`${id}-reader`}
                disabled={busy || !catalog}
                value={catalog?.preferences.readerFontId ?? ''}
                onChange={(event) =>
                  select(catalog!.preferences.appFontId, event.target.value || null, 'reader')
                }
              >
                <option value="">{'기본 글꼴'}</option>
                {catalog?.fonts.map((font) => (
                  <option key={font.id} value={font.id}>
                    {font.title}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="font-settings-preview">
            <span className="muted">
              {`${previewTarget === 'app' ? '앱 등록 글꼴' : '본문 등록 글꼴'} 미리보기`}
            </span>
            <p
              className="font-preview"
              style={{
                fontFamily:
                  previewTarget === 'app' ? 'var(--app-font-family)' : 'var(--reading-font-family)',
              }}
            >
              {readingSample}
            </p>
            <small className="muted">{readingSampleCredit}</small>
          </div>
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={
                busy ||
                !catalog ||
                (!catalog.preferences.appFontId && !catalog.preferences.readerFontId)
              }
              onClick={() => select(null, null)}
            >
              {'기본 글꼴로 되돌리기'}
            </button>
          </div>
        </>
      )}
      {catalog && (
        <details ref={management} className="font-management">
          <summary>
            <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
            <span>{hasFonts ? '글꼴 관리' : '글꼴 추가'}</span>
          </summary>
          <form
            ref={form}
            className="font-upload"
            onSubmit={(event) => {
              event.preventDefault();
              void upload();
            }}
          >
            <label htmlFor={`${id}-file`}>
              {'글꼴 파일'}
              <input
                id={`${id}-file`}
                ref={input}
                type="file"
                required
                accept=".ttf,.otf,.woff,.woff2"
                disabled={busy}
                onChange={(event) => {
                  const selected = event.target.files?.[0] ?? null;
                  setFile(selected);
                  if (selected) setTitle(selected.name.replace(/\.(ttf|otf|woff2?)$/i, ''));
                }}
              />
            </label>
            <label htmlFor={`${id}-name`}>
              {'글꼴 이름'}
              <input
                id={`${id}-name`}
                ref={nameInput}
                required
                maxLength={200}
                value={title}
                disabled={busy}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <div className="form-actions">
              <SaveButton
                label={'글꼴 등록'}
                text={'등록'}
                disabled={busy || !file || !title.trim()}
                aria-busy={busy}
              />
            </div>
          </form>
          {hasFonts && (
            <ul className="font-list">
              {catalog.fonts.map((font) => (
                <li key={font.id}>
                  <div>
                    <strong>{font.title}</strong>
                    <small>
                      {font.format.toUpperCase()}, {Math.ceil(font.byteLength / 1024)} KB
                    </small>
                  </div>
                  <IconButton
                    label={`${font.title} 글꼴 삭제`}
                    icon={DeleteIcon}
                    disabled={busy}
                    onClick={() => setDeleting(font)}
                  />
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
      <Dialog
        open={!!deleting}
        title={'글꼴 삭제'}
        variant="confirmation"
        role="alertdialog"
        className="delete-dialog"
        onClose={() => {
          if (!action.isRunning()) setDeleting(null);
        }}
      >
        <p>{`“${deleting?.title ?? ''}” 글꼴을 삭제할까요? 적용 중인 글꼴은 기본 글꼴로 돌아가요.`}</p>
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => setDeleting(null)}
          >
            {'취소'}
          </button>
          <button
            type="button"
            className="delete-button"
            disabled={busy}
            onClick={() => {
              if (!deleting) return;
              void operation(async () => {
                const next = await callEndpoint(appearanceEndpoints.deleteFont, {
                  id: deleting.id,
                });
                state.accept(next);
                setDeleting(null);
              }, '글꼴을 삭제했어요.');
            }}
          >
            {'글꼴 삭제'}
          </button>
        </div>
      </Dialog>
    </section>
  );
}
