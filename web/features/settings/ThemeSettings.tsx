import { UiError } from '../../lib/ui-error.js';

import { TransientNotice } from '../../ui/TransientNotice.js';
import { baselineThemeColors, colorInputValue } from './theme-color-input.js';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Moon, Sun } from 'lucide-react';
import { PaletteEditor, usePaletteLibrary } from './PaletteSettings.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { paletteFile } from '../../../core/palette-files.js';
import { FontSettings } from './FontSettings.js';
import { ThemeBackgroundSettings } from './ThemeBackgroundSettings.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { IconButton } from '../../ui/IconButton.js';
import { SaveButton } from '../../ui/SaveButton.js';
import {
  AddIcon,
  UploadIcon,
  DownloadIcon,
  CopyIcon,
  EditIcon,
  DeleteIcon,
  DisplayIcon,
  ResetIcon,
  StopIcon,
  CloseIcon,
} from '../../ui/ui-icons.js';
import { copiedTitle } from '../story/copy-title.js';
import {
  THEME_COLOR_KEYS,
  DEFAULT_THEME_ID,
  THEME_TITLE_MAX_CHARS,
  emptyTheme,
  getBuiltinTheme,
  isStoryUiOnlyTheme,
  parseThemeFile,
  resolvePaletteId,
  resolveTheme,
  themeDefinition,
  validateTheme,
  type Theme,
  type ThemeDefinition,
  type ThemePreferences,
} from '../../../core/themes.js';
import { THEME_PALETTE_ID } from '../../../core/theme-palettes.js';
import { appearanceEndpoints, resourceEditorEndpoints } from '#contracts';
import { ApiError, callEndpoint, saveDownload } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { appearanceTarget, useThemes } from './ThemeContext.js';
import { parseJsonInput } from '../../lib/json-input.js';
import { themeTemplate, ThemeFrame } from './ThemeFrame.js';
import { RisuMessageSurface } from '../reader/RisuMessageSurface.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import { Dialog } from '../../ui/Dialog.js';
import { useAction } from '../../lib/useAction.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import './themes.css';
import '../../ui/deletion.css';
import { readingSample, readingSampleCredit } from '../reader/reading-sample.js';
import { StoryUiThemePreview } from '../reader/StoryUiThemePreview.js';
import { Switch } from '../../ui/BooleanControls.js';
import { storyUiStyles, type StoryUiStyle } from '#story-ui/scan';
import { ThemeAssetEditor } from './ThemeAssetEditor.js';
import { adoptThemeFile, applyThemeAssets, exportThemeFile } from './theme-assets.js';
import { paletteText, themeText } from '../library/builtin-labels.js';
import type { BotThemeTarget } from '../workspace/workspace-nav-reducer.js';
import { StoryUiThemeSection } from './StoryUiThemeSection.js';
const _ko_storyUi_style: Record<string, string> = {
  auto: '자동',
  'blue-archive': '블루 아카이브',
  idol: '아이돌 스테이지',
  neon: '네온',
  horror: '호러',
  tactical: '택티컬',
  romance: '로맨스',
  default: '기본',
  'east-asian': '동양풍',
  fantasy: '서양 판타지',
  modern: '현대',
  period: '시대극',
  pop: '팝',
};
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

type Draft = { id: string | null; revision?: number; model: ThemeDefinition };
const previewBesideMinWidth = 860;
const localizedDefinition = (theme: Theme): ThemeDefinition => ({
  ...themeDefinition(theme),
  ...themeText(theme),
});
function paletteTitle(palette?: Parameters<typeof paletteText>[0]) {
  return palette ? paletteText(palette).title : '';
}
function hasBotThemeOverride(preferences: ThemePreferences, botId: string): boolean {
  return Boolean(
    preferences.botThemes[botId] ||
      preferences.botPalettes?.[botId] ||
      preferences.botStoryUiThemes?.[botId] ||
      preferences.botBackgrounds?.[botId]
  );
}
const sample = () =>
  `<div class="risu-chat-text">${readingSample
    .split('\n\n')
    .map((paragraph) => `<p data-uimori-prose>${paragraph}</p>`)
    .join(
      ''
    )}<small>${readingSampleCredit}</small></div><details><summary>${'봇이 만든 상태창'}</summary><label>${'메모'} <input aria-label="${'테마 예문 메모'}" placeholder="${'테마를 바꿔도 유지돼요'}" /></label></details>`;
