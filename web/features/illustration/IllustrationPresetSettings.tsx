import { illustrationEndpoints, resourceEditorEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IllustrationError } from '../../../core/illustration-errors.js';
import {
  ILLUSTRATION_PRESET_TITLE_MAX_CHARS,
  type IllustrationPreset,
  type IllustrationPresetCatalog,
  type IllustrationPresetDefinition,
  type IllustrationPresetFolder,
  type IllustrationPresetGenerator,
  type IllustrationPresetScope,
  emptyIllustrationPreset,
  illustrationPresetDefinition,
  resolveEffectiveIllustrationPreset,
  validateIllustrationPreset,
} from '../../../core/illustration-presets.js';
import type { IllustrationSettingsView } from '../../../core/illustration.js';
import type { Library } from '../../../core/product.js';
import { ValidationError } from '../../../core/validation-error.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { illustrationPresetText } from '../library/builtin-labels.js';
import { copiedTitle } from '../story/copy-title.js';
import { readRecovery, writeRecovery } from '../library/editor-recovery.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { UiError } from '../../lib/ui-error.js';
import { useAction } from '../../lib/useAction.js';
import {
  type SettingsSaveRegistration,
  useSettingsSaveHandler,
} from '../settings/useSettingsSaveHandler.js';
import { IllustrationPresetCatalogSection } from './IllustrationPresetCatalogSection.js';
import {
  type FolderDialogState,
  IllustrationPresetDialogs,
  type MovingPresetState,
  type PendingPresetSwitch,
} from './IllustrationPresetDialogs.js';
import {
  type IllustrationPresetDraft,
  IllustrationPresetEditorSection,
} from './IllustrationPresetEditorSection.js';
import { IllustrationPresetHeader } from './IllustrationPresetHeader.js';
import { illustrationErrorUiMessage } from './illustration-labels.js';
import {
  inspectIllustrationPresetFromImage,
  readIllustrationPresetImportFile,
} from './illustration-preset-import.js';
import {
  type IllustrationPresetGeneratorFilter,
  type IllustrationPresetOrganizationAction,
  postIllustrationPresetOrganization,
  presetReadinessMessage,
} from './illustration-preset-ui.js';
import './illustration-presets.css';
import '../../ui/settings-layout.css';

const localizedDefinition = (preset: IllustrationPreset): IllustrationPresetDefinition => ({
  ...illustrationPresetDefinition(preset),
  ...illustrationPresetText(preset),
});

const messageOf = (error: unknown): string =>
  error instanceof IllustrationError ? illustrationErrorUiMessage(error.code) : toUiMessage(error);

const isWorkflowError = (error: unknown) =>
  error instanceof IllustrationError
    ? error.code.startsWith('COMFYUI_WORKFLOW_')
    : error instanceof ValidationError &&
      error.code === 'ILLUSTRATION_PRESET_FIELD_TOO_LONG' &&
      (error.params as { field: string }).field === 'comfyui.workflow';

const PRESET_RECOVERY_KEY = 'illustration-preset:active-draft';

