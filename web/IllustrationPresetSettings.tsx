import { UiError } from './ui-error.js';
import { copiedTitle } from './copy-title.js';

import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { TransientNotice } from './TransientNotice.js';
import { DraftDiscardActions } from './DraftDiscardActions.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Plus, Upload, Download, Copy, Trash2, Check, Pencil, RotateCcw, X } from 'lucide-react';
import {
  emptyIllustrationPreset,
  illustrationPresetDefinition,
  illustrationPresetFile,
  parseIllustrationPresetFile,
  resolveIllustrationPreset,
  validateIllustrationPreset,
  ILLUSTRATION_PRESET_FILE_MAX_BYTES,
  ILLUSTRATION_PRESET_TITLE_MAX_CHARS,
  ILLUSTRATION_WORKFLOW_MAX_CHARS,
  type IllustrationPreset,
  type IllustrationPresetCatalog,
  type IllustrationPresetDefinition,
  type IllustrationPresetScope,
  type IllustrationPresetGenerator,
  type IllustrationPromptSlotConfig,
} from '../core/illustration-presets.js';
import {
  ILLUSTRATION_ASPECT_SIZES,
  type IllustrationAspectMode,
  type IllustrationAspectSizeId,
  type IllustrationDirectingMode,
} from '../core/illustration-compiler.js';
import type { ComfyPromptCodec } from '../core/illustration-codecs.js';
import {
  NOVELAI_NOISE_SCHEDULES,
  NOVELAI_SAMPLERS,
  type NovelAIEffort,
  type NovelAINoiseSchedule,
  type NovelAIPresetRenderOverrides,
  type NovelAISampler,
  type NovelAIUcPreset,
} from '../core/novelai-settings.js';
import { SOURCE_TEXT_MAX_CHARS } from '../core/content-limits.js';
import type { Library } from '../core/product.js';
import type { IllustrationSettingsView } from '../core/illustration.js';
import { isModelSelectable } from './model-selection.js';
import { resourceEditorEndpoints } from '#contracts';
import { api, ApiError, callEndpoint, saveDownload } from './api.js';
import { toUiMessage } from './api-errors.js';
import { IllustrationError } from '../core/illustration-errors.js';
import { ValidationError } from '../core/validation-error.js';
import { Dialog } from './Dialog.js';
import { SaveConflictDialog } from './SaveConflictDialog.js';
import { ActionMenu } from './ActionMenu.js';
import { IconButton } from './IconButton.js';
import { SaveButton } from './SaveButton.js';
import { illustrationErrorUiMessage, illustrationGeneratorLabels } from './illustration-labels.js';
import { illustrationPresetText, illustrationPresetTitle } from './builtin-labels.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import './illustration-presets.css';
import './settings-layout.css';
import { queryKeys } from './lib/query-client.js';
import { parseJsonInput } from './json-input.js';
import { useAction } from './useAction.js';

