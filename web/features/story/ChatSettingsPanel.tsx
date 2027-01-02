import { SettingLabel, settingFields } from '../settings/setting-fields.js';
import { useQuery } from '@tanstack/react-query';
import { SettingsSearch } from '../settings/SettingsSearch.js';
import { hasSettingsSearch } from '../settings/settings-search.js';
import { useSettingTarget } from '../settings/useSettingTarget.js';
import {
  chatCategories,
  chatSettingsEntries,
  type SettingScope,
  type SettingTarget,
} from '../settings/settings-categories.js';
import { formatNumber } from '../../lib/format.js';

import { TransientNotice } from '../../ui/TransientNotice.js';
import { Badge } from '../../ui/Badge.js';
import { useSettingsSaveGroup } from '../settings/useSettingsSaveHandler.js';
import { readSettingsLocation, rememberSettingsLocation } from '../settings/settings-location.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { ChevronRight } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { SectionNavigation } from '../workspace/SectionNavigation.js';
import { SettingsPageHeader } from '../settings/SettingsPageHeader.js';
import { ProfileEditor, type ProfileSection } from './ProfileEditor.js';
import { AssetEditor } from '../library/AssetEditor.js';
import { IllustrationReferencesEditor } from '../illustration/IllustrationReferencesEditor.js';
import { ChatGenerationSettings } from '../settings/ChatGenerationSettings.js';
import { ChatVariables } from './ChatVariables.js';
import {
  type IllustrationPresetCatalog,
  resolveEffectiveIllustrationPreset,
} from '../../../core/illustration-presets.js';
import { chatSettingsEndpoints, illustrationEndpoints, storyEndpoints } from '#contracts';
import type { UserNotesDetail } from '../../../core/user-notes.js';
import { callEndpoint } from '../../lib/api.js';
import { illustrationPresetTitle } from '../../lib/builtin-labels.js';
import { IllustrationPresetPicker } from '../workspace/deferred-panels.js';
import {
  ILLUSTRATION_GENERATOR_META,
  SCOPE_SOURCE_LABELS,
} from '../illustration/illustration-preset-ui.js';
import { queryKeys } from '../../lib/query-client.js';
import { useCompactLayout } from '../../ui/useCompactLayout.js';
import { useSettingsHistory } from '../settings/useSettingsHistory.js';
import type { ContentListItem } from '../../../core/product.js';
import type { StoryState } from './useStory.js';
import { BackIcon, MemoryIcon, SearchIcon, UndoIcon } from '../../ui/ui-icons.js';
import { SettingsSectionStrip } from '../../ui/SettingsSectionStrip.js';
import './chat-settings.css';
import '../../ui/settings-layout.css';
import { useDirtyGuard } from '../../lib/dirty-registry.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { useAction } from '../../lib/useAction.js';

const saveSections = ['profile', 'image', 'reference', 'runtime', 'variables'] as const;
const generationSections = ['profile', 'runtime'] as const;
const discardAllSections = ['variables'] as const;

export type Section = ProfileSection | 'packages' | 'models';
const categories = chatCategories.map(({ key, label, icon, group }) => ({
  id: key,
  title: label,
  icon,
  group,
}));

const isProfile = (section: Section): section is ProfileSection =>
  section !== 'packages' && section !== 'models';

type ChatVariablesSummary = {
  values: Record<string, string>;
  defaults: Record<string, string>;
  origins?: Record<string, unknown>;
  toggleDeclarations?: Record<string, string>;
  variableDefaultsError?: string;
};

