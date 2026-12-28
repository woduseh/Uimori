import type { ChatsByBot } from '../story/chat-activity-summaries.js';
import { deletionEndpoints } from '#contracts';
import { narrativeGraphQuery } from './narrative-graph-query.js';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { RESOURCE_TITLE_MAX_CHARS } from '../../../core/content-limits.js';
import { createEmptyNativeModule, NATIVE_MODULE_FORMAT } from '../../../core/native-module.js';
import { createEmptyNativePersona, NATIVE_PERSONA_FORMAT } from '../../../core/native-persona.js';
import {
  canUseContentAs,
  contentImages,
  isAnyNativeContent,
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  type Content,
  type ContentKind,
  type Library,
} from '../../../core/product.js';
import { type ContentEditModel, editableResource } from '../../../core/resource-editing.js';
import { validateRisuContent } from '../../../core/risu-content.js';
import { toUiMessage } from '../../lib/api-errors.js';
import type { EditorReveal } from '../../ui/code-field-reveal.js';
import { Dialog } from '../../ui/Dialog.js';
import { copiedTitle } from '../story/copy-title.js';
import { EditorChanges, PreviousVersionAction, RestoredVersionNotice } from './EditorChanges.js';
import { EditorStudio, StudioPanel, useStudioSection } from './EditorStudio.js';
import { EntityGraphEditor, type EntityGraphEditorHandle } from './EntityGraphEditor.js';
import { NativeModuleFields, NativePersonaFields } from './NativeContentFields.js';
import { NativeWorkFields } from './NativeWorkFields.js';
import { normalizeNativeWorkControlsForSave } from './native-work-controls-helpers.js';
import { ResourceExportButton } from './ResourceExportButton.js';
import { changedValuePaths } from './editor-values.js';
import { formatNumber } from '../../lib/format.js';
import { nativeContentDraft, withNativeContentTitle } from './native-content-draft.js';
import { useResourceAnchor } from './resource-anchor.js';
import {
  ResourceEditorActions,
  ResourceEditorProvider,
  ResourceEditorStatus,
  requestResourceConflictReview,
  useEditorSaveCommand,
  useResourceEditor,
  useResourceEditorCommands,
} from './resource-editor.js';
import { ResourceEditorSession } from './resource-editor-session.js';
import { RisuExportButton } from './RisuExportButton.js';
import { RisuNativeFields } from './RisuNativeFields.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { useShortcut } from '../../lib/shortcuts.js';
import {
  type AnyContentSection,
  type ChangedSection,
  authoredContentModel,
  availableSections,
  contentChangeSection,
  contentChanges,
  contentSectionRegistry,
  contentSections,
  defaultContentSection,
  nativeModuleChangeSection,
  nativeModuleChanges,
  nativeModuleSectionRegistry,
  nativeModuleSections,
  nativePersonaChangeSection,
  nativePersonaChanges,
  nativePersonaSectionRegistry,
  nativePersonaSections,
  nativeWorkChangeSection,
  nativeWorkChanges,
  nativeWorkSectionRegistry,
  nativeWorkSections,
  type ContentSection,
  type NativeModuleSection,
  type NativePersonaSection,
  type NativeWorkSection,
  type StudioSection,
} from './studio-sections.js';
import { UifumiOpenButton } from './UifumiOpenButton.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { DismissibleError } from '../../ui/DismissibleError.js';
import { IconButton } from '../../ui/IconButton.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
  BackIcon,
  ChatIcon,
  CopyIcon,
  HistoryIcon,
  InfoIcon,
  ModuleIcon,
  MoveIcon,
  NewChatIcon,
  PersonaIcon,
  ThemeIcon,
} from '../../ui/ui-icons.js';
import { LibraryItemMenu } from './LibraryFolders.js';
import {
  PRIMARY_LIBRARY_TABS,
  type PrimaryLibraryTab,
  contentLabelKeys,
} from './library-list-preferences.js';

const freshContent = (kind: ContentKind): ContentEditModel => {
  if (kind === 'persona') {
    return {
      format: NATIVE_PERSONA_FORMAT,
      kind: 'persona',
      title: '',
      description: '',
      persona: createEmptyNativePersona(),
    };
  }
  if (kind === 'module') {
    return {
      format: NATIVE_MODULE_FORMAT,
      kind: 'module',
      title: '',
      description: '',
      module: createEmptyNativeModule(),
    };
  }
  return {
    kind,
    title: '',
    description: '',
    text: '',
    loading: 'pinned',
    relatedIds: [],
    package: nativeContentDraft(kind),
  };
};

