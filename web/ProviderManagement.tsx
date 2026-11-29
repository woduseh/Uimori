import { formatNumber } from './format.js';
import { UiError } from './ui-error.js';
import { copiedTitle } from './copy-title.js';
import { RESOURCE_TITLE_MAX_CHARS } from '../core/content-limits.js';

import { TransientNotice } from './TransientNotice.js';
import { NoticeBanner } from './NoticeBanner.js';
import { ProviderConnectionForm } from './ProviderConnectionForm.js';
import { ProviderModelForm } from './ProviderModelForm.js';
import {
  initialProviderEditorState,
  providerEditorReducer,
  initialConnection,
  connectionDraft,
  connectionPayload,
  type ConnectionDraft,
} from './provider-editor-state.js';
import { compareModelDisplayOrder } from '../core/model-order.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import {
  JEV_PROVIDER_DEFINITION,
  jevRegistered,
  type JevProviderStatus,
} from '../core/jev-provider.js';
import { DraftDiscardActions } from './DraftDiscardActions.js';
import { Dialog } from './Dialog.js';
import { SettingsDetail } from './SettingsDetail.js';
import { SaveConflictDialog } from './SaveConflictDialog.js';
import {
  useEffect,
  useRef,
  useState,
  useReducer,
  type SetStateAction,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { ActionMenu } from './ActionMenu.js';
import { IconButton } from './IconButton.js';
import {
  AddIcon,
  ConnectionIcon,
  CopyIcon,
  DownIcon,
  ForwardIcon,
  ModelIcon,
  PowerIcon,
  RefreshIcon,
  SearchIcon,
  UpIcon,
} from './ui-icons.js';
import type {
  Connection,
  LibraryConnection,
  Library,
  ModelPreset,
  ProviderProtocol,
  VertexRequestTier,
} from '../core/product.js';
import { PROVIDER_CHOICES, providerDefinition } from '../core/provider-definitions.js';
import { providerLabel } from './builtin-labels.js';
import { deletionEndpoints, providerEndpoints } from '#contracts';
import { api, ApiError, callEndpoint } from './api.js';
import { toUiMessage } from './api-errors.js';
import {
  initialModel,
  modelDraft,
  modelDraftError,
  modelPayload,
  selectModelConnection,
  type ModelDraft,
} from './provider-model-draft.js';
import { DeleteButton } from './DeleteButton.js';
import {
  ProviderModelTest,
  ProviderModelTestActions,
  useProviderModelTests,
} from './ProviderModelTest.js';
import { parseVertexEndpoint, vertexModelsEndpoint } from '../core/vertex-location.js';
import { JevProviderSettings } from './JevProviderSettings.js';
import { useTestMode } from './useTestMode.js';
import './ProviderManagement.css';
import './settings-actions.css';
import { readOptionalStorage, writeOptionalStorage } from './optional-storage.js';
import { storageKeys } from './storage-keys.js';

const versionRef = (item: { id: string; revision: number }) => `${item.id}@${item.revision}`;
function vertexLocationOf(
  connections: LibraryConnection[],
  connectionId: string
): string | undefined {
  const connection = connections.find((candidate) => candidate.id === connectionId);
  if (connection?.protocol !== 'vertex-gemini-v1') return undefined;
  return parseVertexEndpoint(connection.endpoint)?.location;
}
async function savedOrDeleted<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (caught) {
    if (caught instanceof ApiError && caught.code === 'LIBRARY_ITEM_DELETED') return null;
    throw caught;
  }
}
export type ProviderDetailRequest = { kind: 'model'; id: string } | { kind: 'providers' };
type ProviderScreen = 'models' | 'connections' | 'providers' | 'connection' | 'model' | 'jev';
const detailScreens: ProviderScreen[] = ['providers', 'connection', 'model', 'jev'];
const matches = (query: string, ...values: (string | undefined)[]) =>
  !query || values.some((value) => value?.toLocaleLowerCase().includes(query));