export function ChatSettingsPanel({
  state,
  onClose,
  initialSection,
  initialTarget,
  onOpenUserNotes,
  onOpenAuthorNote,
  onEditContent,
  onGlobalSettings,
}: {
  state: StoryState;
  onClose: () => void;
  initialSection?: Section;
  initialTarget?: SettingTarget;
  onOpenUserNotes: () => void;
  onOpenAuthorNote?: () => void;
  onEditContent?: (content: ContentListItem) => void;
  onGlobalSettings: (section: 'models' | 'prompts' | 'illustrations', scope?: SettingScope) => void;
}) {
  const requestedSection =
    initialSection ??
    (readSettingsLocation(
      storageKeys.chatSettingsSection,
      categories.map((item) => item.id),
      'characters'
    ) as Section);
  const startSection =
    requestedSection === 'models'
      ? 'prompts'
      : (requestedSection === 'packages' || requestedSection === 'story') &&
          !initialSection &&
          state.detail?.reader.isNativeWork
        ? 'characters'
        : requestedSection;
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
  const [imageDirty, setImageDirty] = useState(false);
  const [referenceDirty, setReferenceDirty] = useState(false);
  const [runtimeDirty, setRuntimeDirty] = useState(false);
  const [variablesDirty, setVariablesDirty] = useState(false);
  const [illustrationPickerOpen, setIllustrationPickerOpen] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [savingClose, setSavingClose] = useState(false);
  const savePageAction = useAction();
  const savingPage = savePageAction.busy;
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const saveGroup = useSettingsSaveGroup(saveSections);
  const discardGroup = useSettingsSaveGroup(generationSections);
  const variablesDiscardGroup = useSettingsSaveGroup(discardAllSections);
  const [confirmGenerationDiscard, setConfirmGenerationDiscard] = useState(false);
  const dirty = profileDirty || imageDirty || referenceDirty || runtimeDirty || variablesDirty;
  const compact = useCompactLayout();
  const showingDetail = !compact || detailOpen;
  const root = useRef<HTMLElement>(null);
  const afterClose = useRef<(() => void) | null>(null);
  const wasCompact = useRef(compact);
  const revealSetting = useSettingTarget(root, initialTarget);
  const scroll = useRef(new Map<Section, number>());
  const positions = useRef(
    new Map<Section, { element: HTMLElement; start: number | null; end: number | null }>()
  );
  const lastFocused = useRef<HTMLElement | null>(null);
  const lastRootFocus = useRef<HTMLElement | null>(null);
  const id = useId();
  const panelId = (section: Section) => `${id}-${isProfile(section) ? 'profile' : section}-panel`;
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
      if (compact && !detailOpen) {
        select(active);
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
  function select(section: Section, fromSearch = false, target?: SettingTarget) {
    revealSetting(target);
    const moveFocusToPanel = !detailOpen || fromSearch;
    rememberPosition();
    setActive(section);
    if (isProfile(section)) setProfileTab(section);
    setVisited((old) => (old.includes(section) ? old : [...old, section]));
    setDetailOpen(true);
    if (target) return;
    requestAnimationFrame(() => {
      const pane = document.getElementById(panelId(section));
      if (pane) {
        pane.scrollTop = scroll.current.get(section) ?? 0;
        if ((compact || fromSearch) && moveFocusToPanel) {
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
  useDirtyGuard('chat-settings', dirty);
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
  const detail = state.detail;
  const library = state.library;
  const userNotesScopeKey = JSON.stringify([
    state.selected,
    detail?.chat.headRevision ?? null,
    detail?.chat.settingsRevision ?? 0,
    detail?.profile?.revision,
  ]);
  const userNotesQuery = useQuery<UserNotesDetail>({
    queryKey: queryKeys.storyDetail(state.selected, userNotesScopeKey),
    queryFn: ({ signal }) =>
      callEndpoint(
        storyEndpoints.readUserNotes,
        { chatId: state.selected },
        signal
      ) as Promise<UserNotesDetail>,
    enabled: Boolean(detail && state.selected),
  });
  const userNotesCount = userNotesQuery.data?.notes.length ?? 0;
  const isNativeOnly = Boolean(detail?.reader.isNativeWork);
  const variablesQuery = useQuery<ChatVariablesSummary>({
    queryKey: queryKeys.chatVariables(state.selected),
    queryFn: ({ signal }) =>
      callEndpoint(
        chatSettingsEndpoints.readVariables,
        { chatId: state.selected },
        signal
      ) as Promise<ChatVariablesSummary>,
    enabled: Boolean(detail && state.selected && isNativeOnly),
  });
  const hasChatVariables = Boolean(
    variablesQuery.data &&
      (Object.keys(variablesQuery.data.values).length > 0 ||
        Object.keys(variablesQuery.data.defaults).length > 0 ||
        Object.keys(variablesQuery.data.origins ?? {}).length > 0 ||
        Object.keys(variablesQuery.data.toggleDeclarations ?? {}).length > 0 ||
        Boolean(variablesQuery.data.variableDefaultsError))
  );
  const showChatVariables = !isNativeOnly || hasChatVariables || variablesDirty;
  const showLoreContext =
    !isNativeOnly || Boolean(detail?.reader.hasLoreDocuments) || userNotesCount > 0;
  const searchEntries = chatSettingsEntries.filter(
    (entry) =>
      (userNotesCount > 0 || entry.target !== 'userNotes') &&
      (showChatVariables || entry.key !== 'packages') &&
      (showLoreContext || entry.key !== 'story')
  );
  useEffect(() => {
    if (
      !showChatVariables &&
      !variablesQuery.isPending &&
      !variablesDirty &&
      active === 'packages'
    ) {
      setActive('characters');
      setProfileTab('characters');
    }
  }, [showChatVariables, variablesQuery.isPending, variablesDirty, active]);
  useEffect(() => {
    if (!showLoreContext && !userNotesQuery.isPending && active === 'story') {
      setActive('characters');
      setProfileTab('characters');
    }
  }, [showLoreContext, userNotesQuery.isPending, active]);
  const illustrationPresetsQuery = useQuery<IllustrationPresetCatalog>({
    queryKey: queryKeys.illustrationPresets,
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.listPresets,
        undefined,
        signal
      ) as unknown as Promise<IllustrationPresetCatalog>,
    enabled: visited.includes('images') && Boolean(detail),
  });
  const effectiveIllustrationPreset = illustrationPresetsQuery.data
    ? resolveEffectiveIllustrationPreset(illustrationPresetsQuery.data, {
        chatId: state.selected,
        botId: detail?.chat.botId,
      })
    : null;
  const prevChatIdRef = useRef(state.selected);
  useEffect(() => {
    if (prevChatIdRef.current !== state.selected) {
      prevChatIdRef.current = state.selected;
      setIllustrationPickerOpen(false);
    }
  }, [state.selected]);
  const visibleCategories = categories.filter(
    (item) =>
      (showChatVariables || item.id !== 'packages') && (showLoreContext || item.id !== 'story')
  );
  const profileSectionTitle = categories.find((item) => item.id === profileTab)?.title;
  return (
    <>
      <Dialog
        open
        title={'채팅 설정'}
        onClose={() => requestClose()}
        wide
        page
        className="settings-dialog chat-settings-dialog"
        headerLeading={
          compact && !detailOpen ? (
            <IconButton
              label={'채팅 설정으로 돌아가기'}
              icon={BackIcon}
              onClick={() => select(active)}
            />
          ) : undefined
        }
        headerActions={
          compact && detailOpen ? (
            <IconButton
              className="secondary"
              label={'채팅 설정 검색'}
              icon={SearchIcon}
              onClick={() => {
                backToList();
                requestAnimationFrame(() => searchInput.current?.focus());
              }}
            />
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
          {compact && detailOpen && (
            <SettingsSectionStrip
              label={'설정 영역 선택'}
              value={active}
              idPrefix={id}
              items={visibleCategories.map((item) => ({
                id: item.id,
                label: item.title,
                icon: item.icon,
                group: item.group,
                panelId: panelId(item.id),
              }))}
              onSelect={(section) => select(section as Section)}
            />
          )}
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
              items={searchEntries}
              onSelect={({ key, target }) => select(key, true, target)}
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
              aria-labelledby={
                compact ? `${id}-${profileTab}-strip-tab` : `${id}-${profileTab}-tab`
              }
              hidden={!isProfile(active) || !showingDetail}
              tabIndex={0}
            >
              <div className="settings-page-inner">
                {profileSectionTitle && <SettingsPageHeader title={profileSectionTitle} />}
                {profileTab === 'story' && detail && userNotesCount > 0 && (
                  <button
                    type="button"
                    className="secondary chat-user-notes"
                    data-setting="userNotes"
                    aria-label={`${settingFields.userNotes[0]} 열기`}
                    disabled={savingClose || savingPage}
                    onClick={() => requestClose(onOpenUserNotes)}
                  >
                    <MemoryIcon size={20} aria-hidden="true" />
                    <span className="settings-row-copy">
                      <strong>{settingFields.userNotes[0]}</strong>
                      <small>{`v2.0 제거 예정, 기존 메모 ${formatNumber(userNotesCount)}개를 디렉팅 보드에서 관리해요.`}</small>
                    </span>
                    <ChevronRight size={18} aria-hidden="true" />
                  </button>
                )}
                {detail?.profile && library && (
                  <ProfileEditor
                    profile={detail.profile}
                    library={library}
                    activeTab={profileTab}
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
                    onEditContent={
                      onEditContent
                        ? (content) => requestClose(() => onEditContent(content))
                        : undefined
                    }
                    onOpenAuthorNote={
                      onOpenAuthorNote ? () => requestClose(onOpenAuthorNote) : undefined
                    }
                    generationSettings={
                      visited.includes('prompts') && (
                        <div hidden={profileTab !== 'prompts'}>
                          <ChatGenerationSettings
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
                {visited.includes('images') && detail && (
                  <div hidden={profileTab !== 'images'} className="chat-settings-images">
                    <div className="chat-illustration-preset-bar">
                      <div className="chat-illustration-preset-info">
                        <SettingLabel
                          name="imagePreset"
                          as="span"
                          className="chat-illustration-preset-label"
                        />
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
                    {(() => {
                      const visibleAssets = (detail.assets ?? []).filter((asset) => !asset.hidden);
                      return (
                        visibleAssets.length > 0 && (
                          <details className="settings-disclosure-panel chat-settings-image-management">
                            <summary>
                              <ChevronRight
                                size={16}
                                className="settings-disclosure-chevron"
                                aria-hidden="true"
                              />
                              <span className="ui-meta-row">
                                <span>{'이미지 관리'}</span>
                                <Badge tone="warning">{'v2.0 제거 예정'}</Badge>
                              </span>
                              <span className="settings-disclosure-summary-meta">
                                <span>
                                  {`채팅 등록 ${formatNumber(Number(visibleAssets.length))}개`}
                                </span>
                              </span>
                            </summary>
                            <div className="settings-disclosure-body">
                              <AssetEditor
                                chatId={state.selected}
                                assets={visibleAssets}
                                expanded
                                refresh={() => state.refresh(state.selected)}
                                onError={state.setError}
                                onDirtyChange={setImageDirty}
                                onSaveHandlerChange={saveGroup.registrations.image}
                              />
                            </div>
                          </details>
                        )
                      );
                    })()}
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
            {visibleCategories
              .filter((item) => !isProfile(item.id))
              .map(({ id: section, title }) => (
                <section
                  key={section}
                  className="settings-page"
                  role="tabpanel"
                  id={panelId(section)}
                  aria-labelledby={compact ? `${id}-${section}-strip-tab` : `${id}-${section}-tab`}
                  hidden={active !== section || !showingDetail}
                  tabIndex={0}
                >
                  <div className="settings-page-inner">
                    <SettingsPageHeader title={title} />
                    {visited.includes(section) && detail && library && (
                      <>
                        {section === 'packages' && (
                          <ChatVariables
                            key={state.selected}
                            chatId={state.selected}
                            active={active === 'packages' && showingDetail}
                            refreshKey={`${state.detail?.chat.headRevision ?? ''}:${state.detail?.profile?.revision ?? 0}`}
                            onDirtyChange={setVariablesDirty}
                            onSaveHandlerChange={saveGroup.registrations.variables}
                            onDiscardHandlerChange={variablesDiscardGroup.registrations.variables}
                            onChange={() => {
                              void state.refresh(state.selected);
                            }}
                          />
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
                  image: imageDirty,
                  reference: referenceDirty,
                  runtime: runtimeDirty,
                  variables: variablesDirty,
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
              if (variablesDirty) void variablesDiscardGroup.save({ variables: true });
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
          onManage={(scope) => requestClose(() => onGlobalSettings('illustrations', scope))}
        />
      )}
    </>
  );
}