export function ThemeSettings({
  onDirtyChange,
  onSaveHandlerChange,
  active = true,
  themeTarget,
  bots,
}: {
  onDirtyChange?: (value: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  active?: boolean;
  themeTarget?: BotThemeTarget;
  bots?: { id: string; title: string }[];
}) {
  const id = useId();
  const state = useThemes();
  const availableBots = useMemo(() => {
    const byId = new Map<string, { id: string; title: string }>();
    for (const bot of bots ?? []) byId.set(bot.id, { id: bot.id, title: bot.title });
    if (themeTarget && !byId.has(themeTarget.botId)) {
      byId.set(themeTarget.botId, { id: themeTarget.botId, title: themeTarget.title });
    }
    if (state.scope.botId && !byId.has(state.scope.botId)) {
      byId.set(state.scope.botId, { id: state.scope.botId, title: '현재 봇' });
    }
    return [...byId.values()].sort((a, b) => a.title.localeCompare(b.title, 'ko'));
  }, [bots, themeTarget, state.scope.botId]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const storyUiDraft = useRef<ThemeDefinition['storyUi']>(undefined);
  const [baseline, setBaseline] = useState('');
  const [mode, setMode] = useState<'light' | 'dark'>(() =>
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'
      ? 'dark'
      : 'light'
  );
  const [scope, setScope] = useState<'global' | 'bot' | 'chat'>(() =>
    themeTarget ? 'bot' : 'global'
  );
  const [selectedBotId, setSelectedBotId] = useState(
    () => themeTarget?.botId ?? state.scope.botId ?? availableBots[0]?.id ?? ''
  );
  const [operationKind, setOperationKind] = useState<'save' | 'other'>('other');
  const themeAction = useAction();
  const { busy, error } = themeAction;
  const operation = busy ? operationKind : null;
  const setError = (next: string | null) => {
    if (next === null) themeAction.reset();
    else themeAction.fail(next);
  };
  const [notice, setNotice] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Theme | null>(null);
  const deleteCancel = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLElement>(null);
  const [previewBeside, setPreviewBeside] = useState(false);
  useLayoutEffect(() => {
    const node = root.current!;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth > 0) setPreviewBeside(node.clientWidth >= previewBesideMinWidth);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!deleting) return;
    const frame = requestAnimationFrame(() => deleteCancel.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [deleting]);
  const input = useRef<HTMLInputElement>(null);
  const management = useRef<HTMLDetailsElement>(null);
  const paletteInput = useRef<HTMLInputElement>(null);
  const paletteLibrary = usePaletteLibrary();
  const paletteDirty = paletteLibrary.dirty;
  const [backgroundDirty, setBackgroundDirty] = useState(false);
  const [fontDirty, setFontDirty] = useState(false);
  const fontSave = useRef<(() => Promise<boolean>) | null>(null);
  const registerFontSave = useCallback((handler: (() => Promise<boolean>) | null) => {
    fontSave.current = handler;
  }, []);
  const backgroundSave = useRef<(() => Promise<boolean>) | null>(null);
  const registerBackgroundSave = useCallback((handler: (() => Promise<boolean>) | null) => {
    backgroundSave.current = handler;
  }, []);
  const dirty = !!draft && JSON.stringify(draft.model) !== baseline;
  const [closingDraft, setClosingDraft] = useState(false);
  function closeDraft() {
    setClosingDraft(false);
    setDraft(null);
    setPreview(null);
    setError(null);
  }
  const { setPreview } = state;
  useEffect(() => {
    onDirtyChange?.(dirty || backgroundDirty || paletteDirty || fontDirty);
  }, [dirty, backgroundDirty, paletteDirty, fontDirty, onDirtyChange]);
  useEffect(
    () => () => {
      setPreview(null);
      onDirtyChange?.(false);
    },
    [setPreview, onDirtyChange]
  );
  useEffect(() => {
    if (!active) setPreview(null);
  }, [active, setPreview]);
  useEffect(() => {
    if (!themeTarget) return;
    setScope('bot');
    setSelectedBotId(themeTarget.botId);
    if (themeTarget.focus === 'storyUi') {
      const frame = requestAnimationFrame(() =>
        document.getElementById('story-ui-default-heading')?.scrollIntoView({ block: 'start' })
      );
      return () => cancelAnimationFrame(frame);
    }
  }, [themeTarget]);
  useEffect(() => {
    if (scope === 'chat' && !state.scope.chatId) {
      setScope('global');
      return;
    }
    if (availableBots.length === 0) {
      if (selectedBotId) setSelectedBotId('');
      if (scope === 'bot') setScope('global');
      return;
    }
    if (!selectedBotId || !availableBots.some((bot) => bot.id === selectedBotId)) {
      const fallbackId =
        state.scope.botId && availableBots.some((bot) => bot.id === state.scope.botId)
          ? state.scope.botId
          : availableBots[0]!.id;
      setSelectedBotId(fallbackId);
    }
  }, [scope, selectedBotId, availableBots, state.scope.botId, state.scope.chatId]);
  const p = state.catalog.preferences;
  const target =
    scope === 'bot' && selectedBotId
      ? ({ scope: 'bot', targetId: selectedBotId } as const)
      : appearanceTarget(scope, state.scope);
  const editingBot =
    scope === 'bot' && selectedBotId
      ? availableBots.find((bot) => bot.id === selectedBotId)
      : undefined;
  const editingOtherBot =
    scope === 'bot' && Boolean(selectedBotId) && selectedBotId !== state.scope.botId;
  const selectedId =
    scope === 'global'
      ? p.defaultThemeId
      : scope === 'bot'
        ? p.botThemes[selectedBotId]
        : p.chatThemes[state.scope.chatId ?? ''];
  const selectedPaletteId =
    scope === 'global'
      ? (p.defaultPaletteId ?? THEME_PALETTE_ID)
      : scope === 'bot'
        ? p.botPalettes?.[selectedBotId]
        : p.chatPalettes?.[state.scope.chatId ?? ''];
  const editingScope =
    scope === 'global' ? {} : scope === 'bot' ? { botId: selectedBotId } : state.scope;
  const activePaletteId = resolvePaletteId(state.catalog, state.scope);
  const activePaletteTitle =
    paletteTitle(state.catalog.palettes.find((palette) => palette.id === activePaletteId)) ||
    '레이아웃 원래 색상';
  const resolvedLayout = resolveTheme(state.catalog, editingScope);
  const editedPaletteId = resolvePaletteId(state.catalog, editingScope);
  const editedPaletteTitle =
    paletteTitle(state.catalog.palettes.find((palette) => palette.id === editedPaletteId)) ||
    '레이아웃 원래 색상';
  const activeLayout =
    state.catalog.themes.find((theme) => theme.id === resolvedLayout.id) ??
    getBuiltinTheme(resolvedLayout.id);
  const layoutSource = selectedId
    ? null
    : scope === 'chat' && p.botThemes[state.scope.botId ?? '']
      ? '현재 봇의 기본'
      : '기본값';
  const paletteSource = selectedPaletteId
    ? null
    : scope === 'chat' && p.botPalettes?.[state.scope.botId ?? '']
      ? '현재 봇의 기본'
      : '기본값';
  const originalColors = activeLayout?.colors;
  const libraryPalettes = state.catalog.palettes;
  const palettes = [
    {
      id: THEME_PALETTE_ID,
      title: '레이아웃 원래 색상',
      description: '',
      colors: originalColors ?? { light: {}, dark: {} },
    },
    ...libraryPalettes,
  ];
  const paletteActionsDisabled = paletteLibrary.busy || busy || backgroundDirty || dirty;
  const layoutThemes = state.catalog.themes.filter(
    (theme) => !isStoryUiOnlyTheme(theme) || theme.id === selectedId
  );
  const storyUiThemes = state.catalog.themes.filter((theme) => !!theme.storyUi);
  const storyUiBotId = scope === 'bot' ? selectedBotId : state.scope.botId;
  const canChooseBotStoryUi = scope === 'bot' && Boolean(selectedBotId);
  const selectedStoryUiId = storyUiBotId ? (p.botStoryUiThemes?.[storyUiBotId] ?? '') : '';
  const sampleHost = useRef<HTMLDivElement>(null);
  const isolatedSampleTheme =
    editingOtherBot && !state.preview && !state.disabled ? resolvedLayout : undefined;
  useLayoutEffect(() => {
    const node = sampleHost.current;
    if (!node || !isolatedSampleTheme) return;
    const rootEl = document.documentElement;
    const applyColors = () => {
      const colors = isolatedSampleTheme.colors[rootEl.dataset.theme === 'dark' ? 'dark' : 'light'];
      for (const key of THEME_COLOR_KEYS) {
        if (colors[key]) node.style.setProperty(`--${key}`, colors[key]!);
        else node.style.removeProperty(`--${key}`);
      }
    };
    applyColors();
    const observer = new MutationObserver(applyColors);
    observer.observe(rootEl, { attributes: true, attributeFilter: ['data-theme'] });
    const removeAssets = applyThemeAssets(node, isolatedSampleTheme.assets);
    return () => {
      removeAssets();
      observer.disconnect();
      for (const key of THEME_COLOR_KEYS) node.style.removeProperty(`--${key}`);
    };
  }, [isolatedSampleTheme]);
  function botOptionLabel(bot: { id: string; title: string }) {
    const tags: string[] = [];
    if (bot.id === state.scope.botId) tags.push('현재 채팅');
    if (hasBotThemeOverride(p, bot.id)) tags.push('지정됨');
    return tags.length ? `${bot.title} (${tags.join(', ')})` : bot.title;
  }
  async function action(work: () => Promise<void>, saveAttempt = false) {
    if (themeAction.isRunning()) return;
    setOperationKind(saveAttempt ? 'save' : 'other');
    await themeAction.run(async () => {
      setNotice(null);
      setImportNotice(null);
      try {
        await work();
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 409) {
          await state.refresh();
        }
        throw cause;
      }
    });
  }
  function edit(theme?: Theme, copy = false, storyOnly = false) {
    if (dirty) {
      setError('현재 편집을 저장하거나 취소한 뒤 다른 테마를 열어 주세요.');
      return false;
    }
    if (management.current) management.current.open = true;
    const model = theme ? structuredClone(localizedDefinition(theme)) : emptyTheme('새 테마');
    if (storyOnly) model.storyUi = { baseStyle: 'default', css: '' };
    storyUiDraft.current = model.storyUi;
    const isCopy = copy || !!theme?.id.startsWith('builtin:');
    if (theme && isCopy) model.title = copiedTitle(model.title, THEME_TITLE_MAX_CHARS);
    setDraft({
      id: theme && !isCopy ? theme.id : null,
      revision: theme && !isCopy ? theme.revision : undefined,
      model,
    });
    setBaseline(theme && !isCopy ? JSON.stringify(model) : '');
    setError(null);
    setNotice(null);
    setImportNotice(null);
    setPreview(null);
    return true;
  }
  function editAndScroll(theme?: Theme, copy = false, storyOnly = false) {
    if (edit(theme, copy, storyOnly)) {
      requestAnimationFrame(() => management.current?.scrollIntoView({ block: 'start' }));
    }
  }
  function patch(next: Partial<ThemeDefinition>) {
    setDraft((d) => (d ? { ...d, model: { ...d.model, ...next } } : d));
  }
  async function save(): Promise<boolean> {
    if (fontDirty && !(await fontSave.current?.())) return false;
    if (paletteDirty && !(await paletteLibrary.save())) return false;
    if (backgroundDirty && !(await backgroundSave.current?.())) return false;
    if (!draft || themeAction.isRunning()) return !draft;
    let saved = false;
    await action(async () => {
      const model = validateTheme(draft.model);
      themeTemplate(model.templateHtml);
      const accepted = await callEndpoint(resourceEditorEndpoints.saveResource, {
        kind: 'theme',
        id: draft.id,
        expectedRevision: draft.revision,
        model,
      });
      const result = { saved: accepted.saved as Theme };
      setDraft({
        id: result.saved.id,
        revision: result.saved.revision,
        model: themeDefinition(result.saved),
      });
      setBaseline(JSON.stringify(themeDefinition(result.saved)));
      setPreview(null);
      await state.refresh();
      setNotice('테마를 저장했어요.');
      saved = true;
    }, true);
    return saved;
  }
  useSettingsSaveHandler(onSaveHandlerChange, save);
  function choose(themeId: string | null) {
    void action(async () => {
      await callEndpoint(appearanceEndpoints.selectTheme, {
        dimension: 'theme',
        ...target,
        themeId,
      });
      setPreview(null);
      state.setDisabled(false);
      await state.refresh();
      setNotice(
        target.scope === 'bot' && editingOtherBot && editingBot
          ? `‘${editingBot.title}’ 봇의 레이아웃 선택을 저장했어요.`
          : target.scope === 'bot' && state.scope.chatId && p.chatThemes[state.scope.chatId]
            ? '봇 레이아웃을 바꿨어요. 현재 채팅은 별도로 지정한 레이아웃을 사용해요.'
            : target.scope === 'global' &&
                ((state.scope.chatId && p.chatThemes[state.scope.chatId]) ||
                  (state.scope.botId && p.botThemes[state.scope.botId]))
              ? '기본 레이아웃을 바꿨어요. 현재 채팅은 별도로 지정한 레이아웃을 사용해요.'
              : '레이아웃 선택을 저장했어요.'
      );
    });
  }
  function choosePalette(paletteId: string | null) {
    void action(async () => {
      await callEndpoint(appearanceEndpoints.selectTheme, {
        dimension: 'palette',
        ...target,
        paletteId,
      });
      setPreview(null);
      state.setDisabled(false);
      await state.refresh();
      setNotice(
        target.scope === 'bot' && editingOtherBot && editingBot
          ? `‘${editingBot.title}’ 봇의 팔레트 선택을 저장했어요.`
          : target.scope === 'bot' && state.scope.chatId && p.chatPalettes?.[state.scope.chatId]
            ? '봇 팔레트를 바꿨어요. 현재 채팅은 별도로 지정한 팔레트를 사용해요.'
            : target.scope === 'global' &&
                ((state.scope.chatId && p.chatPalettes?.[state.scope.chatId]) ||
                  (state.scope.botId && p.botPalettes?.[state.scope.botId]))
              ? '기본 팔레트를 바꿨어요. 현재 채팅은 별도로 지정한 팔레트를 사용해요.'
              : '팔레트 선택을 저장했어요.'
      );
    });
  }
  function chooseStoryUi(botId: string, themeId: string | null) {
    void action(async () => {
      await callEndpoint(appearanceEndpoints.selectTheme, {
        dimension: 'storyUi',
        scope: 'bot',
        targetId: botId,
        themeId,
      });
      await state.refresh();
      setNotice(
        editingOtherBot && editingBot
          ? `‘${editingBot.title}’ 봇의 이야기 UI 기본값을 저장했어요.`
          : '봇의 이야기 UI 기본값을 저장했어요.'
      );
    });
  }
  async function importFile(file: File) {
    if (dirty) {
      setError('편집 중인 테마를 저장하거나 취소한 뒤 가져와 주세요.');
      return;
    }
    await action(async () => {
      if (file.size > 96 * 1024 * 1024)
        throw new UiError('테마 파일은 96 MiB 이하만 가져올 수 있어요.');
      const parsed = parseThemeFile(
        parseJsonInput(
          await file.text(),
          'Uimori 테마 파일이 아니에요. Risu 테마의 자동 변환은 지원하지 않아요.'
        )
      );
      const model = await adoptThemeFile(parsed.theme, parsed.files);
      themeTemplate(model.templateHtml);
      storyUiDraft.current = model.storyUi;
      setDraft({ id: null, model });
      setBaseline('');
      setImportNotice('새 테마로 가져왔어요.');
    });
  }
  const themeSample = (
    <div ref={sampleHost} className={isolatedSampleTheme ? 'theme-sample-isolated' : undefined}>
      <ThemeFrame theme={isolatedSampleTheme}>
        <div slot="request">{'조용한 도서관에서 이야기를 시작해줘.'}</div>
        <div slot="heading" className="scene-header">
          <strong>{'첫 번째 장면'}</strong>
          <span>{'원문과 번역'}</span>
        </div>
        <div slot="body">
          <RisuMessageSurface html={sample()} onAction={async () => {}} disabled />
        </div>
        <div slot="actions" className="source-actions">
          <button type="button">{'본문 작업 예시'}</button>
        </div>
      </ThemeFrame>
    </div>
  );
  return (
    <section
      ref={root}
      className={`theme-settings${previewBeside ? ' theme-settings-beside' : ''}`}
      aria-label={'테마와 색상'}
    >
      <div className="theme-settings-controls">
        {state.disabled && (
          <p role="status" className="theme-recovery">
            {'이 탭에서는 사용자 테마를 잠시 껐어요.'}{' '}
            <button type="button" onClick={() => state.setDisabled(false)}>
              {'테마 다시 켜기'}
            </button>
          </p>
        )}
        {state.error && (
          <NoticeBanner
            tone="error"
            actions={
              <button type="button" className="secondary" onClick={() => void state.refresh()}>
                {'다시 불러오기'}
              </button>
            }
          >
            {state.error}
          </NoticeBanner>
        )}
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        <TransientNotice content={notice} />
        <div className="theme-toolbar theme-control-bar">
          <div className="theme-scope-controls">
            <SegmentedControl<'global' | 'bot' | 'chat'>
              label={'테마 적용 범위'}
              value={scope}
              disabled={busy || backgroundDirty || paletteDirty}
              options={[
                { value: 'global', label: '전체 기본값' },
                ...(availableBots.length > 0 ? [{ value: 'bot' as const, label: '봇별' }] : []),
                ...(state.scope.chatId ? [{ value: 'chat' as const, label: '현재 채팅' }] : []),
              ]}
              onChange={setScope}
            />
            <SegmentedControl<'light' | 'dark'>
              label={'테마 색상 보기'}
              value={mode}
              options={[
                { value: 'light', label: '밝은 색', icon: Sun },
                { value: 'dark', label: '어두운 색', icon: Moon },
              ]}
              onChange={setMode}
            />
          </div>
          {scope === 'bot' && availableBots.length > 0 && (
            <label className="theme-bot-picker">
              <span>{'대상 봇'}</span>
              <select
                aria-label={'대상 봇'}
                value={selectedBotId}
                disabled={busy || backgroundDirty || paletteDirty}
                onChange={(event) => setSelectedBotId(event.target.value)}
              >
                {availableBots.map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    {botOptionLabel(bot)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <span className="theme-current">
            <small>
              {editingOtherBot && editingBot ? `${editingBot.title} 적용 중` : '현재 적용'}
            </small>
            <strong>{themeText(editingOtherBot ? resolvedLayout : state.active).title}</strong>
            <small>
              {state.preview
                ? '미리보기 색상'
                : editingOtherBot
                  ? editedPaletteTitle
                  : activePaletteTitle}
            </small>
          </span>
          {editingOtherBot && editingBot && (
            <p className="theme-scope-hint">
              {`현재 열린 화면이 아니라 ‘${editingBot.title}’ 봇의 채팅에 적용돼요.`}
            </p>
          )}
        </div>
        <section className="theme-dimension" aria-labelledby="theme-layout-heading">
          <div className="theme-dimension-heading">
            <div>
              <h3 id="theme-layout-heading">{'레이아웃'}</h3>
              {layoutSource && (
                <small>
                  {`${activeLayout ? themeText(activeLayout).title : ''}, ${layoutSource} 따름`}
                </small>
              )}
            </div>
            {scope !== 'global' && (
              <button
                type="button"
                disabled={busy || backgroundDirty || paletteDirty || state.loading || !selectedId}
                onClick={() => choose(null)}
              >
                {'레이아웃 상위 설정 따르기'}
              </button>
            )}
          </div>
          <div className="theme-grid" aria-label={'저장된 레이아웃'}>
            {layoutThemes.map((theme) => (
              <article
                className={`theme-card ${selectedId === theme.id ? 'selected' : ''}`}
                key={theme.id}
              >
                <button
                  type="button"
                  className="theme-card-apply"
                  aria-label={`${themeText(theme).title} 테마 적용`}
                  aria-pressed={selectedId === theme.id}
                  disabled={busy || backgroundDirty || paletteDirty || state.loading}
                  onClick={() => choose(theme.id)}
                >
                  <span
                    className="theme-swatch"
                    data-layout={theme.id}
                    aria-hidden="true"
                    style={{
                      background: theme.colors[mode].bg ?? baselineThemeColors[mode].bg,
                      color: theme.colors[mode].text ?? baselineThemeColors[mode].text,
                    }}
                  >
                    <span
                      className="theme-swatch-nav"
                      style={{
                        background: theme.colors[mode].nav ?? baselineThemeColors[mode].nav,
                      }}
                    />
                    <span className="theme-swatch-page">
                      <span>Aa</span>
                      <i />
                      <i />
                      <b
                        style={{
                          background: theme.colors[mode].accent ?? baselineThemeColors[mode].accent,
                        }}
                      />
                    </span>
                  </span>
                  <strong className="theme-choice-title">
                    <span>{themeText(theme).title}</span>
                    {selectedId === theme.id && <Check size={18} aria-hidden="true" />}
                  </strong>
                  {theme.description && theme.id !== DEFAULT_THEME_ID && (
                    <small>{themeText(theme).description}</small>
                  )}
                </button>
                <div className="theme-card-actions">
                  <button
                    type="button"
                    aria-label={theme.id.startsWith('builtin:') ? '복제해서 꾸미기' : '편집'}
                    title={theme.id.startsWith('builtin:') ? '복제해서 꾸미기' : '편집'}
                    disabled={busy || backgroundDirty || paletteDirty}
                    onClick={() => editAndScroll(theme)}
                  >
                    {theme.id.startsWith('builtin:') ? '꾸미기' : '편집'}
                  </button>
                  <IconButton
                    label={`${themeText(theme).title} 내보내기`}
                    icon={DownloadIcon}
                    onClick={() =>
                      void action(async () =>
                        saveDownload(
                          `${themeText(theme).title}.uimori-theme.json`,
                          await exportThemeFile(localizedDefinition(theme))
                        )
                      )
                    }
                  />
                </div>
                {!theme.id.startsWith('builtin:') && (
                  <ActionMenu label={`${themeText(theme).title} 관리`} className="theme-card-menu">
                    <div className="action-menu-group">
                      <button
                        type="button"
                        aria-label={`${themeText(theme).title} 복제`}
                        disabled={busy || backgroundDirty || paletteDirty}
                        onClick={() => editAndScroll(theme, true)}
                      >
                        <CopyIcon size={18} aria-hidden="true" /> {'복제해서 편집'}{' '}
                      </button>
                    </div>
                    <div className="action-menu-group">
                      <button
                        type="button"
                        className="danger"
                        aria-label={`${themeText(theme).title} 삭제`}
                        disabled={busy || dirty}
                        onClick={(event) => {
                          event.currentTarget.closest('details')?.querySelector('summary')?.focus();
                          setDeleting(theme);
                        }}
                      >
                        <DeleteIcon size={18} aria-hidden="true" /> {'삭제'}{' '}
                      </button>
                    </div>
                  </ActionMenu>
                )}
              </article>
            ))}
          </div>
        </section>
        <section className="theme-dimension" aria-labelledby="theme-palette-heading">
          <div className="theme-dimension-heading">
            <div>
              <h3 id="theme-palette-heading">{'색상 팔레트'}</h3>
              {paletteSource && <small>{`${editedPaletteTitle}, ${paletteSource} 따름`}</small>}
            </div>
            <div className="theme-dimension-actions">
              <button
                type="button"
                disabled={
                  busy ||
                  backgroundDirty ||
                  paletteDirty ||
                  state.loading ||
                  (scope === 'global' ? selectedPaletteId === THEME_PALETTE_ID : !selectedPaletteId)
                }
                onClick={() => choosePalette(null)}
              >
                {scope === 'global' ? '팔레트 기본값으로' : '팔레트 상위 설정 따르기'}
              </button>
              <IconButton
                label={'새 팔레트'}
                icon={AddIcon}
                disabled={paletteActionsDisabled}
                onClick={() => paletteLibrary.edit()}
              />
              <IconButton
                label={'팔레트 가져오기'}
                icon={UploadIcon}
                disabled={paletteActionsDisabled || paletteDirty}
                onClick={() => paletteInput.current?.click()}
              />
              <input
                ref={paletteInput}
                aria-label={'팔레트 가져오기'}
                hidden
                type="file"
                accept=".json,application/json"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (file) paletteLibrary.importFile(file);
                }}
              />
            </div>
          </div>
          <div className="theme-palette-grid" aria-label={'색상 팔레트 선택'}>
            {palettes.map((palette) => {
              const colors = { ...baselineThemeColors[mode], ...palette.colors[mode] };
              const libraryPalette = libraryPalettes.find((entry) => entry.id === palette.id);
              return (
                <article className="theme-palette-item" key={palette.id}>
                  <button
                    type="button"
                    className={`theme-palette-card ${selectedPaletteId === palette.id ? 'selected' : ''}`}
                    aria-label={`${paletteTitle(palette)} 팔레트 적용`}
                    aria-describedby={
                      palette.description ? `${id}-palette-${palette.id}` : undefined
                    }
                    aria-pressed={selectedPaletteId === palette.id}
                    disabled={busy || backgroundDirty || paletteDirty || state.loading}
                    onClick={() => choosePalette(palette.id)}
                  >
                    <span className="theme-palette-swatches" aria-hidden="true">
                      {(['bg', 'panel', 'accent', 'text'] as const).map((key) => (
                        <span key={key} style={{ background: colors[key] }} />
                      ))}
                    </span>
                    <strong className="theme-choice-title">
                      <span>{paletteTitle(palette)}</span>
                      {selectedPaletteId === palette.id && <Check size={18} aria-hidden="true" />}
                    </strong>
                    {palette.description && (
                      <span id={`${id}-palette-${palette.id}`} className="sr-only">
                        {paletteText(palette).description}
                      </span>
                    )}
                  </button>
                  {libraryPalette && (
                    <ActionMenu
                      label={`${paletteTitle(libraryPalette)} 관리`}
                      className="theme-palette-menu"
                    >
                      <div className="action-menu-group">
                        {'revision' in libraryPalette && (
                          <button
                            type="button"
                            aria-label={`${libraryPalette.title} 편집`}
                            disabled={paletteActionsDisabled}
                            onClick={() => paletteLibrary.edit(libraryPalette)}
                          >
                            <EditIcon size={18} aria-hidden="true" /> {'편집'}
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={`${paletteTitle(libraryPalette)} 복제`}
                          disabled={paletteActionsDisabled}
                          onClick={() => paletteLibrary.edit(libraryPalette, true)}
                        >
                          <CopyIcon size={18} aria-hidden="true" /> {'복제'}
                        </button>
                      </div>
                      <div className="action-menu-group">
                        <button
                          type="button"
                          aria-label={`${paletteTitle(libraryPalette)} 내보내기`}
                          disabled={paletteLibrary.busy}
                          onClick={() =>
                            saveDownload(
                              `${paletteTitle(libraryPalette)}.palette.json`,
                              paletteFile({ ...libraryPalette, ...paletteText(libraryPalette) })
                            )
                          }
                        >
                          <DownloadIcon size={18} aria-hidden="true" /> {'내보내기'}
                        </button>
                      </div>
                      {'revision' in libraryPalette && (
                        <div className="action-menu-group">
                          <button
                            type="button"
                            className="danger"
                            aria-label={`${libraryPalette.title} 팔레트 삭제`}
                            disabled={paletteActionsDisabled || paletteDirty}
                            onClick={(event) => {
                              event.currentTarget
                                .closest('details')
                                ?.querySelector('summary')
                                ?.focus();
                              paletteLibrary.setDeleting(libraryPalette);
                            }}
                          >
                            <DeleteIcon size={18} aria-hidden="true" /> {'팔레트 삭제'}
                          </button>
                        </div>
                      )}
                    </ActionMenu>
                  )}
                </article>
              );
            })}
          </div>
          <PaletteEditor library={paletteLibrary} disabled={busy || backgroundDirty || dirty} />
        </section>
        <StoryUiThemeSection
          themes={storyUiThemes}
          styleLabels={_ko_storyUi_style}
          canChooseBotStoryUi={canChooseBotStoryUi}
          storyUiBotId={storyUiBotId}
          botTitle={editingBot?.title}
          hasScopeBot={Boolean(state.scope.botId)}
          hasAnyBot={availableBots.length > 0}
          selectedStoryUiId={selectedStoryUiId}
          busy={busy}
          dirty={dirty}
          disabled={busy || backgroundDirty || paletteDirty}
          loading={state.loading}
          onSelectBotScope={() => {
            if (state.scope.botId) setSelectedBotId(state.scope.botId);
            else if (!selectedBotId && availableBots[0]) setSelectedBotId(availableBots[0].id);
            setScope('bot');
          }}
          onChooseStoryUi={chooseStoryUi}
          onEdit={editAndScroll}
          onExport={(theme) =>
            void action(async () =>
              saveDownload(
                `${themeText(theme).title}.uimori-theme.json`,
                await exportThemeFile(localizedDefinition(theme))
              )
            )
          }
          onDelete={setDeleting}
        />
        <FontSettings
          onDirtyChange={setFontDirty}
          onSaveHandlerChange={registerFontSave}
          globalOnlyNote={scope !== 'global'}
        />
        <ThemeBackgroundSettings
          key={target.scope === 'global' ? 'global' : `${target.scope}:${target.targetId}`}
          target={target}
          disabled={busy || paletteDirty}
          onDirtyChange={setBackgroundDirty}
          onSaveHandlerChange={registerBackgroundSave}
        />
        <details className="theme-advanced" ref={management}>
          <summary>{'테마 관리'}</summary>
          <section className="theme-library-tools">
            <div className="theme-library-actions">
              <button
                type="button"
                className="primary"
                disabled={busy || backgroundDirty || paletteDirty}
                onClick={() => edit()}
              >
                <AddIcon size={16} aria-hidden="true" /> {'새 커스텀 테마'}{' '}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy || backgroundDirty || paletteDirty}
                onClick={() => input.current?.click()}
              >
                <UploadIcon size={16} aria-hidden="true" /> {'테마 가져오기'}{' '}
              </button>
              <input
                ref={input}
                type="file"
                accept=".json"
                hidden
                aria-label={'테마 파일'}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) void importFile(f);
                }}
              />
            </div>
          </section>
          {draft && (
            <section className="theme-editor" aria-label={'커스텀 테마 편집기'}>
              <div className="theme-editor-heading">
                <h3>{draft.id ? '테마 편집' : '새 테마 만들기'}</h3>
                <span className="muted">{dirty ? '저장하지 않은 변경 사항' : '저장됨'}</span>
              </div>
              <fieldset disabled={busy || backgroundDirty || paletteDirty}>
                <label>
                  {'테마 이름'}{' '}
                  <input
                    aria-label={'테마 이름'}
                    value={draft.model.title}
                    maxLength={100}
                    onChange={(e) => patch({ title: e.target.value })}
                  />
                </label>
                <label>
                  {'설명'}{' '}
                  <input
                    aria-label={'테마 설명'}
                    value={draft.model.description}
                    onChange={(e) => patch({ description: e.target.value })}
                  />
                </label>
                <div className="theme-code">
                  <label className="theme-story-ui-toggle">
                    <span>{'이야기 UI 테마 포함'}</span>
                    <Switch
                      checked={!!draft.model.storyUi}
                      onChange={(event) => {
                        if (event.target.checked)
                          patch({
                            storyUi: storyUiDraft.current ?? { baseStyle: 'default', css: '' },
                          });
                        else {
                          storyUiDraft.current = draft.model.storyUi;
                          patch({ storyUi: undefined });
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
                            patch({
                              storyUi: {
                                ...draft.model.storyUi!,
                                baseStyle: event.target.value as StoryUiStyle,
                              },
                            })
                          }
                        >
                          {storyUiStyles.map((style) => (
                            <option key={style} value={style}>
                              {_ko_storyUi_style[style] ?? style}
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
                            patch({ storyUi: { ...draft.model.storyUi!, css: event.target.value } })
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
                          onChange={(event) =>
                            patch({
                              storyUi: { ...draft.model.storyUi!, boardCss: event.target.value },
                            })
                          }
                        />
                      </label>
                      <div className="theme-story-ui-preview">
                        <strong>{'미리보기'}</strong>
                        <StoryUiThemePreview storyUi={draft.model.storyUi} />
                      </div>
                    </>
                  )}
                </div>
                <label className="theme-color-mode">
                  {'편집할 색상'}
                  <select
                    aria-label={'편집할 색상'}
                    value={mode}
                    onChange={(event) => setMode(event.target.value as typeof mode)}
                  >
                    <option value="light">{'밝은 색'}</option>
                    <option value="dark">{'어두운 색'}</option>
                  </select>
                </label>
                <div className="theme-colors">
                  {THEME_COLOR_KEYS.map((key) => (
                    <label key={key}>
                      <span>{_ko_palettes_color[key] ?? key}</span>
                      <div>
                        <input
                          type="color"
                          aria-label={`${
                            mode === 'light' ? '밝은 색' : '어두운 색'
                          } ${_ko_palettes_color[key] ?? key} 색상`}
                          value={colorInputValue(
                            draft.model.colors[mode][key] ?? baselineThemeColors[mode][key]
                          )}
                          onChange={(e) =>
                            patch({
                              colors: {
                                ...draft.model.colors,
                                [mode]: { ...draft.model.colors[mode], [key]: e.target.value },
                              },
                            })
                          }
                        />
                        <IconButton
                          icon={ResetIcon}
                          title={'기본 색상으로 되돌리기'}
                          label={`${
                            mode === 'light' ? '밝은 색' : '어두운 색'
                          } ${_ko_palettes_color[key] ?? key} 기본 색상으로 되돌리기`}
                          disabled={!draft.model.colors[mode][key]}
                          onClick={() => {
                            const colors = { ...draft.model.colors[mode] };
                            delete colors[key];
                            patch({ colors: { ...draft.model.colors, [mode]: colors } });
                          }}
                        />
                      </div>
                    </label>
                  ))}
                </div>
                <ThemeAssetEditor
                  assets={draft.model.assets ?? []}
                  onChange={(assets) => patch({ assets: assets.length ? assets : undefined })}
                  onError={setError}
                />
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
                        onChange={(e) => patch({ [key]: e.target.value })}
                      />
                    </label>
                  ))}
                </details>
              </fieldset>
              <div className="theme-toolbar theme-editor-actions">
                <SaveButton
                  type="button"
                  label={'테마 저장'}
                  aria-busy={operation === 'save'}
                  disabled={busy || !dirty}
                  onClick={() => void save()}
                />
                <button
                  type="button"
                  disabled={busy || backgroundDirty || paletteDirty}
                  onClick={() => {
                    try {
                      const t = validateTheme(draft.model);
                      themeTemplate(t.templateHtml);
                      state.setDisabled(false);
                      setPreview(t);
                      setError(null);
                    } catch (cause) {
                      setError(toUiMessage(cause));
                    }
                  }}
                >
                  <DisplayIcon size={18} aria-hidden="true" /> {'미리 적용'}{' '}
                </button>
                {state.preview && (
                  <IconButton
                    label={'미리보기 끝내기'}
                    icon={StopIcon}
                    onClick={() => setPreview(null)}
                  />
                )}
                <IconButton
                  label={'편집 취소'}
                  icon={CloseIcon}
                  disabled={busy || backgroundDirty || paletteDirty}
                  onClick={() => (dirty ? setClosingDraft(true) : closeDraft())}
                />
              </div>
            </section>
          )}
          <Dialog
            open={closingDraft}
            title={'저장하지 않은 변경 내용을 버릴까요?'}
            variant="confirmation"
            onClose={() => setClosingDraft(false)}
          >
            <DraftDiscardActions
              open={closingDraft}
              onContinue={() => setClosingDraft(false)}
              onDiscard={closeDraft}
              discardLabel={'변경 내용 버리고 닫기'}
            />
          </Dialog>
          {importNotice && <p role="status">{importNotice}</p>}
          <p className="theme-help">
            {`꾸미다가 화면이 깨지면 ${'Ctrl/Cmd + .'} 키로 이 탭의 테마를 꺼 주세요. 주소 뒤에 다음을 붙여도 돼요: ${'?theme-safe=1'}`}
          </p>
        </details>
        {state.preview && (
          <p role="status">
            {
              '저장하지 않은 테마를 미리 보고 있어요. 다른 설정으로 이동하거나 설정을 닫으면 원래 테마로 돌아가요.'
            }
          </p>
        )}
      </div>
      {previewBeside ? (
        <section className="theme-sample theme-preview" aria-labelledby={`${id}-preview`}>
          <h3 id={`${id}-preview`}>
            {editingOtherBot ? '선택한 봇 테마로 예문 보기' : '현재 테마로 예문 보기'}
          </h3>
          {themeSample}
        </section>
      ) : (
        <details className="theme-sample">
          <summary>
            {editingOtherBot ? '선택한 봇 테마로 예문 보기' : '현재 테마로 예문 보기'}
          </summary>
          {themeSample}
        </details>
      )}
      <Dialog
        open={!!deleting}
        title={'테마 삭제'}
        variant="confirmation"
        role="alertdialog"
        className="delete-dialog"
        onClose={() => {
          if (!busy) setDeleting(null);
        }}
      >
        <p>{`${deleting?.title ?? ''} 테마를 삭제할까요? 이 테마를 선택한 봇과 채팅은 상위 또는 기본 테마로 돌아가요.`}</p>
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        <div className="form-actions">
          <button
            type="button"
            ref={deleteCancel}
            className="secondary"
            disabled={busy}
            onClick={() => setDeleting(null)}
          >
            {'취소'}
          </button>
          <button
            type="button"
            className="delete-button"
            disabled={busy || backgroundDirty || paletteDirty}
            onClick={() => {
              if (!deleting) return;
              void action(async () => {
                await callEndpoint(appearanceEndpoints.deleteTheme, {
                  id: deleting.id,
                });
                if (draft?.id === deleting.id) setDraft(null);
                setPreview(null);
                setDeleting(null);
                await state.refresh();
              });
            }}
          >
            {'삭제'}
          </button>
        </div>
      </Dialog>
    </section>
  );
}
