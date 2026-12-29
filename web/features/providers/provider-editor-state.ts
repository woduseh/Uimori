import { parseOwnJson } from '../../lib/json.js';
import type { SetStateAction } from 'react';
import type { LibraryConnection, ModelPreset, ProviderProtocol } from '../../../core/product.js';
import { compareModelDisplayOrder } from '../../../core/model-order.js';
import { providerLabel } from '../library/builtin-labels.js';
import { initialModel, type ModelDraft } from './provider-model-draft.js';

export type VertexAccountDraft = {
  serviceAccount: unknown;
  projectId: string;
  clientEmail: string;
};
export type ConnectionDraft = {
  title: string;
  protocol: ProviderProtocol;
  endpoint: string;
  credentialRef: string;
  apiKey?: string | null;
  vertexAccount?: VertexAccountDraft;
  enabled: boolean;
};
export const initialConnection = (): ConnectionDraft => ({
  title: '',
  protocol: 'fixture-sse-v1',
  endpoint: '',
  credentialRef: '',
  enabled: false,
});
export const connectionDraft = (item: LibraryConnection): ConnectionDraft => ({
  title: item.title,
  protocol: item.protocol,
  endpoint: item.endpoint,
  credentialRef: item.credentialRef ?? '',
  enabled: item.enabled,
});
export function connectionPayload(value: ConnectionDraft) {
  return {
    title: value.title,
    protocol: value.protocol,
    endpoint: value.protocol === 'codex-app-server-v1' ? 'codex://local' : value.endpoint,
    ...(value.protocol !== 'codex-app-server-v1' && value.credentialRef.trim()
      ? { credentialRef: value.credentialRef.trim() }
      : {}),
    ...(value.apiKey !== undefined ? { apiKey: value.apiKey } : {}),
    ...(value.protocol === 'vertex-gemini-v1' && value.vertexAccount
      ? { serviceAccount: value.vertexAccount.serviceAccount }
      : {}),
    enabled: value.enabled,
  };
}
type Draft<Value, Saved> = {
  value: Value;
  baseline: string;
  editing?: Saved;
  copy: boolean;
  started: boolean;
};
export type ProviderEditorState = {
  connection: Draft<ConnectionDraft, LibraryConnection>;
  model: Draft<ModelDraft, ModelPreset> & { assignRoles?: boolean };
  conflict: 'connection' | 'model' | null;
};
function open<Value, Saved>(
  value: Value,
  editing?: Saved,
  copy = false,
  started = true
): Draft<Value, Saved> {
  return {
    value,
    baseline: JSON.stringify(value),
    editing: editing && structuredClone(editing),
    copy,
    started,
  };
}
export const initialProviderEditorState = (): ProviderEditorState => ({
  connection: open<ConnectionDraft, LibraryConnection>(
    initialConnection(),
    undefined,
    false,
    false
  ),
  model: open<ModelDraft, ModelPreset>(initialModel(), undefined, false, false),
  conflict: null,
});
type Action =
  | { type: 'connection.open'; value: ConnectionDraft; editing?: LibraryConnection; copy?: boolean }
  | { type: 'model.open'; value: ModelDraft; editing?: ModelPreset; copy?: boolean }
  | { type: 'connection.change'; update: SetStateAction<ConnectionDraft> }
  | { type: 'model.change'; update: SetStateAction<ModelDraft> }
  | { type: 'model.assignRoles'; checked: boolean }
  | { type: 'connection.deleted'; id: string }
  | { type: 'model.deleted'; id: string }
  | { type: 'conflict'; kind: ProviderEditorState['conflict'] };

export function providerEditorReducer(
  state: ProviderEditorState,
  action: Action
): ProviderEditorState {
  switch (action.type) {
    case 'connection.open':
      return {
        ...state,
        connection: open(action.value, action.editing, action.copy),
        conflict: null,
      };
    case 'model.open':
      return { ...state, model: open(action.value, action.editing, action.copy), conflict: null };
    case 'model.assignRoles':
      return { ...state, model: { ...state.model, assignRoles: action.checked } };
    case 'connection.change': {
      const value =
        typeof action.update === 'function' ? action.update(state.connection.value) : action.update;
      return value === state.connection.value
        ? state
        : { ...state, connection: { ...state.connection, value } };
    }
    case 'model.change': {
      const value =
        typeof action.update === 'function' ? action.update(state.model.value) : action.update;
      return value === state.model.value ? state : { ...state, model: { ...state.model, value } };
    }
    case 'connection.deleted':
      return {
        ...state,
        conflict: null,
        connection:
          state.connection.editing?.id === action.id
            ? open<ConnectionDraft, LibraryConnection>(initialConnection(), undefined, false, false)
            : state.connection,
        model:
          state.model.value.connectionRef === action.id
            ? {
                ...state.model,
                value: { ...state.model.value, connectionRef: '' },
                baseline: JSON.stringify({
                  ...(parseOwnJson(state.model.baseline) as object),
                  connectionRef: '',
                }),
              }
            : state.model,
      };
    case 'model.deleted':
      return {
        ...state,
        conflict: null,
        model:
          state.model.editing?.id === action.id
            ? open<ModelDraft, ModelPreset>(initialModel(), undefined, false, false)
            : state.model,
      };
    case 'conflict':
      return state.conflict === action.kind ? state : { ...state, conflict: action.kind };
  }
}

export const providerTextMatches = (query: string, ...values: (string | undefined)[]) =>
  !query || values.some((value) => value?.toLocaleLowerCase().includes(query));

export function filterProviderCatalog(
  connections: LibraryConnection[],
  models: ModelPreset[],
  filter: string
) {
  const groups = new Map(
    connections.map((connection) => [
      connection.id,
      {
        connection,
        matched: providerTextMatches(
          filter,
          connection.title,
          connection.endpoint,
          providerLabel(connection.protocol)
        ),
        models: [] as ModelPreset[],
      },
    ])
  );
  const orphaned: ModelPreset[] = [];
  const modelCounts = new Map<string, number>();
  let filteredModelsCount = 0;
  for (const model of models) {
    const group = groups.get(model.connectionId);
    modelCounts.set(model.connectionId, (modelCounts.get(model.connectionId) ?? 0) + 1);
    if (group?.matched || providerTextMatches(filter, model.title, model.modelId)) {
      (group?.models ?? orphaned).push(model);
      filteredModelsCount++;
    }
  }
  const providers = [...groups.values()];
  const modelGroups: { connection?: LibraryConnection; models: ModelPreset[] }[] = providers.filter(
    (group) => group.models.length > 0
  );
  if (orphaned.length) modelGroups.push({ models: orphaned });
  for (const group of modelGroups) group.models.sort(compareModelDisplayOrder);
  return {
    connections: providers
      .filter((group) => group.matched || group.models.length)
      .map((group) => group.connection),
    modelCounts,
    modelGroups,
    filteredModelsCount,
  };
}

export function editableModelBody(item: ModelPreset, changes: Record<string, unknown> = {}) {
  const { id: _id, revision, source: _source, capabilityProtocol: _protocol, ...body } = item;
  return { ...body, ...changes, expectedRevision: revision };
}