function roleActionLabel(role: PrimaryLibraryTab) {
  return role === 'bot'
    ? '봇으로 새 채팅'
    : role === 'persona'
      ? '페르소나로 사용'
      : `${contentLabelKeys[role]}로 추가`;
}

function RoleActionIcon({ role }: { role: PrimaryLibraryTab }) {
  const Icon = role === 'bot' ? NewChatIcon : role === 'persona' ? PersonaIcon : ModuleIcon;
  return <Icon size={18} aria-hidden="true" />;
}

function ContentOverviewMeta({
  category,
  folder,
  counts,
}: {
  category: PrimaryLibraryTab | null;
  folder?: string;
  counts: readonly { id: string; title: string; count?: number }[];
}) {
  return (
    <>
      {category && (
        <p className="native-identity-meta ui-meta-row">
          <span>{contentLabelKeys[category]}</span>
          {folder && <span>{folder}</span>}
        </p>
      )}
      {counts.length > 0 && (
        <p className="native-identity-meta ui-meta-row">
          {counts.map((item) => (
            <span key={item.id}>{`${item.title} ${formatNumber(Number(item.count!))}`}</span>
          ))}
        </p>
      )}
    </>
  );
}

export function ContentEditor({
  reload,
  onError,
  initial,
  fresh,
  kind,
  onClose,
  onDeleted,
  onDirtyChange,
  placement,
  canUse,
  onUse,
  onConfigureChat,
  onBotTheme,
  chatsByBot,
  returnChat,
  onContinueChat,
  onDuplicate,
  onMove,
  moving,
  onCreated,
  headerLeading,
  headerTrailing,
}: {
  library: Library;
  reload: () => Promise<void>;
  onError: (error: string | null) => void;
  initial: Content | null;
  fresh?: boolean;
  kind: ContentKind;
  onClose: () => void;
  onDeleted: () => void;
  onDirtyChange: (dirty: boolean) => void;
  placement: (content: Content | null) => { category: PrimaryLibraryTab; folder?: string };
  canUse: (role: PrimaryLibraryTab) => boolean;
  onUse: (content: Content, role: PrimaryLibraryTab) => void;
  onConfigureChat?: (bot: Content) => void;
  onBotTheme?: (bot: Content) => void;
  chatsByBot?: ChatsByBot;
  returnChat?: { id: string; title: string } | null;
  onContinueChat?: (chatId: string) => void;
  onDuplicate: (content: Content) => void;
  onMove: (content: Content) => void;
  moving: boolean;
  onCreated?: (content: Content, creationOrganizationRevision: number | null) => Promise<void>;
  headerLeading?: ReactNode;
  headerTrailing?: ReactNode;
}) {
  const formId = useId();
  const [session] = useState(
    () =>
      new ResourceEditorSession({
        editorKey: initial ? `content:${initial.id}` : `new:content:${kind}`,
        kind: 'content',
        targetId: initial?.id ?? null,
        initialRevision: fresh ? initial?.revision : undefined,
        initialModel: initial ? editableResource('content', initial) : freshContent(kind),
      })
  );
  const shared = useResourceEditor<ContentEditModel>(session);
  const { model: value, setModel: setValue, state } = shared;
  const { document, dirty } = state;
  const sectionId = useId();
  const isNative = isNativeWorkContent(value);
  const isNativePersona = isNativePersonaContent(value);
  const isNativeModule = isNativeModuleContent(value);
  const isAnyNative = isAnyNativeContent(value);
  const risuValue = isLegacyRisuContent(value) ? value : null;
  const risuPackage = useMemo(
    () => risuValue?.package ?? nativeContentDraft(value.kind),
    [risuValue, value.kind]
  );
  const graphQuery = useQuery({
    ...narrativeGraphQuery(document.targetId ?? ''),
    enabled: Boolean(document.targetId && value.kind === 'bot'),
  });
  const refetchGraph = graphQuery.refetch;
  const graphRevision = graphQuery.data?.contentRevision;
  useEffect(() => {
    if (
      value.kind === 'bot' &&
      graphRevision !== undefined &&
      document.baseRevision !== null &&
      graphRevision < document.baseRevision
    )
      void refetchGraph({ cancelRefetch: false });
  }, [graphRevision, document.baseRevision, value.kind, refetchGraph]);
  const narrativeEntities = graphQuery.data?.entities ?? [];
  const narrativeEpistemics = graphQuery.data?.epistemics ?? [];
  const narrativeCount =
    (graphQuery.data?.entities.length ?? 0) + (graphQuery.data?.epistemics.length ?? 0);
  const sectionCtx = useMemo(
    () => ({
      kind: value.kind,
      savedId: document.targetId,
      narrativeCount,
    }),
    [value.kind, document.targetId, narrativeCount]
  );
  const availableSectionIds: AnyContentSection[] = isNative
    ? availableSections(nativeWorkSectionRegistry, value.work, sectionCtx)
    : isNativePersona
      ? availableSections(nativePersonaSectionRegistry, value.persona, sectionCtx)
      : isNativeModule
        ? availableSections(nativeModuleSectionRegistry, value.module, sectionCtx)
        : availableSections(contentSectionRegistry, risuPackage, sectionCtx);
  const [section, selectSection] = useStudioSection<AnyContentSection>(
    isNative
      ? 'native-work:bot'
      : isNativePersona
        ? 'native-persona'
        : isNativeModule
          ? 'native-module'
          : `content:${value.kind}`,
    availableSectionIds,
    isNative || isNativePersona
      ? 'basic'
      : isNativeModule
        ? value.module.documents.length > 0
          ? 'documents'
          : 'basic'
        : defaultContentSection(risuPackage, value.kind),
    !!initial
  );
  const sections: StudioSection<AnyContentSection>[] = isNative
    ? nativeWorkSections(value.work, section as NativeWorkSection, sectionCtx)
    : isNativePersona
      ? nativePersonaSections(value.persona, section as NativePersonaSection, sectionCtx)
      : isNativeModule
        ? nativeModuleSections(value.module, section as NativeModuleSection, sectionCtx)
        : contentSections(
            risuPackage,
            value.kind,
            section as ContentSection,
            state.local.unappliedFields,
            sectionCtx
          );
  const changedPaths = useMemo(
    () => (dirty ? changedValuePaths(document.baseModel, value) : []),
    [dirty, document.baseModel, value]
  );
  const changes: ChangedSection<AnyContentSection>[] = dirty
    ? isNative
      ? nativeWorkChanges(sections as StudioSection<NativeWorkSection>[], changedPaths)
      : isNativePersona
        ? nativePersonaChanges(sections as StudioSection<NativePersonaSection>[], changedPaths)
        : isNativeModule
          ? nativeModuleChanges(sections as StudioSection<NativeModuleSection>[], changedPaths)
          : contentChanges(sections as StudioSection<ContentSection>[], changedPaths, [
              ...Object.keys(state.local.rawFields),
              ...state.local.unappliedFields,
            ])
    : [];
  const graphSection = sections.find((item) => item.id === 'narrative');
  const [{ summary: graphDraftSummary, busy: panelBusy }, setGraphStatus] = useState({
    summary: '',
    busy: false,
  });
  const graphDirty = Boolean(graphDraftSummary);
  if (graphSection && graphDirty) {
    changes.push({
      ...graphSection,
      pending: false,
      summary: `${graphDraftSummary}에 저장하지 않은 변경이 있어요. 이미 따로 저장한 항목은 편집 취소로 되돌리지 않아요.`,
    });
  }
  const sectionOf = isNative
    ? nativeWorkChangeSection(sections as StudioSection<NativeWorkSection>[])
    : isNativePersona
      ? nativePersonaChangeSection(sections as StudioSection<NativePersonaSection>[])
      : isNativeModule
        ? nativeModuleChangeSection(sections as StudioSection<NativeModuleSection>[])
        : contentChangeSection(sections as StudioSection<ContentSection>[]);
  const [risuExportNoticeOpen, setRisuExportNoticeOpen] = useState(false);
  const [reveal, setReveal] = useState<EditorReveal | null>(null);
  const revealEpoch = useRef(0);
  const anchor = useResourceAnchor('content', document.targetId);
  const selected = document.targetId
    ? {
        ...(document.baseModel as ContentEditModel),
        id: document.targetId,
        revision: document.baseRevision!,
      }
    : null;
  const { category, folder } = placement(selected);
  const primaryRole = selected && !canUseContentAs(selected, category) ? selected.kind : category;
  const recentChat = selected ? chatsByBot?.get(selected.id)?.latest : undefined;
  const [placing, setPlacing] = useState(false);
  const [graphSaving, setGraphSaving] = useState(false);
  const busy = state.saving || placing || graphSaving;
  const [saved, setSaved] = useState<string | null>(null);
  const [saveWarnings, setSaveWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const nativeDraftDirty = state.local.unappliedFields.length > 0;
  const [portraitBusy, setPortraitBusy] = useState(false);
  const [graphDraftKey, setGraphDraftKey] = useState(0);
  const commands = useResourceEditorCommands(shared, {
    busy: busy || panelBusy || portraitBusy || state.creationPending,
    discardExtraDraft: graphDirty ? () => setGraphDraftKey((key) => key + 1) : undefined,
  });
  const graphEditorRef = useRef<EntityGraphEditorHandle>(null);
  const saveVersion = useRef(0);
  useEffect(
    () => () => {
      saveVersion.current++;
    },
    []
  );
  const editorUnavailable = busy || !state.ready;
  const savedVersionBusy =
    editorUnavailable || dirty || nativeDraftDirty || portraitBusy || graphDirty || panelBusy;
  useEffect(() => {
    onDirtyChange(
      dirty || busy || portraitBusy || state.creationPending || graphDirty || panelBusy
    );
  }, [dirty, busy, portraitBusy, state.creationPending, graphDirty, panelBusy, onDirtyChange]);
  const packageSnapshot = () =>
    validateRisuContent({
      ...risuPackage,
      title: value.title,
      description: value.description,
      body: risuValue ? risuValue.text : '',
    });
  async function saveContent(copyKind?: 'bot' | 'persona' | 'module') {
    if (
      editorUnavailable ||
      panelBusy ||
      portraitBusy ||
      (!state.creationPending && !value.title.trim())
    )
      return false;
    const version = ++saveVersion.current;
    onError(null);
    setSaved(null);
    setSaveWarnings([]);
    setError(null);
    const copying = !!copyKind;
    const hasMainChanges =
      copying || state.creationPending || !selected || dirty || nativeDraftDirty;
    const hasGraphChanges = !copying && graphDirty;
    if (!hasMainChanges && !hasGraphChanges) return !session.snapshot().dirty;
    let savedTitle = value.title.trim() || selected?.title || '';
    let shouldReload = false;
    try {
      if (hasMainChanges) {
        const copyName = copiedTitle(value.title, RESOURCE_TITLE_MAX_CHARS);
        const nextModel: ContentEditModel = isNativeWorkContent(value)
          ? {
              ...value,
              title: copying ? copyName : value.title,
              work: normalizeNativeWorkControlsForSave(value.work),
            }
          : isNativePersonaContent(value) || isNativeModuleContent(value)
            ? {
                ...value,
                title: copying ? copyName : value.title,
              }
            : {
                kind: copyKind ?? value.kind,
                title: copying ? copyName : value.title,
                description: value.description,
                text: value.text,
                loading: value.loading,
                relatedIds: [],
                package: copying
                  ? withNativeContentTitle(packageSnapshot(), copyName)
                  : packageSnapshot(),
              };
        const result = state.creationPending
          ? await session.save()
          : await session.save(nextModel, { copy: copying });
        const item = result.saved as Content;
        savedTitle = item.title;
        shouldReload = true;
        if (result.creationIntent) {
          setPlacing(true);
          try {
            await onCreated?.(item, result.creationOrganizationRevision ?? null);
          } catch {
            setSaveWarnings((warnings) => [
              ...warnings,
              `${item.title} 저장됨, 서재의 분류 반영을 확인해 주세요.`,
            ]);
          }
        }
      }
      if (hasGraphChanges) {
        setGraphSaving(true);
        const graphSaved = await graphEditorRef.current?.saveAll();
        if (!graphSaved) {
          selectSection('narrative' as AnyContentSection);
          setError(
            shouldReload
              ? '문서는 저장했어요. 인물과 세계에서 저장하지 못한 항목을 확인해 주세요.'
              : '인물과 세계에서 저장하지 못한 항목을 확인해 주세요.'
          );
          if (shouldReload) {
            void Promise.resolve()
              .then(reload)
              .catch(() => {
                if (saveVersion.current === version)
                  setSaveWarnings((warnings) => [
                    ...warnings,
                    `${savedTitle} 저장됨, 서재 목록을 갱신하지 못했어요.`,
                  ]);
              });
          }
          return false;
        }
        shouldReload = true;
      }
      setSaved(`${savedTitle} 자료를 저장했어요.`);
      if (shouldReload) {
        void Promise.resolve()
          .then(reload)
          .catch(() => {
            if (saveVersion.current === version)
              setSaveWarnings((warnings) => [
                ...warnings,
                `${savedTitle} 저장됨, 서재 목록을 갱신하지 못했어요.`,
              ]);
          });
      }
      return !session.snapshot().dirty;
    } catch (caught) {
      requestResourceConflictReview(session);
      const message = toUiMessage(caught);
      setError(message);
      onError(message);
      return false;
    } finally {
      setPlacing(false);
      setGraphSaving(false);
    }
  }
  const saveButton = useRef<HTMLButtonElement>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const titleErrorId = useId();
  const [titleTouched, setTitleTouched] = useState(false);
  const titleMissing = !state.creationPending && !value.title.trim();
  const titleError = titleMissing && titleTouched;
  const editorRoot = useRef<HTMLElement>(null);
  const requestTitle = () => {
    setTitleTouched(true);
    titleField.current?.focus();
  };
  useShortcut('editor.save', requestTitle, { scope: editorRoot, active: titleMissing });
  useEditorSaveCommand(shared.session, () => {
    if (!titleMissing) return saveContent();
    requestTitle();
    return Promise.resolve(false);
  });
  const ready = state.ready;
  useEffect(() => {
    if (ready && !initial) titleField.current?.focus();
  }, [ready, initial]);
  if (!state.ready) return <ResourceEditorStatus value={shared} />;
  return (
    <ResourceEditorProvider value={shared} saveButton={saveButton}>
      <section
        ref={editorRoot}
        className="library-detail library-content-editor"
        aria-label={'자료 상세'}
        aria-busy={editorUnavailable}
      >
        <EditorStudio
          label={'자료 편집 영역'}
          sections={sections}
          changed={changes}
          value={section}
          onSelect={selectSection}
          idPrefix={sectionId}
          header={
            <div className="library-detail-heading">
              {headerLeading}
              <IconButton
                className="secondary"
                label={'서재 목록'}
                icon={BackIcon}
                disabled={editorUnavailable}
                onClick={onClose}
              />
              <div className="editor-title">
                <h2 className="editor-title-field">
                  <input
                    ref={titleField}
                    aria-label={isNative ? '작품 제목' : `${contentLabelKeys[value.kind]} 이름`}
                    aria-invalid={titleError || undefined}
                    aria-describedby={titleError ? titleErrorId : undefined}
                    placeholder={isNative ? '새 작품' : `새 ${contentLabelKeys[kind]}`}
                    maxLength={200}
                    disabled={editorUnavailable}
                    value={value.title}
                    onChange={(event) => {
                      const title = event.target.value;
                      setTitleTouched(true);
                      setValue((current) =>
                        isAnyNativeContent(current)
                          ? { ...current, title }
                          : {
                              ...current,
                              title,
                              package: withNativeContentTitle(current.package, title),
                            }
                      );
                    }}
                  />
                </h2>
                {titleError && (
                  <small id={titleErrorId} className="editor-title-error" role="alert">
                    {'이름을 입력해 주세요.'}
                  </small>
                )}
              </div>
              <div className="library-detail-actions">
                <ResourceEditorActions
                  value={shared}
                  commands={commands}
                  hideSyncError
                  changes={
                    <EditorChanges
                      commands={commands}
                      changes={changes}
                      current={value}
                      subject={value.title}
                      sectionOf={sectionOf}
                      save={{
                        run: () => {
                          if (!titleMissing) return saveContent();
                          setTitleTouched(true);
                          return Promise.resolve(false);
                        },
                        label: selected ? '변경사항 저장' : '자료 등록',
                        disabled: editorUnavailable || portraitBusy || state.creationPending,
                        error: titleMissing ? '이름을 입력해 주세요.' : error,
                      }}
                      onReveal={(target) => {
                        selectSection(target.section);
                        setReveal({
                          section: target.section,
                          item: target.item,
                          field: target.field,
                          range: { from: target.offset ?? 0, to: target.offset ?? 0 },
                          epoch: ++revealEpoch.current,
                        });
                      }}
                    />
                  }
                />
                {returnChat && onContinueChat && (
                  <button
                    type="button"
                    className="secondary editor-return-chat"
                    disabled={editorUnavailable}
                    title={`채팅으로 돌아가기: ${returnChat.title}`}
                    aria-label={`채팅으로 돌아가기: ${returnChat.title}`}
                    onClick={() => onContinueChat(returnChat.id)}
                  >
                    <ChatIcon size={18} aria-hidden="true" />
                    <span>{'채팅으로 돌아가기'}</span>
                  </button>
                )}
                {selected && canUse(primaryRole) && (
                  <button
                    type="button"
                    className="secondary editor-start-chat"
                    disabled={savedVersionBusy}
                    onClick={() => onUse(selected, primaryRole)}
                  >
                    <RoleActionIcon role={primaryRole} />
                    <span>
                      {primaryRole === 'bot' ? '채팅 시작' : roleActionLabel(primaryRole)}
                    </span>
                  </button>
                )}
                <SaveButton
                  ref={saveButton}
                  type={state.creationPending ? 'button' : 'submit'}
                  form={formId}
                  className="primary native-editor-save"
                  disabled={
                    editorUnavailable ||
                    panelBusy ||
                    portraitBusy ||
                    (!state.creationPending &&
                      (!value.title.trim() ||
                        (isNative &&
                          (value.work.documents ?? []).some((doc) => !doc.title.trim())) ||
                        (isNativePersona &&
                          (value.persona.documents ?? []).some((doc) => !doc.title.trim())) ||
                        (isNativeModule &&
                          value.module.documents.some((doc) => !doc.title.trim())) ||
                        (!!selected && !dirty && !nativeDraftDirty && !graphDirty)))
                  }
                  aria-busy={busy}
                  label={
                    state.creationPending
                      ? '이전 요청 확인'
                      : selected
                        ? '변경사항 저장'
                        : '자료 등록'
                  }
                  text={state.creationPending ? '이전 요청 확인' : selected ? '저장' : '등록'}
                  onClick={state.creationPending ? () => void saveContent() : undefined}
                />
                <LibraryItemMenu title={'자료 메뉴'}>
                  <PreviousVersionAction
                    commands={commands}
                    subject={value.title}
                    sections={(paths) =>
                      isNative
                        ? nativeWorkChanges(sections as StudioSection<NativeWorkSection>[], paths)
                        : isNativePersona
                          ? nativePersonaChanges(
                              sections as StudioSection<NativePersonaSection>[],
                              paths
                            )
                          : isNativeModule
                            ? nativeModuleChanges(
                                sections as StudioSection<NativeModuleSection>[],
                                paths
                              )
                            : contentChanges(sections as StudioSection<ContentSection>[], paths)
                    }
                    sectionOf={sectionOf}
                    authored={authoredContentModel}
                    graphSection={graphSection}
                    onGraphRestored={async () => {
                      await refetchGraph();
                    }}
                  />
                  {selected && (
                    <div className="action-menu-group">
                      {primaryRole === 'bot' && onConfigureChat && (
                        <button
                          type="button"
                          disabled={savedVersionBusy}
                          onClick={() => onConfigureChat(selected)}
                        >
                          <NewChatIcon size={18} aria-hidden="true" />
                          {'설정 후 새 채팅'}
                        </button>
                      )}
                      {selected.kind === 'bot' && onBotTheme && (
                        <button
                          type="button"
                          disabled={savedVersionBusy}
                          onClick={() => onBotTheme(selected)}
                        >
                          <ThemeIcon size={18} aria-hidden="true" />
                          {'봇 테마'}
                        </button>
                      )}
                      {PRIMARY_LIBRARY_TABS.filter(
                        (id) => id !== primaryRole && canUse(id) && canUseContentAs(selected, id)
                      ).map((id) => (
                        <button
                          type="button"
                          key={id}
                          disabled={savedVersionBusy}
                          onClick={() => onUse(selected, id)}
                        >
                          <RoleActionIcon role={id} />
                          {roleActionLabel(id)}
                        </button>
                      ))}
                      {recentChat && onContinueChat && recentChat.id !== returnChat?.id && (
                        <button
                          type="button"
                          disabled={savedVersionBusy}
                          title={recentChat.title}
                          onClick={() => onContinueChat(recentChat.id)}
                        >
                          <HistoryIcon size={18} aria-hidden="true" />
                          {'최근 채팅 이어가기'}
                        </button>
                      )}
                    </div>
                  )}
                  <div className="action-menu-group">
                    {selected && (
                      <button
                        type="button"
                        disabled={savedVersionBusy || moving}
                        onClick={() => onDuplicate(selected)}
                      >
                        <CopyIcon size={18} aria-hidden="true" />
                        {'복제'}
                      </button>
                    )}
                    {!isAnyNative &&
                      (['bot', 'persona', 'module'] as const)
                        .filter((role) => role !== value.kind)
                        .map((role) => (
                          <button
                            type="button"
                            key={role}
                            disabled={
                              savedVersionBusy || state.creationPending || !value.title.trim()
                            }
                            onClick={() => void saveContent(role)}
                          >
                            <CopyIcon size={18} aria-hidden="true" />
                            {`${String(role) === 'bot' ? '봇으로' : `${contentLabelKeys[role]}로`} 사본 만들기`}
                          </button>
                        ))}
                    {selected && selected.kind !== 'persona' && !isAnyNative && (
                      <UifumiOpenButton
                        kind="content"
                        id={selected.id}
                        title={selected.title}
                        disabled={savedVersionBusy}
                      />
                    )}
                    {selected && (
                      <ResourceExportButton
                        kind="content"
                        id={selected.id}
                        disabled={savedVersionBusy}
                        onError={setExportError}
                      />
                    )}
                    {selected && isNative && (
                      <button type="button" onClick={() => setRisuExportNoticeOpen(true)}>
                        <InfoIcon size={18} aria-hidden="true" />
                        {'Risu 호환 내보내기 안내'}
                      </button>
                    )}
                    {selected && isLegacyRisuContent(selected) && (
                      <RisuExportButton
                        kind="content"
                        linkedModules={!!selected.package?.modules?.length}
                        format={
                          selected.kind === 'module' &&
                          !Object.keys(selected.package?.nativeRisu.card ?? {}).length
                            ? 'RISUM'
                            : 'CHARX'
                        }
                        id={selected.id}
                        revision={selected.revision}
                        title={selected.title}
                        disabled={savedVersionBusy}
                        onError={setExportError}
                      />
                    )}
                    {selected && (
                      <button
                        type="button"
                        disabled={editorUnavailable || moving}
                        onClick={() => onMove(selected)}
                      >
                        <MoveIcon size={18} aria-hidden="true" />
                        {'분류와 폴더 이동'}
                      </button>
                    )}
                  </div>
                  {selected && (
                    <div className="action-menu-group">
                      <DeleteButton
                        endpoint={deletionEndpoints.deleteContent}
                        params={{ id: selected.id }}
                        revision={selected.revision}
                        title={selected.title}
                        label={'자료 삭제'}
                        disabled={editorUnavailable}
                        description={
                          '이 자료를 목록에서 삭제하고 현재 편집 초안을 닫아요. 과거 채팅과 실행이 사용하는 내용은 유지돼요.'
                        }
                        onError={onError}
                        onDeleted={async () => {
                          onDeleted();
                          await reload();
                        }}
                      />
                    </div>
                  )}
                </LibraryItemMenu>
              </div>
              {headerTrailing}
            </div>
          }
          notice={
            <>
              <RestoredVersionNotice commands={commands} />
              <DismissibleError error={exportError} onDismiss={() => setExportError(null)} />
            </>
          }
        >
          <form
            id={formId}
            className="editor-grid"
            onSubmit={async (event) => {
              event.preventDefault();
              await saveContent();
            }}
          >
            <fieldset className="editor-fields full" disabled={editorUnavailable}>
              {isNativeWorkContent(value) && (
                <NativeWorkFields
                  saved={selected && { id: selected.id, revision: selected.revision }}
                  value={value}
                  entities={narrativeEntities}
                  epistemics={narrativeEpistemics}
                  narrativeCount={narrativeCount}
                  folder={folder}
                  disabled={editorUnavailable}
                  onChange={(updater) =>
                    setValue((current) =>
                      isNativeWorkContent(current) ? updater(current) : current
                    )
                  }
                  onPortraitBusy={setPortraitBusy}
                />
              )}
              {isNativePersonaContent(value) && (
                <NativePersonaFields
                  saved={selected && { id: selected.id, revision: selected.revision }}
                  value={value}
                  disabled={editorUnavailable}
                  overview={
                    <ContentOverviewMeta
                      category={selected ? category : null}
                      folder={folder}
                      counts={sections.filter((item) => !!item.count)}
                    />
                  }
                  onChange={(updater) =>
                    setValue((current) =>
                      isNativePersonaContent(current) ? updater(current) : current
                    )
                  }
                  onPortraitBusy={setPortraitBusy}
                />
              )}
              {isNativeModuleContent(value) && (
                <NativeModuleFields
                  saved={selected && { id: selected.id, revision: selected.revision }}
                  value={value}
                  disabled={editorUnavailable}
                  overview={
                    <ContentOverviewMeta
                      category={selected ? category : null}
                      folder={folder}
                      counts={sections.filter((item) => !!item.count)}
                    />
                  }
                  onChange={(updater) =>
                    setValue((current) =>
                      isNativeModuleContent(current) ? updater(current) : current
                    )
                  }
                  onPortraitBusy={setPortraitBusy}
                />
              )}
              {isLegacyRisuContent(value) && (
                <RisuNativeFields
                  kind={value.kind}
                  anchor={anchor}
                  section={section as ContentSection}
                  onSelect={(next) => selectSection(next)}
                  idPrefix={sectionId}
                  saved={selected && { id: selected.id, revision: selected.revision }}
                  reveal={reveal}
                  value={value.package}
                  onChange={(pkg) =>
                    setValue((current) =>
                      isLegacyRisuContent(current)
                        ? { ...current, title: pkg.title, package: pkg }
                        : current
                    )
                  }
                  onPortraitBusy={setPortraitBusy}
                  overview={
                    <ContentOverviewMeta
                      category={selected ? category : null}
                      folder={folder}
                      counts={sections.filter((item) => !!item.count)}
                    />
                  }
                />
              )}
              {selected && value.kind === 'bot' && (
                <StudioPanel section="narrative">
                  <EntityGraphEditor
                    key={graphDraftKey}
                    ref={graphEditorRef}
                    contentId={selected.id}
                    isNativeWork={isNative}
                    images={[...contentImages(value)]}
                    onGraphMutated={(nextRevision, opts) =>
                      session.syncExternalRevision(nextRevision, opts)
                    }
                    onStatusChange={setGraphStatus}
                  />
                </StudioPanel>
              )}
            </fieldset>
            {error && (
              <p className="error full" role="alert">
                {error}
              </p>
            )}
            <TransientNotice content={saved} />
            {!!saveWarnings.length && (
              <NoticeBanner className="full" label={'저장 후 확인할 사항'}>
                {saveWarnings.map((warning, index) => (
                  <p key={index}>{warning}</p>
                ))}
              </NoticeBanner>
            )}
          </form>
        </EditorStudio>
        <Dialog
          open={risuExportNoticeOpen}
          title="Risu 호환 내보내기 안내"
          headerTitle="Risu 호환 내보내기 안내"
          onClose={() => setRisuExportNoticeOpen(false)}
        >
          <p>{'인물, 관계, 비밀 인식과 말투 예문은 자료 백업(.uimori)에 함께 저장돼요.'}</p>
          <p className="muted">
            {
              'Risu 카드(.charx)는 관계의 방향과 인물별 비밀 인식, 분기별 서사 상태를 담을 수 없어 내보내지 못해요.'
            }
          </p>
        </Dialog>
      </section>
    </ResourceEditorProvider>
  );
}
