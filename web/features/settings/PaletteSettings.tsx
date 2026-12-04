import { validatePalette, parsePaletteFile } from '../../../core/palette-files.js';
import { useState } from 'react';
import { UiError } from '../../lib/ui-error.js';
import { useAction } from '../../lib/useAction.js';

import { THEME_COLOR_KEYS, THEME_TITLE_MAX_CHARS, resolveTheme } from '../../../core/themes.js';
import { copiedTitle } from '../story/copy-title.js';
import {
  BUILTIN_PALETTES,
  type Palette,
  type PaletteDefinition,
  type ThemePalette,
} from '../../../core/theme-palettes.js';
import { useThemes } from './ThemeContext.js';
import { parseJsonInput } from '../../lib/json-input.js';
import { paletteText } from '../library/builtin-labels.js';
import { appearanceEndpoints } from '#contracts';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { Moon, Sun } from 'lucide-react';
import { SaveButton } from '../../ui/SaveButton.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { Dialog } from '../../ui/Dialog.js';
import './palettes.css';
import '../../ui/deletion.css';
const _ko_palettes_color: Record<string, string> = {
  bg: '바탕',
  nav: '사이드바',
  panel: '패널',
  surface: '표면',
  'surface-raised': '높은 표면',
  'surface-active': '선택된 표면',
  hover: '마우스 올린 배경',
  line: '구분선',
  'input-border': '입력창 테두리',
  'border-hover': '마우스 올린 테두리',
  'focus-ring': '키보드 초점',
  text: '본문',
  muted: '보조 글자',
  faint: '흐린 글자',
  accent: '강조',
  'accent-ink': '강조 위 글자',
  'accent-hover': '강조 버튼 호버',
  'accent-hover-ink': '강조 호버 글자',
  'accent-text': '강조 글자',
  'accent-line': '강조 테두리',
  'accent-soft': '옅은 강조',
  user: '요청 배경',
  shade: '배경 오버레이',
  error: '오류 글자',
  'error-bg': '오류 배경',
  'error-line': '오류 테두리',
  success: '성공 글자',
  'success-bg': '성공 배경',
  'success-line': '성공 테두리',
  warning: '주의 글자',
  'warning-bg': '주의 배경',
  'warning-line': '주의 테두리',
  info: '정보 글자',
  'info-bg': '정보 배경',
  'info-line': '정보 테두리',
  'error-ink': '오류 버튼 글자',
  'error-solid': '오류 버튼',
  'error-hover': '오류 버튼 호버',
};

type Draft = { id: string | null; revision?: number; model: PaletteDefinition };
export type PaletteLibrary = ReturnType<typeof usePaletteLibrary>;

export function usePaletteLibrary() {
  const state = useThemes();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [baseline, setBaseline] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [deleting, setDeleting] = useState<Palette | null>(null);
  const action = useAction();
  const { busy, error } = action;
  const setError = (next: string | null) => {
    if (next === null) action.reset();
    else action.fail(next);
  };
  const dirty = !!draft && JSON.stringify(draft.model) !== baseline;
  async function run(work: () => Promise<void>) {
    await action.run(async () => {
      setNotice(null);
      try {
        await work();
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 409) {
          setConflict(true);
          await state.refresh();
        }
        throw cause;
      }
    });
  }
  function edit(palette?: ThemePalette | Palette, copy = false) {
    if (dirty) {
      setError('현재 편집을 저장하거나 닫은 뒤 다른 팔레트를 열어 주세요.');
      return;
    }
    const custom = palette && 'revision' in palette && !copy;
    const model = structuredClone(
      palette
        ? {
            title: copy
              ? copiedTitle(paletteText(palette).title, THEME_TITLE_MAX_CHARS)
              : paletteText(palette).title,
            description: paletteText(palette).description,
            colors: palette.colors,
          }
        : { title: '새 팔레트', description: '', colors: BUILTIN_PALETTES[0].colors }
    );
    setDraft({
      id: custom ? palette.id : null,
      revision: custom ? palette.revision : undefined,
      model,
    });
    setBaseline(custom ? JSON.stringify(model) : '');
    setError(null);
    setConflict(false);
    state.setPreview(null);
  }
  function importFile(file: File) {
    void run(async () => {
      if (file.size > 1024 * 1024) throw new UiError('팔레트 파일은 1MB 이하여야 해요.');
      const model = parsePaletteFile(
        parseJsonInput(await file.text(), '팔레트 파일을 확인해 주세요.')
      );
      setDraft({ id: null, model });
      setBaseline('');
      state.setPreview(null);
    });
  }
  async function save() {
    if (!dirty) return true;
    let saved = false;
    await run(async () => {
      if (!draft) return;
      const model = validatePalette(draft.model);
      const result = draft.id
        ? await callEndpoint(appearanceEndpoints.updatePalette, {
            id: draft.id,
            model,
            expectedRevision: draft.revision ?? 0,
          })
        : await callEndpoint(appearanceEndpoints.createPalette, { model });
      const clean = { title: result.title, description: result.description, colors: result.colors };
      setDraft({ id: result.id, revision: result.revision, model: clean });
      setBaseline(JSON.stringify(clean));
      state.setPreview(null);
      saved = true;
      setNotice('팔레트를 저장했어요. 목록에서 선택하면 적용돼요.');
      await state.refresh();
    });
    return saved;
  }
  function deleteConfirmed() {
    void run(async () => {
      if (!deleting) return;
      await callEndpoint(appearanceEndpoints.deletePalette, {
        id: deleting.id,
      });
      if (draft?.id === deleting.id) {
        setDraft(null);
        state.setPreview(null);
      }
      setDeleting(null);
      await state.refresh();
    });
  }
  function saveAsNew() {
    if (!draft) return;
    setDraft({ ...draft, id: null, revision: undefined });
    setBaseline('');
    setConflict(false);
    setError(null);
  }
  return {
    draft,
    setDraft,
    dirty,
    busy,
    error,
    setError,
    notice,
    conflict,
    deleting,
    setDeleting,
    edit,
    importFile,
    save,
    deleteConfirmed,
    saveAsNew,
  };
}

