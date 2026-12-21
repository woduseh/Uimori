import { deletionEndpoints, promptEndpoints, providerEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import {
  type SetStateAction,
  useEffect,
  useEffectEvent,
  useReducer,
  useRef,
  useState,
} from 'react';
import { RESOURCE_TITLE_MAX_CHARS } from '../../../core/content-limits.js';
import { JEV_PROVIDER_DEFINITION, jevRegistered } from '../../../core/jev-provider.js';
import type {
  Connection,
  Library,
  LibraryConnection,
  ModelPreset,
  ModelWorkspace,
  ProviderProtocol,
} from '../../../core/product.js';
import { providerDefinition } from '../../../core/provider-definitions.js';
import { parseVertexEndpoint, vertexModelsEndpoint } from '../../../core/vertex-location.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { providerLabel } from '../library/builtin-labels.js';
import { usePromptWorkspace } from '../library/usePromptWorkspace.js';
import { copiedTitle } from '../story/copy-title.js';
import { queryKeys } from '../../lib/query-client.js';
import { UiError } from '../../lib/ui-error.js';
import { DeleteButton } from '../../ui/DeleteButton.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
  type SettingsSaveRegistration,
  useSettingsSaveHandler,
} from '../settings/useSettingsSaveHandler.js';
import { useTestMode } from '../../lib/useTestMode.js';
import { isModelSelectable } from './model-selection.js';
import { ModelWorkspaceEditor } from './ModelWorkspaceEditor.js';
import { ProviderConnectionsSection } from './ProviderConnectionsSection.js';
import { ProviderModelsSection } from './ProviderModelsSection.js';
import { useProviderModelTests } from './ProviderModelTest.js';
import {
  ProviderDetailDrawer,
  ProviderDiscardDialog,
  type ProviderScreen,
  ProviderWorkspaceHeader,
} from './ProviderWorkspaceChrome.js';
import {
  type ConnectionDraft,
  filterProviderCatalog,
  connectionDraft,
  connectionPayload,
  editableModelBody,
  initialConnection,
  initialProviderEditorState,
  providerEditorReducer,
  providerTextMatches as matches,
} from './provider-editor-state.js';
import {
  type ModelDraft,
  initialModel,
  modelDraft,
  modelDraftError,
  modelPayload,
  selectModelConnection,
} from './provider-model-draft.js';
import { useProviderDisplayOrder } from './useProviderDisplayOrder.js';
import './ProviderManagement.css';
import '../../ui/settings-actions.css';

async function savedOrDeleted<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (caught) {
    if (caught instanceof ApiError && caught.code === 'LIBRARY_ITEM_DELETED') return null;
    throw caught;
  }
}

export type ProviderDetailRequest =
  | { kind: 'model'; id: string }
  | { kind: 'new-model' }
  | { kind: 'providers' }
  | { kind: 'roles'; preserveFocus?: boolean }
  | { kind: 'models' }
  | { kind: 'connections' };

export function initialModelWorkspaceScreen({
  detailRequest,
  connectionsCount,
  modelsCount,
}: {
  detailRequest?: ProviderDetailRequest | null;
  connectionsCount: number;
  modelsCount: number;
}): ProviderScreen {
  if (detailRequest?.kind === 'providers') return 'providers';
  if (detailRequest?.kind === 'new-model') return connectionsCount === 0 ? 'providers' : 'model';
  if (detailRequest?.kind === 'model') return 'model';
  if (detailRequest?.kind === 'roles') return 'roles';
  if (detailRequest?.kind === 'connections')
    return connectionsCount === 0 ? 'providers' : 'connections';
  if (detailRequest?.kind === 'models') return connectionsCount === 0 ? 'providers' : 'models';
  if (connectionsCount === 0) return 'providers';
  if (modelsCount === 0) return 'models';
  return 'roles';
}

const detailScreens: ProviderScreen[] = ['providers', 'connection', 'model', 'jev'];