type Draft = {
  id: string | null;
  revision?: number;
  model: IllustrationPresetDefinition;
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
  return (
    <>
      <label className="full">
        {'고정 긍정 앞부분 (품질·작가·복잡도)'}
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
        {'고정 긍정 뒷부분 (선택)'}
        <textarea
          aria-label={`${generatorLabel} 고정 긍정 뒷부분`}
          className="illustration-fixed-slot"
          rows={2}
          maxLength={4000}
          placeholder={'예: soft lighting, cinematic depth'}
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
            <option value="medium">{'보통 (Medium · 14스텝)'}</option>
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
  const [saveConflict, setSaveConflict] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLElement>(null);
  const [workflowError, setWorkflowError] = useState<string | null>(null);
  const editorId = useId();
  function resetEditorDetails() {
    setWorkflowError(null);
    editor.current?.querySelectorAll('details').forEach((details) => {
      details.open = false;
    });
  }
  const dirty = !!draft && JSON.stringify(draft.model) !== baseline;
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
    return action(async () => {
      const result = await callEndpoint(resourceEditorEndpoints.saveResource, {
        kind: 'illustration-preset',
        id: asCopy ? null : draft.id,
        expectedRevision: asCopy ? undefined : draft.revision,
        model,
      });
      const saved = result.saved as IllustrationPreset;
      const accepted = illustrationPresetDefinition(saved);
      setDraft({ id: saved.id, revision: saved.revision, model: accepted });
      setBaseline(JSON.stringify(accepted));
      setNotice(
        draft.id && !asCopy
          ? '저장했어요. 다음 생성부터 적용돼요.'
          : '저장했어요. 사용할 범위에 적용해 주세요.'
      );
      await refresh();
    }, !asCopy);
  }
  useSettingsSaveHandler(onSaveHandlerChange, () => save());
  function edit(preset?: IllustrationPreset, copy = false) {
    if (dirty) {
      setError('현재 편집을 저장하거나 닫은 뒤 다른 프리셋을 열어 주세요.');
      return;
    }
    resetEditorDetails();
    const isCopy = copy || !!preset?.id.startsWith('builtin:');
    const model = preset
      ? structuredClone(localizedDefinition(preset))
      : emptyIllustrationPreset('새 삽화 프리셋');
    if (preset && isCopy)
      model.title = copiedTitle(model.title, ILLUSTRATION_PRESET_TITLE_MAX_CHARS);
    setDraft({
      id: preset && !isCopy ? preset.id : null,
      revision: preset && !isCopy ? preset.revision : undefined,
      model,
    });
    setBaseline(preset && !isCopy ? JSON.stringify(model) : '');
    setError(null);
    setNotice(null);
    setImportNotice(null);
  }
  function patch(patch: Partial<IllustrationPresetDefinition>) {
    setDraft((current) =>
      current ? { ...current, model: { ...current.model, ...patch } } : current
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
      setDraft({ id: null, model });
      setBaseline('');
      setImportNotice('가져왔어요. 내용을 확인한 뒤 저장해 주세요.');
    });
  }
  useEffect(() => {
    if (catalog) onGeneratorChange?.(resolveIllustrationPreset(catalog, scope).generator);
  }, [catalog, scope, onGeneratorChange]);
  if (!catalog)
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
  const p = catalog.preferences;
  const selectedId =
    target === 'global'
      ? p.defaultPresetId
      : target === 'bot'
        ? p.botPresets[scope.botId ?? '']
        : p.chatPresets[scope.chatId ?? ''];
  const effective = resolveIllustrationPreset(catalog, scope);
  const modelRef =
    environment &&
    (effective.generator === 'codex'
      ? environment.codex.model
      : effective.generator === 'novelai'
        ? environment.novelai.promptModel
        : environment.comfyui.promptModel);
  const model = library.models.find((item) => item.id === modelRef?.id);
  const promptModelRef = effective.generator === 'codex' ? environment?.codex.promptModel : null;
  const promptModel = library.models.find((item) => item.id === promptModelRef?.id);
  const modelReady = !!model && isModelSelectable(model, library.models, library.connections);
  const promptModelReady =
    effective.generator !== 'codex' ||
    (!!promptModel && isModelSelectable(promptModel, library.models, library.connections));
  const codexConnection =
    model && library.connections.find((item) => item.id === model.connectionId);
  const readiness = !environment
    ? ''
    : !modelReady
      ? '사용할 모델을 선택해 주세요.'
      : !promptModelReady
        ? '프롬프트 모델을 선택해 주세요.'
        : effective.generator === 'codex' && codexConnection?.protocol !== 'codex-app-server-v1'
          ? 'Codex 모델을 선택해 주세요.'
          : effective.generator === 'comfyui' && !environment.comfyui.baseUrl.trim()
            ? 'ComfyUI 주소를 입력해 주세요.'
            : effective.generator === 'comfyui' && !effective.comfyui.workflow.trim()
              ? '프리셋에 ComfyUI 워크플로를 추가해 주세요.'
              : effective.generator === 'novelai' && !environment.novelaiTokenConfigured
                ? 'NovelAI 생성 환경에 Persistent API 토큰을 저장해 주세요.'
                : '';
  const conflict =
    !!draft?.id &&
    !!catalog.presets.find((item) => item.id === draft.id && item.revision !== draft.revision);
  const deleted = !!draft?.id && !catalog.presets.some((item) => item.id === draft.id);
  const choose = (presetId: string | null) =>
    action(async () => {
      await api('/illustration-presets/selection', {
        scope: target,
        targetId: target === 'bot' ? scope.botId : target === 'chat' ? scope.chatId : undefined,
        presetId,
        expectedRevision: p.revision,
      });
      await refresh();
      setNotice('프리셋을 변경했어요. 다음 생성부터 적용돼요.');
    });
  return (
    <section
      className="illustration-preset-settings illustration-settings"
      aria-label={'삽화 프리셋'}
    >
      <div className="illustration-preset-heading">
        <h3>{'프리셋'}</h3>
        <div className="illustration-preset-list-actions">
          <button
            className="primary"
            aria-label={'새 삽화 프리셋'}
            disabled={busy || dirty}
            onClick={() => edit()}
          >
            <Plus size={16} aria-hidden="true" /> {'새 프리셋'}{' '}
          </button>
          <button
            aria-label={'프리셋 가져오기'}
            disabled={busy || dirty}
            onClick={() => input.current?.click()}
          >
            <Upload size={16} aria-hidden="true" /> {'가져오기'}{' '}
          </button>
        </div>
      </div>
      <div className="illustration-preset-toolbar settings-group-body">
        <div className="settings-row">
          <div className="settings-row-copy">
            <span>{'적용 범위'}</span>
            {effective.id !== selectedId && (
              <small className="illustration-preset-effective">
                {`현재 적용: ${illustrationPresetTitle(effective)}`}
              </small>
            )}
          </div>
          <div className="settings-row-control">
            <select
              aria-label={'삽화 프리셋 적용 범위'}
              value={target}
              disabled={busy || dirty}
              onChange={(event) => setTarget(event.target.value as typeof target)}
            >
              <option value="global">{'기본값'}</option>
              {scope.botId && <option value="bot">{'현재 봇의 기본'}</option>}
              {scope.chatId && <option value="chat">{'현재 채팅만'}</option>}
            </select>
            {target !== 'global' && (
              <button disabled={busy || dirty || !selectedId} onClick={() => void choose(null)}>
                <RotateCcw size={16} aria-hidden="true" /> {'상위 설정 따르기'}{' '}
              </button>
            )}
          </div>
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
      <div className="illustration-preset-grid" aria-label={'저장된 삽화 프리셋'}>
        {catalog.presets.map((preset) => (
          <article
            className={`illustration-preset-card${selectedId === preset.id ? ' selected' : ''}`}
            key={preset.id}
          >
            <button
              className="illustration-preset-apply"
              aria-label={`${illustrationPresetTitle(preset)} 삽화 프리셋 적용`}
              aria-pressed={selectedId === preset.id}
              disabled={busy || dirty}
              onClick={() => void choose(preset.id)}
            >
              <div className="illustration-preset-title">
                <strong>{illustrationPresetTitle(preset)}</strong>
                {selectedId === preset.id && (
                  <span className="illustration-preset-selected">
                    <Check size={14} aria-hidden="true" /> {'선택됨'}{' '}
                  </span>
                )}
              </div>
              {!preset.id.startsWith('builtin:') && preset.description && (
                <span>{preset.description}</span>
              )}
              <small>
                {preset.generator === 'codex'
                  ? 'Codex, 공용 삽화 모델'
                  : preset.generator === 'novelai'
                    ? 'NovelAI, 공용 생성 환경'
                    : preset.comfyui.workflow.trim()
                      ? 'ComfyUI, 워크플로 포함'
                      : 'ComfyUI, 워크플로 설정 필요'}
              </small>
            </button>
            <div className="illustration-preset-actions">
              <IconButton
                className="secondary"
                disabled={busy || dirty}
                size={18}
                label={`${illustrationPresetTitle(preset)} 삽화 프리셋 편집`}
                title={
                  preset.id.startsWith('builtin:')
                    ? `${illustrationPresetTitle(preset)} 삽화 프리셋 복제 후 편집`
                    : undefined
                }
                icon={preset.id.startsWith('builtin:') ? Copy : Pencil}
                onClick={() => edit(preset)}
              />
              <ActionMenu label={`${illustrationPresetTitle(preset)} 프리셋 메뉴`} viewport>
                <div className="action-menu-group">
                  {!preset.id.startsWith('builtin:') && (
                    <button
                      disabled={busy || dirty}
                      aria-label={`${illustrationPresetTitle(preset)} 삽화 프리셋 복제`}
                      onClick={() => edit(preset, true)}
                    >
                      <Copy size={16} aria-hidden="true" /> {'복제'}{' '}
                    </button>
                  )}
                  <button
                    disabled={busy}
                    aria-label={`${illustrationPresetTitle(preset)} 삽화 프리셋 내보내기`}
                    onClick={() => {
                      void action(async () =>
                        saveDownload(
                          `${illustrationPresetTitle(preset)}.uimori-illustration.json`,
                          illustrationPresetFile(localizedDefinition(preset))
                        )
                      );
                    }}
                  >
                    <Download size={16} aria-hidden="true" /> {'내보내기'}{' '}
                  </button>
                </div>
                {!preset.id.startsWith('builtin:') && (
                  <div className="action-menu-group">
                    <button
                      disabled={busy || dirty}
                      className="danger"
                      aria-label={`${illustrationPresetTitle(preset)} 삽화 프리셋 삭제`}
                      onClick={() => {
                        setError(null);
                        setDeleting(preset);
                      }}
                    >
                      <Trash2 size={16} aria-hidden="true" /> {'삭제'}{' '}
                    </button>
                  </div>
                )}
              </ActionMenu>
            </div>
          </article>
        ))}
      </div>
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
                <option value="codex">{'Codex, ChatGPT 구독의 이미지 생성'}</option>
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
                <option value="standard">{'표준 (Standard · 문학적 기본 구도)'}</option>
                <option value="pov">{'1인칭 시점 (POV · 페르소나 시점)'}</option>
                <option value="ensemble">{'군상·다인물 (Ensemble · 인물 분리 강조)'}</option>
                <option value="comic">{'만화·말풍선 (Comic · 원문 대사 허용)'}</option>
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
                  prefixPlaceholder="예: year 2025, high complexity, artist:example"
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
                <label className="full">
                  {'프롬프트 코덱'}
                  <select
                    aria-label={'ComfyUI 프롬프트 코덱'}
                    value={draft.model.comfyui.promptCodec}
                    onChange={(event) =>
                      patch({
                        comfyui: {
                          ...draft.model.comfyui,
                          promptCodec: event.target.value as ComfyPromptCodec,
                        },
                      })
                    }
                  >
                    <option value="anima">
                      {'Anima (Qwen-3 · @작가 · 공백 태그 + 짧은 묘사)'}
                    </option>
                    <option value="anima-ilxl">
                      {'Anima + ILXL 2단계 (Anima + 순수 Danbooru 태그)'}
                    </option>
                    <option value="ilxl">{'ILXL / NoobAI (순수 Danbooru 태그 · artist:)'}</option>
                    <option value="natural">{'자연어 우선 (Flux · Qwen-Image · Z-Image)'}</option>
                    <option value="raw">{'원문 그대로 (Raw)'}</option>
                  </select>
                </label>
                <PromptSlotFields
                  generatorLabel="ComfyUI"
                  value={draft.model.comfyui}
                  prefixPlaceholder="예: masterpiece, best quality, score_7, safe, @artist"
                  negativePlaceholder="예: worst quality, low quality, score_1, score_2, score_3"
                  onChange={(next) => patch({ comfyui: { ...draft.model.comfyui, ...next } })}
                />
                {draft.model.comfyui.promptCodec === 'anima-ilxl' && (
                  <>
                    <label className="full">
                      {'2단계 ILXL 고정 긍정 앞부분 (선택)'}
                      <textarea
                        aria-label={'2단계 ILXL 고정 긍정 앞부분'}
                        className="illustration-fixed-slot"
                        rows={2}
                        maxLength={4000}
                        placeholder="예: masterpiece, best quality, newest, artist:example"
                        value={draft.model.comfyui.ilxlPositivePrefix}
                        onChange={(event) =>
                          patch({
                            comfyui: {
                              ...draft.model.comfyui,
                              ilxlPositivePrefix: event.target.value,
                            },
                          })
                        }
                      />
                    </label>
                    <label className="full">
                      {'2단계 ILXL 고정 네거티브 (선택)'}
                      <textarea
                        aria-label={'2단계 ILXL 고정 네거티브'}
                        className="illustration-fixed-slot"
                        rows={2}
                        maxLength={4000}
                        placeholder="예: lowres, bad anatomy, worst quality, text, watermark"
                        value={draft.model.comfyui.ilxlNegative}
                        onChange={(event) =>
                          patch({
                            comfyui: {
                              ...draft.model.comfyui,
                              ilxlNegative: event.target.value,
                            },
                          })
                        }
                      />
                    </label>
                  </>
                )}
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
                      {`기본 자리표시자: ${'{{prompt}}'}, ${'{{negative}}'}, ${'{{seed}}'}, ${'{{width}}'}, ${'{{height}}'} · Risu 삽화모듈 워크플로(${'{{risu_prompt}}'}, ${'{{risu_neg}}'})도 수정 없이 바로 사용할 수 있어요.`}
                    </p>
                    <p>
                      {`Anima + ILXL 2단계 워크플로: ${'{{prompt_anima}}'}, ${'{{prompt_ilxl}}'}, ${'{{negative_ilxl}}'}, ${'{{seed_2}}'}, ${'{{tags}}'}, ${'{{natural}}'}를 각각 1·2단계 인코더와 샘플러에 넣을 수 있어요.`}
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
                  className="illustration-preset-copy-save"
                  aria-label={'사본으로 저장'}
                  title={'사본으로 저장'}
                  onClick={() => void save(true)}
                >
                  <Copy size={16} aria-hidden="true" /> {'사본 저장'}{' '}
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
        title={'프리셋 편집기 닫기'}
        role="alertdialog"
        variant="confirmation"
        onClose={() => setDiscard(false)}
      >
        <p>{'저장하지 않은 편집 내용이 사라져요.'}</p>
        <DraftDiscardActions
          open={discard}
          onContinue={() => setDiscard(false)}
          onDiscard={() => {
            setDraft(null);
            setDiscard(false);
            setError(null);
          }}
          discardLabel={'변경 내용 버리고 닫기'}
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
        <p>{`‘${deleting?.title ?? ''}’ 프리셋을 삭제해요. 이 항목을 선택한 봇과 채팅은 상위 설정을 따르고, 기본값이었다면 내장 프리셋으로 돌아가요.`}</p>
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        <div className="form-actions">
          <button autoFocus disabled={busy} onClick={() => setDeleting(null)}>
            {'취소'}
          </button>
          <button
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