export function ConnectionEditor({
  library,
  reload,
  onError,
  onDirtyChange,
  onSaveHandlerChange,
  detailRequest,
  onDetailRequestHandled,
}: {
  library: Library;
  reload: () => Promise<void>;
  onError: (error: string | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  detailRequest?: ProviderDetailRequest | null;
  onDetailRequestHandled?: () => void;
}) {
  const testMode = useTestMode();
  const modelTests = useProviderModelTests();
  const [forcedVertexTier, setForcedVertexTier] = useState<VertexRequestTier>();
  useEffect(() => {
    let current = true;
    void api<{ vertexRequestTier: VertexRequestTier | null }>('/health')
      .then((health) => {
        if (current && ['standard', 'flex'].includes(health.vertexRequestTier ?? ''))
          setForcedVertexTier(health.vertexRequestTier!);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, []);
  const [query, setQuery] = useState('');
  const [jevPosition, setJevPosition] = useState(() =>
    Math.max(0, Number(readOptionalStorage('local', storageKeys.jevDisplayPosition)) || 0)
  );
  const dragged = useRef<{ kind: 'connection' | 'model'; id: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [screen, setScreen] = useState<ProviderScreen>('models');
  const [modelSection, setModelSection] = useState<'basic' | 'advanced'>('basic');
  const [expandedModelGroups, setExpandedModelGroups] = useState<Set<string>>(() => new Set());
  const heading = useRef<HTMLDivElement>(null);
  const returnItem = useRef<{ screen: 'models' | 'connections'; id: string } | undefined>(
    undefined
  );
  function navigate(next: ProviderScreen) {
    setDiscard(undefined);
    setScreen(next);
    if (detailScreens.includes(next)) return;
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
  const [saveConflict, setSaveConflict] = useState<'connection' | 'model' | null>(null);
  function replaceDraft(kind: 'connection' | 'model', proceed: () => void) {
    if (kind === 'connection' ? connectionDirty : modelDirty) setDiscard({ kind, proceed });
    else proceed();
  }
  const [uploadingCredential, setUploadingCredential] = useState(false);
  const [jevStatus, setJevStatus] = useState<JevProviderStatus | null>(null);
  const [jevListError, setJevListError] = useState(false);
  const [jevReturn, setJevReturn] = useState<'models' | 'connections'>('connections');
  const [jevListRefresh, setJevListRefresh] = useState(0);
  useEffect(() => {
    void jevListRefresh;
    const controller = new AbortController();
    void callEndpoint(providerEndpoints.readJev, {}, controller.signal)
      .then((status) => {
        if (!controller.signal.aborted) {
          setJevStatus(status);
          setJevListError(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setJevListError(true);
      });
    return () => controller.abort();
  }, [jevListRefresh]);
  const hasJev = jevRegistered(jevStatus);
  function openJev(from: 'models' | 'connections' = 'connections') {
    setJevReturn(from);
    navigate('jev');
  }
  const [jevDirty, setJevDirty] = useState(false);
  const [jevBusy, setJevBusy] = useState(false);
  const [operation, setOperation] = useState<'connection-save' | 'model-save' | 'other' | null>(
      null
    ),
    [message, setMessage] = useState<string | null>(null),
    [refreshWarning, setRefreshWarning] = useState<string | null>(null),
    [error, setError] = useState<string | null>(null);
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
      query.toLocaleLowerCase(),
      JEV_PROVIDER_DEFINITION.label,
      JEV_PROVIDER_DEFINITION.modelLabel,
      JEV_PROVIDER_DEFINITION.modelId,
      '판단'
    );
  const connections = library.connections.filter((item) =>
    matches(filter, item.title, item.endpoint, providerLabel(item.protocol))
  );
  const providerIds = library.connections.map((item) => item.id);
  if (
    library.models.some(
      (item) => !library.connections.some((connection) => connection.id === item.connectionId)
    )
  )
    providerIds.push('missing-provider');
  if (hasJev)
    providerIds.splice(Math.min(jevPosition, providerIds.length), 0, JEV_PROVIDER_DEFINITION.id);
  const models = library.models.filter((item) =>
    matches(
      filter,
      item.title,
      item.modelId,
      library.connections.find((c) => c.id === item.connectionId)?.title
    )
  );
  const orderedModels = [...models].sort(compareModelDisplayOrder);
  const modelGroups: { connection?: LibraryConnection; models: ModelPreset[] }[] =
    library.connections
      .map((connection) => ({
        connection,
        models: orderedModels.filter((item) => item.connectionId === connection.id),
      }))
      .filter((group) => group.models.length > 0);
  const orphanedModels = orderedModels.filter(
    (item) => !library.connections.some((connection) => connection.id === item.connectionId)
  );
  if (orphanedModels.length) modelGroups.push({ models: orphanedModels });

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
      const detail = toUiMessage(caught, '작업을 완료하지 못했어요.');
      setError(detail);
      onError(detail);
      if (caught instanceof ApiError && caught.code === 'REVISION_CONFLICT' && scope !== 'status') {
        setConflict(scope);
        if (saveAttempt) setSaveConflict(scope);
      }
      await reload().catch(() => undefined);
      return false;
    } finally {
      operationLock.current = false;
      setOperation(null);
    }
  }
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
    setModelSection('basic');
    returnItem.current = { screen: 'models', id: item.id };
    navigate('model');
  }
  function startModelFor(item: LibraryConnection) {
    const next = selectModelConnection(initialModel(), item);
    dispatchDraft({ type: 'model.open', value: next });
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
    if (fromForm) {
      dispatchDraft({ type: 'model.open', value: modelDraft(saved), editing: saved });
      returnItem.current = { screen: 'models', id: saved.id };
      if (!leave) navigate('models');
    }
    setMessage(
      `${saved.title} ${String(id ? 'updated' : 'created') === 'updated' ? '모델 변경 저장됨' : '모델 프리셋 등록됨'}`
    );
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
  const testAvailable = (item: ModelPreset) =>
    item.enabled !== false &&
    library.connections.some(
      (connection) => connection.id === item.connectionId && connection.enabled
    );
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
  function editableModelBody(item: ModelPreset, changes: Record<string, unknown> = {}) {
    const { id: _id, revision, source: _source, capabilityProtocol: _protocol, ...body } = item;
    return { ...body, ...changes, expectedRevision: revision };
  }
  function statusModel(item: ModelPreset) {
    void perform(() =>
      saveModel(editableModelBody(item, { enabled: item.enabled === false }), item.id, false)
    );
  }
  function moveDisplay(
    kind: 'connection' | 'model',
    id: string,
    targetId: string,
    position: 'before' | 'after'
  ) {
    if (id === targetId || busy || filter) return;
    void perform(async () => {
      if (kind === 'connection') {
        const next = providerIds.filter((value) => value !== id);
        next.splice(next.indexOf(targetId) + (position === 'after' ? 1 : 0), 0, id);
        const regular = next.filter((value) =>
          library.connections.some((item) => item.id === value)
        );
        if (id !== JEV_PROVIDER_DEFINITION.id) {
          const index = regular.indexOf(id);
          const anchor = regular[index + 1] ?? regular[index - 1];
          if (anchor)
            await callEndpoint(providerEndpoints.moveConnection, {
              id,
              targetId: anchor,
              position: index < regular.length - 1 ? 'before' : 'after',
              expectedOrder: library.connections.map((item) => item.id),
            });
        }
        if (hasJev) {
          const index = next.indexOf(JEV_PROVIDER_DEFINITION.id);
          setJevPosition(index);
          writeOptionalStorage('local', storageKeys.jevDisplayPosition, String(index));
        }
      } else {
        const model = library.models.find((item) => item.id === id);
        const group = library.models.filter((item) => item.connectionId === model?.connectionId);
        if (!group.some((item) => item.id === targetId)) return;
        await callEndpoint(providerEndpoints.moveModel, {
          id,
          targetId,
          position,
          expectedOrder: group.map((item) => item.id),
        });
      }
      setMessage('표시 순서를 저장했어요.');
    });
  }
  function dragAttributes(kind: 'connection' | 'model', id: string) {
    return {
      draggable: !busy && !filter,
      tabIndex: 0,
      'data-display-id': id,
      'data-drop-target': dropTarget === id || undefined,
      onDragStart(event: DragEvent<HTMLElement>) {
        event.stopPropagation();
        dragged.current = { kind, id };
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', id);
      },
      onDragEnd() {
        dragged.current = null;
        setDropTarget(null);
      },
      onDragOver(event: DragEvent<HTMLElement>) {
        const source = dragged.current;
        if (!source || source.kind !== kind || source.id === id || busy || filter) return;
        if (
          kind === 'model' &&
          library.models.find((item) => item.id === source.id)?.connectionId !==
            library.models.find((item) => item.id === id)?.connectionId
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        setDropTarget(id);
      },
      onDrop(event: DragEvent<HTMLElement>) {
        const source = dragged.current;
        if (!source || source.kind !== kind) return;
        event.preventDefault();
        event.stopPropagation();
        const rectangle = event.currentTarget.getBoundingClientRect();
        moveDisplay(
          kind,
          source.id,
          id,
          event.clientY < rectangle.top + rectangle.height / 2 ? 'before' : 'after'
        );
        dragged.current = null;
        setDropTarget(null);
      },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        moveBeside(kind, id, event.key === 'ArrowUp' ? -1 : 1);
      },
    };
  }
  function displayNeighbor(kind: 'connection' | 'model', id: string, offset: -1 | 1) {
    const group =
      kind === 'connection'
        ? providerIds.filter((item) => item !== 'missing-provider')
        : library.models
            .filter(
              (item) =>
                item.connectionId === library.models.find((item) => item.id === id)?.connectionId
            )
            .map((item) => item.id);
    return group[group.indexOf(id) + offset];
  }
  function moveBeside(kind: 'connection' | 'model', id: string, offset: -1 | 1) {
    const target = displayNeighbor(kind, id, offset);
    if (target) moveDisplay(kind, id, target, offset < 0 ? 'before' : 'after');
  }
  function orderMenu(kind: 'connection' | 'model', id: string) {
    return (
      <>
        <button
          type="button"
          className="secondary"
          disabled={busy || !!filter || !displayNeighbor(kind, id, -1)}
          onClick={() => moveBeside(kind, id, -1)}
        >
          <UpIcon size={18} aria-hidden="true" />
          {'위로 이동'}
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy || !!filter || !displayNeighbor(kind, id, 1)}
          onClick={() => moveBeside(kind, id, 1)}
        >
          <DownIcon size={18} aria-hidden="true" />
          {'아래로 이동'}
        </button>
      </>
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
    const optionError = modelDraftError(model, chosen, forcedVertexTier);
    if (optionError) {
      setScreen('model');
      setModelSection('advanced');
      setError(optionError);
      onError(optionError);
      requestAnimationFrame(() =>
        modelForm.current
          ?.querySelector<HTMLElement>('[data-model-section="generation"]')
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: A navigation request reads the current draft once; later draft or library edits must not reopen the editor.
  useEffect(() => {
    if (!detailRequest) {
      handledRequest.current = null;
      return;
    }
    if (busy || handledRequest.current === detailRequest) return;
    handledRequest.current = detailRequest;
    onDetailRequestHandled?.();
    if (detailRequest.kind === 'providers') {
      newConnection();
      return;
    }
    const target = library.models.find((item) => item.id === detailRequest.id);
    if (!target) {
      setError('선택한 모델 프리셋을 찾을 수 없어요.');
      return;
    }
    if (editingModel?.id === target.id) navigate('model');
    else void showModel(target);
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
  const jevConnectionRow = jevMatches ? (
    <article
      key={JEV_PROVIDER_DEFINITION.id}
      className="provider-saved-item"
      aria-label={'TypeSafe AI 프로바이더'}
      {...dragAttributes('connection', JEV_PROVIDER_DEFINITION.id)}
    >
      <div className="provider-item-heading">
        <button
          type="button"
          className="provider-item-open secondary"
          disabled={busy}
          aria-label={'TypeSafe AI 프로바이더 수정'}
          data-provider-id={JEV_PROVIDER_DEFINITION.id}
          onClick={() => openJev('connections')}
        >
          <strong>TypeSafe AI</strong>
        </button>
        <ActionMenu label={'TypeSafe AI 프로바이더 메뉴'}>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => openJev('connections')}
          >
            <ConnectionIcon size={18} aria-hidden="true" />
            {'연결 설정'}
          </button>
          {orderMenu('connection', JEV_PROVIDER_DEFINITION.id)}
        </ActionMenu>
      </div>
    </article>
  ) : null;
  const jevModelRow = jevMatches ? (
    <details
      key={JEV_PROVIDER_DEFINITION.id}
      className="provider-model-group"
      open={modelGroupOpen(JEV_PROVIDER_DEFINITION.id)}
      onToggle={(event) => toggleModelGroup(JEV_PROVIDER_DEFINITION.id, event.currentTarget.open)}
    >
      <summary {...dragAttributes('connection', JEV_PROVIDER_DEFINITION.id)}>
        <span>
          <strong>{JEV_PROVIDER_DEFINITION.label}</strong>
          <small>{'모델 1개'}</small>
        </span>
      </summary>
      <div className="provider-model-group-list">
        <article className="provider-saved-item" aria-label={'JEV 모델'}>
          <div className="provider-item-heading">
            <button
              type="button"
              className="provider-item-open secondary"
              disabled={busy}
              aria-label={'JEV 모델 설정'}
              data-provider-id={JEV_PROVIDER_DEFINITION.id}
              onClick={() => {
                openJev('models');
              }}
            >
              <strong>{JEV_PROVIDER_DEFINITION.modelLabel}</strong>
              <span className="provider-item-subtitle">{JEV_PROVIDER_DEFINITION.modelId}</span>
            </button>
            <ActionMenu label={'JEV 모델 메뉴'}>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => {
                  openJev('models');
                }}
              >
                <ModelIcon size={18} aria-hidden="true" />
                {'모델 설정'}
              </button>
              {orderMenu('connection', JEV_PROVIDER_DEFINITION.id)}
            </ActionMenu>
          </div>
          <section className="provider-model-test" aria-label={'JEV 응답 테스트 설정'}>
            <div className="provider-actions">
              <button
                type="button"
                className="secondary"
                disabled={busy}
                aria-label={'JEV 응답 테스트 설정 열기'}
                onClick={() => {
                  openJev('models');
                }}
              >
                {'테스트 보기'}
              </button>
            </div>
          </section>
        </article>
      </div>
    </details>
  ) : null;
  return (
    <section
      className="connection-editor"
      data-testid="connection-editor"
      aria-label={'프로바이더와 모델 등록'}
    >
      <SaveConflictDialog
        open={saveConflict !== null}
        title={'저장본 확인'}
        onClose={() => setSaveConflict(null)}
        readSaved={async () => {
          if (saveConflict === 'connection' && editingConnection) {
            const value = await savedOrDeleted(
              callEndpoint(providerEndpoints.readConnection, {
                id: editingConnection.id,
              }) as Promise<Connection>
            );
            if (!value) {
              setConfirmedDeleted(`connection:${editingConnection.id}`);
              return () => ({
                content: (
                  <p>
                    {
                      '이 프로바이더는 다른 화면에서 삭제됐어요. 입력한 내용은 이 화면에 남아 있어요.'
                    }
                  </p>
                ),
              });
            }
            return () => [
              { label: '프로바이더 이름', value: value.title },
              {
                label: '종류',
                value: providerLabel(value.protocol),
              },
              { label: '주소', value: value.endpoint },
              {
                label: '사용',
                value: value.enabled ? '켜짐' : '꺼짐',
              },
            ];
          }
          if (saveConflict === 'model' && editingModel) {
            const value = await savedOrDeleted(
              callEndpoint(providerEndpoints.readModel, {
                id: editingModel.id,
              }) as Promise<ModelPreset>
            );
            if (!value) {
              setConfirmedDeleted(`model:${editingModel.id}`);
              return () => ({
                content: (
                  <p>
                    {'이 모델은 다른 화면에서 삭제됐어요. 입력한 내용은 이 화면에 남아 있어요.'}
                  </p>
                ),
              });
            }
            return () => [
              { label: '모델 프리셋 이름', value: value.title },
              { label: '모델', value: value.modelId },
              { label: '최대 출력 토큰', value: formatNumber(value.maxOutputTokens) },
              {
                label: '컨텍스트 한도',
                value:
                  value.inputTokenLimit === undefined
                    ? '미지정'
                    : formatNumber(value.inputTokenLimit),
              },
            ];
          }
          throw new UiError('저장본을 찾을 수 없어요. 현재 입력은 유지돼요.');
        }}
      />
      <Dialog
        open={!!discard}
        role="alertdialog"
        title={'편집 중인 초안 확인'}
        variant="confirmation"
        onClose={() => {
          if (!discard || busy || operationLock.current) return;
          const kind = discard.kind;
          setDiscard(undefined);
          setScreen(kind);
        }}
      >
        {discard && (
          <>
            <strong>{`저장하지 않은 ${String(discard.kind) === 'connection' ? '프로바이더' : '모델'} 초안이 있어요`}</strong>
            <p>{'다른 항목을 편집하면 현재 초안이 교체돼요.'}</p>
            <DraftDiscardActions
              disabled={busy}
              onSave={async () => {
                const pending = discard;
                const saved =
                  pending.kind === 'connection'
                    ? await submitConnection(true)
                    : await submitModel(true);
                if (!saved) return false;
                setDiscard(undefined);
                pending.proceed();
                return true;
              }}
              onContinue={() => {
                const kind = discard.kind;
                setDiscard(undefined);
                setScreen(kind);
              }}
              onDiscard={() => {
                const action = discard.proceed;
                setDiscard(undefined);
                action();
              }}
              discardLabel={'초안 버리고 계속'}
            />
          </>
        )}
      </Dialog>
      <div className="provider-workspace-heading" ref={heading} tabIndex={-1}>
        <div className="provider-workspace-navigation" aria-label={'프로바이더와 모델 등록 화면'}>
          <button
            type="button"
            className={
              ['connections', 'connection', 'providers'].includes(screen) ||
              (screen === 'jev' && jevReturn === 'connections')
                ? 'selected'
                : 'secondary'
            }
            aria-label={'프로바이더 관리'}
            aria-pressed={
              ['connections', 'connection', 'providers'].includes(screen) ||
              (screen === 'jev' && jevReturn === 'connections')
            }
            disabled={busy}
            onClick={() => {
              navigate('connections');
            }}
          >
            <ConnectionIcon size={18} aria-hidden="true" />
            {'프로바이더'}
          </button>
          <button
            type="button"
            className={
              screen === 'models' ||
              screen === 'model' ||
              (screen === 'jev' && jevReturn === 'models')
                ? 'selected'
                : 'secondary'
            }
            aria-label={'모델 프리셋'}
            aria-pressed={
              screen === 'models' ||
              screen === 'model' ||
              (screen === 'jev' && jevReturn === 'models')
            }
            disabled={busy}
            onClick={() => {
              navigate('models');
            }}
          >
            <ModelIcon size={18} aria-hidden="true" />
            {'모델 프리셋'}
          </button>
        </div>
      </div>
      {jevListError && (
        <NoticeBanner
          tone="error"
          actions={
            <IconButton
              label={'TypeSafe AI 등록 상태 다시 불러오기'}
              icon={RefreshIcon}
              disabled={busy}
              onClick={() => setJevListRefresh((value) => value + 1)}
            />
          }
        >
          {'TypeSafe AI 등록 상태를 확인하지 못했어요.'}
        </NoticeBanner>
      )}
      {(screen === 'models' || screen === 'connections') && (
        <>
          {((screen === 'models' ? library.models.length : library.connections.length) > 0 ||
            hasJev) && (
            <div className="provider-toolbar">
              <label className="provider-search">
                <SearchIcon size={18} aria-hidden="true" />
                <input
                  type="search"
                  aria-label={'프로바이더와 모델 검색'}
                  placeholder={
                    screen === 'models'
                      ? '프리셋 이름, 모델 ID로 검색'
                      : '프로바이더 이름, 종류, 주소로 검색'
                  }
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <div className="provider-actions">
                <button
                  type="button"
                  className="primary"
                  aria-label={screen === 'connections' ? '새 프로바이더 입력' : '새 모델 입력'}
                  disabled={busy}
                  onClick={() => (screen === 'connections' ? newConnection() : newModel())}
                >
                  <AddIcon size={18} aria-hidden="true" />
                  <span>{screen === 'connections' ? '프로바이더 추가' : '모델 추가'}</span>
                </button>
              </div>
            </div>
          )}
          {jevDirty && (
            <button
              type="button"
              className="provider-resume secondary"
              disabled={busy}
              onClick={() => openJev('connections')}
            >
              {'TypeSafe AI 편집 이어서'}
            </button>
          )}
          {screen === 'connections' && connectionDirty && (
            <button
              type="button"
              className="provider-resume secondary"
              disabled={busy}
              onClick={() => navigate('connection')}
            >
              {`프로바이더 편집 이어 하기: ${connection.title || '이름 없는 초안'}`}
            </button>
          )}
          {screen === 'models' && modelDirty && (
            <button
              type="button"
              className="provider-resume secondary"
              disabled={busy}
              onClick={() => navigate('model')}
            >
              {`모델 편집 이어 하기: ${model.title || '이름 없는 초안'}`}
            </button>
          )}
          {!library.connections.length && !hasJev && (
            <div className="provider-welcome">
              <ConnectionIcon size={28} aria-hidden="true" />
              <h4>{'첫 프로바이더를 준비해요'}</h4>
              <button type="button" disabled={busy} onClick={newConnection}>
                <AddIcon size={18} aria-hidden="true" />
                {'프로바이더 추가'}
              </button>
            </div>
          )}
          {library.connections.length > 0 &&
            !library.models.length &&
            !hasJev &&
            screen === 'models' && (
              <div className="provider-welcome">
                <ModelIcon size={28} aria-hidden="true" />
                <h4>{'사용할 모델을 등록해요'}</h4>
                <button type="button" disabled={busy} onClick={() => newModel()}>
                  <AddIcon size={18} aria-hidden="true" />
                  {'새 모델 입력'}
                </button>
              </div>
            )}
        </>
      )}
      <section hidden={screen !== 'connections'} aria-label={'저장한 프로바이더'}>
        <div className="connection-list provider-saved-list settings-group-body">
          {providerIds.map((id) => {
            if (id === JEV_PROVIDER_DEFINITION.id) return jevConnectionRow;
            const item = connections.find((value) => value.id === id);
            if (!item) return null;
            return (
              <article
                className="provider-saved-item"
                key={versionRef(item)}
                aria-label={`${item.title} 프로바이더`}
                {...dragAttributes('connection', item.id)}
              >
                <div className="provider-item-heading">
                  <button
                    type="button"
                    className="provider-item-open secondary"
                    disabled={busy}
                    aria-label={`${item.title} 프로바이더 수정`}
                    data-provider-id={item.id}
                    onClick={() => showConnection(item)}
                  >
                    <strong>{item.title}</strong>
                    {(item.title !== providerLabel(item.protocol) || !item.enabled) && (
                      <span className="provider-item-subtitle ui-meta-row">
                        {[
                          item.title !== providerLabel(item.protocol)
                            ? providerLabel(item.protocol)
                            : '',
                          !item.enabled ? '비활성' : '',
                        ]
                          .filter(Boolean)
                          .map((value, index) => (
                            <span key={index}>{value}</span>
                          ))}
                      </span>
                    )}
                  </button>
                  <ActionMenu label={`${item.title} 프로바이더 메뉴`}>
                    <div className="action-menu-group">
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        aria-label={`${item.title} 프로바이더에 모델 추가`}
                        onClick={() => {
                          replaceDraft('model', () => startModelFor(item));
                        }}
                      >
                        <ModelIcon size={18} aria-hidden="true" />
                        {'이 프로바이더에 모델 추가'}
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        aria-label={`${item.title} 모델 목록 새로고침`}
                        onClick={() => {
                          void perform(() => catalog(item));
                        }}
                      >
                        <RefreshIcon size={18} aria-hidden="true" />
                        {'모델 목록 새로고침'}
                      </button>
                    </div>
                    <div className="action-menu-group">
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        aria-label={`${item.title} 프로바이더 ${String(String(item.enabled)) === 'true' ? '비활성화' : '활성화'}`}
                        onClick={() => statusConnection(item)}
                      >
                        <PowerIcon size={18} aria-hidden="true" />{' '}
                        {item.enabled ? '비활성화' : '활성화'}
                      </button>
                      {(testMode || item.protocol !== 'fixture-sse-v1') && (
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          aria-label={`${item.title} 프로바이더 복제`}
                          onClick={() => showConnection(item, true)}
                        >
                          <CopyIcon size={18} aria-hidden="true" />
                          {'복제'}
                        </button>
                      )}
                      {orderMenu('connection', item.id)}
                    </div>
                    <div className="action-menu-group">{deleteConnection(item)}</div>
                  </ActionMenu>
                </div>
                {item.catalogError && (
                  <NoticeBanner tone="error" className="provider-item-notice">
                    {'모델 목록 조회 실패, 마지막 저장 목록을 유지해요.'}
                  </NoticeBanner>
                )}
              </article>
            );
          })}

          {connections.length === 0 &&
            !jevMatches &&
            (library.connections.length > 0 || hasJev) && (
              <div className="provider-empty" role="status">
                <p>{'검색 조건에 맞는 프로바이더가 없어요.'}</p>
                <button type="button" className="secondary" onClick={() => setQuery('')}>
                  {'검색 지우기'}
                </button>
              </div>
            )}
        </div>
      </section>
      <section
        hidden={screen !== 'models'}
        className="registered-models"
        aria-label={'저장한 모델 프리셋'}
      >
        <div className="provider-saved-list settings-group-body">
          {providerIds.map((id) => {
            if (id === JEV_PROVIDER_DEFINITION.id) return jevModelRow;
            const group = modelGroups.find(
              (value) => (value.connection?.id ?? 'missing-provider') === id
            );
            if (!group) return null;
            const groupKey = group.connection?.id ?? 'missing-provider';
            return (
              <details
                className="provider-model-group"
                key={groupKey}
                open={modelGroupOpen(groupKey)}
                onToggle={(event) => toggleModelGroup(groupKey, event.currentTarget.open)}
              >
                <summary
                  {...(group.connection ? dragAttributes('connection', group.connection.id) : {})}
                >
                  <span>
                    <strong>{group.connection?.title ?? '프로바이더 확인 필요'}</strong>
                    <small>{`모델 ${group.models.length}개`}</small>
                  </span>
                </summary>
                <div className="provider-model-group-list">
                  {group.models.map((item) => (
                    <article
                      className="provider-saved-item"
                      key={versionRef(item)}
                      aria-label={`${item.title} 모델`}
                      {...dragAttributes('model', item.id)}
                    >
                      <div className="provider-item-heading">
                        <button
                          type="button"
                          className="provider-item-open secondary"
                          disabled={busy}
                          aria-label={`${item.title} 모델 수정`}
                          data-provider-id={item.id}
                          onClick={() => {
                            void perform(() => showModel(item), 'model');
                          }}
                        >
                          <strong>{item.title}</strong>
                          {(item.title !== item.modelId ||
                            item.enabled === false ||
                            group.connection?.enabled === false) && (
                            <span className="provider-item-subtitle ui-meta-row">
                              {[
                                item.title !== item.modelId ? item.modelId : '',
                                item.enabled === false
                                  ? '비활성'
                                  : group.connection?.enabled === false
                                    ? '프로바이더 비활성'
                                    : '',
                              ]
                                .filter(Boolean)
                                .map((value, index) => (
                                  <span key={index}>{value}</span>
                                ))}
                            </span>
                          )}
                        </button>
                        <div className="provider-model-row-actions">
                          <ActionMenu label={`${item.title} 모델 메뉴`}>
                            <div className="action-menu-group">
                              <button
                                type="button"
                                className="secondary"
                                disabled={busy}
                                aria-label={`${item.title} 모델 ${String(String(item.enabled !== false)) === 'true' ? '비활성화' : '활성화'}`}
                                onClick={() => statusModel(item)}
                              >
                                <PowerIcon size={18} aria-hidden="true" />{' '}
                                {item.enabled === false ? '활성화' : '비활성화'}
                              </button>
                              <button
                                type="button"
                                className="secondary"
                                disabled={busy}
                                aria-label={`${item.title} 모델 복제`}
                                onClick={() => {
                                  void perform(() => showModel(item, true), 'model');
                                }}
                              >
                                <CopyIcon size={18} aria-hidden="true" />
                                {'복제'}
                              </button>
                            </div>
                            <div className="action-menu-group">
                              <ProviderModelTestActions
                                model={item}
                                records={modelTests.records}
                                vertexLocation={vertexLocationOf(
                                  library.connections,
                                  item.connectionId
                                )}
                                available={testAvailable(item)}
                                busy={busy}
                                onStart={modelTests.start}
                              />
                            </div>
                            <div className="action-menu-group">{orderMenu('model', item.id)}</div>
                            <div className="action-menu-group">{deleteModel(item)}</div>
                          </ActionMenu>
                        </div>
                      </div>
                      <ProviderModelTest
                        model={item}
                        records={modelTests.records}
                        vertexLocation={vertexLocationOf(library.connections, item.connectionId)}
                        available={testAvailable(item)}
                        busy={busy}
                        onStart={modelTests.start}
                        onCancel={modelTests.cancel}
                        onDismiss={modelTests.dismiss}
                        onChangeLocation={moveVertexLocation}
                      />
                    </article>
                  ))}
                </div>
              </details>
            );
          })}
          {models.length === 0 && !jevMatches && (library.models.length > 0 || hasJev) && (
            <div className="provider-empty" role="status">
              <p>{'검색 조건에 맞는 모델이 없어요.'}</p>
              <button type="button" className="secondary" onClick={() => setQuery('')}>
                {'검색 지우기'}
              </button>
            </div>
          )}
        </div>
      </section>
      <SettingsDetail
        open={detailScreens.includes(screen)}
        detailKey={screen}
        location={['프로바이더와 모델', detailTitle]}
        backDisabled={busy}
        onBack={() =>
          navigate(screen === 'jev' ? jevReturn : screen === 'model' ? 'models' : 'connections')
        }
      >
        {screen === 'providers' && (
          <section className="provider-selection" aria-label={'프로바이더 선택'}>
            <div className="provider-template-grid">
              {PROVIDER_CHOICES.filter((item) => item.id !== 'fixture-sse-v1').map((item) => (
                <button
                  type="button"
                  className="secondary provider-template"
                  key={item.id}
                  disabled={busy}
                  onClick={() => (item.kind === 'judgment' ? openJev() : startProvider(item.id))}
                >
                  <span className="provider-template-icon">
                    <ConnectionIcon size={20} />
                  </span>
                  <strong>{item.kind === 'judgment' ? item.label : providerLabel(item.id)}</strong>
                  <small>
                    {item.kind === 'judgment'
                      ? '서버 API 키 인증'
                      : item.id === 'codex-app-server-v1'
                        ? '개인 ChatGPT 구독, 서버 실행'
                        : item.id === 'vertex-gemini-v1'
                          ? 'Gemini, 서비스 계정 인증'
                          : item.id === 'google-gemini-v1'
                            ? 'Gemini, AI Studio API 키 인증'
                            : item.id === 'openai-chat-v1'
                              ? '호환 API 또는 로컬 서버'
                              : '서버 API 키 인증'}
                  </small>
                  <ForwardIcon size={16} />
                </button>
              ))}
            </div>
            {testMode && (
              <details className="provider-test-template">
                <summary>{'개발 및 검사용 프로바이더'}</summary>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => startProvider('fixture-sse-v1')}
                >
                  {'로컬 fixture로 설정'}
                </button>
              </details>
            )}
          </section>
        )}
        <JevProviderSettings
          onSaveHandlerChange={(handler) => {
            jevSave.current = handler;
          }}
          active={screen === 'jev'}
          view={jevReturn === 'models' ? 'model' : 'connection'}
          onConnectionOpen={() => openJev('connections')}
          onDirtyChange={setJevDirty}
          onBusyChange={setJevBusy}
          onStatusChange={setJevStatus}
        />
        <ProviderConnectionForm
          testMode={testMode}
          hidden={screen !== 'connection'}
          draft={drafts.connection}
          connections={library.connections}
          conflict={conflict === 'connection'}
          deleted={connectionDeleted}
          busy={busy}
          saving={operation === 'connection-save'}
          operationBusy={operationBusy}
          formRef={connectionForm}
          onChange={setConnection}
          onUploadBusy={setUploadingCredential}
          onSubmit={submitConnection}
          onReload={() => {
            void perform(() => latest('connection'), 'connection');
          }}
          onDone={() => navigate('connections')}
          deleteAction={
            editingConnection && !connectionDeleted && deleteConnection(editingConnection)
          }
        />
        <ProviderModelForm
          hidden={screen !== 'model'}
          draft={drafts.model}
          models={library.models}
          modelConnections={library.connections}
          conflict={conflict === 'model'}
          deleted={modelDeleted}
          busy={busy}
          saving={operation === 'model-save'}
          forcedVertexTier={forcedVertexTier}
          modelSection={modelSection}
          onSectionChange={setModelSection}
          formRef={modelForm}
          onChange={setModel}
          onSubmit={submitModel}
          onReload={() => {
            void perform(() => latest('model'), 'model');
          }}
          onDone={() => navigate('models')}
          onCatalog={(item) => {
            void perform(() => catalog(item));
          }}
          deleteAction={editingModel && !modelDeleted && deleteModel(editingModel, true)}
        />
      </SettingsDetail>
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      <TransientNotice content={message} />
      {refreshWarning && <NoticeBanner>{refreshWarning}</NoticeBanner>}
    </section>
  );
}
