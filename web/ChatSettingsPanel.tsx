import { useQuery, useQueryClient } from '@tanstack/react-query';
import { SettingsSearch, hasSettingsSearch } from './SettingsSearch.js';
import { formatNumber } from './format.js';

import { TransientNotice } from './TransientNotice.js';
import { useSettingsSaveGroup } from './useSettingsSaveHandler.js';
import { readSettingsLocation, rememberSettingsLocation } from './settings-location.js';
import { SaveButton } from './SaveButton.js';
import { LoadingState } from './LoadingState.js';
import { DraftDiscardActions } from './DraftDiscardActions.js';
import { ChevronRight } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Dialog } from './Dialog.js';
import { IconButton } from './IconButton.js';
import { SectionNavigation } from './SectionNavigation.js';
import { SettingsPageHeader } from './SettingsPageHeader.js';
import { ProfileEditor, type ProfileSection } from './ProfileEditor.js';
import { StoryPanel } from './StoryPanel.js';
import { StoryGuidePanel } from './StoryGuidePanel.js';
import { AssetEditor } from './AssetEditor.js';
import { IllustrationReferencesEditor } from './IllustrationReferences.js';
import { SettingsEditor } from './RuntimeSettings.js';
import { ChatVariables } from './ChatVariables.js';
import { chatSettingsEndpoints } from '#contracts';
import {
  type IllustrationPresetCatalog,
  resolveEffectiveIllustrationPreset,
} from '../core/illustration-presets.js';
import { api, callEndpoint } from './api.js';
import { illustrationPresetTitle } from './builtin-labels.js';
import { IllustrationPresetPicker } from './features/workspace/deferred-panels.js';
import { ILLUSTRATION_GENERATOR_META, SCOPE_SOURCE_LABELS } from './illustration-preset-ui.js';
import { queryKeys } from './lib/query-client.js';
import { useCompactLayout } from './useCompactLayout.js';
import { useSettingsHistory } from './useSettingsHistory.js';
import type { StoryState } from './useStory.js';
import { useComposerDraftText } from './composer-draft.js';
import {
  BackIcon,
  BotIcon,
  OptionsIcon,
  CanonIcon,
  MemoryIcon,
  ImagesIcon,
  BehaviorIcon,
  UndoIcon,
} from './ui-icons.js';
import './chat-settings.css';
import './settings-layout.css';
import { readOptionalStorage } from './optional-storage.js';
import { storageKeys } from './storage-keys.js';
import { useAction } from './useAction.js';

const saveSections = ['story', 'guide', 'profile', 'image', 'reference', 'runtime'] as const;
const generationSections = ['profile', 'runtime'] as const;