export function PaletteEditor({
  library,
  disabled = false,
}: {
  library: PaletteLibrary;
  disabled?: boolean;
}) {
  const state = useThemes();
  const { draft, setDraft, dirty, busy, error, deleting, setDeleting } = library;
  const [mode, setMode] = useState<'light' | 'dark'>('light');
  const [discarding, setDiscarding] = useState(false);
  function setColor(key: (typeof THEME_COLOR_KEYS)[number], value: string) {
    setDraft((current) => {
      if (!current) return current;
      const colors = { ...current.model.colors[mode] };
      if (value) colors[key] = value;
      else delete colors[key];
      return {
        ...current,
        model: { ...current.model, colors: { ...current.model.colors, [mode]: colors } },
      };
    });
  }
  function preview() {
    try {
      if (draft)
        state.setPreview({
          ...resolveTheme(state.catalog, state.scope),
          colors: validatePalette(draft.model).colors,
        });
    } catch (cause) {
      library.setError(toUiMessage(cause));
    }
  }
  return (
    <>
      {error && (
        <NoticeBanner
          tone="error"
          actions={
            library.conflict && draft ? (
              <button type="button" disabled={busy} onClick={library.saveAsNew}>
                {'새 팔레트로 저장 준비'}
              </button>
            ) : undefined
          }
        >
          {error}
        </NoticeBanner>
      )}
      <TransientNotice content={library.notice} />
      {draft && (
        <div className="palette-editor">
          <label>
            {'이름'}
            <input
              value={draft.model.title}
              disabled={busy}
              onChange={(event) =>
                setDraft({ ...draft, model: { ...draft.model, title: event.target.value } })
              }
            />
          </label>
          <label>
            {'설명'}
            <textarea
              value={draft.model.description}
              disabled={busy}
              onChange={(event) =>
                setDraft({ ...draft, model: { ...draft.model, description: event.target.value } })
              }
            />
          </label>
          <div className="palette-mode-select">
            <SegmentedControl<'light' | 'dark'>
              label={'팔레트 색상 모드'}
              value={mode}
              options={[
                { value: 'light', label: '밝게', icon: Sun },
                { value: 'dark', label: '어둡게', icon: Moon },
              ]}
              onChange={setMode}
            />
          </div>
          <div className="palette-color-fields">
            {THEME_COLOR_KEYS.map((key) => (
              <label key={key}>
                <span>{_ko_palettes_color[key] ?? key}</span>
                <input
                  aria-label={`${_ko_palettes_color[key] ?? key} ${mode === 'light' ? '밝게' : '어둡게'}`}
                  value={draft.model.colors[mode][key] ?? ''}
                  placeholder="#RRGGBB"
                  disabled={busy}
                  onChange={(event) => setColor(key, event.target.value)}
                />
                <span
                  className="palette-color-dot"
                  style={{ background: draft.model.colors[mode][key] }}
                  aria-hidden="true"
                />
              </label>
            ))}
          </div>
          <div className="theme-library-actions">
            <button type="button" disabled={busy || disabled} onClick={preview}>
              {'미리보기'}
            </button>
            {state.preview && (
              <button type="button" onClick={() => state.setPreview(null)}>
                {'미리보기 종료'}
              </button>
            )}
            <SaveButton
              label={'팔레트 저장'}
              disabled={!dirty || disabled}
              aria-busy={busy}
              onClick={() => void library.save()}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                dirty ? setDiscarding(true) : (setDraft(null), state.setPreview(null))
              }
            >
              {'닫기'}
            </button>
          </div>
        </div>
      )}
      <Dialog
        open={discarding}
        title={'변경 내용 버리기'}
        onClose={() => setDiscarding(false)}
        variant="confirmation"
      >
        <p>{'저장하지 않은 팔레트 변경 내용을 버릴까요?'}</p>
        <div className="theme-library-actions">
          <button type="button" onClick={() => setDiscarding(false)}>
            {'계속 편집'}
          </button>
          <button
            type="button"
            onClick={() => {
              setDraft(null);
              state.setPreview(null);
              setDiscarding(false);
            }}
          >
            {'버리기'}
          </button>
        </div>
      </Dialog>
      <Dialog
        open={!!deleting}
        title={'팔레트 삭제'}
        onClose={() => {
          if (!busy) setDeleting(null);
        }}
        variant="confirmation"
        role="alertdialog"
        className="delete-dialog"
      >
        <p>{`“${deleting?.title ?? ''}” 팔레트를 삭제할까요? 이 팔레트를 사용하던 선택은 기본 색상으로 돌아가요.`}</p>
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
            onClick={library.deleteConfirmed}
          >
            {'팔레트 삭제'}
          </button>
        </div>
      </Dialog>
    </>
  );
}
