import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Copy,
  Download,
  Folder,
  FolderInput,
  FolderPlus,
  GripVertical,
  ImagePlus,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { type DragEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { resourceEditorEndpoints } from '#contracts';
import { readRecovery, writeRecovery } from './editor-recovery.js';
import { SOURCE_TEXT_MAX_CHARS } from '../core/content-limits.js';
import {
  ILLUSTRATION_ASPECT_SIZES,
  type IllustrationAspectMode,
  type IllustrationAspectSizeId,
  type IllustrationDirectingMode,
} from '../core/illustration-compiler.js';
import { IllustrationError } from '../core/illustration-errors.js';
import {
  emptyIllustrationPreset,
  ILLUSTRATION_PRESET_FILE_MAX_BYTES,
  ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS,
  ILLUSTRATION_PRESET_GENERATORS,
  ILLUSTRATION_PRESET_MAX_FOLDERS,
  ILLUSTRATION_PRESET_TITLE_MAX_CHARS,
  ILLUSTRATION_WORKFLOW_MAX_CHARS,
  type IllustrationPreset,
  type IllustrationPresetCatalog,
  type IllustrationPresetDefinition,
  type IllustrationPresetFolder,
  type IllustrationPresetGenerator,
  type IllustrationPresetScope,
  type IllustrationPromptSlotConfig,
  illustrationPresetDefinition,
  illustrationPresetFile,
  neighborIllustrationPresetTarget,
  parseIllustrationPresetFile,
  reorderIllustrationPresetIds,
  resolveEffectiveIllustrationPreset,
  validateIllustrationPreset,
} from '../core/illustration-presets.js';
import type { IllustrationSettingsView } from '../core/illustration.js';
import {
  NOVELAI_NOISE_SCHEDULES,
  NOVELAI_SAMPLERS,
  type NovelAIEffort,
  type NovelAINoiseSchedule,
  type NovelAIPresetRenderOverrides,
  type NovelAISampler,
  type NovelAIUcPreset,
} from '../core/novelai-settings.js';
import type { Library } from '../core/product.js';
import { ValidationError } from '../core/validation-error.js';
import { ActionMenu } from './ActionMenu.js';
import { ApiError, api, callEndpoint, saveDownload } from './api.js';
import { toUiMessage } from './api-errors.js';
import { illustrationPresetText, illustrationPresetTitle } from './builtin-labels.js';
import { copiedTitle } from './copy-title.js';
import { Dialog } from './Dialog.js';
import { DraftDiscardActions } from './DraftDiscardActions.js';
import { IconButton } from './IconButton.js';
import { illustrationErrorUiMessage, illustrationGeneratorLabels } from './illustration-labels.js';
import {
  generatorEnvironmentStatus,
  ILLUSTRATION_GENERATOR_META,
  ILLUSTRATION_PRESET_STARTERS,
  type IllustrationPresetGeneratorFilter,
  type IllustrationPresetGroupMode,
  type IllustrationPresetOrganizationAction,
  matchesIllustrationPresetQuery,
  postIllustrationPresetOrganization,
  presetPreviewLine,
  presetReadinessMessage,
  presetSummaryMeta,
  readIllustrationPresetCollapsed,
  readIllustrationPresetGroupMode,
  SCOPE_SOURCE_LABELS,
  saveIllustrationPresetCollapsed,
  saveIllustrationPresetGroupMode,
} from './illustration-preset-ui.js';
import { parseJsonInput } from './json-input.js';
import { queryKeys } from './lib/query-client.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { SaveButton } from './SaveButton.js';
import { SaveConflictDialog } from './SaveConflictDialog.js';
import { ScrollStrip } from './ScrollStrip.js';
import { TransientNotice } from './TransientNotice.js';
import { UiError } from './ui-error.js';
import { useAction } from './useAction.js';
import { type SettingsSaveRegistration, useSettingsSaveHandler } from './useSettingsSaveHandler.js';
import './illustration-presets.css';
import './settings-layout.css';

type Draft = {
  id: string | null;
  revision?: number;
  model: IllustrationPresetDefinition;
  folderId: string | null;
  initialFolderId: string | null;
};

type PresetSection = {
  key: string;
  title: string;
  count: number;
  kind: 'folder' | 'uncategorized' | 'generator';
  folder?: IllustrationPresetFolder;
  generator?: IllustrationPresetGenerator;
  statusNote?: string;
  statusReady?: boolean;
  items: IllustrationPreset[];
};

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

function PromptSlotFields({
  generatorLabel,
  value,
  prefixPlaceholder,
  negativePlaceholder,
  onChange,
}: {
  generatorLabel: string;
  value: IllustrationPromptSlotConfig;
  prefixPlaceholder: string;
  negativePlaceholder: string;
  onChange: (next: IllustrationPromptSlotConfig) => void;
}) {
  const toggleAspect = (id: IllustrationAspectSizeId) => {
    const exists = value.allowedAspects.includes(id);
    if (exists && value.allowedAspects.length <= 1) return;
    const next = exists
      ? value.allowedAspects.filter((item) => item !== id)
      : [...value.allowedAspects, id];
    onChange({ ...value, allowedAspects: next });
  };
  const hasFixedPreview =
    !!value.fixedPositivePrefix.trim() ||
    !!value.fixedPositiveSuffix.trim() ||
    !!value.fixedNegative.trim();

  return (
    <>
      <label className="full">
        {'고정 긍정 앞부분 (선택)'}
        <textarea
          aria-label={`${generatorLabel} 고정 긍정 앞부분`}
          className="illustration-fixed-slot"
          rows={2}
          maxLength={4000}
          placeholder={prefixPlaceholder}
          value={value.fixedPositivePrefix}
          onChange={(event) => onChange({ ...value, fixedPositivePrefix: event.target.value })}
        />
      </label>
      <label className="full">
        {'고정 긍정 뒷부분 (화풍·작가·품질 권장)'}
        <textarea
          aria-label={`${generatorLabel} 고정 긍정 뒷부분`}
          className="illustration-fixed-slot"
          rows={2}
          maxLength={4000}
          placeholder={'예: high complexity, year 2025, 0.7::artist:example ::'}
          value={value.fixedPositiveSuffix}
          onChange={(event) => onChange({ ...value, fixedPositiveSuffix: event.target.value })}
        />
      </label>
      <label className="full">
        {'고정 네거티브 (항상 제외)'}
        <textarea
          aria-label={`${generatorLabel} 고정 네거티브`}
          className="illustration-fixed-slot"
          rows={2}
          maxLength={4000}
          placeholder={negativePlaceholder}
          value={value.fixedNegative}
          onChange={(event) => onChange({ ...value, fixedNegative: event.target.value })}
        />
      </label>
      {hasFixedPreview && (
        <div
          className="full illustration-slot-preview"
          aria-label={`${generatorLabel} 프롬프트 조립 미리보기`}
        >
          <span className="illustration-slot-preview-label">{'프롬프트 조립 순서'}</span>
          <p className="illustration-slot-preview-line">
            {value.fixedPositivePrefix.trim() && (
              <span className="is-fixed">{value.fixedPositivePrefix.trim()}</span>
            )}
            <span className="is-dynamic">{'[장면 프롬프트]'}</span>
            {value.fixedPositiveSuffix.trim() && (
              <span className="is-fixed">{value.fixedPositiveSuffix.trim()}</span>
            )}
          </p>
          {value.fixedNegative.trim() && (
            <p className="illustration-slot-preview-neg">
              <span>{'제외'}</span>
              <span>{value.fixedNegative.trim()}</span>
            </p>
          )}
        </div>
      )}
      <label className="full">
        {'추가 제외 지침 (AI 참고용)'}
        <textarea
          aria-label={`${generatorLabel} 제외 프롬프트 지침`}
          className="illustration-fixed-slot"
          rows={3}
          maxLength={SOURCE_TEXT_MAX_CHARS}
          value={value.negativeGuidance}
          onChange={(event) => onChange({ ...value, negativeGuidance: event.target.value })}
        />
      </label>
      <label className="full">
        {'컷별 비율 선택'}
        <select
          aria-label={`${generatorLabel} 컷별 비율 선택`}
          value={value.aspectMode}
          onChange={(event) =>
            onChange({ ...value, aspectMode: event.target.value as IllustrationAspectMode })
          }
        >
          <option value="auto">{'장면 구도에 맞게 자동 선택'}</option>
          <option value="fixed">{'기본 설정/워크플로 크기 고정'}</option>
        </select>
      </label>
      {value.aspectMode === 'auto' && (
        <div className="full illustration-aspect-picker" role="group" aria-label={'허용 비율 목록'}>
          {ILLUSTRATION_ASPECT_SIZES.map((size) => {
            const active = value.allowedAspects.includes(size.id);
            return (
              <button
                key={size.id}
                type="button"
                className={active ? 'primary' : 'secondary'}
                aria-pressed={active}
                onClick={() => toggleAspect(size.id)}
              >
                {size.label}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

function NovelAIRenderOverridesFields({
  value,
  onChange,
}: {
  value?: NovelAIPresetRenderOverrides;
  onChange: (next?: NovelAIPresetRenderOverrides) => void;
}) {
  const overrides = value ?? {};
  const count = Object.keys(overrides).length;
  const update = <K extends keyof NovelAIPresetRenderOverrides>(
    key: K,
    nextValue: NovelAIPresetRenderOverrides[K] | undefined
  ) => {
    const next: NovelAIPresetRenderOverrides = { ...overrides };
    if (nextValue === undefined) delete next[key];
    else next[key] = nextValue;
    onChange(Object.keys(next).length ? next : undefined);
  };
  return (
    <details className="full illustration-preset-disclosure">
      <summary>
        <span>{'NovelAI 렌더 파라미터 덮어쓰기 (선택)'}</span>
        <small>{count ? `${count}개 설정됨` : '공용 생성 환경 따르기'}</small>
      </summary>
      <div className="illustration-override-grid">
        <label>
          {'모델 ID 덮어쓰기'}
          <input
            type="text"
            aria-label={'프리셋 NovelAI 모델 ID'}
            spellCheck={false}
            placeholder="비워 두면 환경 설정 사용"
            value={overrides.model ?? ''}
            onChange={(event) => update('model', event.target.value.trim() || undefined)}
          />
        </label>
        <label>
          {'V5 노력도'}
          <select
            aria-label={'프리셋 NovelAI 노력도'}
            value={overrides.effort ?? ''}
            onChange={(event) =>
              update('effort', (event.target.value || undefined) as NovelAIEffort | undefined)
            }
          >
            <option value="">{'환경 설정 따르기'}</option>
            <option value="high">{'높음 (High)'}</option>
            <option value="medium">{'보통 (Medium, 14스텝)'}</option>
          </select>
        </label>
        <label>
          {'스텝 (1–50)'}
          <input
            type="number"
            aria-label={'프리셋 NovelAI 스텝'}
            min={1}
            max={50}
            step={1}
            placeholder="환경 설정"
            value={overrides.steps ?? ''}
            onChange={(event) => {
              const raw = event.target.value;
              update('steps', raw === '' ? undefined : Number(raw));
            }}
          />
        </label>
        <label>
          {'프롬프트 가이던스 (0–10)'}
          <input
            type="number"
            aria-label={'프리셋 NovelAI 프롬프트 가이던스'}
            min={0}
            max={10}
            step={0.1}
            placeholder="환경 설정"
            value={overrides.scale ?? ''}
            onChange={(event) => {
              const raw = event.target.value;
              update('scale', raw === '' ? undefined : Number(raw));
            }}
          />
        </label>
        <label>
          {'CFG 리스케일 (0–1)'}
          <input
            type="number"
            aria-label={'프리셋 NovelAI CFG 리스케일'}
            min={0}
            max={1}
            step={0.05}
            placeholder="환경 설정"
            value={overrides.cfgRescale ?? ''}
            onChange={(event) => {
              const raw = event.target.value;
              update('cfgRescale', raw === '' ? undefined : Number(raw));
            }}
          />
        </label>
        <label>
          {'샘플러'}
          <select
            aria-label={'프리셋 NovelAI 샘플러'}
            value={overrides.sampler ?? ''}
            onChange={(event) =>
              update('sampler', (event.target.value || undefined) as NovelAISampler | undefined)
            }
          >
            <option value="">{'환경 설정 따르기'}</option>
            {NOVELAI_SAMPLERS.map((sampler) => (
              <option key={sampler} value={sampler}>
                {sampler}
              </option>
            ))}
          </select>
        </label>
        <label>
          {'노이즈 스케줄'}
          <select
            aria-label={'프리셋 NovelAI 노이즈 스케줄'}
            value={overrides.noiseSchedule ?? ''}
            onChange={(event) =>
              update(
                'noiseSchedule',
                (event.target.value || undefined) as NovelAINoiseSchedule | undefined
              )
            }
          >
            <option value="">{'환경 설정 따르기'}</option>
            {NOVELAI_NOISE_SCHEDULES.map((schedule) => (
              <option key={schedule} value={schedule}>
                {schedule}
              </option>
            ))}
          </select>
        </label>
        <label>
          {'품질 태그 자동 추가'}
          <select
            aria-label={'프리셋 NovelAI 품질 태그'}
            value={
              overrides.qualityToggle === undefined
                ? ''
                : overrides.qualityToggle
                  ? 'true'
                  : 'false'
            }
            onChange={(event) =>
              update(
                'qualityToggle',
                event.target.value === '' ? undefined : event.target.value === 'true'
              )
            }
          >
            <option value="">{'환경 설정 따르기'}</option>
            <option value="true">{'켬 (Quality Toggle On)'}</option>
            <option value="false">{'끔 (고정 프롬프트 우선)'}</option>
          </select>
        </label>
        <label>
          {'기본 네거티브 프리셋'}
          <select
            aria-label={'프리셋 NovelAI 네거티브 프리셋'}
            value={overrides.ucPreset === undefined ? '' : String(overrides.ucPreset)}
            onChange={(event) =>
              update(
                'ucPreset',
                event.target.value === ''
                  ? undefined
                  : (Number(event.target.value) as NovelAIUcPreset)
              )
            }
          >
            <option value="">{'환경 설정 따르기'}</option>
            <option value="0">{'강함 (Heavy)'}</option>
            <option value="1">{'약함 (Light)'}</option>
            <option value="2">{'없음 (None)'}</option>
          </select>
        </label>
        <label>
          {'다양성 부스트 (Variety+)'}
          <select
            aria-label={'프리셋 NovelAI 다양성 부스트'}
            value={
              overrides.varietyPlus === undefined ? '' : overrides.varietyPlus ? 'true' : 'false'
            }
            onChange={(event) =>
              update(
                'varietyPlus',
                event.target.value === '' ? undefined : event.target.value === 'true'
              )
            }
          >
            <option value="">{'환경 설정 따르기'}</option>
            <option value="true">{'켬 (Variety+ On)'}</option>
            <option value="false">{'끔 (Variety+ Off)'}</option>
          </select>
        </label>
      </div>
    </details>
  );
}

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
  const [groupMode, setGroupMode] = useState<IllustrationPresetGroupMode>(
    readIllustrationPresetGroupMode
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>(readIllustrationPresetCollapsed);

  const [draft, setDraft] = useState<Draft | null>(null);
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
  const [pendingSwitch, setPendingSwitch] = useState<{
    preset?: IllustrationPreset;
    copy?: boolean;
  } | null>(null);
  const [saveConflict, setSaveConflict] = useState(false);

  const [folderDialog, setFolderDialog] = useState<{
    folder: IllustrationPresetFolder | null;
    title: string;
  } | null>(null);
  const [deletingFolder, setDeletingFolder] = useState<IllustrationPresetFolder | null>(null);
  const [movingPreset, setMovingPreset] = useState<{
    preset: IllustrationPreset;
    folderId: string;
    newFolderTitle: string;
  } | null>(null);

  const draggedPresetId = useRef<string | null>(null);
  const draggedFolderId = useRef<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [presetDrop, setPresetDrop] = useState<{
    id: string;
    edge: 'before' | 'after';
    axis: 'x' | 'y';
  } | null>(null);
  const [folderDropTarget, setFolderDropTarget] = useState<string | null>(null);
  const [folderChipDrop, setFolderChipDrop] = useState<{
    id: string;
    edge: 'before' | 'after';
  } | null>(null);

  const input = useRef<HTMLInputElement>(null);
  const metaInput = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLElement>(null);
  const [workflowError, setWorkflowError] = useState<string | null>(null);
  const editorId = useId();

  function resetEditorDetails() {
    setWorkflowError(null);
    editor.current?.querySelectorAll('details').forEach((details) => {
      details.open = false;
    });
  }

  const serializedDraftModel = useMemo(() => (draft ? JSON.stringify(draft.model) : ''), [draft]);
  const dirty =
    !!draft && (serializedDraftModel !== baseline || draft.folderId !== draft.initialFolderId);

  const PRESET_RECOVERY_KEY = 'illustration-preset:active-draft';
  const recoveryLoaded = useRef(false);
  useEffect(() => {
    let active = true;
    void readRecovery<{ draft: Draft; baseline: string }>(PRESET_RECOVERY_KEY)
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
      api<IllustrationPresetCatalog>('/illustration-presets', undefined, 'GET', signal),
  });
  const catalog = catalogQuery.data ?? null;
  const loadError = catalogQuery.error ? messageOf(catalogQuery.error) : null;
  const refresh = useCallback(async () => {
    await queryClient.fetchQuery({
      queryKey: queryKeys.illustrationPresets,
      queryFn: ({ signal }) =>
        api<IllustrationPresetCatalog>('/illustration-presets', undefined, 'GET', signal),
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
          if (saveAttempt) setSaveConflict(true);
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
      if (file.size > ILLUSTRATION_PRESET_FILE_MAX_BYTES)
        throw new UiError('삽화 프리셋 파일은 16MiB 이하로 가져와 주세요.');
      const model = parseIllustrationPresetFile(
        parseJsonInput(await file.text(), 'Uimori 삽화 프리셋 v1 또는 v2 파일이 아니에요.')
      );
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
      if (file.size > 20 * 1024 * 1024)
        throw new UiError('이미지는 20MiB 이하 파일만 메타데이터를 읽을 수 있어요.');
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = typeof reader.result === 'string' ? reader.result : '';
          const comma = result.indexOf(',');
          resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(new UiError('이미지 파일을 읽지 못했어요.'));
        reader.readAsDataURL(file);
      });
      const res = await api<{
        found: boolean;
        report: {
          sourceKind: string;
          generator?: string;
          inferredModel?: string;
          artistTags: string[];
          styleTags: string[];
        };
        presetDraft: IllustrationPresetDefinition | null;
      }>('/illustration-metadata/inspect', { base64, filename: file.name });
      if (!res.found || !res.presetDraft) {
        setNotice(
          '이 이미지에서 NovelAI·ComfyUI·A1111 생성 메타데이터를 찾지 못했어요. 원본 PNG를 사용해 주세요.'
        );
        return;
      }
      resetEditorDetails();
      const targetFolder =
        folderFilter !== 'all' && folderFilter !== 'pinned' && folderFilter !== 'uncategorized'
          ? folderFilter
          : null;
      setDraft({ id: null, model: res.presetDraft, folderId: targetFolder, initialFolderId: null });
      setBaseline('');
      const summaryParts = [
        res.report.sourceKind === 'stealth_pngcomp' || res.report.sourceKind === 'stealth_pnginfo'
          ? `NovelAI 스텔스 알파(${res.report.sourceKind})`
          : res.report.sourceKind === 'exif_user_comment'
            ? 'EXIF UserComment'
            : 'PNG 메타데이터',
      ];
      if (res.report.inferredModel) summaryParts.push(res.report.inferredModel);
      if (res.report.artistTags.length)
        summaryParts.push(`작가 태그 ${res.report.artistTags.length}개`);
      if (res.report.styleTags.length)
        summaryParts.push(`화풍 태그 ${res.report.styleTags.length}개`);
      setImportNotice(
        `${summaryParts.join(' · ')}에서 화풍 프리셋 초안을 추출했어요. 내용을 확인한 뒤 저장해 주세요.`
      );
      requestAnimationFrame(() => {
        editor.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    });
  }

  function toggleGroupCollapse(groupKey: string) {
    const next = collapsedGroups.includes(groupKey)
      ? collapsedGroups.filter((item) => item !== groupKey)
      : [...collapsedGroups, groupKey];
    setCollapsedGroups(next);
    saveIllustrationPresetCollapsed(next);
  }

  function changeGroupMode(next: IllustrationPresetGroupMode) {
    setGroupMode(next);
    saveIllustrationPresetGroupMode(next);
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

  const generatorCounts = useMemo(() => {
    const counts: Record<IllustrationPresetGenerator, number> = {
      novelai: 0,
      comfyui: 0,
      codex: 0,
    };
    for (const preset of presets) counts[preset.generator] += 1;
    return counts;
  }, [presets]);

  const pinnedSet = useMemo(
    () => new Set(preferences?.pinnedPresetIds ?? []),
    [preferences?.pinnedPresetIds]
  );

  const folderCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    let uncategorized = 0;
    let pinned = 0;
    for (const preset of presets) {
      if (generatorFilter !== 'all' && preset.generator !== generatorFilter) continue;
      if (pinnedSet.has(preset.id)) pinned += 1;
      const folderId = preferences?.presetFolders[preset.id];
      if (folderId && folderMap.has(folderId)) {
        counts[folderId] = (counts[folderId] ?? 0) + 1;
      } else {
        uncategorized += 1;
      }
    }
    return { counts, uncategorized, pinned };
  }, [presets, generatorFilter, preferences?.presetFolders, folderMap, pinnedSet]);

  const filteredPresets = useMemo(() => {
    return presets.filter((preset) => {
      if (generatorFilter !== 'all' && preset.generator !== generatorFilter) return false;
      if (folderFilter === 'pinned' && !pinnedSet.has(preset.id)) return false;
      const assignedFolderId = preferences?.presetFolders[preset.id];
      const validFolderId =
        assignedFolderId && folderMap.has(assignedFolderId) ? assignedFolderId : null;
      if (folderFilter === 'uncategorized' && validFolderId !== null) return false;
      if (
        folderFilter !== 'all' &&
        folderFilter !== 'pinned' &&
        folderFilter !== 'uncategorized' &&
        validFolderId !== folderFilter
      ) {
        return false;
      }
      const folderTitle = validFolderId ? folderMap.get(validFolderId)?.title : null;
      return matchesIllustrationPresetQuery(preset, searchQuery, folderTitle);
    });
  }, [
    presets,
    generatorFilter,
    folderFilter,
    searchQuery,
    preferences?.presetFolders,
    folderMap,
    pinnedSet,
  ]);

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
  const allPresetIds = presets.map((preset) => preset.id);
  const filtersActive = generatorFilter !== 'all' || folderFilter !== 'all' || !!searchQuery.trim();

  const choose = (presetId: string | null) =>
    action(async () => {
      await api('/illustration-presets/selection', {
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

  function clearDrag() {
    draggedPresetId.current = null;
    draggedFolderId.current = null;
    setDraggingId(null);
    setPresetDrop(null);
    setFolderDropTarget(null);
    setFolderChipDrop(null);
  }

  function reorderByBeforeId(id: string, beforeId: string | null, nextFolderId?: string | null) {
    const nextOrder = reorderIllustrationPresetIds(allPresetIds, id, beforeId);
    const orderChanged =
      nextOrder.length !== allPresetIds.length ||
      nextOrder.some((item, index) => item !== allPresetIds[index]);
    if (nextFolderId !== undefined) {
      void mutateOrganization({
        action: 'move-preset',
        presetId: id,
        folderId: nextFolderId,
        ...(orderChanged ? { presetOrder: nextOrder } : {}),
      });
      return;
    }
    if (!orderChanged) return;
    void mutateOrganization({ action: 'reorder-presets', presetOrder: nextOrder });
  }

  function movePresetInList(list: IllustrationPreset[], id: string, offset: -1 | 1) {
    const beforeId = neighborIllustrationPresetTarget(
      list.map((item) => item.id),
      id,
      offset
    );
    if (beforeId === undefined) return;
    const globalBeforeId =
      beforeId === null
        ? (() => {
            const last = list.at(-1)?.id;
            if (!last) return null;
            const lastIdx = allPresetIds.indexOf(last);
            return lastIdx >= 0 ? (allPresetIds[lastIdx + 1] ?? null) : null;
          })()
        : beforeId;
    reorderByBeforeId(id, globalBeforeId);
  }

  function moveFolderByOffset(folderId: string, offset: -1 | 1) {
    const folderIds = folders.map((item) => item.id);
    const beforeId = neighborIllustrationPresetTarget(folderIds, folderId, offset);
    if (beforeId === undefined) return;
    const nextIds = reorderIllustrationPresetIds(folderIds, folderId, beforeId);
    void mutateOrganization({ action: 'reorder-folders', folderIds: nextIds });
  }

  const effectiveGroupMode: IllustrationPresetGroupMode = searchQuery.trim()
    ? 'flat'
    : groupMode === 'generator'
      ? 'generator'
      : folderFilter !== 'all'
        ? 'flat'
        : groupMode === 'folders' && folders.length === 0
          ? 'flat'
          : groupMode;

  const sections: PresetSection[] = (() => {
    if (effectiveGroupMode === 'flat') {
      return filteredPresets.length
        ? [
            {
              key: 'flat',
              title: '',
              count: filteredPresets.length,
              kind: 'uncategorized',
              items: filteredPresets,
            },
          ]
        : [];
    }

    const result: PresetSection[] = [];

    if (effectiveGroupMode === 'generator') {
      for (const generator of ILLUSTRATION_PRESET_GENERATORS) {
        const items = filteredPresets.filter((preset) => preset.generator === generator);
        if (!items.length) continue;
        const envStatus = generatorEnvironmentStatus(generator, library, environment);
        result.push({
          key: `gen:${generator}`,
          title: ILLUSTRATION_GENERATOR_META[generator].label,
          count: items.length,
          kind: 'generator',
          generator,
          statusNote: envStatus.note,
          statusReady: envStatus.ready,
          items,
        });
      }
      return result;
    }

    const byFolder = new Map<string | null, IllustrationPreset[]>();
    for (const preset of filteredPresets) {
      const assigned = p.presetFolders[preset.id];
      const key = assigned && folderMap.has(assigned) ? assigned : null;
      const list = byFolder.get(key);
      if (list) list.push(preset);
      else byFolder.set(key, [preset]);
    }
    for (const folder of folders) {
      const items = byFolder.get(folder.id) ?? [];
      if (!items.length && generatorFilter !== 'all') continue;
      result.push({
        key: `folder:${folder.id}`,
        title: folder.title,
        count: items.length,
        kind: 'folder',
        folder,
        items,
      });
    }
    const loose = byFolder.get(null) ?? [];
    const draggingAssigned = !!draggingId && !!p.presetFolders[draggingId];
    if (loose.length > 0 || (folders.length > 0 && draggingAssigned)) {
      result.push({
        key: 'uncategorized',
        title: '미분류',
        count: loose.length,
        kind: 'uncategorized',
        items: loose,
      });
    }
    return result;
  })();

  const activeFolderObj =
    folderFilter !== 'all' && folderFilter !== 'pinned' && folderFilter !== 'uncategorized'
      ? (folderMap.get(folderFilter) ?? null)
      : null;

  function renderPresetCard(
    preset: IllustrationPreset,
    section: PresetSection,
    sectionIndex: number
  ) {
    const title = illustrationPresetTitle(preset);
    const isBuiltin = preset.id.startsWith('builtin:');
    const isSelected = selectedId === preset.id;
    const isPinned = pinnedSet.has(preset.id);
    const assignedFolderId = p.presetFolders[preset.id];
    const assignedFolder = assignedFolderId ? folderMap.get(assignedFolderId) : undefined;
    const showFolderInMeta = section.kind !== 'folder';
    const meta = presetSummaryMeta(preset, showFolderInMeta ? assignedFolder?.title : null);
    const preview = presetPreviewLine(preset);

    const otherScopes: string[] = [];
    if (target !== 'global' && p.defaultPresetId === preset.id) otherScopes.push('전체 기본');
    if (target !== 'bot' && scope.botId && p.botPresets[scope.botId] === preset.id)
      otherScopes.push('이 봇');
    if (target !== 'chat' && scope.chatId && p.chatPresets[scope.chatId] === preset.id)
      otherScopes.push('이 채팅');

    const canMoveUp = sectionIndex > 0;
    const canMoveDown = sectionIndex < section.items.length - 1;
    const canDrag = !busy && !dirty;

    const cardDropSpec = (event: DragEvent<HTMLElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      const parent = event.currentTarget.parentElement;
      const columns = parent
        ? getComputedStyle(parent).gridTemplateColumns.trim().split(/\s+/u).filter(Boolean).length
        : 2;
      if (columns <= 1) {
        return {
          axis: 'y' as const,
          edge:
            event.clientY < rect.top + rect.height / 2 ? ('before' as const) : ('after' as const),
        };
      }
      return {
        axis: 'x' as const,
        edge: event.clientX < rect.left + rect.width / 2 ? ('before' as const) : ('after' as const),
      };
    };

    return (
      <article
        key={preset.id}
        className={`illustration-preset-card${isSelected ? ' selected' : ''}${isBuiltin ? ' is-builtin' : ''}`}
        data-generator={preset.generator}
        data-preset-id={preset.id}
        data-dragging={draggingId === preset.id ? 'true' : undefined}
        data-drop-position={presetDrop?.id === preset.id ? presetDrop.edge : undefined}
        data-drop-axis={presetDrop?.id === preset.id ? presetDrop.axis : undefined}
        draggable={canDrag}
        onKeyDown={(event) => {
          if (!canDrag || !event.altKey) return;
          if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
            if (!canMoveUp) return;
            event.preventDefault();
            event.stopPropagation();
            movePresetInList(section.items, preset.id, -1);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
            if (!canMoveDown) return;
            event.preventDefault();
            event.stopPropagation();
            movePresetInList(section.items, preset.id, 1);
          }
        }}
        onDragStart={(event) => {
          if (
            !canDrag ||
            (event.target as HTMLElement).closest('.action-menu, .illustration-preset-actions')
          ) {
            event.preventDefault();
            return;
          }
          draggedPresetId.current = preset.id;
          setDraggingId(preset.id);
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', preset.id);
        }}
        onDragEnd={clearDrag}
        onDragOver={(event) => {
          const sourceId = draggedPresetId.current;
          if (!sourceId || sourceId === preset.id || busy || dirty) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = 'move';
          setFolderDropTarget(null);
          const scrollport = event.currentTarget.closest('.settings-page, .dialog-body');
          if (scrollport) {
            const bounds = scrollport.getBoundingClientRect();
            if (event.clientY < bounds.top + 40) scrollport.scrollTop -= 14;
            else if (event.clientY > bounds.bottom - 40) scrollport.scrollTop += 14;
          }
          const next = cardDropSpec(event);
          setPresetDrop((current) =>
            current?.id === preset.id && current.edge === next.edge && current.axis === next.axis
              ? current
              : { id: preset.id, ...next }
          );
        }}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setPresetDrop((current) => (current?.id === preset.id ? null : current));
        }}
        onDrop={(event) => {
          const sourceId = draggedPresetId.current;
          if (!sourceId || sourceId === preset.id || busy || dirty) return;
          event.preventDefault();
          event.stopPropagation();
          const { edge } = cardDropSpec(event);
          clearDrag();
          const remaining = allPresetIds.filter((item) => item !== sourceId);
          const targetIdx = remaining.indexOf(preset.id);
          const beforeId = edge === 'before' ? preset.id : (remaining[targetIdx + 1] ?? null);
          const sourceFolder = p.presetFolders[sourceId] ?? null;
          const destFolder =
            section.kind === 'folder'
              ? (section.folder?.id ?? null)
              : section.kind === 'uncategorized' && effectiveGroupMode === 'folders'
                ? null
                : undefined;
          const crossFolder = destFolder !== undefined && destFolder !== sourceFolder;
          reorderByBeforeId(sourceId, beforeId, crossFolder ? destFolder : undefined);
        }}
      >
        <span
          className="illustration-card-stripe"
          data-generator={preset.generator}
          aria-hidden="true"
        />
        <button
          type="button"
          className="illustration-preset-apply"
          aria-label={`${title} 삽화 프리셋 적용`}
          aria-pressed={isSelected}
          disabled={busy || dirty}
          onClick={() => void choose(preset.id)}
        >
          <div className="illustration-preset-title">
            <span className="illustration-preset-heading-main">
              {canDrag && (
                <GripVertical size={15} className="illustration-preset-grip" aria-hidden="true" />
              )}
              <strong>{title}</strong>
              {isBuiltin && <small className="illustration-preset-origin">{'내장'}</small>}
            </span>
            {isSelected && (
              <span className="illustration-preset-selected">
                <Check size={14} aria-hidden="true" />
                {'선택됨'}
              </span>
            )}
          </div>
          {preview && <span className="illustration-preset-excerpt">{preview}</span>}
          <div className="illustration-preset-meta">
            <span
              className="illustration-generator-dot"
              data-generator={preset.generator}
              aria-hidden="true"
            />
            {meta.items.map((item, itemIndex) => (
              <span key={`${itemIndex}:${item}`} className="illustration-preset-meta-item">
                {item}
              </span>
            ))}
            {meta.warning && (
              <span className="illustration-preset-meta-warning">{meta.warning}</span>
            )}
            {otherScopes.map((label) => (
              <span key={label} className="illustration-preset-meta-scope">
                {label}
              </span>
            ))}
          </div>
        </button>
        <div className="illustration-preset-actions">
          <IconButton
            className={`secondary illustration-preset-pin${isPinned ? ' is-pinned' : ''}`}
            disabled={busy || dirty}
            size={16}
            aria-pressed={isPinned}
            label={isPinned ? `${title} 즐겨찾기 해제` : `${title} 즐겨찾기 추가`}
            icon={Star}
            onClick={() =>
              void mutateOrganization({
                action: 'toggle-pin',
                presetId: preset.id,
                pinned: !isPinned,
              })
            }
          />
          <IconButton
            className="secondary"
            disabled={busy}
            size={16}
            label={`${title} 삽화 프리셋 편집`}
            title={isBuiltin ? `${title} 삽화 프리셋 복제 후 편집` : undefined}
            icon={isBuiltin ? Copy : Pencil}
            onClick={() => edit(preset)}
          />
          <ActionMenu label={`${title} 프리셋 메뉴`} viewport>
            <div className="action-menu-group">
              <button
                type="button"
                disabled={busy || dirty}
                onClick={() =>
                  void mutateOrganization({
                    action: 'toggle-pin',
                    presetId: preset.id,
                    pinned: !isPinned,
                  })
                }
              >
                <Star size={16} aria-hidden="true" />
                {isPinned ? '즐겨찾기 해제' : '즐겨찾기 추가'}
              </button>
              <button
                type="button"
                disabled={busy || dirty}
                onClick={() => {
                  setError(null);
                  setMovingPreset({
                    preset,
                    folderId: assignedFolder?.id ?? '',
                    newFolderTitle: '',
                  });
                }}
              >
                <FolderInput size={16} aria-hidden="true" />
                {'폴더로 이동'}
              </button>
              {canMoveUp && (
                <button
                  type="button"
                  disabled={busy || dirty}
                  onClick={() => movePresetInList(section.items, preset.id, -1)}
                >
                  <ArrowUp size={16} aria-hidden="true" />
                  {'앞으로 이동'}
                </button>
              )}
              {canMoveDown && (
                <button
                  type="button"
                  disabled={busy || dirty}
                  onClick={() => movePresetInList(section.items, preset.id, 1)}
                >
                  <ArrowDown size={16} aria-hidden="true" />
                  {'뒤로 이동'}
                </button>
              )}
            </div>
            <div className="action-menu-group">
              {!isBuiltin && (
                <button
                  type="button"
                  disabled={busy || dirty}
                  aria-label={`${title} 삽화 프리셋 복제`}
                  onClick={() => edit(preset, true)}
                >
                  <Copy size={16} aria-hidden="true" />
                  {'복제'}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                aria-label={`${title} 삽화 프리셋 내보내기`}
                onClick={() => {
                  void action(async () =>
                    saveDownload(
                      `${title}.uimori-illustration.json`,
                      illustrationPresetFile(localizedDefinition(preset))
                    )
                  );
                }}
              >
                <Download size={16} aria-hidden="true" />
                {'내보내기'}
              </button>
            </div>
            <div className="action-menu-group">
              {isBuiltin ? (
                <button
                  type="button"
                  disabled={busy || dirty}
                  className="danger"
                  aria-label={`${title} 삽화 프리셋 목록에서 제거`}
                  onClick={() =>
                    void mutateOrganization(
                      { action: 'set-builtin-hidden', hidden: true },
                      "내장 '기본' 프리셋을 목록에서 제거했어요. 상단 메뉴에서 언제든 복원할 수 있어요."
                    )
                  }
                >
                  <Trash2 size={16} aria-hidden="true" />
                  {'목록에서 제거'}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy || dirty}
                  className="danger"
                  aria-label={`${title} 삽화 프리셋 삭제`}
                  onClick={() => {
                    setError(null);
                    setDeleting(preset);
                  }}
                >
                  <Trash2 size={16} aria-hidden="true" />
                  {'삭제'}
                </button>
              )}
            </div>
          </ActionMenu>
        </div>
      </article>
    );
  }

  return (
    <section
      className="illustration-preset-settings illustration-settings"
      aria-label={'삽화 프리셋'}
    >
      <div className="illustration-preset-heading">
        <div className="illustration-preset-heading-title">
          <h3>{'프리셋'}</h3>
          <span className="illustration-preset-count">{presets.length}</span>
        </div>
        <div className="illustration-preset-list-actions">
          <button
            type="button"
            className="primary"
            aria-label={'새 삽화 프리셋'}
            disabled={busy || dirty}
            onClick={() => edit()}
          >
            <Plus size={16} aria-hidden="true" />
            {'새 프리셋'}
          </button>
          <button
            type="button"
            className="secondary illustration-import-btn"
            aria-label={'이미지에서 화풍 추출'}
            title={'PNG·스텔스 알파 메타데이터에서 화풍 프리셋 추출'}
            disabled={busy || dirty}
            onClick={() => metaInput.current?.click()}
          >
            <ImagePlus size={16} aria-hidden="true" />
            <span className="illustration-action-label">{'이미지 메타'}</span>
          </button>
          <button
            type="button"
            className="secondary illustration-import-btn"
            aria-label={'프리셋 가져오기'}
            title={'프리셋 가져오기'}
            disabled={busy || dirty}
            onClick={() => input.current?.click()}
          >
            <Upload size={16} aria-hidden="true" />
            <span className="illustration-action-label">{'가져오기'}</span>
          </button>
          <ActionMenu label={'프리셋 목록 관리 메뉴'} icon={MoreHorizontal} viewport>
            <div className="action-menu-group">
              <button
                type="button"
                disabled={busy || dirty || folders.length >= ILLUSTRATION_PRESET_MAX_FOLDERS}
                onClick={() => {
                  setError(null);
                  setFolderDialog({ folder: null, title: '' });
                }}
              >
                <FolderPlus size={16} aria-hidden="true" />
                {'새 폴더 만들기'}
              </button>
              {p.presetOrder.length > 0 && (
                <button
                  type="button"
                  disabled={busy || dirty}
                  onClick={() =>
                    void mutateOrganization(
                      { action: 'reset-order' },
                      '사용자 지정 순서를 초기화했어요.'
                    )
                  }
                >
                  <RotateCcw size={16} aria-hidden="true" />
                  {'순서 초기화'}
                </button>
              )}
            </div>
            <div className="action-menu-group">
              {p.hideBuiltinDefault ? (
                <button
                  type="button"
                  disabled={busy || dirty}
                  onClick={() =>
                    void mutateOrganization(
                      { action: 'set-builtin-hidden', hidden: false },
                      "내장 '기본' 프리셋을 목록에 복원했어요."
                    )
                  }
                >
                  <RotateCcw size={16} aria-hidden="true" />
                  {"내장 '기본' 프리셋 복원"}
                </button>
              ) : (
                <button
                  type="button"
                  className="danger"
                  disabled={busy || dirty}
                  onClick={() =>
                    void mutateOrganization(
                      { action: 'set-builtin-hidden', hidden: true },
                      "내장 '기본' 프리셋을 목록에서 제거했어요. 상단 메뉴에서 언제든 복원할 수 있어요."
                    )
                  }
                >
                  <Trash2 size={16} aria-hidden="true" />
                  {"내장 '기본' 프리셋 제거"}
                </button>
              )}
            </div>
          </ActionMenu>
        </div>
      </div>

      <div className="illustration-scope-bar">
        <div className="illustration-segmented" role="group" aria-label={'삽화 프리셋 적용 범위'}>
          <button
            type="button"
            aria-pressed={target === 'global'}
            disabled={busy}
            onClick={() => setTarget('global')}
          >
            {'전체 기본값'}
          </button>
          {scope.botId && (
            <button
              type="button"
              aria-pressed={target === 'bot'}
              disabled={busy}
              onClick={() => setTarget('bot')}
            >
              {'현재 봇'}
            </button>
          )}
          {scope.chatId && (
            <button
              type="button"
              aria-pressed={target === 'chat'}
              disabled={busy}
              onClick={() => setTarget('chat')}
            >
              {'현재 채팅'}
            </button>
          )}
        </div>
        <div className="illustration-scope-status">
          <span className="illustration-scope-effective">
            {effective.preset ? (
              <>
                <span className="illustration-scope-label">{'현재 적용'}</span>
                <strong>{illustrationPresetTitle(effective.preset)}</strong>
                <small>{SCOPE_SOURCE_LABELS[effective.source]}</small>
              </>
            ) : (
              <span className="illustration-scope-none">{'적용된 기본 프리셋 없음'}</span>
            )}
          </span>
          {selectedId && (
            <button
              type="button"
              className="secondary illustration-scope-clear"
              disabled={busy || dirty}
              onClick={() => void choose(null)}
            >
              <RotateCcw size={15} aria-hidden="true" />
              {target === 'global' ? '기본값 해제' : '상위 설정 따르기'}
            </button>
          )}
        </div>
      </div>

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
        <section
          ref={editor}
          className="settings-group illustration-preset-editor"
          aria-label={'삽화 프리셋 편집기'}
        >
          <div className="illustration-preset-heading">
            <h4>{draft.id ? '프리셋 편집' : '새 프리셋 만들기'}</h4>
            {dirty && <small>{'저장하지 않은 변경 사항'}</small>}
          </div>
          {!draft.id && (
            <div
              className="illustration-starter-bar"
              role="group"
              aria-label={'빠른 프리셋 템플릿'}
            >
              <span className="illustration-starter-label">
                <Sparkles size={14} aria-hidden="true" />
                {'빠른 시작'}
              </span>
              {ILLUSTRATION_PRESET_STARTERS.map((starter) => (
                <button
                  key={starter.id}
                  type="button"
                  className="secondary illustration-starter-button"
                  disabled={busy}
                  onClick={() => {
                    resetEditorDetails();
                    setDraft((current) =>
                      current ? { ...current, model: starter.build() } : current
                    );
                    setNotice(null);
                    setImportNotice(null);
                  }}
                >
                  <span
                    className="illustration-generator-dot"
                    data-generator={starter.generator}
                    aria-hidden="true"
                  />
                  {starter.label}
                </button>
              ))}
            </div>
          )}
          {(conflict || deleted) && (
            <NoticeBanner tone="error">
              {`${
                deleted
                  ? '이 프리셋이 다른 곳에서 삭제됐어요.'
                  : '저장된 프리셋이 다른 곳에서 바뀌었어요.'
              } 사본으로 저장하거나 편집을 닫고 최신 항목을 다시 열어 주세요.`}
            </NoticeBanner>
          )}
          <fieldset
            className="control-grid settings-group-body illustration-preset-editor-body"
            disabled={busy}
          >
            <label className="full">
              {'프리셋 이름'}{' '}
              <input
                aria-label={'삽화 프리셋 이름'}
                value={draft.model.title}
                maxLength={100}
                onChange={(event) => patch({ title: event.target.value })}
              />
            </label>
            <label className="full">
              {'설명 (선택)'}{' '}
              <input
                aria-label={'삽화 프리셋 설명'}
                value={draft.model.description}
                maxLength={2000}
                onChange={(event) => patch({ description: event.target.value })}
              />
            </label>
            <label className="full">
              {'폴더'}
              <select
                aria-label={'삽화 프리셋 폴더'}
                value={draft.folderId ?? ''}
                onChange={(event) =>
                  setDraft((current) =>
                    current ? { ...current, folderId: event.target.value || null } : current
                  )
                }
              >
                <option value="">{'미분류'}</option>
                {folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {folder.title}
                  </option>
                ))}
              </select>
            </label>
            <label className="full">
              {'생성기'}{' '}
              <select
                aria-label={'프리셋 삽화 생성기'}
                value={draft.model.generator}
                onChange={(event) =>
                  patch({
                    generator: event.target.value as IllustrationPresetGenerator,
                  })
                }
              >
                <option value="codex">{'Codex (GPT), ChatGPT 구독의 이미지 생성'}</option>
                <option value="comfyui">{'ComfyUI, 원격 PC의 API'}</option>
                <option value="novelai">{'NovelAI, Persistent API 토큰'}</option>
              </select>
            </label>
            <label className="full">
              {'기본 연출 모드'}
              <select
                aria-label={'프리셋 기본 연출 모드'}
                value={draft.model.directingMode ?? 'standard'}
                onChange={(event) => {
                  const nextMode = event.target.value as IllustrationDirectingMode;
                  patch({
                    directingMode: nextMode === 'standard' ? undefined : nextMode,
                  });
                }}
              >
                <option value="standard">{'표준 (Standard, 문학적 기본 구도)'}</option>
                <option value="pov">{'1인칭 시점 (POV, 페르소나 시점)'}</option>
                <option value="ensemble">{'군상·다인물 (Ensemble, 인물 분리 강조)'}</option>
                <option value="comic">{'만화·말풍선 (Comic, 원문 대사 허용)'}</option>
              </select>
            </label>
            <label className="full">
              {'그림 지침'}{' '}
              <textarea
                aria-label={'삽화 그림 지침'}
                className="illustration-style-guidance"
                rows={8}
                maxLength={SOURCE_TEXT_MAX_CHARS}
                value={draft.model.styleGuidance}
                placeholder={
                  '예: 차분한 색감, 부드러운 빛, 깔끔한 선화. 과도한 빛 번짐은 피해 주세요.'
                }
                onChange={(event) => patch({ styleGuidance: event.target.value })}
              />
            </label>
            <details className="full illustration-preset-disclosure">
              <summary>{'작성 예시'}</summary>
              <div className="illustration-preset-help">
                <pre>
                  {
                    '핵심 특징:\n- 차분한 색감\n- 부드러운 방향성 조명\n- 깔끔하고 섬세한 선화\n\n표현 방식:\n- 불투명한 재질은 뒤의 형태가 비치지 않게 한다.\n- 윤곽과 겹침을 또렷하게 표현한다.\n\n피할 표현:\n- 점처럼 깨지는 가장자리\n- 과도한 빛 번짐'
                  }
                </pre>
                <p>
                  <strong>{'Anima 예시:'}</strong>{' '}
                </p>
                <pre>
                  {
                    'ComfyUI에서 Anima용 프롬프트를 작성할 때:\n단순한 외형은 태그로, 복잡한 관계와 표현 조건은 자연어로 설명한다.\n일반 태그에는 언더스코어 대신 공백을 사용한다.'
                  }
                </pre>
              </div>
            </details>
            {draft.model.generator === 'novelai' && (
              <fieldset
                className="full control-grid illustration-preset-novelai"
                aria-label={'NovelAI 설정'}
              >
                <PromptSlotFields
                  generatorLabel="NovelAI"
                  value={draft.model.novelai}
                  prefixPlaceholder="선택 입력 (비워두면 인물·장면 태그가 맨 앞에 옴)"
                  negativePlaceholder="예: blurry, monochrome, watermark"
                  onChange={(next) =>
                    patch({
                      novelai: {
                        ...next,
                        ...(draft.model.novelai.renderOverrides
                          ? { renderOverrides: draft.model.novelai.renderOverrides }
                          : {}),
                      },
                    })
                  }
                />
                <NovelAIRenderOverridesFields
                  value={draft.model.novelai.renderOverrides}
                  onChange={(nextOverrides) =>
                    patch({
                      novelai: {
                        ...draft.model.novelai,
                        ...(nextOverrides
                          ? { renderOverrides: nextOverrides }
                          : { renderOverrides: undefined }),
                      },
                    })
                  }
                />
              </fieldset>
            )}
            {(draft.model.generator === 'comfyui' || workflowError) && (
              <fieldset
                className="full control-grid illustration-preset-comfyui"
                aria-label={'ComfyUI 설정'}
              >
                <PromptSlotFields
                  generatorLabel="ComfyUI"
                  value={draft.model.comfyui}
                  prefixPlaceholder="예: masterpiece, best quality, score_7, @artist"
                  negativePlaceholder="예: worst quality, low quality, score_1, score_2, score_3"
                  onChange={(next) => patch({ comfyui: { ...draft.model.comfyui, ...next } })}
                />
                <label className="full">
                  {'워크플로 JSON (API 형식)'}{' '}
                  <textarea
                    aria-label={'ComfyUI 워크플로 JSON'}
                    data-workflow-editor
                    aria-invalid={workflowError ? true : undefined}
                    aria-describedby={workflowError ? `${editorId}-workflow-error` : undefined}
                    rows={10}
                    maxLength={ILLUSTRATION_WORKFLOW_MAX_CHARS}
                    value={draft.model.comfyui.workflow}
                    placeholder={'ComfyUI에서 내보낸 API 형식 JSON'}
                    onChange={(event) => {
                      setWorkflowError(null);
                      patch({
                        comfyui: {
                          ...draft.model.comfyui,
                          workflow: event.target.value,
                        },
                      });
                    }}
                  />
                  {workflowError && (
                    <small id={`${editorId}-workflow-error`} className="error">
                      {workflowError}
                    </small>
                  )}
                </label>
                <details className="full illustration-preset-disclosure">
                  <summary>{'워크플로 도움말'}</summary>
                  <div className="illustration-preset-help">
                    <p>
                      {`기본 자리표시자: ${'{{prompt}}'}, ${'{{negative}}'}, ${'{{seed}}'}, ${'{{width}}'}, ${'{{height}}'} · Risu 호환 자리표시자(${'{{risu_prompt}}'}, ${'{{risu_neg}}'})와 보조 시드(${'{{seed_2}}'})도 그대로 사용할 수 있어요.`}
                    </p>
                    <p>
                      {`참고 이미지 업로드: LoadImage 노드에 ${'{{ref_character}}'}, ${'{{ref_style}}'}, ${'{{ref_outfit}}'}를 넣으면 채팅에 등록된 참고 이미지를 ComfyUI /upload/image로 자동 올려 파일명을 채워요.`}
                    </p>
                    <p>
                      {
                        '상대 ComfyUI에도 같은 모델, LoRA, 커스텀 노드가 필요해요. 워크플로 내용은 그대로 내보내므로 직접 넣은 비밀값이나 개인 경로가 없는지 확인해 주세요.'
                      }
                    </p>
                  </div>
                </details>
              </fieldset>
            )}
            <div className="illustration-preset-actions illustration-preset-editor-actions full">
              <SaveButton
                type="button"
                label={'프리셋 저장'}
                aria-busy={operation === 'save'}
                disabled={!dirty || conflict || deleted}
                onClick={() => void save()}
              />
              {draft.id && (
                <button
                  type="button"
                  className="illustration-preset-copy-save"
                  aria-label={'사본으로 저장'}
                  title={'사본으로 저장'}
                  onClick={() => void save(true)}
                >
                  <Copy size={16} aria-hidden="true" />
                  {'사본 저장'}
                </button>
              )}
              <IconButton
                label={'편집기 닫기'}
                icon={X}
                onClick={() => {
                  if (dirty) setDiscard(true);
                  else setDraft(null);
                }}
              />
            </div>
          </fieldset>
        </section>
      )}

      <div className="illustration-preset-controls">
        <div className="illustration-preset-controls-row">
          <div
            className="illustration-segmented illustration-generator-filter"
            role="group"
            aria-label={'생성기 종류 필터'}
          >
            <button
              type="button"
              aria-pressed={generatorFilter === 'all'}
              onClick={() => setGeneratorFilter('all')}
            >
              <span>{'전체'}</span>
              <small>{presets.length}</small>
            </button>
            {ILLUSTRATION_PRESET_GENERATORS.map((generator) => (
              <button
                key={generator}
                type="button"
                aria-label={`${ILLUSTRATION_GENERATOR_META[generator].label} ${generatorCounts[generator]}개`}
                aria-pressed={generatorFilter === generator}
                onClick={() => setGeneratorFilter(generator)}
              >
                <span
                  className="illustration-generator-dot"
                  data-generator={generator}
                  aria-hidden="true"
                />
                <span className="illustration-gen-label-full" aria-hidden="true">
                  {ILLUSTRATION_GENERATOR_META[generator].label}
                </span>
                <span className="illustration-gen-label-short" aria-hidden="true">
                  {ILLUSTRATION_GENERATOR_META[generator].shortLabel}
                </span>
                <small aria-hidden="true">{generatorCounts[generator]}</small>
              </button>
            ))}
          </div>
          <div className="illustration-preset-controls-end">
            <div
              className="illustration-segmented illustration-view-mode"
              role="group"
              aria-label={'프리셋 모아보기 방식'}
            >
              <button
                type="button"
                aria-pressed={groupMode === 'folders'}
                onClick={() => changeGroupMode('folders')}
              >
                {'폴더별'}
              </button>
              <button
                type="button"
                aria-pressed={groupMode === 'generator'}
                onClick={() => changeGroupMode('generator')}
              >
                {'종류별'}
              </button>
              <button
                type="button"
                aria-pressed={groupMode === 'flat'}
                onClick={() => changeGroupMode('flat')}
              >
                {'순서대로'}
              </button>
            </div>
            <label className="illustration-preset-search">
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                aria-label={'삽화 프리셋 검색'}
                placeholder={'이름, NAI, ComfyUI, GPT 검색'}
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
              />
            </label>
          </div>
        </div>
      </div>

      <div className="illustration-folder-bar">
        <ScrollStrip
          className="illustration-folder-chips"
          role="group"
          aria-label={'삽화 프리셋 폴더'}
        >
          <button
            type="button"
            className="illustration-folder-chip"
            aria-pressed={folderFilter === 'all'}
            onClick={() => setFolderFilter('all')}
          >
            <span>{'전체 폴더'}</span>
            <small>
              {generatorFilter === 'all' ? presets.length : generatorCounts[generatorFilter]}
            </small>
          </button>
          {p.pinnedPresetIds.length > 0 && (
            <div
              className="illustration-folder-chip-slot"
              data-drop-target={folderDropTarget === 'pinned' ? 'true' : undefined}
              onDragOver={(event) => {
                const movingId = draggedPresetId.current;
                if (!movingId || pinnedSet.has(movingId)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                setFolderDropTarget('pinned');
              }}
              onDragLeave={(event) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                setFolderDropTarget((current) => (current === 'pinned' ? null : current));
              }}
              onDrop={(event) => {
                event.preventDefault();
                const movingId = draggedPresetId.current;
                clearDrag();
                if (movingId && !pinnedSet.has(movingId)) {
                  void mutateOrganization(
                    { action: 'toggle-pin', presetId: movingId, pinned: true },
                    '즐겨찾기에 추가했어요.'
                  );
                }
              }}
            >
              <button
                type="button"
                className="illustration-folder-chip"
                aria-pressed={folderFilter === 'pinned'}
                onClick={() => setFolderFilter('pinned')}
              >
                <Star size={13} className="illustration-chip-star" aria-hidden="true" />
                <span>{'즐겨찾기'}</span>
                <small>{folderCounts.pinned}</small>
              </button>
            </div>
          )}
          {folders.map((folder) => {
            const chipEdge = (event: DragEvent<HTMLElement>) => {
              const rect = event.currentTarget.getBoundingClientRect();
              return event.clientX < rect.left + rect.width / 2
                ? ('before' as const)
                : ('after' as const);
            };
            return (
              <div
                key={folder.id}
                className="illustration-folder-chip-slot"
                data-folder-id={folder.id}
                data-drop-target={folderDropTarget === folder.id ? 'true' : undefined}
                data-drop-position={
                  folderChipDrop?.id === folder.id ? folderChipDrop.edge : undefined
                }
                draggable={!busy && !dirty}
                onDragStart={(event) => {
                  if (busy || dirty) {
                    event.preventDefault();
                    return;
                  }
                  draggedFolderId.current = folder.id;
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', folder.title);
                }}
                onDragEnd={clearDrag}
                onDragOver={(event) => {
                  const movingId = draggedPresetId.current;
                  if (movingId) {
                    if ((p.presetFolders[movingId] ?? null) === folder.id) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    setFolderDropTarget(folder.id);
                    return;
                  }
                  if (!draggedFolderId.current || draggedFolderId.current === folder.id) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setFolderChipDrop({ id: folder.id, edge: chipEdge(event) });
                }}
                onDragLeave={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  setFolderDropTarget((current) => (current === folder.id ? null : current));
                  setFolderChipDrop((current) => (current?.id === folder.id ? null : current));
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  const movingId = draggedPresetId.current;
                  const movingFolder = draggedFolderId.current;
                  const edge = chipEdge(event);
                  clearDrag();
                  if (movingId) {
                    if (p.presetFolders[movingId] !== folder.id) {
                      void mutateOrganization(
                        { action: 'move-preset', presetId: movingId, folderId: folder.id },
                        `‘${folder.title}’ 폴더로 옮겼어요.`
                      );
                    }
                    return;
                  }
                  if (movingFolder && movingFolder !== folder.id) {
                    const ids = folders.map((item) => item.id);
                    const remaining = ids.filter((item) => item !== movingFolder);
                    const targetIndex = remaining.indexOf(folder.id);
                    const beforeId =
                      edge === 'before' ? folder.id : (remaining[targetIndex + 1] ?? null);
                    const nextIds = reorderIllustrationPresetIds(ids, movingFolder, beforeId);
                    if (nextIds.some((item, index) => item !== ids[index])) {
                      void mutateOrganization({ action: 'reorder-folders', folderIds: nextIds });
                    }
                  }
                }}
              >
                <button
                  type="button"
                  className="illustration-folder-chip"
                  aria-pressed={folderFilter === folder.id}
                  onClick={() => setFolderFilter(folder.id)}
                >
                  <Folder size={14} aria-hidden="true" />
                  <span title={folder.title}>{folder.title}</span>
                  <small>{folderCounts.counts[folder.id] ?? 0}</small>
                </button>
              </div>
            );
          })}
          {folders.length > 0 && (
            <div
              className="illustration-folder-chip-slot"
              data-drop-target={folderDropTarget === 'uncategorized' ? 'true' : undefined}
              onDragOver={(event) => {
                const movingId = draggedPresetId.current;
                if (!movingId || !p.presetFolders[movingId]) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                setFolderDropTarget('uncategorized');
              }}
              onDragLeave={(event) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                setFolderDropTarget((current) => (current === 'uncategorized' ? null : current));
              }}
              onDrop={(event) => {
                event.preventDefault();
                const movingId = draggedPresetId.current;
                clearDrag();
                if (movingId && p.presetFolders[movingId]) {
                  void mutateOrganization(
                    { action: 'move-preset', presetId: movingId, folderId: null },
                    '미분류로 옮겼어요.'
                  );
                }
              }}
            >
              <button
                type="button"
                className="illustration-folder-chip"
                aria-pressed={folderFilter === 'uncategorized'}
                onClick={() => setFolderFilter('uncategorized')}
              >
                <span>{'미분류'}</span>
                <small>{folderCounts.uncategorized}</small>
              </button>
            </div>
          )}
        </ScrollStrip>
        <IconButton
          icon={FolderPlus}
          label={'새 폴더 만들기'}
          className="secondary"
          disabled={busy || dirty || folders.length >= ILLUSTRATION_PRESET_MAX_FOLDERS}
          onClick={() => {
            setError(null);
            setFolderDialog({ folder: null, title: '' });
          }}
        />
      </div>

      {activeFolderObj && (
        <div className="illustration-active-folder-bar">
          <span className="illustration-active-folder-title">
            <Folder size={16} aria-hidden="true" />
            <strong>{activeFolderObj.title}</strong>
            <small>{`${filteredPresets.length}개`}</small>
          </span>
          <div className="illustration-active-folder-actions">
            <button
              type="button"
              className="secondary"
              disabled={busy || dirty}
              onClick={() => {
                setError(null);
                setFolderDialog({ folder: activeFolderObj, title: activeFolderObj.title });
              }}
            >
              {'이름 변경'}
            </button>
            <button
              type="button"
              className="secondary danger"
              disabled={busy || dirty}
              onClick={() => {
                setError(null);
                setDeletingFolder(activeFolderObj);
              }}
            >
              {'폴더 삭제'}
            </button>
          </div>
        </div>
      )}

      {presets.length === 0 ? (
        <div className="illustration-preset-empty">
          <p>{'표시할 삽화 프리셋이 없어요.'}</p>
          <div className="illustration-preset-empty-actions">
            <button
              type="button"
              className="primary"
              disabled={busy || dirty}
              onClick={() => edit()}
            >
              <Plus size={16} aria-hidden="true" />
              {'새 프리셋 만들기'}
            </button>
            {p.hideBuiltinDefault && (
              <button
                type="button"
                className="secondary"
                disabled={busy || dirty}
                onClick={() =>
                  void mutateOrganization(
                    { action: 'set-builtin-hidden', hidden: false },
                    "내장 '기본' 프리셋을 복원했어요."
                  )
                }
              >
                <RotateCcw size={16} aria-hidden="true" />
                {"내장 '기본' 프리셋 복원"}
              </button>
            )}
          </div>
        </div>
      ) : sections.length === 0 ? (
        <div className="illustration-preset-empty">
          {activeFolderObj && generatorFilter === 'all' && !searchQuery.trim() ? (
            <>
              <p>{'이 폴더에는 아직 삽화 프리셋이 없어요.'}</p>
              <div className="illustration-preset-empty-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={busy || dirty}
                  onClick={() => edit()}
                >
                  <Plus size={16} aria-hidden="true" />
                  {'새 프리셋 만들기'}
                </button>
                <button type="button" className="secondary" onClick={() => setFolderFilter('all')}>
                  {'전체 폴더 보기'}
                </button>
              </div>
            </>
          ) : (
            <>
              <p>{'조건에 맞는 삽화 프리셋이 없어요.'}</p>
              {filtersActive && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    setGeneratorFilter('all');
                    setFolderFilter('all');
                    setSearchQuery('');
                  }}
                >
                  {'필터 초기화'}
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="illustration-preset-sections" aria-label={'저장된 삽화 프리셋'}>
          {sections.map((section) => {
            const isFlat = effectiveGroupMode === 'flat';
            const collapsed = !isFlat && collapsedGroups.includes(section.key);
            const dropFolderId =
              section.kind === 'folder'
                ? section.folder!.id
                : section.kind === 'uncategorized' && effectiveGroupMode === 'folders'
                  ? 'uncategorized'
                  : null;
            const folderIndex = section.folder
              ? folders.findIndex((item) => item.id === section.folder?.id)
              : -1;

            return (
              <section
                key={section.key}
                className={`illustration-preset-section${isFlat ? ' is-flat' : ''}`}
                data-section-kind={section.kind}
                data-drop-target={
                  dropFolderId && folderDropTarget === `section:${dropFolderId}`
                    ? 'true'
                    : undefined
                }
                onDragOver={
                  dropFolderId
                    ? (event) => {
                        const movingId = draggedPresetId.current;
                        if (!movingId) return;
                        const targetFolder = dropFolderId === 'uncategorized' ? null : dropFolderId;
                        if ((p.presetFolders[movingId] ?? null) === targetFolder) return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = 'move';
                        setFolderDropTarget(`section:${dropFolderId}`);
                      }
                    : undefined
                }
                onDragLeave={
                  dropFolderId
                    ? (event) => {
                        if (event.currentTarget.contains(event.relatedTarget as Node | null))
                          return;
                        setFolderDropTarget((current) =>
                          current === `section:${dropFolderId}` ? null : current
                        );
                      }
                    : undefined
                }
                onDrop={
                  dropFolderId
                    ? (event) => {
                        if (!draggedPresetId.current) return;
                        event.preventDefault();
                        const movingId = draggedPresetId.current;
                        clearDrag();
                        const targetFolder = dropFolderId === 'uncategorized' ? null : dropFolderId;
                        if ((p.presetFolders[movingId] ?? null) !== targetFolder) {
                          void mutateOrganization({
                            action: 'move-preset',
                            presetId: movingId,
                            folderId: targetFolder,
                          });
                        }
                      }
                    : undefined
                }
              >
                {!isFlat && (
                  <div className="illustration-section-header">
                    <button
                      type="button"
                      className="illustration-section-toggle"
                      aria-expanded={!collapsed}
                      onClick={() => toggleGroupCollapse(section.key)}
                    >
                      <ChevronRight
                        size={16}
                        className="illustration-section-chevron"
                        aria-hidden="true"
                      />
                      {section.kind === 'folder' && <Folder size={15} aria-hidden="true" />}
                      {section.kind === 'generator' && section.generator && (
                        <span
                          className="illustration-generator-dot"
                          data-generator={section.generator}
                          aria-hidden="true"
                        />
                      )}
                      <span className="illustration-section-title">{section.title}</span>
                      <small className="illustration-section-count">{`${section.count}개`}</small>
                      {section.statusNote && (
                        <small
                          className={`illustration-section-status${section.statusReady === false ? ' is-warning' : ''}`}
                        >
                          {section.statusNote}
                        </small>
                      )}
                    </button>
                    {section.folder && (
                      <ActionMenu label={`${section.folder.title} 폴더 메뉴`} viewport>
                        <div className="action-menu-group">
                          <button
                            type="button"
                            disabled={busy || dirty}
                            onClick={() => {
                              setError(null);
                              setFolderDialog({
                                folder: section.folder!,
                                title: section.folder!.title,
                              });
                            }}
                          >
                            <Pencil size={16} aria-hidden="true" />
                            {'이름 변경'}
                          </button>
                          {folderIndex > 0 && (
                            <button
                              type="button"
                              disabled={busy || dirty}
                              onClick={() => moveFolderByOffset(section.folder!.id, -1)}
                            >
                              <ArrowUp size={16} aria-hidden="true" />
                              {'폴더 위로'}
                            </button>
                          )}
                          {folderIndex >= 0 && folderIndex < folders.length - 1 && (
                            <button
                              type="button"
                              disabled={busy || dirty}
                              onClick={() => moveFolderByOffset(section.folder!.id, 1)}
                            >
                              <ArrowDown size={16} aria-hidden="true" />
                              {'폴더 아래로'}
                            </button>
                          )}
                        </div>
                        <div className="action-menu-group">
                          <button
                            type="button"
                            className="danger"
                            disabled={busy || dirty}
                            onClick={() => {
                              setError(null);
                              setDeletingFolder(section.folder!);
                            }}
                          >
                            <Trash2 size={16} aria-hidden="true" />
                            {'폴더 삭제'}
                          </button>
                        </div>
                      </ActionMenu>
                    )}
                  </div>
                )}
                {!collapsed &&
                  (section.items.length > 0 ? (
                    <div className="illustration-preset-grid">
                      {section.items.map((preset, index) =>
                        renderPresetCard(preset, section, index)
                      )}
                    </div>
                  ) : (
                    <p className="illustration-folder-empty-hint">
                      {'프리셋을 이 폴더로 끌어다 놓거나 메뉴에서 옮길 수 있어요.'}
                    </p>
                  ))}
              </section>
            );
          })}
        </div>
      )}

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

      <Dialog
        open={!!folderDialog}
        title={folderDialog?.folder ? '폴더 이름 변경' : '새 폴더 만들기'}
        onClose={() => {
          if (!busy) setFolderDialog(null);
        }}
      >
        <form
          className="illustration-folder-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!folderDialog) return;
            const trimmed = folderDialog.title.trim();
            if (!trimmed) return;
            const current = folderDialog;
            void mutateOrganization(
              current.folder
                ? { action: 'rename-folder', folderId: current.folder.id, title: trimmed }
                : { action: 'create-folder', title: trimmed },
              current.folder ? '폴더 이름을 바꿨어요.' : `‘${trimmed}’ 폴더를 만들었어요.`
            ).then((ok) => {
              if (ok) setFolderDialog(null);
            });
          }}
        >
          <label>
            {'폴더 이름'}
            <input
              aria-label={'삽화 프리셋 폴더 이름'}
              value={folderDialog?.title ?? ''}
              maxLength={ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS}
              required
              autoFocus
              disabled={busy}
              placeholder={'예: 수채화, ComfyUI 실사'}
              onChange={(event) =>
                setFolderDialog((current) =>
                  current ? { ...current, title: event.target.value } : current
                )
              }
            />
          </label>
          {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => setFolderDialog(null)}
            >
              {'취소'}
            </button>
            <button
              type="submit"
              className="primary"
              disabled={busy || !folderDialog?.title.trim()}
            >
              {folderDialog?.folder ? '이름 저장' : '폴더 만들기'}
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={!!deletingFolder}
        title={'폴더 삭제'}
        role="alertdialog"
        variant="confirmation"
        onClose={() => {
          if (!busy) setDeletingFolder(null);
        }}
      >
        <p>{`‘${deletingFolder?.title ?? ''}’ 폴더를 삭제해요. 폴더 안의 프리셋은 삭제되지 않고 미분류로 옮겨져요.`}</p>
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        <div className="form-actions">
          <button type="button" autoFocus disabled={busy} onClick={() => setDeletingFolder(null)}>
            {'취소'}
          </button>
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => {
              if (!deletingFolder) return;
              const targetFolder = deletingFolder;
              void mutateOrganization(
                { action: 'delete-folder', folderId: targetFolder.id },
                `‘${targetFolder.title}’ 폴더를 삭제했어요.`
              ).then((ok) => {
                if (ok) setDeletingFolder(null);
              });
            }}
          >
            {'폴더 삭제'}
          </button>
        </div>
      </Dialog>

      <Dialog
        open={!!movingPreset}
        title={'폴더로 이동'}
        onClose={() => {
          if (!busy) setMovingPreset(null);
        }}
      >
        <form
          className="illustration-folder-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!movingPreset) return;
            const current = movingPreset;
            void action(async () => {
              let destFolderId: string | null = current.folderId || null;
              let destTitle = '미분류';
              let createdFolder = false;
              if (current.folderId === '__new__') {
                const title = current.newFolderTitle.trim();
                if (!title) return;
                const created = await postIllustrationPresetOrganization({
                  action: 'create-folder',
                  title,
                });
                destFolderId = created.folder?.id ?? null;
                destTitle = title;
                createdFolder = true;
              } else if (destFolderId) {
                destTitle = folderMap.get(destFolderId)?.title ?? '선택한 폴더';
              }
              try {
                await postIllustrationPresetOrganization({
                  action: 'move-preset',
                  presetId: current.preset.id,
                  folderId: destFolderId,
                });
              } catch (cause) {
                if (createdFolder) await refresh();
                throw cause;
              }
              await refresh();
              setMovingPreset(null);
              setNotice(destFolderId ? `‘${destTitle}’ 폴더로 옮겼어요.` : '미분류로 옮겼어요.');
            });
          }}
        >
          <p>{`‘${movingPreset ? illustrationPresetTitle(movingPreset.preset) : ''}’ 프리셋을 옮길 폴더를 골라 주세요.`}</p>
          <label>
            {'이동할 폴더'}
            <select
              aria-label={'프리셋 이동할 폴더'}
              value={movingPreset?.folderId ?? ''}
              disabled={busy}
              onChange={(event) =>
                setMovingPreset((current) =>
                  current ? { ...current, folderId: event.target.value } : current
                )
              }
            >
              <option value="">{'미분류'}</option>
              {folders.map((folder) => (
                <option key={folder.id} value={folder.id}>
                  {folder.title}
                </option>
              ))}
              {folders.length < ILLUSTRATION_PRESET_MAX_FOLDERS && (
                <option value="__new__">{'+ 새 폴더 만들어서 이동'}</option>
              )}
            </select>
          </label>
          {movingPreset?.folderId === '__new__' && (
            <label>
              {'새 폴더 이름'}
              <input
                aria-label={'이동할 새 폴더 이름'}
                value={movingPreset.newFolderTitle}
                maxLength={ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS}
                required
                autoFocus
                disabled={busy}
                onChange={(event) =>
                  setMovingPreset((current) =>
                    current ? { ...current, newFolderTitle: event.target.value } : current
                  )
                }
              />
            </label>
          )}
          {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => setMovingPreset(null)}
            >
              {'취소'}
            </button>
            <button
              type="submit"
              className="primary"
              disabled={
                busy ||
                (movingPreset?.folderId === '__new__' && !movingPreset.newFolderTitle.trim())
              }
            >
              {'이동'}
            </button>
          </div>
        </form>
      </Dialog>

      <SaveConflictDialog
        open={saveConflict}
        title={'삽화 프리셋 저장본 확인'}
        onClose={() => setSaveConflict(false)}
        readSaved={async () => {
          const value = (
            await api<IllustrationPresetCatalog>('/illustration-presets')
          ).presets.find((preset) => preset.id === draft?.id);
          if (!value) throw new UiError('저장본을 찾을 수 없어요. 현재 입력은 유지돼요.');
          return () => [
            { label: '이름', value: value.title },
            {
              label: '생성기',
              value: illustrationGeneratorLabels[value.generator],
            },
            { label: '설명', value: value.description },
            { label: '그림 지침', value: value.styleGuidance },
          ];
        }}
      />
      <Dialog
        open={discard}
        title={pendingSwitch ? '다른 프리셋 열기' : '프리셋 편집기 닫기'}
        role="alertdialog"
        variant="confirmation"
        onClose={() => {
          setDiscard(false);
          setPendingSwitch(null);
        }}
      >
        <p>{'저장하지 않은 편집 내용이 사라져요.'}</p>
        <DraftDiscardActions
          open={discard}
          onContinue={() => {
            setDiscard(false);
            setPendingSwitch(null);
          }}
          onDiscard={() => {
            const next = pendingSwitch;
            setPendingSwitch(null);
            setDiscard(false);
            setError(null);
            if (next) openEditorDraft(next.preset, next.copy);
            else setDraft(null);
          }}
          discardLabel={pendingSwitch ? '변경 내용 버리고 열기' : '변경 내용 버리고 닫기'}
        />
      </Dialog>
      <Dialog
        open={!!deleting}
        title={'삽화 프리셋 삭제'}
        role="alertdialog"
        variant="confirmation"
        onClose={() => {
          if (!busy) setDeleting(null);
        }}
      >
        <p>
          {`‘${deleting?.title ?? ''}’ 프리셋을 삭제해요. 이 항목을 선택한 봇과 채팅은 상위 설정을 따르고, 기본값이었다면 ${
            p.hideBuiltinDefault ? '기본값 지정이 해제돼요.' : '내장 프리셋으로 돌아가요.'
          }`}
        </p>
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        <div className="form-actions">
          <button type="button" autoFocus disabled={busy} onClick={() => setDeleting(null)}>
            {'취소'}
          </button>
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => {
              if (deleting)
                void action(async () => {
                  await api(
                    `/illustration-presets/${encodeURIComponent(deleting.id)}`,
                    { expectedRevision: deleting.revision },
                    'DELETE'
                  );
                  if (draft?.id === deleting.id) setDraft(null);
                  setDeleting(null);
                  await refresh();
                  setNotice('프리셋을 삭제했어요.');
                });
            }}
          >
            {'프리셋 삭제'}
          </button>
        </div>
      </Dialog>
    </section>
  );
}