export function ConnectionEditor({
  library,
  reload,
  onError,
  onDirtyChange,
  onSaveHandlerChange,
  onModelDirtyChange,
  onModelSaveHandlerChange,
  detailRequest,
  onDetailRequestHandled,
}: {
  library: Library;
  reload: () => Promise<void>;
  onError: (error: string | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onModelDirtyChange?: (dirty: boolean) => void;
  onModelSaveHandlerChange?: SettingsSaveRegistration;
  detailRequest?: ProviderDetailRequest | null;
  onDetailRequestHandled?: () => void;
}) {
  const testMode = useTestMode();
  const modelTests = useProviderModelTests();
  const { workspace: promptWorkspace, refresh: refreshPromptWorkspace } = usePromptWorkspace();
  const defaultMainModelId = promptWorkspace?.modelRoutes.main?.id ?? null;
  const hasDefaultMainModel = Boolean(
    defaultMainModelId &&
      library.models.some(
        (item) =>
          item.id === defaultMainModelId &&
          isModelSelectable(item, library.models, library.connections)
      )
  );
  const [query, setQuery] = useState('');
  const [screen, setScreen] = useState<ProviderScreen>(() =>
    initialModelWorkspaceScreen({
      detailRequest,
      connectionsCount: library.connections.length,
      modelsCount: library.models.length,
    })
  );
  const [assignAsMain, setAssignAsMain] = useState(() => !hasDefaultMainModel);
  const assignAsMainTouched = useRef(false);
  const [modelSection, setModelSection] = useState<'basic' | 'advanced'>('basic');
  const [expandedModelGroups, setExpandedModelGroups] = useState<Set<string>>(() => new Set());
  const heading = useRef<HTMLDivElement>(null);
  const returnItem = useRef<{ screen: 'models' | 'connections'; id: string } | undefined>(
    undefined
  );

  function navigate(next: ProviderScreen, options?: { focus?: boolean }) {
    setDiscard(undefined);
    setScreen(next);
    if (detailScreens.includes(next) || options?.focus === false) return;
    requestAnimationFrame(() => {
      const selected = returnItem.current;
      const target =
        selected?.screen === next
          ? heading.current
              ?.closest('section')
              ?.querySelector<HTMLButtonElement>(
                `button[data-provider-id="${CSS.escape(selected.id)}"]`
              )
          : undefined;
      if (target?.checkVisibility()) {
        target.scrollIntoView({ block: 'nearest' });
        target.focus({ preventScroll: true });
        return;
      }
      heading.current?.scrollIntoView({ block: 'start' });
      heading.current?.focus({ preventScroll: true });
    });
  }

  const [drafts, dispatchDraft] = useReducer(
    providerEditorReducer,
    undefined,
    initialProviderEditorState
  );
  const {
    value: connection,
    editing: editingConnection,
    baseline: connectionBaseline,
    started: connectionStarted,
  } = drafts.connection;
  const {
    value: model,
    editing: editingModel,
    baseline: modelBaseline,
    started: modelStarted,
  } = drafts.model;
  const seenInLibrary = useRef(new Set<string>());
  const [confirmedDeleted, setConfirmedDeleted] = useState<string | null>(null);
  useEffect(() => {
    for (const item of library.connections) seenInLibrary.current.add(`connection:${item.id}`);
    for (const item of library.models) seenInLibrary.current.add(`model:${item.id}`);
  }, [library]);
  const deletedElsewhere = (
    kind: 'connection' | 'model',
    editing: { id: string } | undefined,
    list: readonly { id: string }[]
  ) =>
    !!editing &&
    !list.some((item) => item.id === editing.id) &&
    (seenInLibrary.current.has(`${kind}:${editing.id}`) ||
      confirmedDeleted === `${kind}:${editing.id}`);
  const connectionDeleted = deletedElsewhere('connection', editingConnection, library.connections);
  const modelDeleted = deletedElsewhere('model', editingModel, library.models);
  const connectionDirty = connectionStarted && JSON.stringify(connection) !== connectionBaseline;
  const modelDirty = modelStarted && JSON.stringify(model) !== modelBaseline;
  const setConnection = (update: SetStateAction<ConnectionDraft>) =>
    dispatchDraft({ type: 'connection.change', update });
  const setModel = (update: SetStateAction<ModelDraft>) =>
    dispatchDraft({ type: 'model.change', update });
  const conflict = drafts.conflict;
  const setConflict = (kind: typeof conflict) => dispatchDraft({ type: 'conflict', kind });
  const [discard, setDiscard] = useState<{ kind: 'connection' | 'model'; proceed: () => void }>();
  function replaceDraft(kind: 'connection' | 'model', proceed: () => void) {
    if (kind === 'connection' ? connectionDirty : modelDirty) setDiscard({ kind, proceed });
    else proceed();
  }

  const [uploadingCredential, setUploadingCredential] = useState(false);
  const [jevReturn, setJevReturn] = useState<'models' | 'connections'>('connections');
  const jevQuery = useQuery({
    queryKey: queryKeys.jev,
    queryFn: ({ signal }) => callEndpoint(providerEndpoints.readJev, {}, signal),
    retry: 0,
  });
  const jevStatus = jevQuery.data ?? null;
  const jevListError = jevQuery.isError;
  const hasJev = jevRegistered(jevStatus);
  function openJev(from: 'models' | 'connections' = 'connections') {
    setJevReturn(from);
    navigate('jev');
  }
  const [jevDirty, setJevDirty] = useState(false);
  const [jevBusy, setJevBusy] = useState(false);
  const [operation, setOperation] = useState<'connection-save' | 'model-save' | 'other' | null>(
    null
  );
  const [message, setMessage] = useState<string | null>(null);
  const [refreshWarning, setRefreshWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const operationBusy = operation !== null;
  const busy = operationBusy || uploadingCredential || jevBusy;
  const dirty = busy || jevDirty || connectionDirty || modelDirty;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const operationLock = useRef(false);
  const jevSave = useRef<(() => Promise<boolean>) | null>(null);
  const connectionForm = useRef<HTMLFormElement>(null);
  const modelForm = useRef<HTMLFormElement>(null);
  const chosen = library.connections.find((item) => item.id === model.connectionRef);
  const filter = query.trim().toLocaleLowerCase();

  function modelGroupOpen(groupKey: string) {
    return !!filter || expandedModelGroups.has(groupKey);
  }
  function toggleModelGroup(groupKey: string, open: boolean) {
    if (filter) return;
    setExpandedModelGroups((current) => {
      if (current.has(groupKey) === open) return current;
      const next = new Set(current);
      if (open) next.add(groupKey);
      else next.delete(groupKey);
      return next;
    });
  }

  const jevMatches =
    hasJev &&
    matches(
      filter,
      JEV_PROVIDER_DEFINITION.label,
      JEV_PROVIDER_DEFINITION.modelLabel,
      JEV_PROVIDER_DEFINITION.modelId,
      '판단'
    );
  const { connections, modelCounts, modelGroups, filteredModelsCount } = filterProviderCatalog(
    library.connections,
    library.models,
    filter
  );

  async function deletedConnection(item: LibraryConnection) {
    if (editingConnection?.id === item.id && screen === 'connection') navigate('connections');
    dispatchDraft({ type: 'connection.deleted', id: item.id });
    setError(null);
    onError(null);
    setMessage(`${item.title} 프로바이더를 삭제했어요.`);
    await reload();
  }
  async function deletedModel(item: ModelPreset) {
    if (editingModel?.id === item.id && screen === 'model') navigate('models');
    dispatchDraft({ type: 'model.deleted', id: item.id });
    setConflict(null);
    setError(null);
    onError(null);
    setMessage(`${item.title} 모델 프리셋을 삭제했어요.`);
    await reload();
  }
  const deleteConnection = (item: LibraryConnection) => (
    <DeleteButton
      endpoint={deletionEndpoints.deleteConnection}
      params={{ id: item.id }}
      revision={item.revision}
      title={item.title}
      label={'프로바이더 삭제'}
      description={
        '이 프로바이더와 소속 모델을 목록에서 제거하고 역할별 모델의 현재 선택을 해제해요. 이후 호출은 차단되며 서버 인증 파일과 과거 실행 기록은 유지돼요.'
      }
      disabled={busy}
      onDeleted={() => deletedConnection(item)}
      onError={onError}
    />
  );
  const deleteModel = (item: ModelPreset, iconOnly = false) => (
    <DeleteButton
      endpoint={deletionEndpoints.deleteModelPreset}
      params={{ id: item.id }}
      revision={item.revision}
      title={item.title}
      label={'모델 삭제'}
      iconOnly={iconOnly}
      description={
        '삭제하면 역할별 모델에서 해제되고, 이 모델을 쓰던 보조 에이전트도 해제돼요. 과거 실행 기록의 모델 정보는 유지돼요.'
      }
      disabled={busy}
      onDeleted={() => deletedModel(item)}
      onError={onError}
    />
  );

  async function perform(
    work: () => Promise<void>,
    scope: 'connection' | 'model' | 'status' = 'status',
    saveAttempt = false
  ) {
    if (operationLock.current) return false;
    operationLock.current = true;
    setOperation(saveAttempt && scope !== 'status' ? `${scope}-save` : 'other');
    setError(null);
    onError(null);
    setMessage(null);
    setRefreshWarning(null);
    try {
      await work();
      try {
        await reload();
      } catch (caught) {
        const warning = `작업은 완료됐어요. 목록을 다시 불러오지 못했어요. ${toUiMessage(caught, '목록 조회 실패')}`;
        setMessage(null);
        setRefreshWarning(warning);
        onError(warning);
      }
      return true;
    } catch (caught) {
      let detail = toUiMessage(caught, '작업을 완료하지 못했어요.');
      if (caught instanceof ApiError && caught.code === 'REVISION_CONFLICT' && scope !== 'status') {
        setConflict(scope);
        if (saveAttempt && scope === 'connection' && editingConnection) {
          const current = await savedOrDeleted(
            callEndpoint(providerEndpoints.readConnection, {
              id: editingConnection.id,
            }) as Promise<Connection>
          ).catch(() => editingConnection);
          if (!current) {
            setConfirmedDeleted(`connection:${editingConnection.id}`);
            detail = '이 프로바이더는 다른 화면에서 삭제됐어요.';
          }
        } else if (saveAttempt && scope === 'model' && editingModel) {
          const current = await savedOrDeleted(
            callEndpoint(providerEndpoints.readModel, {
              id: editingModel.id,
            }) as Promise<ModelPreset>
          ).catch(() => editingModel);
          if (!current) {
            setConfirmedDeleted(`model:${editingModel.id}`);
            detail = '이 모델은 다른 화면에서 삭제됐어요.';
          }
        }
      }
      setError(detail);
      onError(detail);
      await reload().catch(() => undefined);
      return false;
    } finally {
      operationLock.current = false;
      setOperation(null);
    }
  }

  const displayOrder = useProviderDisplayOrder({
    library,
    hasJev,
    busy,
    filter,
    perform,
    onMessage: setMessage,
  });

  function showConnection(item: LibraryConnection, copy = false, approved = false) {
    if (!approved) {
      replaceDraft('connection', () => showConnection(item, copy, true));
      return;
    }
    const next = {
      ...connectionDraft(item),
      ...(copy ? { title: copiedTitle(item.title, RESOURCE_TITLE_MAX_CHARS), enabled: false } : {}),
    };
    dispatchDraft({ type: 'connection.open', value: next, editing: copy ? undefined : item, copy });
    setError(null);
    onError(null);
    returnItem.current = { screen: 'connections', id: item.id };
    navigate('connection');
  }
  useEffect(() => {
    if (screen === 'model' && !editingModel && !assignAsMainTouched.current) {
      setAssignAsMain(!hasDefaultMainModel);
    }
  }, [screen, editingModel, hasDefaultMainModel]);

  async function showModel(item: ModelPreset, copy = false, approved = false) {
    if (!approved && modelDirty) {
      setDiscard({
        kind: 'model',
        proceed: () => {
          void perform(() => showModel(item, copy, true), 'model');
        },
      });
      return;
    }
    const next = {
      ...modelDraft(item),
      ...(copy ? { title: copiedTitle(item.title, RESOURCE_TITLE_MAX_CHARS) } : {}),
    };
    dispatchDraft({ type: 'model.open', value: next, editing: copy ? undefined : item, copy });
    assignAsMainTouched.current = false;
    setAssignAsMain(copy ? !hasDefaultMainModel : false);
    setModelSection('basic');
    returnItem.current = { screen: 'models', id: item.id };
    navigate('model');
  }
  function startModelFor(item: LibraryConnection) {
    const next = selectModelConnection(initialModel(), item);
    dispatchDraft({ type: 'model.open', value: next });
    assignAsMainTouched.current = false;
    setAssignAsMain(!hasDefaultMainModel);
    setModelSection('basic');
    navigate('model');
  }
  async function saveConnection(
    body: Record<string, unknown>,
    id?: string,
    fromForm = true,
    leave = false
  ) {
    const saved = (
      id
        ? await callEndpoint(providerEndpoints.updateConnection, { id, ...body })
        : await callEndpoint(providerEndpoints.createConnection, body)
    ) as Connection;
    if (fromForm) {
      dispatchDraft({ type: 'connection.open', value: connectionDraft(saved), editing: saved });
      if (!id && !leave) {
        replaceDraft('model', () => startModelFor(saved));
      }
    }
    setMessage(
      `${saved.title} ${String(id ? 'updated' : 'created') === 'updated' ? '프로바이더 변경 저장됨' : '프로바이더 등록됨'}`
    );
  }
  async function saveModel(
    body: Record<string, unknown>,
    id?: string,
    fromForm = true,
    leave = false
  ) {
    const saved = (
      id
        ? await callEndpoint(providerEndpoints.updateModel, { id, ...body })
        : await callEndpoint(providerEndpoints.createModel, body)
    ) as ModelPreset;
    let assignedMain = false;
    const connectionEnabled =
      library.connections.find((item) => item.id === saved.connectionId)?.enabled ??
      chosen?.enabled ??
      false;
    if (fromForm && assignAsMain && saved.enabled !== false && connectionEnabled) {
      const current = (await callEndpoint(promptEndpoints.readModelWorkspace)) as ModelWorkspace;
      await callEndpoint(promptEndpoints.updateModelWorkspace, {
        expectedRevision: current.revision,
        routes: { ...current.routes, main: { id: saved.id } },
        judgment: current.judgment,
        judgmentPricing: current.judgmentPricing ?? [],
        mainJudgmentEnabled: current.mainJudgmentEnabled === true,
        mainJudgmentThreshold: current.mainJudgmentThreshold,
        titleModel: current.titleModel ?? null,
        helperModel: current.helperModel ?? null,
        illustrationPromptModel: current.illustrationPromptModel ?? null,
        contextModel: current.contextModel ?? null,
        scriptModel: current.scriptModel ?? null,
        translationPolicy: current.translationPolicy,
      });
      assignedMain = true;
      await refreshPromptWorkspace();
    }
    if (fromForm) {
      dispatchDraft({ type: 'model.open', value: modelDraft(saved), editing: saved });
      assignAsMainTouched.current = false;
      setAssignAsMain(false);
      returnItem.current = { screen: 'models', id: saved.id };
      if (!leave) navigate('models');
    }
    const baseMessage = `${saved.title} ${id ? '모델 변경 저장됨' : '모델 프리셋 등록됨'}`;
    setMessage(assignedMain ? `${baseMessage}, 기본 본문 모델로 지정했어요.` : baseMessage);
  }
  async function catalog(item: LibraryConnection) {
    const result = (await callEndpoint(providerEndpoints.refreshConnectionCatalog, {
      id: item.id,
    })) as Connection;
    if (result.catalogError)
      throw new UiError(
        '모델 목록을 확인하지 못했어요. 마지막 저장 목록과 수동 모델 ID를 유지해요.'
      );
    setMessage('모델 목록 조회 완료');
  }
  function statusConnection(item: LibraryConnection) {
    const body = {
      ...connectionPayload(connectionDraft(item)),
      enabled: !item.enabled,
      expectedRevision: item.revision,
    };
    void perform(() => saveConnection(body, item.id, false));
  }
  function moveVertexLocation(item: ModelPreset, location: string) {
    const target = library.connections.find((candidate) => candidate.id === item.connectionId);
    const endpoint = target && parseVertexEndpoint(target.endpoint);
    if (!target || !endpoint) return;
    const body = {
      ...connectionPayload({
        ...connectionDraft(target),
        endpoint: vertexModelsEndpoint(endpoint.projectId, location),
      }),
      expectedRevision: target.revision,
    };
    void perform(() => saveConnection(body, target.id, false));
  }
  function statusModel(item: ModelPreset) {
    void perform(() =>
      saveModel(editableModelBody(item, { enabled: item.enabled === false }), item.id, false)
    );
  }
  async function latest(kind: 'connection' | 'model') {
    if (kind === 'connection' && editingConnection) {
      const value = (await callEndpoint(providerEndpoints.readConnection, {
        id: editingConnection.id,
      })) as Connection;
      if (!value) throw new UiError('프로바이더를 찾지 못했어요.');
      showConnection(value, false, true);
    }
    if (kind === 'model' && editingModel) {
      const value = (await callEndpoint(providerEndpoints.readModel, {
        id: editingModel.id,
      })) as ModelPreset;
      if (!value) throw new UiError('모델을 찾지 못했어요.');
      await showModel(value, false, true);
    }
    setMessage('최신 저장 내용으로 편집 초안을 교체했어요.');
  }
  function newConnection() {
    navigate('providers');
  }
  function startProvider(protocol: ProviderProtocol, approved = false) {
    if (!approved) {
      replaceDraft('connection', () => startProvider(protocol, true));
      return;
    }
    const template = providerDefinition(protocol);
    const next = {
      ...initialConnection(),
      protocol,
      title: protocol === 'fixture-sse-v1' ? '' : providerLabel(protocol),
      endpoint: template.endpointDefault,
      credentialRef: '',
      enabled: protocol !== 'fixture-sse-v1',
    };
    dispatchDraft({ type: 'connection.open', value: next });
    setError(null);
    onError(null);
    navigate('connection');
  }
  function newModel(approved = false) {
    if (!approved) {
      replaceDraft('model', () => newModel(true));
      return;
    }
    const linked =
      chosen ?? library.connections.find((item) => item.enabled) ?? library.connections[0];
    const next = linked ? selectModelConnection(initialModel(), linked) : initialModel();
    dispatchDraft({ type: 'model.open', value: next });
    assignAsMainTouched.current = false;
    setAssignAsMain(!hasDefaultMainModel);
    setError(null);
    setModelSection('basic');
    navigate('model');
  }

  async function submitConnection(leave = false): Promise<boolean> {
    if (busy) return false;
    if (!connectionForm.current?.checkValidity()) {
      setScreen('connection');
      requestAnimationFrame(() => connectionForm.current?.reportValidity());
      return false;
    }
    const body = {
      ...connectionPayload(connection),
      ...(editingConnection ? { expectedRevision: editingConnection.revision } : {}),
    };
    return perform(
      () => saveConnection(body, editingConnection?.id, true, leave),
      'connection',
      true
    );
  }
  async function submitModel(leave = false): Promise<boolean> {
    if (busy || !modelForm.current) return false;
    const invalid = modelForm.current.querySelector<HTMLInputElement | HTMLSelectElement>(
      'input:invalid,select:invalid,textarea:invalid'
    );
    if (invalid) {
      setScreen('model');
      const section = invalid.closest<HTMLElement>('[data-model-section]')?.dataset.modelSection;
      setModelSection((section as typeof modelSection) || 'basic');
      for (
        let parent: HTMLElement | null = invalid.parentElement;
        parent && parent !== modelForm.current;
        parent = parent.parentElement
      )
        if (parent instanceof HTMLDetailsElement) parent.open = true;
      requestAnimationFrame(() => {
        invalid.focus();
        invalid.reportValidity();
      });
      return false;
    }
    if (!chosen) return false;
    const optionError = modelDraftError(model, chosen);
    if (optionError) {
      setScreen('model');
      setModelSection('advanced');
      setError(optionError);
      onError(optionError);
      requestAnimationFrame(() =>
        modelForm.current
          ?.querySelector<HTMLElement>('[data-model-section="advanced"]')
          ?.scrollIntoView({ block: 'nearest' })
      );
      return false;
    }
    const body = {
      ...modelPayload(model, chosen),
      ...(editingModel ? { expectedRevision: editingModel.revision } : {}),
    };
    return perform(() => saveModel(body, editingModel?.id, true, leave), 'model', true);
  }

  const savePending = async (): Promise<boolean> => {
    if (busy) return false;
    if (connectionDirty && !(await submitConnection(true))) return false;
    if (modelDirty && !(await submitModel(true))) return false;
    if (jevDirty && !(await jevSave.current?.())) return false;
    return true;
  };
  useSettingsSaveHandler(onSaveHandlerChange, savePending);

  const handledRequest = useRef<ProviderDetailRequest | null>(null);
  const handleDetailRequest = useEffectEvent((request: ProviderDetailRequest) => {
    onDetailRequestHandled?.();
    if (request.kind === 'providers') {
      newConnection();
      return;
    }
    if (request.kind === 'new-model') {
      if (library.connections.length === 0) newConnection();
      else newModel();
      return;
    }
    if (request.kind === 'roles') {
      navigate('roles', { focus: !request.preserveFocus });
      return;
    }
    if (request.kind === 'models') {
      navigate(library.connections.length === 0 ? 'providers' : 'models');
      return;
    }
    if (request.kind === 'connections') {
      navigate(library.connections.length === 0 ? 'providers' : 'connections');
      return;
    }
    const target = library.models.find((item) => item.id === request.id);
    if (!target) {
      setError('선택한 모델 프리셋을 찾을 수 없어요.');
      return;
    }
    if (editingModel?.id === target.id) navigate('model');
    else void showModel(target);
  });
  useEffect(() => {
    if (!detailRequest) {
      handledRequest.current = null;
      return;
    }
    if (busy || handledRequest.current === detailRequest) return;
    handledRequest.current = detailRequest;
    handleDetailRequest(detailRequest);
  }, [detailRequest, busy]);

  const detailTitle =
    screen === 'providers'
      ? '프로바이더 추가'
      : screen === 'jev'
        ? JEV_PROVIDER_DEFINITION.label
        : screen === 'connection'
          ? (editingConnection?.title ??
            (drafts.connection.copy ? '프로바이더 복제 검토' : '프로바이더 등록'))
          : (editingModel?.title ??
            (drafts.model.copy ? '모델 프리셋 복제 검토' : '모델 프리셋 등록'));

  return (
    <section
      className="connection-editor"
      data-testid="connection-editor"
      aria-label={'프로바이더와 모델 등록'}
    >
      <ProviderDiscardDialog
        discard={discard}
        busy={busy}
        onClose={() => {
          if (!discard || busy || operationLock.current) return;
          const kind = discard.kind;
          setDiscard(undefined);
          setScreen(kind);
        }}
        onSave={async () => {
          if (!discard) return false;
          const pending = discard;
          const saved =
            pending.kind === 'connection' ? await submitConnection(true) : await submitModel(true);
          if (!saved) return false;
          setDiscard(undefined);
          pending.proceed();
          return true;
        }}
        onContinue={() => {
          if (!discard) return;
          const kind = discard.kind;
          setDiscard(undefined);
          setScreen(kind);
        }}
        onDiscard={() => {
          if (!discard) return;
          const action = discard.proceed;
          setDiscard(undefined);
          action();
        }}
      />
      <ProviderWorkspaceHeader
        headingRef={heading}
        screen={screen}
        jevReturn={jevReturn}
        busy={busy}
        jevListError={jevListError}
        onRefetchJev={() => void jevQuery.refetch()}
        query={query}
        onQueryChange={setQuery}
        connectionsCount={library.connections.length}
        modelsCount={library.models.length}
        hasJev={hasJev}
        jevDirty={jevDirty}
        connectionDirty={connectionDirty}
        connectionTitle={connection.title}
        modelDirty={modelDirty}
        modelTitle={model.title}
        onNavigate={navigate}
        onNewConnection={newConnection}
        onNewModel={() => newModel()}
        onOpenJev={() => openJev('connections')}
      />
      <div hidden={screen !== 'roles'}>
        <ModelWorkspaceEditor
          library={library}
          onDirtyChange={onModelDirtyChange ?? (() => {})}
          onSaveHandlerChange={onModelSaveHandlerChange}
          onManage={() => (library.connections.length === 0 ? newConnection() : newModel())}
          onEditModel={(modelId) => {
            const target = library.models.find((item) => item.id === modelId);
            if (target) void showModel(target);
          }}
        />
      </div>
      <ProviderConnectionsSection
        hidden={screen !== 'connections'}
        connections={connections}
        modelCounts={modelCounts}
        totalConnections={library.connections.length}
        hasJev={hasJev}
        jevMatches={jevMatches}
        busy={busy}
        testMode={testMode}
        displayOrder={displayOrder}
        onOpenJev={() => openJev('connections')}
        onShowConnection={(item, copy) => showConnection(item, copy)}
        onStartModelFor={(item) => replaceDraft('model', () => startModelFor(item))}
        onRefreshCatalog={(item) => void perform(() => catalog(item))}
        onToggleStatus={statusConnection}
        onClearQuery={() => setQuery('')}
        renderDeleteConnection={deleteConnection}
      />
      <ProviderModelsSection
        hidden={screen !== 'models'}
        allConnections={library.connections}
        modelGroups={modelGroups}
        filteredModelsCount={filteredModelsCount}
        totalModelsCount={library.models.length}
        hasJev={hasJev}
        jevMatches={jevMatches}
        busy={busy}
        displayOrder={displayOrder}
        modelTests={modelTests}
        modelGroupOpen={modelGroupOpen}
        onToggleModelGroup={toggleModelGroup}
        onOpenJev={() => openJev('models')}
        onShowModel={(item, copy) => void perform(() => showModel(item, copy), 'model')}
        onToggleStatus={statusModel}
        onMoveVertexLocation={moveVertexLocation}
        onClearQuery={() => setQuery('')}
        renderDeleteModel={(item) => deleteModel(item)}
      />
      <ProviderDetailDrawer
        open={detailScreens.includes(screen)}
        screen={screen}
        detailTitle={detailTitle}
        jevReturn={jevReturn}
        busy={busy}
        testMode={testMode}
        drafts={drafts}
        library={library}
        connectionDeleted={connectionDeleted}
        modelDeleted={modelDeleted}
        operation={operation}
        operationBusy={operationBusy}
        showAssignAsMain={!editingModel || defaultMainModelId !== editingModel.id}
        assignAsMain={assignAsMain}
        onAssignAsMainChange={(checked) => {
          assignAsMainTouched.current = true;
          setAssignAsMain(checked);
        }}
        modelSection={modelSection}
        onModelSectionChange={setModelSection}
        connectionFormRef={connectionForm}
        modelFormRef={modelForm}
        jevSaveRef={jevSave}
        onNavigate={navigate}
        onOpenJev={openJev}
        onStartProvider={(protocol) => startProvider(protocol)}
        onJevDirtyChange={setJevDirty}
        onJevBusyChange={setJevBusy}
        onConnectionChange={setConnection}
        onUploadBusy={setUploadingCredential}
        onSubmitConnection={submitConnection}
        onReloadConnection={() => void perform(() => latest('connection'), 'connection')}
        onModelChange={setModel}
        onSubmitModel={submitModel}
        onReloadModel={() => void perform(() => latest('model'), 'model')}
        onRefreshCatalog={(item) => void perform(() => catalog(item))}
        connectionDeleteAction={
          editingConnection && !connectionDeleted && deleteConnection(editingConnection)
        }
        modelDeleteAction={editingModel && !modelDeleted && deleteModel(editingModel, true)}
      />
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      <TransientNotice content={message} />
      {refreshWarning && <NoticeBanner>{refreshWarning}</NoticeBanner>}
    </section>
  );
}