export type Section = ProfileSection | 'story' | 'guide' | 'images' | 'runtime' | 'packages';
function getCategories() {
  return [
    {
      id: 'characters',
      terms: '봇 캐릭터 페르소나 인물 자료 카드 로어북 로어 추가 제거 순서',
      title: '사용 자료',
      icon: BotIcon,
      group: '기본',
    },
    {
      id: 'prompts',
      terms: `${'프롬프트 모델 번역 자동 번역 생성 최대 호출 횟수 실행 설정 응답 요청 지침'} ${'이야기 UI'} ${'이야기 UI 스타일'}`,
      title: '생성 설정',
      icon: OptionsIcon,
      group: '기본',
    },
    {
      id: 'guide',
      terms:
        '원작 캐릭터 참고 가이드 작품 판본 설정 스포일러 제한 줄거리 사건 웹 검색 추가 참고 자료 작성 브리핑',
      title: '작품 및 원작 참고',
      icon: CanonIcon,
      group: '기본',
    },
    {
      id: 'story',
      terms: '기억 메모 로어 요약 장기 기억 컨텍스트 노트 이야기',
      title: '기억과 메모',
      icon: MemoryIcon,
      group: '고급',
    },
    {
      id: 'images',
      terms: '이미지 삽화 참조 참고 사진 업로드 관리 에셋 생성',
      title: '이미지',
      icon: ImagesIcon,
      group: '고급',
    },
    {
      id: 'packages',
      terms: '채팅 변수 카드 변수 프리셋 패키지 기본값 값 복원',
      title: '채팅 변수',
      icon: BehaviorIcon,
      group: '고급',
    },
  ] as const;
}
const chatSectionMeta: Record<string, { title: string; description: string }> = {
  characters: {
    title: '사용 자료',
    description: '이 채팅에 연결된 봇, 페르소나와 확장 모듈을 관리해요.',
  },
  prompts: {
    title: '생성 설정',
    description: '이 채팅의 본문 모델, 창작 프롬프트, 작가 노트와 자동 실행 옵션을 설정해요.',
  },
  guide: {
    title: '작품 및 원작 참고',
    description: '집필 전 원작 세계관과 사건 참고, 캐릭터 캐해 카드를 관리해요.',
  },
  story: {
    title: '기억과 메모',
    description: '로어 컨텍스트 유지 정책과 이야기 장기 기억, 메모를 관리해요.',
  },
  images: {
    title: '이미지',
    description: '이 채팅의 삽화 프리셋, 등록 이미지와 캐릭터 외형 참고를 관리해요.',
  },
  packages: {
    title: '채팅 변수',
    description: '카드, 모듈, 프리셋이 사용하는 채팅 변수를 확인하고 재정의해요.',
  },
};

const isProfile = (section: Section): section is ProfileSection =>
  ['characters', 'prompts', 'models', 'story', 'images'].includes(section);

