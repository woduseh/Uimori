import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { appearanceEndpoints, resourceEditorEndpoints } from '#contracts';
import { paletteFile } from '../../../core/palette-files.js';
import { THEME_PALETTE_ID } from '../../../core/theme-palettes.js';
import {
  DEFAULT_BUILTIN_THEME,
  DEFAULT_THEME_ID,
  THEME_TITLE_MAX_CHARS,
  emptyTheme,
  isStoryUiOnlyTheme,
  parseThemeFile,
  resolvePaletteId,
  resolveTheme,
  themeDefinition,
  validateTheme,
  type Theme,
  type ThemeDefinition,
} from '../../../core/themes.js';
import { ApiError, callEndpoint, saveDownload } from '../../lib/api.js';
import { parseJsonInput } from '../../lib/json-input.js';
import { UiError } from '../../lib/ui-error.js';
import { useAction } from '../../lib/useAction.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
  AddIcon,
  CopyIcon,
  DeleteIcon,
  DownloadIcon,
  EditIcon,
  UploadIcon,
} from '../../ui/ui-icons.js';
import { paletteText, themeText } from '../library/builtin-labels.js';
import { copiedTitle } from '../story/copy-title.js';
import type { BotThemeTarget } from '../workspace/workspace-nav-reducer.js';
import { FontSettings } from './FontSettings.js';
import { PaletteEditor, usePaletteLibrary } from './PaletteSettings.js';
import { StoryUiThemeSection } from './StoryUiThemeSection.js';
import { ThemeBackgroundSettings } from './ThemeBackgroundSettings.js';
import { appearanceTarget, useThemes } from './ThemeContext.js';
import { ThemeEditor, type ThemeDraft } from './ThemeEditor.js';
import { themeTemplate } from './ThemeFrame.js';
import { ThemeSamplePreview } from './ThemeSamplePreview.js';
import { ThemeScopeBar, type ThemeBotOption } from './ThemeScopeBar.js';
import { adoptThemeFile, exportThemeFile } from './theme-assets.js';
import { baselineThemeColors } from './theme-color-input.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import '../../ui/deletion.css';
import './themes.css';