export function IllustrationPresetSettings({
  library,
  environment,
  scope,
  onDirtyChange,
  onSaveHandlerChange,
  onGeneratorChange,
}: {
  library: Library;
  environment: IllustrationSettingsView | null;
  scope: IllustrationPresetScope;
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onGeneratorChange?: (generator: IllustrationPresetGenerator) => void;
}) {
  const queryClient = useQueryClient();
  const [target, setTarget] = useState<'global' | 'bot' | 'chat'>('global');
  const [generatorFilter, setGeneratorFilter] = useState<IllustrationPresetGeneratorFilter>('all');
  const [folderFilter, setFolderFilter] = useState<'all' | 'pinned' | 'uncategorized' | string>(
    'all'
  );
  const [searchQuery, setSearchQuery] = useState('');

  const [draft, setDraft] = useState<IllustrationPresetDraft | null>(null);
  const [baseline, setBaseline] = useState('');
  const [operationKind, setOperationKind] = useState<'save' | 'other'>('other');
  const presetAction = useAction({ formatError: messageOf });
  const { busy, error } = presetAction;
  const operation = busy ? operationKind : null;
  const setError = (next: string | null) => {
    if (next === null) presetAction.reset();
    else presetAction.fail(next);
  };
  const [notice, setNotice] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<IllustrationPreset | null>(null);
  const [discard, setDiscard] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<PendingPresetSwitch>(null);

  const [folderDialog, setFolderDialog] = useState<FolderDialogState>(null);
  const [deletingFolder, setDeletingFolder] = useState<IllustrationPresetFolder | null>(null);
  const [movingPreset, setMovingPreset] = useState<MovingPresetState>(null);

  const input = useRef<HTMLInputElement>(null);
  const metaInput = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLElement>(null);
  const [workflowError, setWorkflowError] = useState<string | null>(null);

  function resetEditorDetails() {
    setWorkflowError(null);
    editor.current?.querySelectorAll('details').forEach((details) => {
      details.open = false;
    });
  }

  const serializedDraftModel = useMemo(() => (draft ? JSON.stringify(draft.model) : ''), [draft]);
  const dirty =
    !!draft && (serializedDraftModel !== baseline || draft.folderId !== draft.initialFolderId);

  const recoveryLoaded = useRef(false);
  useEffect(() => {
    let active = true;
    void readRecovery<{ draft: IllustrationPresetDraft; baseline: string }>(PRESET_RECOVERY_KEY)
      .then((found) => {
        if (!active) return;
        recoveryLoaded.current = true;
        if (!found?.model?.draft) return;
        setDraft(found.model.draft);
        setBaseline(found.model.baseline ?? '');
        setNotice('저장하지 않은 삽화 프리셋 초안을 복구했어요.');
      })
      .catch(() => {
        recoveryLoaded.current = true;
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!recoveryLoaded.current) return;
    if (!draft || !dirty) {
      void writeRecovery(PRESET_RECOVERY_KEY, undefined).catch(() => {});
      return;
    }
    const timer = setTimeout(() => {
      void writeRecovery(PRESET_RECOVERY_KEY, {
        revision: draft.revision ?? null,
        model: { draft, baseline },
        rawFields: {},
      }).catch(() => {});
    }, 350);
    return () => clearTimeout(timer);
  }, [draft, baseline, dirty]);

  const catalogQuery = useQuery<IllustrationPresetCatalog>({
    queryKey: queryKeys.illustrationPresets,
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.listPresets,
        undefined,
        signal
      ) as unknown as Promise<IllustrationPresetCatalog>,
  });
  const catalog = catalogQuery.data ?? null;
  const loadError = catalogQuery.error ? messageOf(catalogQuery.error) : null;
  const refresh = useCallback(async () => {
    await queryClient.fetchQuery({
      queryKey: queryKeys.illustrationPresets,
      queryFn: ({ signal }) =>
        callEndpoint(
          illustrationEndpoints.listPresets,
          undefined,
          signal
        ) as unknown as Promise<IllustrationPresetCatalog>,
      staleTime: 0,
    });
  }, [queryClient]);

  useEffect(() => {
    onDirtyChange(dirty || busy);
  }, [dirty, busy, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useEffect(() => {
    if ((target === 'bot' && !scope.botId) || (target === 'chat' && !scope.chatId))
      setTarget('global');
  }, [target, scope.botId, scope.chatId]);
  useEffect(() => {
    if (!catalog) return;
    const resolved = resolveEffectiveIllustrationPreset(catalog, scope);
    if (resolved.preset) onGeneratorChange?.(resolved.preset.generator);
  }, [catalog, scope, onGeneratorChange]);
  useEffect(() => {
    if (!catalog) return;
    if (folderFilter === 'pinned' && catalog.preferences.pinnedPresetIds.length === 0) {
      setFolderFilter('all');
      return;
    }
    if (
      folderFilter !== 'all' &&
      folderFilter !== 'pinned' &&
      folderFilter !== 'uncategorized' &&
      !catalog.preferences.folders.some((folder) => folder.id === folderFilter)
    ) {
      setFolderFilter('all');
    }
  }, [catalog, folderFilter]);

  async function action(work: () => Promise<void>, saveAttempt = false): Promise<boolean> {
    if (presetAction.isRunning()) return false;
    setOperationKind(saveAttempt ? 'save' : 'other');
    const ok = await presetAction.run(async () => {
      setNotice(null);
      setImportNotice(null);
      try {
        await work();
        return true;
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 409) {
          await refresh();
        }
        throw cause;
      }
    });
    return ok === true;
  }

  async function mutateOrganization(
    payload: IllustrationPresetOrganizationAction,
    successNotice?: string
  ) {
    return action(async () => {
      await postIllustrationPresetOrganization(payload);
      await refresh();
      if (successNotice) setNotice(successNotice);
    });
  }

  async function save(asCopy = false): Promise<boolean> {
    if (!draft || (!dirty && !asCopy)) return true;
    setWorkflowError(null);
    setError(null);
    setNotice(null);
    setImportNotice(null);
    let model: IllustrationPresetDefinition;
    try {
      model = validateIllustrationPreset(
        asCopy
          ? {
              ...draft.model,
              title: copiedTitle(draft.model.title, ILLUSTRATION_PRESET_TITLE_MAX_CHARS),
            }
          : draft.model
      );
    } catch (cause) {
      const failure = messageOf(cause);
      setError(failure);
      if (isWorkflowError(cause)) {
        setWorkflowError(failure);
        requestAnimationFrame(() => {
          editor.current?.querySelector<HTMLTextAreaElement>('[data-workflow-editor]')?.focus();
        });
      }
      return false;
    }
    const targetFolderId = draft.folderId;
    const creatingNew = asCopy || !draft.id;
    const folderChanged = creatingNew
      ? targetFolderId !== null
      : targetFolderId !== draft.initialFolderId;
    const modelChanged = asCopy || JSON.stringify(draft.model) !== baseline;
    return action(async () => {
      let savedId = draft.id;
      let savedRevision = draft.revision;
      let accepted = draft.model;
      if (modelChanged || !savedId) {
        const result = await callEndpoint(resourceEditorEndpoints.saveResource, {
          kind: 'illustration-preset',
          id: asCopy ? null : draft.id,
          expectedRevision: asCopy ? undefined : draft.revision,
          model,
        });
        const saved = result.saved as IllustrationPreset;
        savedId = saved.id;
        savedRevision = saved.revision;
        accepted = illustrationPresetDefinition(saved);
        setDraft({
          id: savedId,
          revision: savedRevision,
          model: accepted,
          folderId: targetFolderId,
          initialFolderId: creatingNew ? null : draft.initialFolderId,
        });
        setBaseline(JSON.stringify(accepted));
      }
      if (savedId && folderChanged) {
        try {
          await postIllustrationPresetOrganization({
            action: 'move-preset',
            presetId: savedId,
            folderId: targetFolderId,
          });
        } catch (cause) {
          await refresh();
          if (cause instanceof ApiError && cause.status === 404 && targetFolderId !== null) {
            const latest = queryClient.getQueryData<IllustrationPresetCatalog>(
              queryKeys.illustrationPresets
            );
            if (!latest?.preferences.folders.some((folder) => folder.id === targetFolderId)) {
              throw new UiError(
                modelChanged || !draft.id
                  ? '프리셋은 미분류로 저장됐지만 선택한 폴더가 이미 삭제됐어요.'
                  : '선택한 폴더가 이미 삭제됐어요. 다른 폴더를 골라 주세요.'
              );
            }
          }
          throw cause;
        }
      }
      setDraft({
        id: savedId,
        revision: savedRevision,
        model: accepted,
        folderId: targetFolderId,
        initialFolderId: targetFolderId,
      });
      setBaseline(JSON.stringify(accepted));
      if (generatorFilter !== 'all' && generatorFilter !== accepted.generator) {
        setGeneratorFilter('all');
      }
      if (
        folderFilter !== 'all' &&
        ((folderFilter === 'pinned' && (!draft.id || asCopy)) ||
          (folderFilter === 'uncategorized' && targetFolderId !== null) ||
          (folderFilter !== 'pinned' &&
            folderFilter !== 'uncategorized' &&
            folderFilter !== targetFolderId))
      ) {
        setFolderFilter('all');
      }
      if (searchQuery.trim()) setSearchQuery('');
      setNotice(
        draft.id && !asCopy
          ? '저장했어요. 다음 생성부터 적용돼요.'
          : '저장했어요. 사용할 범위에 적용해 주세요.'
      );
      await refresh();
    }, !asCopy);
  }

  useSettingsSaveHandler(onSaveHandlerChange, () => save());

  function openEditorDraft(preset?: IllustrationPreset, copy = false) {
    resetEditorDetails();
    const isCopy = copy || !!preset?.id.startsWith('builtin:');
    const model = preset
      ? structuredClone(localizedDefinition(preset))
      : emptyIllustrationPreset('새 삽화 프리셋');
    if (preset && isCopy)
      model.title = copiedTitle(model.title, ILLUSTRATION_PRESET_TITLE_MAX_CHARS);
    const editingExisting = !!preset && !isCopy;
    const activeFolderFilter =
      folderFilter !== 'all' && folderFilter !== 'pinned' && folderFilter !== 'uncategorized'
        ? folderFilter
        : null;
    const assignedFolder = editingExisting
      ? (catalog?.preferences.presetFolders[preset.id] ?? null)
      : (activeFolderFilter ??
        (preset ? (catalog?.preferences.presetFolders[preset.id] ?? null) : null));
    setDraft({
      id: editingExisting ? preset.id : null,
      revision: editingExisting ? preset.revision : undefined,
      model,
      folderId: assignedFolder,
      initialFolderId: editingExisting ? assignedFolder : null,
    });
    setBaseline(editingExisting ? JSON.stringify(model) : '');
    setError(null);
    setNotice(null);
    setImportNotice(null);
    requestAnimationFrame(() => {
      editor.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }

  function edit(preset?: IllustrationPreset, copy = false) {
    if (dirty) {
      setPendingSwitch({ preset, copy });
      setDiscard(true);
      return;
    }
    openEditorDraft(preset, copy);
  }

  function patch(nextPatch: Partial<IllustrationPresetDefinition>) {
    setDraft((current) =>
      current ? { ...current, model: { ...current.model, ...nextPatch } } : current
    );
    setNotice(null);
    setImportNotice(null);
  }

  async function importFile(file: File) {
    if (dirty) {
      setError('현재 편집을 저장하거나 닫은 뒤 가져와 주세요.');
      return;
    }
    await action(async () => {
      const model = await readIllustrationPresetImportFile(file);
      resetEditorDetails();
      const targetFolder =
        folderFilter !== 'all' && folderFilter !== 'pinned' && folderFilter !== 'uncategorized'
          ? folderFilter
          : null;
      setDraft({ id: null, model, folderId: targetFolder, initialFolderId: null });
      setBaseline('');
      setImportNotice('가져왔어요. 내용을 확인한 뒤 저장해 주세요.');
      requestAnimationFrame(() => {
        editor.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    });
  }

  async function importFromImageMetadata(file: File) {
    if (dirty) {
      setError('현재 편집을 저장하거나 닫은 뒤 이미지에서 추출해 주세요.');
      return;
    }
    await action(async () => {
      const inspected = await inspectIllustrationPresetFromImage(file);
      if (!inspected.found) {
        setNotice(inspected.notice);
        return;
      }
      resetEditorDetails();
      const targetFolder =
        folderFilter !== 'all' && folderFilter !== 'pinned' && folderFilter !== 'uncategorized'
          ? folderFilter
          : null;
      setDraft({ id: null, model: inspected.model, folderId: targetFolder, initialFolderId: null });
      setBaseline('');
      setImportNotice(inspected.importNotice);
      requestAnimationFrame(() => {
        editor.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    });
  }

  const preferences = catalog?.preferences;
  const presets = catalog?.presets ?? [];

  const folderMap = useMemo(
    () => new Map((preferences?.folders ?? []).map((folder) => [folder.id, folder])),
    [preferences?.folders]
  );

  useEffect(() => {
    if (!catalog) return;
    setDraft((current) => {
      if (!current) return current;
      const folderValid = current.folderId === null || folderMap.has(current.folderId);
      const rawServerFolder = current.id
        ? (catalog.preferences.presetFolders[current.id] ?? null)
        : null;
      const serverFolder =
        rawServerFolder && folderMap.has(rawServerFolder) ? rawServerFolder : null;
      if (!current.id) {
        if (folderValid) return current;
        return { ...current, folderId: null };
      }
      const userEditedFolder = current.folderId !== current.initialFolderId;
      const nextInitial = serverFolder;
      const nextFolder = !userEditedFolder ? serverFolder : folderValid ? current.folderId : null;
      if (nextFolder === current.folderId && nextInitial === current.initialFolderId) {
        return current;
      }
      return { ...current, folderId: nextFolder, initialFolderId: nextInitial };
    });
  }, [catalog, folderMap]);

  if (!catalog || !preferences)
    return (
      <section className="settings-loading-region" aria-label={'삽화 프리셋'}>
        <LoadingState
          presentation="region"
          loading={!loadError}
          error={loadError}
          label={'삽화 프리셋을 불러오는 중이에요…'}
          onRetry={() => void refresh()}
          retryLabel={'프리셋 다시 불러오기'}
        />
      </section>
    );

  const p = preferences;
  const folders = p.folders;
  const selectedId =
    target === 'global'
      ? p.defaultPresetId
      : target === 'bot'
        ? p.botPresets[scope.botId ?? '']
        : p.chatPresets[scope.chatId ?? ''];
  const effective = resolveEffectiveIllustrationPreset(catalog, scope);
  const readiness = presetReadinessMessage(effective.preset, library, environment);
  const conflict =
    !!draft?.id &&
    !!catalog.presets.find((item) => item.id === draft.id && item.revision !== draft.revision);
  const deleted = !!draft?.id && !catalog.presets.some((item) => item.id === draft.id);

  const choose = (presetId: string | null) =>
    action(async () => {
      await callEndpoint(illustrationEndpoints.selectPreset, {
        scope: target,
        targetId: target === 'bot' ? scope.botId : target === 'chat' ? scope.chatId : undefined,
        presetId,
        expectedRevision: p.revision,
      });
      await refresh();
      setNotice(
        presetId === null
          ? target === 'global'
            ? '기본값 지정을 해제했어요.'
            : '상위 설정을 따르도록 되돌렸어요.'
          : '프리셋을 변경했어요. 다음 생성부터 적용돼요.'
      );
    });

  return (
    <section
      className="illustration-preset-settings illustration-settings"
      aria-label={'삽화 프리셋'}
    >
      <IllustrationPresetHeader
        presetsCount={presets.length}
        preferences={p}
        scope={scope}
        target={target}
        onTargetChange={setTarget}
        effective={effective}
        selectedId={selectedId}
        busy={busy}
        dirty={dirty}
        onNewPreset={() => edit()}
        onClickMetaImport={() => metaInput.current?.click()}
        onClickFileImport={() => input.current?.click()}
        onOpenNewFolder={() => {
          setError(null);
          setFolderDialog({ folder: null, title: '' });
        }}
        onChooseClear={() => void choose(null)}
        onMutateOrganization={(payload, successNotice) =>
          void mutateOrganization(payload, successNotice)
        }
      />

      {readiness && <NoticeBanner>{readiness}</NoticeBanner>}
      {(error || loadError) && (
        <NoticeBanner
          tone="error"
          actions={
            loadError ? (
              <button type="button" className="secondary" onClick={() => void refresh()}>
                {'다시 시도'}
              </button>
            ) : undefined
          }
        >
          {(error ?? loadError)!}
        </NoticeBanner>
      )}
      <TransientNotice content={notice} />
      {importNotice && <NoticeBanner>{importNotice}</NoticeBanner>}

      {draft && (
        <IllustrationPresetEditorSection
          editorRef={editor}
          draft={draft}
          folders={folders}
          dirty={dirty}
          busy={busy}
          saving={operation === 'save'}
          conflict={conflict}
          deleted={deleted}
          workflowError={workflowError}
          onClearWorkflowError={() => setWorkflowError(null)}
          onPatch={patch}
          onFolderChange={(folderId) =>
            setDraft((current) => (current ? { ...current, folderId } : current))
          }
          onApplyStarter={(model) => {
            resetEditorDetails();
            setDraft((current) => (current ? { ...current, model } : current));
            setNotice(null);
            setImportNotice(null);
          }}
          onSave={(asCopy) => void save(asCopy)}
          onClose={() => {
            if (dirty) setDiscard(true);
            else setDraft(null);
          }}
        />
      )}

      <IllustrationPresetCatalogSection
        library={library}
        environment={environment}
        scope={scope}
        presets={presets}
        preferences={p}
        folderMap={folderMap}
        target={target}
        selectedId={selectedId}
        generatorFilter={generatorFilter}
        onGeneratorFilterChange={setGeneratorFilter}
        folderFilter={folderFilter}
        onFolderFilterChange={setFolderFilter}
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        busy={busy}
        dirty={dirty}
        onChoose={(id) => void choose(id)}
        onMutateOrganization={(payload, successNotice) =>
          void mutateOrganization(payload, successNotice)
        }
        onEdit={edit}
        onOpenFolderDialog={(folder, title) => {
          setError(null);
          setFolderDialog({ folder, title });
        }}
        onRequestDeleteFolder={(folder) => {
          setError(null);
          setDeletingFolder(folder);
        }}
        onOpenMoveDialog={(preset, folderId) => {
          setError(null);
          setMovingPreset({ preset, folderId, newFolderTitle: '' });
        }}
        onRunAction={(work) => void action(work)}
        onRequestDeletePreset={(preset) => {
          setError(null);
          setDeleting(preset);
        }}
      />

      <input
        ref={input}
        type="file"
        accept=".json"
        hidden
        aria-label={'삽화 프리셋 파일'}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void importFile(file);
        }}
      />
      <input
        ref={metaInput}
        type="file"
        accept="image/png,image/webp,image/jpeg"
        hidden
        aria-label={'화풍 추출용 이미지 파일'}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void importFromImageMetadata(file);
        }}
      />

      <IllustrationPresetDialogs
        folders={folders}
        folderMap={folderMap}
        hideBuiltinDefault={p.hideBuiltinDefault}
        busy={busy}
        error={error}
        folderDialog={folderDialog}
        onFolderDialogChange={setFolderDialog}
        deletingFolder={deletingFolder}
        onDeletingFolderChange={setDeletingFolder}
        movingPreset={movingPreset}
        onMovingPresetChange={setMovingPreset}
        discard={discard}
        pendingSwitch={pendingSwitch}
        onCancelDiscard={() => {
          setDiscard(false);
          setPendingSwitch(null);
        }}
        onConfirmDiscard={() => {
          const next = pendingSwitch;
          setPendingSwitch(null);
          setDiscard(false);
          setError(null);
          if (next) openEditorDraft(next.preset, next.copy);
          else setDraft(null);
        }}
        deleting={deleting}
        onDeletingChange={setDeleting}
        activeDraftId={draft?.id ?? null}
        onClearActiveDraft={() => setDraft(null)}
        onMutateOrganization={mutateOrganization}
        onRunAction={action}
        onRefresh={refresh}
        onNotice={setNotice}
      />
    </section>
  );
}