export function ChatSettingsPanel({
  state,
  onClose,
  initialSection,
  onGlobalSettings,
  onOpenHelper,
  onAskHelper,
}: {
  state: StoryState;
  onClose: () => void;
  initialSection?: Section;
  onGlobalSettings: (section: 'models' | 'prompts' | 'illustrations') => void;
  onOpenHelper: () => void;
  onAskHelper?: (request: string) => void;
}) {
  const draft = useComposerDraftText(state.composerDraft);
  const categories = getCategories();
  const requestedSection =
    initialSection ??
    (readSettingsLocation(
      storageKeys.chatSettingsSection,
      categories.map((item) => item.id),
      'characters'
    ) as Section);
  const startSection =
    requestedSection === 'models' || requestedSection === 'runtime' ? 'prompts' : requestedSection;
  const [active, setActive] = useState<Section>(startSection);
  const [profileTab, setProfileTab] = useState<ProfileSection>(
    isProfile(startSection) ? startSection : 'characters'
  );
  const [visited, setVisited] = useState<Section[]>([startSection]);
  const [detailOpen, setDetailOpen] = useState(true);
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const searching = hasSettingsSearch(search);
  const [profileDirty, setProfileDirty] = useState(false);
  const [storyDirty, setStoryDirty] = useState(false);
  const [guideDirty, setGuideDirty] = useState(false);
  const [imageDirty, setImageDirty] = useState(false);
  const [referenceDirty, setReferenceDirty] = useState(false);
  const [runtimeDirty, setRuntimeDirty] = useState(false);
  const [illustrationPickerOpen, setIllustrationPickerOpen] = useState(false);
  const [packageFeatures, setPackageFeatures] = useState<boolean | null>(null);
  const [discard, setDiscard] = useState(false);
  const [savingClose, setSavingClose] = useState(false);
  const savePageAction = useAction();
  const savingPage = savePageAction.busy;
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const saveGroup = useSettingsSaveGroup(saveSections);
  const discardGroup = useSettingsSaveGroup(generationSections);
  const [confirmGenerationDiscard, setConfirmGenerationDiscard] = useState(false);
  const dirty =
    profileDirty || storyDirty || guideDirty || imageDirty || referenceDirty || runtimeDirty;
  const compact = useCompactLayout();
  const showingDetail = !compact || detailOpen;
  const root = useRef<HTMLElement>(null);
  const afterClose = useRef<(() => void) | null>(null);
  const wasCompact = useRef(compact);
  const scroll = useRef(new Map<Section, number>());
  const positions = useRef(
    new Map<Section, { element: HTMLElement; start: number | null; end: number | null }>()
  );
  const lastFocused = useRef<HTMLElement | null>(null);
  const lastRootFocus = useRef<HTMLElement | null>(null);
  const id = useId();
  const panelId = (section: Section) => `${id}-${isProfile(section) ? 'profile' : section}-panel`;
  const title = categories.find((item) => item.id === active)!.title;
  function backToList() {
    rememberPosition();
    setDetailOpen(false);
    requestAnimationFrame(() => {
      if (searching) searchInput.current?.focus();
      else document.getElementById(`${id}-${active}-tab`)?.focus();
    });
  }
  const closeHistory = useSettingsHistory(
    () => {
      if (savingClose || savePageAction.isRunning()) return true;
      if (illustrationPickerOpen) {
        setIllustrationPickerOpen(false);
        return true;
      }
      const nested = root.current
        ?.closest('dialog')
        ?.querySelector<HTMLDialogElement>('dialog[open]');
      if (nested) {
        nested.dispatchEvent(new Event('cancel', { cancelable: true }));
        return true;
      }
      if (compact && detailOpen) {
        backToList();
        return true;
      }
      if (dirty) {
        setDiscard(true);
        return true;
      }
      return false;
    },
    () => {
      onClose();
      afterClose.current?.();
    }
  );
  function requestClose(next?: () => void) {
    if (savingClose || savePageAction.isRunning()) return;
    afterClose.current = next ?? null;
    if (dirty) setDiscard(true);
    else closeHistory();
  }
  function select(section: Section, fromSearch = false) {
    rememberPosition();
    setActive(section);
    if (isProfile(section)) setProfileTab(section);
    setVisited((old) => (old.includes(section) ? old : [...old, section]));
    setDetailOpen(true);
    requestAnimationFrame(() => {
      const pane = document.getElementById(panelId(section));
      if (pane) {
        pane.scrollTop = scroll.current.get(section) ?? 0;
        if (compact || fromSearch) {
          const position = positions.current.get(section);
          if (position?.element.isConnected && position.element.checkVisibility()) {
            position.element.focus({ preventScroll: true });
            if (
              position.start !== null &&
              position.end !== null &&
              (position.element instanceof HTMLInputElement ||
                position.element instanceof HTMLTextAreaElement)
            )
              position.element.setSelectionRange(position.start, position.end);
          } else pane.focus({ preventScroll: true });
        }
      }
    });
  }
  function rememberPosition() {
    const current = document.getElementById(panelId(active));
    if (!current?.checkVisibility()) return;
    scroll.current.set(active, current.scrollTop);
    const element = lastFocused.current;
    if (element && current.contains(element)) {
      const input =
        element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
          ? element
          : null;
      positions.current.set(active, {
        element,
        start: input?.selectionStart ?? null,
        end: input?.selectionEnd ?? null,
      });
    }
  }
  async function saveGeneration() {
    if (savePageAction.isRunning() || savingClose) return;
    for (const form of root.current?.querySelectorAll<HTMLFormElement>(
      '.settings form, .profile-editor form'
    ) ?? [])
      if (!form.reportValidity()) return;
    await savePageAction.run(async () => {
      setSaveNotice(null);
      if (await saveGroup.save({ profile: profileDirty, runtime: runtimeDirty }))
        setSaveNotice('채팅 설정을 저장했어요.');
      else
        requestAnimationFrame(() => {
          root.current
            ?.querySelector<HTMLElement>('.settings [role="alert"], .profile-editor [role="alert"]')
            ?.scrollIntoView({ block: 'nearest' });
        });
    });
  }
  useEffect(() => {
    rememberSettingsLocation(storageKeys.chatSettingsSection, active);
  }, [active]);
  useEffect(() => {
    state.setProfileDirty(dirty);
    return () => state.setProfileDirty(false);
  }, [dirty, state.setProfileDirty]);
  useEffect(() => {
    if (!dirty) return;
    const guard = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener('beforeunload', guard);
    return () => removeEventListener('beforeunload', guard);
  }, [dirty]);
  useEffect(() => {
    if (compact && !wasCompact.current) setDetailOpen(true);
    wasCompact.current = compact;
    const frame = requestAnimationFrame(() => {
      const focused =
        document.activeElement === document.body ? lastRootFocus.current : document.activeElement;
      if (
        focused instanceof HTMLElement &&
        root.current?.contains(focused) &&
        !focused.checkVisibility()
      )
        root.current?.querySelector<HTMLElement>('.settings-page:not([hidden])')?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [compact]);
  const queryClient = useQueryClient();
  const detail = state.detail;
  const library = state.library;
  const packageAvailabilityKey = `${detail?.profile?.revision ?? 0}:${detail?.reader.cursor ?? 0}`;
  const variablesQuery = useQuery({
    queryKey: queryKeys.chatVariables(state.selected),
    queryFn: ({ signal }) =>
      callEndpoint(chatSettingsEndpoints.readVariables, { chatId: state.selected }, signal),
    enabled: Boolean(state.selected),
  });
  const illustrationPresetsQuery = useQuery<IllustrationPresetCatalog>({
    queryKey: queryKeys.illustrationPresets,
    queryFn: ({ signal }) =>
      api<IllustrationPresetCatalog>('/illustration-presets', undefined, 'GET', signal),
    enabled: visited.includes('images') && Boolean(detail),
  });
  const effectiveIllustrationPreset = illustrationPresetsQuery.data
    ? resolveEffectiveIllustrationPreset(illustrationPresetsQuery.data, {
        chatId: state.selected,
        botId: detail?.chat.botId,
      })
    : null;
  const prevAvailabilityRef = useRef({ chatId: state.selected, key: packageAvailabilityKey });
  useEffect(() => {
    const prev = prevAvailabilityRef.current;
    prevAvailabilityRef.current = { chatId: state.selected, key: packageAvailabilityKey };
    if (prev.chatId !== state.selected) {
      setIllustrationPickerOpen(false);
    } else if (prev.key !== packageAvailabilityKey) {
      void queryClient.invalidateQueries(
        { queryKey: queryKeys.chatVariables(state.selected) },
        { cancelRefetch: false }
      );
    }
  }, [packageAvailabilityKey, state.selected, queryClient]);
  const hasDraft =
    readOptionalStorage('session', storageKeys.chatVariableDraft(state.selected)) !== null;
  const variables = variablesQuery.data ?? null;
  const computedPackageFeatures = variablesQuery.isPending
    ? null
    : hasDraft ||
      Boolean(
        variables &&
          (Object.keys(variables.values).length > 0 ||
            Object.keys(variables.defaults).length > 0 ||
            variables.variableDefaultsError)
      );
  useEffect(() => {
    setPackageFeatures(computedPackageFeatures);
  }, [computedPackageFeatures]);
  useEffect(() => {
    if (active === 'packages' && packageFeatures === false) {
      setActive('characters');
      setProfileTab('characters');
      setVisited((old) => (old.includes('characters') ? old : [...old, 'characters']));
    }
  }, [active, packageFeatures]);
  const visibleCategories = categories.filter((item) => item.id !== 'packages' || packageFeatures);
  return (
    <>
      <Dialog
        open
        title={'채팅 설정'}
        onClose={() => requestClose()}
        wide
        className="settings-dialog chat-settings-dialog"
        headerTitle={compact && detailOpen ? title : undefined}
        headerLeading={
          compact && detailOpen ? (
            <IconButton label={'채팅 설정 목록으로'} icon={BackIcon} onClick={backToList} />
          ) : undefined
        }
        headerActions={
          compact && detailOpen ? (
            <select
              className="settings-section-select"
              aria-label={'설정 영역 선택'}
              value={active}
              onChange={(event) => select(event.target.value as Section)}
            >
              <button type="button">
                <span>{title}</span>
              </button>
              {categories
                .filter(
                  (item) => item.id !== 'packages' || packageFeatures || active === 'packages'
                )
                .map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
            </select>
          ) : undefined
        }
      >
        <section
          className="chat-settings-panel"
          ref={root}
          aria-label={'채팅 설정 내용'}
          onFocusCapture={(event) => {
            if (event.target instanceof HTMLElement) {
              lastRootFocus.current = event.target;
              if (event.target.closest('.settings-page')) lastFocused.current = event.target;
            }
          }}
        >
          <div
            className="settings-navigation"
            hidden={compact && detailOpen}
            role="navigation"
            aria-label={'설정 탐색'}
          >
            <SettingsSearch
              value={search}
              onChange={setSearch}
              inputRef={searchInput}
              items={visibleCategories.map((item) => ({
                id: item.id,
                label: item.title,
                terms: item.terms,
              }))}
              onSelect={(section) => select(section as Section, true)}
            />
            <SectionNavigation
              label={'채팅 설정 분류'}
              items={visibleCategories.map((item) => ({
                ...item,
                panelId: panelId(item.id),
              }))}
              value={active}
              onSelect={(section) => select(section)}
              compact={compact}
              idPrefix={id}
              hidden={searching}
            />
          </div>
          <div className="settings-pages" hidden={!showingDetail}>
            <section
              className="settings-page"
              role="tabpanel"
              id={panelId('characters')}
              aria-labelledby={`${id}-${profileTab}-tab`}
              hidden={!isProfile(active) || !showingDetail}
              tabIndex={0}
            >
              <div className="settings-page-inner">
                {chatSectionMeta[profileTab] && (
                  <SettingsPageHeader
                    title={chatSectionMeta[profileTab]!.title}
                    description={chatSectionMeta[profileTab]!.description}
                  />
                )}
                {detail?.profile && library && (
                  <ProfileEditor
                    profile={detail.profile}
                    library={library}
                    activeTab={profileTab}
                    hideNavigation
                    hideSaveActions={profileTab === 'prompts'}
                    disabled={savingPage}
                    onSaveRequest={
                      profileTab === 'prompts' ? () => void saveGeneration() : undefined
                    }
                    onSaved={() => state.refresh(state.selected)}
                    onError={state.setError}
                    onDirtyChange={setProfileDirty}
                    onSaveHandlerChange={saveGroup.registrations.profile}
                    onDiscardHandlerChange={discardGroup.registrations.profile}
                    onGlobalSettings={(section) => requestClose(() => onGlobalSettings(section))}
                    nextRequest={state.pendingRequestText ?? draft}
                    loreContextReset={state.loreContextReset}
                    generationSettings={
                      visited.includes('prompts') && (
                        <div hidden={profileTab !== 'prompts'}>
                          <SettingsEditor
                            chat={detail.chat}
                            onSaved={() => state.refresh(state.selected)}
                            onError={state.setError}
                            hideHeading
                            hideSaveActions
                            disabled={savingPage}
                            onSaveRequest={() => void saveGeneration()}
                            onDirtyChange={setRuntimeDirty}
                            onSaveHandlerChange={saveGroup.registrations.runtime}
                            onDiscardHandlerChange={discardGroup.registrations.runtime}
                          />
                        </div>
                      )
                    }
                  />
                )}
                {profileTab === 'prompts' && (
                  <div
                    className={`form-actions settings-save-actions settings-sticky-bar${!(profileDirty || runtimeDirty) ? ' is-clean' : ''}`}
                  >
                    {(profileDirty || runtimeDirty) && (
                      <span className="settings-sticky-status">
                        {'저장하지 않은 변경이 있어요.'}
                      </span>
                    )}
                    {(profileDirty || runtimeDirty) && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={savingPage || savingClose}
                        onClick={() => setConfirmGenerationDiscard(true)}
                      >
                        <UndoIcon size={18} aria-hidden="true" />
                        {'변경 취소'}
                      </button>
                    )}
                    <SaveButton
                      type="button"
                      label={'채팅 설정 저장'}
                      disabled={savingPage || savingClose || !(profileDirty || runtimeDirty)}
                      aria-busy={savingPage}
                      onClick={() => void saveGeneration()}
                    />
                  </div>
                )}
                {visited.includes('story') && detail && (
                  <div hidden={profileTab !== 'story'} className="chat-settings-memory">
                    <StoryPanel
                      onAskHelper={
                        onAskHelper
                          ? (request) => requestClose(() => onAskHelper(request))
                          : undefined
                      }
                      chatId={state.selected}
                      refreshKey={state.detail?.reader.cursor ?? 0}
                      headRevision={detail.chat.headRevision}
                      settingsRevision={detail.chat.settingsRevision}
                      profileRevision={detail.profile?.revision}
                      active={active === 'story' && showingDetail}
                      hideHeading
                      onDirtyChange={setStoryDirty}
                      onSaveHandlerChange={saveGroup.registrations.story}
                      onChanged={() => {
                        void state.refresh(state.selected);
                      }}
                      onError={state.setError}
                    />
                  </div>
                )}
                {visited.includes('images') && detail && (
                  <div hidden={profileTab !== 'images'} className="chat-settings-images">
                    <div className="chat-illustration-preset-bar">
                      <div className="chat-illustration-preset-info">
                        <span className="chat-illustration-preset-label">{'삽화 프리셋'}</span>
                        {effectiveIllustrationPreset?.preset ? (
                          <div className="chat-illustration-preset-value">
                            <span
                              className="illustration-generator-dot"
                              data-generator={effectiveIllustrationPreset.preset.generator}
                              aria-hidden="true"
                            />
                            <strong>
                              {illustrationPresetTitle(effectiveIllustrationPreset.preset)}
                            </strong>
                            <small>
                              {
                                ILLUSTRATION_GENERATOR_META[
                                  effectiveIllustrationPreset.preset.generator
                                ].label
                              }
                            </small>
                            <small>{SCOPE_SOURCE_LABELS[effectiveIllustrationPreset.source]}</small>
                          </div>
                        ) : (
                          <small className="chat-illustration-preset-empty">
                            {illustrationPresetsQuery.isPending
                              ? '확인하는 중…'
                              : '적용된 기본 프리셋 없음'}
                          </small>
                        )}
                      </div>
                      <button
                        type="button"
                        className="secondary"
                        onPointerEnter={() => IllustrationPresetPicker.preload()}
                        onClick={() => setIllustrationPickerOpen(true)}
                      >
                        {'프리셋 변경'}
                      </button>
                    </div>
                    <details className="settings-disclosure-panel chat-settings-image-management">
                      <summary>
                        <ChevronRight
                          size={16}
                          className="settings-disclosure-chevron"
                          aria-hidden="true"
                        />
                        <span>{'이미지 관리'}</span>
                        <span className="settings-disclosure-summary-meta">
                          <span>
                            {`채팅 등록 ${formatNumber(Number((detail.assets ?? []).length))}개`}
                          </span>
                        </span>
                      </summary>
                      <div className="settings-disclosure-body">
                        <AssetEditor
                          chatId={state.selected}
                          assets={detail.assets ?? []}
                          expanded
                          refresh={() => state.refresh(state.selected)}
                          onError={state.setError}
                          onDirtyChange={setImageDirty}
                          onSaveHandlerChange={saveGroup.registrations.image}
                        />
                      </div>
                    </details>
                    <IllustrationReferencesEditor
                      chatId={state.selected}
                      refreshKey={`${detail.profile?.revision ?? 0}:${(detail.assets ?? []).length}`}
                      onDirtyChange={setReferenceDirty}
                      onSaveHandlerChange={saveGroup.registrations.reference}
                      onError={state.setError}
                    />
                  </div>
                )}
              </div>
            </section>
            {categories
              .filter((item) => !isProfile(item.id))
              .map(({ id: section }) => (
                <section
                  key={section}
                  className="settings-page"
                  role="tabpanel"
                  id={panelId(section)}
                  aria-labelledby={`${id}-${section}-tab`}
                  hidden={active !== section || !showingDetail}
                  tabIndex={0}
                >
                  <div className="settings-page-inner">
                    {chatSectionMeta[section] && (
                      <SettingsPageHeader
                        title={chatSectionMeta[section]!.title}
                        description={chatSectionMeta[section]!.description}
                      />
                    )}
                    {visited.includes(section) && detail && library && (
                      <>
                        {section === 'guide' && (
                          <StoryGuidePanel
                            chatId={state.selected}
                            headRevision={detail.chat.headRevision}
                            profileRevision={detail.profile?.revision}
                            refreshKey={detail.reader.cursor}
                            active={active === 'guide' && showingDetail}
                            onOpenHelper={() => requestClose(onOpenHelper)}
                            onChanged={() => {
                              void state.refresh(state.selected);
                            }}
                            onError={state.setError}
                            onDirtyChange={setGuideDirty}
                            onSaveHandlerChange={saveGroup.registrations.guide}
                          />
                        )}
                        {section === 'packages' && packageFeatures && (
                          <ChatVariables
                            key={state.selected}
                            chatId={state.selected}
                            active={active === 'packages' && showingDetail}
                            refreshKey={state.detail?.reader.cursor ?? 0}
                            onChange={() => {
                              void state.refresh(state.selected);
                            }}
                          />
                        )}
                        {section === 'packages' && packageFeatures === null && (
                          <LoadingState presentation="region" loading />
                        )}
                      </>
                    )}
                  </div>
                </section>
              ))}
          </div>
        </section>
        {state.error && (
          <p role="alert" className="error">
            {state.error}
          </p>
        )}
        <TransientNotice content={saveNotice} />
        <Dialog
          open={discard}
          title={'미저장 채팅 설정 확인'}
          variant="confirmation"
          role="alertdialog"
          onClose={() => {
            if (savingClose) return;
            setDiscard(false);
            afterClose.current = null;
          }}
        >
          <p>{'저장하지 않은 편집 내용이나 선택한 파일이 있어요. 닫으면 이 초안이 사라져요.'}</p>
          <DraftDiscardActions
            open={discard}
            onSavingChange={setSavingClose}
            saveLabel={'저장하고 닫기'}
            onSave={async () => {
              if (
                !(await saveGroup.save({
                  profile: profileDirty,
                  story: storyDirty,
                  guide: guideDirty,
                  image: imageDirty,
                  reference: referenceDirty,
                  runtime: runtimeDirty,
                }))
              )
                return false;
              setDiscard(false);
              closeHistory();
              return true;
            }}
            onContinue={() => {
              setDiscard(false);
              afterClose.current = null;
            }}
            onDiscard={() => {
              setDiscard(false);
              closeHistory();
            }}
            discardLabel={'초안 버리고 닫기'}
          />
        </Dialog>
        <Dialog
          open={confirmGenerationDiscard}
          title={'생성 설정 변경 취소'}
          variant="confirmation"
          role="alertdialog"
          onClose={() => setConfirmGenerationDiscard(false)}
        >
          <p>{'저장하지 않은 변경 내용을 버릴까요?'}</p>
          <DraftDiscardActions
            open={confirmGenerationDiscard}
            disabled={savingPage}
            onContinue={() => setConfirmGenerationDiscard(false)}
            onDiscard={async () => {
              await discardGroup.save({ profile: profileDirty, runtime: runtimeDirty });
              setConfirmGenerationDiscard(false);
            }}
            discardLabel={'변경 버리기'}
          />
        </Dialog>
      </Dialog>
      {illustrationPickerOpen && detail && (
        <IllustrationPresetPicker
          open={illustrationPickerOpen}
          mode="scope"
          scopeKey={state.selected}
          scope={{ chatId: state.selected, botId: detail.chat.botId }}
          onClose={() => setIllustrationPickerOpen(false)}
          onManage={() => requestClose(() => onGlobalSettings('illustrations'))}
        />
      )}
    </>
  );
}