const previewBesideMinWidth = 860;
const localizedDefinition = (theme: Theme): ThemeDefinition => ({
  ...themeDefinition(theme),
  ...themeText(theme),
});
function paletteTitle(palette?: Parameters<typeof paletteText>[0]) {
  return palette ? paletteText(palette).title : '';
}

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
  bots?: ThemeBotOption[];
}) {
  const id = useId();
  const state = useThemes();
  const availableBots = useMemo(() => {
    const byId = new Map<string, ThemeBotOption>();
    for (const bot of bots ?? []) byId.set(bot.id, { id: bot.id, title: bot.title });
    if (themeTarget && !byId.has(themeTarget.botId)) {
      byId.set(themeTarget.botId, { id: themeTarget.botId, title: themeTarget.title });
    }
    if (state.scope.botId && !byId.has(state.scope.botId)) {
      byId.set(state.scope.botId, { id: state.scope.botId, title: '현재 봇' });
    }
    return [...byId.values()].sort((a, b) => a.title.localeCompare(b.title, 'ko'));
  }, [bots, themeTarget, state.scope.botId]);
  const [draft, setDraft] = useState<ThemeDraft | null>(null);
  const draftSession = useRef(0);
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
  function closeDraft() {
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

  const effectiveBotId =
    selectedBotId && availableBots.some((bot) => bot.id === selectedBotId)
      ? selectedBotId
      : state.scope.botId && availableBots.some((bot) => bot.id === state.scope.botId)
        ? state.scope.botId
        : (availableBots[0]?.id ?? '');
  const effectiveScope: 'global' | 'bot' | 'chat' =
    scope === 'chat' && !state.scope.chatId
      ? 'global'
      : scope === 'bot' && !effectiveBotId
        ? 'global'
        : scope;
  useEffect(() => {
    if (scope !== effectiveScope) setScope(effectiveScope);
    if (selectedBotId !== effectiveBotId) setSelectedBotId(effectiveBotId);
  }, [scope, effectiveScope, selectedBotId, effectiveBotId]);

  const p = state.catalog.preferences;
  const target =
    effectiveScope === 'bot' && effectiveBotId
      ? ({ scope: 'bot', targetId: effectiveBotId } as const)
      : appearanceTarget(effectiveScope, state.scope);
  const editingBot =
    effectiveScope === 'bot' && effectiveBotId
      ? availableBots.find((bot) => bot.id === effectiveBotId)
      : undefined;
  const editingOtherBot =
    effectiveScope === 'bot' && Boolean(effectiveBotId) && effectiveBotId !== state.scope.botId;
  const selectedId =
    effectiveScope === 'global'
      ? p.defaultThemeId
      : effectiveScope === 'bot'
        ? p.botThemes[effectiveBotId]
        : p.chatThemes[state.scope.chatId ?? ''];
  const selectedPaletteId =
    effectiveScope === 'global'
      ? (p.defaultPaletteId ?? THEME_PALETTE_ID)
      : effectiveScope === 'bot'
        ? p.botPalettes?.[effectiveBotId]
        : p.chatPalettes?.[state.scope.chatId ?? ''];
  const editingScope =
    effectiveScope === 'global'
      ? {}
      : effectiveScope === 'bot'
        ? { botId: effectiveBotId }
        : state.scope;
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
    (resolvedLayout.id === DEFAULT_THEME_ID ? DEFAULT_BUILTIN_THEME : undefined);
  const layoutSource = selectedId
    ? null
    : effectiveScope === 'chat' && p.botThemes[state.scope.botId ?? '']
      ? '현재 봇의 기본'
      : '기본값';
  const paletteSource = selectedPaletteId
    ? null
    : effectiveScope === 'chat' && p.botPalettes?.[state.scope.botId ?? '']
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
  const selectedStoryUiId = editingBot ? (p.botStoryUiThemes?.[editingBot.id] ?? '') : '';
  const editingDiffersFromActive =
    resolvedLayout.id !== state.active.id ||
    resolvedLayout.revision !== state.active.revision ||
    editedPaletteId !== activePaletteId;
  const isolatedSampleTheme =
    !state.preview && !state.disabled && (editingOtherBot || editingDiffersFromActive)
      ? resolvedLayout
      : undefined;
  const sampleTitle =
    editingOtherBot && !state.preview
      ? '선택한 봇 테마로 예문 보기'
      : isolatedSampleTheme
        ? '선택한 범위 예문 보기'
        : '현재 테마로 예문 보기';
  const [draftConflict, setDraftConflict] = useState(false);
  async function action(work: () => Promise<void>, saveAttempt = false) {
    if (themeAction.isRunning()) return;
    setOperationKind(saveAttempt ? 'save' : 'other');
    await themeAction.run(async () => {
      setNotice(null);
      setImportNotice(null);
      try {
        await work();
        if (saveAttempt) setDraftConflict(false);
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 409) {
          if (saveAttempt) setDraftConflict(true);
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
    const isCopy = copy || !!theme?.id.startsWith('builtin:');
    if (theme && isCopy) model.title = copiedTitle(model.title, THEME_TITLE_MAX_CHARS);
    setDraft({
      id: theme && !isCopy ? theme.id : null,
      revision: theme && !isCopy ? theme.revision : undefined,
      model,
      storyUiFocused: storyOnly || isStoryUiOnlyTheme(model),
      sessionKey: ++draftSession.current,
    });
    setBaseline(theme && !isCopy ? JSON.stringify(model) : '');
    setDraftConflict(false);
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
  async function save(overrideRevision?: number): Promise<boolean> {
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
        expectedRevision: overrideRevision ?? draft.revision,
        model,
      });
      const result = { saved: accepted.saved as Theme };
      const savedModel = themeDefinition(result.saved);
      setDraft({
        id: result.saved.id,
        revision: result.saved.revision,
        model: savedModel,
        storyUiFocused: draft.storyUiFocused,
        sessionKey: draft.sessionKey,
      });
      setBaseline(JSON.stringify(savedModel));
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
      const next = await callEndpoint(appearanceEndpoints.selectTheme, {
        dimension: 'theme',
        ...target,
        themeId,
      });
      setPreview(null);
      if (!editingOtherBot) state.setDisabled(false);
      await state.refresh();
      setNotice(
        target.scope === 'bot' && editingOtherBot && editingBot
          ? `‘${editingBot.title}’ 봇의 레이아웃 선택을 저장했어요.`
          : target.scope === 'bot' && state.scope.chatId && next.chatThemes[state.scope.chatId]
            ? '봇 레이아웃을 바꿨어요. 현재 채팅은 별도로 지정한 레이아웃을 사용해요.'
            : target.scope === 'global' &&
                ((state.scope.chatId && next.chatThemes[state.scope.chatId]) ||
                  (state.scope.botId && next.botThemes[state.scope.botId]))
              ? '기본 레이아웃을 바꿨어요. 현재 채팅은 별도로 지정한 레이아웃을 사용해요.'
              : '레이아웃 선택을 저장했어요.'
      );
    });
  }
  function choosePalette(paletteId: string | null) {
    void action(async () => {
      const next = await callEndpoint(appearanceEndpoints.selectTheme, {
        dimension: 'palette',
        ...target,
        paletteId,
      });
      setPreview(null);
      if (!editingOtherBot) state.setDisabled(false);
      await state.refresh();
      setNotice(
        target.scope === 'bot' && editingOtherBot && editingBot
          ? `‘${editingBot.title}’ 봇의 팔레트 선택을 저장했어요.`
          : target.scope === 'bot' && state.scope.chatId && next.chatPalettes?.[state.scope.chatId]
            ? '봇 팔레트를 바꿨어요. 현재 채팅은 별도로 지정한 팔레트를 사용해요.'
            : target.scope === 'global' &&
                ((state.scope.chatId && next.chatPalettes?.[state.scope.chatId]) ||
                  (state.scope.botId && next.botPalettes?.[state.scope.botId]))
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
      setDraft({
        id: null,
        model,
        storyUiFocused: isStoryUiOnlyTheme(model),
        sessionKey: ++draftSession.current,
      });
      setBaseline('');
      setImportNotice('새 테마로 가져왔어요.');
    });
  }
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
        <ThemeScopeBar
          scope={effectiveScope}
          onScopeChange={setScope}
          mode={mode}
          onModeChange={setMode}
          availableBots={availableBots}
          selectedBotId={effectiveBotId}
          onSelectedBotChange={setSelectedBotId}
          activeBotId={state.scope.botId}
          hasActiveChat={Boolean(state.scope.chatId)}
          preferences={p}
          activeTheme={state.active}
          resolvedTheme={resolvedLayout}
          activePaletteTitle={activePaletteTitle}
          editedPaletteTitle={editedPaletteTitle}
          previewing={Boolean(state.preview)}
          editingBot={editingBot}
          editingOtherBot={editingOtherBot}
          disabled={busy || backgroundDirty || paletteDirty}
        />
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
            {effectiveScope !== 'global' && (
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
                  (effectiveScope === 'global'
                    ? selectedPaletteId === THEME_PALETTE_ID
                    : !selectedPaletteId)
                }
                onClick={() => choosePalette(null)}
              >
                {effectiveScope === 'global' ? '팔레트 기본값으로' : '팔레트 상위 설정 따르기'}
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
          mode={mode}
          selectedBot={editingBot}
          selectedStoryUiId={selectedStoryUiId}
          hasScopeBot={Boolean(state.scope.botId)}
          hasAnyBot={availableBots.length > 0}
          busy={busy}
          dirty={dirty}
          disabled={busy || backgroundDirty || paletteDirty}
          loading={state.loading}
          onSelectBotScope={() => {
            if (state.scope.botId) setSelectedBotId(state.scope.botId);
            else if (!effectiveBotId && availableBots[0]) setSelectedBotId(availableBots[0].id);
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
          globalOnlyNote={effectiveScope !== 'global'}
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
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) void importFile(file);
                }}
              />
            </div>
          </section>
          {draft && draftConflict && (
            <NoticeBanner
              tone="error"
              actions={
                <>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => {
                      const latest = draft.id
                        ? state.catalog.themes.find((item) => item.id === draft.id)
                        : undefined;
                      if (!latest) {
                        setDraftConflict(false);
                        return;
                      }
                      const freshModel = structuredClone(localizedDefinition(latest));
                      setDraft({
                        id: latest.id,
                        revision: latest.revision,
                        model: freshModel,
                        storyUiFocused: draft.storyUiFocused,
                        sessionKey: ++draftSession.current,
                      });
                      setBaseline(JSON.stringify(freshModel));
                      setDraftConflict(false);
                      setError(null);
                    }}
                  >
                    {'최신 버전 불러오기'}
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => {
                      const latest = draft.id
                        ? state.catalog.themes.find((item) => item.id === draft.id)
                        : undefined;
                      void save(latest?.revision);
                    }}
                  >
                    {'내 변경으로 덮어쓰기'}
                  </button>
                </>
              }
            >
              {
                '다른 창이나 도구에서 테마가 먼저 저장됐어요. 최신 버전을 불러오거나 지금 편집한 내용으로 덮어쓸 수 있어요.'
              }
            </NoticeBanner>
          )}
          {draft && (
            <ThemeEditor
              key={draft.sessionKey}
              draft={draft}
              dirty={dirty}
              mode={mode}
              onModeChange={setMode}
              busy={busy}
              saving={operation === 'save'}
              disabled={busy || backgroundDirty || paletteDirty}
              previewing={Boolean(state.preview)}
              onPatch={patch}
              onSave={() => save()}
              onPreview={(theme) => {
                state.setDisabled(false);
                setPreview(theme);
              }}
              onStopPreview={() => setPreview(null)}
              onClose={closeDraft}
              onError={setError}
            />
          )}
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
      <ThemeSamplePreview
        headingId={`${id}-preview`}
        title={sampleTitle}
        beside={previewBeside}
        isolatedTheme={isolatedSampleTheme}
      />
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
