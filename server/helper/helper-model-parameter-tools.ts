import { protocolOptionKeys } from '../../core/model-capabilities.js';
import type { Connection, ModelPreset } from '../../core/product.js';
import { modelOptionKeys } from '../providers/provider-archive.js';
import { HelperToolError } from '../app-errors.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

const PARAMETER_KEYS = [
  'maxOutputTokens',
  'temperature',
  'topP',
  'stopSequences',
  'thinkingLevel',
  'reasoningEffort',
  'outputEffort',
  'thinkingMode',
  'verbosity',
  'reasoningMode',
  'reasoningContext',
] as const;
type ParameterKey = (typeof PARAMETER_KEYS)[number];
const SAVED_MODEL_KEYS = [
  'title',
  'connectionId',
  'modelId',
  'maxOutputTokens',
  'temperature',
  ...modelOptionKeys,
  'enabled',
  'pricing',
] as const;

function supportedParameters(protocol: Connection['protocol']): ParameterKey[] {
  const keys = protocolOptionKeys(protocol);
  return PARAMETER_KEYS.filter((key) => key === 'maxOutputTokens' || keys.includes(key));
}

export function savedModelParameters(model: ModelPreset, protocol: Connection['protocol']) {
  return Object.fromEntries(
    supportedParameters(protocol).flatMap((key) => {
      const value = (model as Record<string, unknown>)[key];
      return value === undefined || value === null ? [] : [[key, value]];
    })
  );
}

function view(store: Store, model: ModelPreset) {
  const connection = store.product.stored<Connection>('connection', model.connectionId);
  const supported = supportedParameters(connection.protocol);
  return {
    modelId: model.id,
    title: model.title,
    revision: model.revision,
    providerModelId: model.modelId,
    protocol: connection.protocol,
    parameters: Object.fromEntries(
      supported.map((key) => [key, (model as Record<string, unknown>)[key] ?? null])
    ),
    supported,
  };
}

export function invokeHelperModelParameterTool(
  store: Store,
  name: string,
  value: unknown
): ReturnType<typeof view> & { changed?: boolean } {
  const args = record(value);
  fields(
    args,
    name === 'model.parameters.read' ? ['modelId'] : ['modelId', 'expectedRevision', 'changes']
  );
  const modelId = text(args.modelId, 'saved model ID', 100);
  if (name === 'model.parameters.read')
    return view(store, store.product.available<ModelPreset>('model', modelId));
  if (name !== 'model.parameters.update')
    throw new HelperToolError(400, 'UNKNOWN_MODEL_PARAMETER_TOOL');
  const expectedRevision = number(args.expectedRevision, 'model revision', 1);
  const model = store.product.editable<ModelPreset>('model', modelId, expectedRevision);
  const changes = record(args.changes);
  const supported = view(store, model).supported as string[];
  const unsupported = Object.keys(changes).filter((key) => !supported.includes(key));
  if (!Object.keys(changes).length || unsupported.length)
    throw new HelperToolError(
      400,
      'MODEL_PARAMETER_UNSUPPORTED',
      `${unsupported.join(', ') || 'no change'}; this model accepts ${supported.join(', ')}.`
    );
  if (changes.maxOutputTokens === null)
    throw new HelperToolError(
      400,
      'MODEL_PARAMETER_REQUIRED',
      'maxOutputTokens cannot be removed.'
    );
  const input: Record<string, unknown> = { expectedRevision };
  for (const key of SAVED_MODEL_KEYS) {
    const current = (model as Record<string, unknown>)[key];
    if (current !== undefined) input[key] = structuredClone(current);
  }
  for (const [key, next] of Object.entries(changes)) {
    if (next === null && key !== 'temperature') delete input[key];
    else input[key] = next;
  }
  let prepared: ReturnType<Store['product']['prepareModel']>;
  try {
    prepared = store.product.prepareModel(input, modelId);
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 409) throw error;
    throw new HelperToolError(
      400,
      'MODEL_PARAMETERS_INVALID',
      `${error instanceof Error ? error.message : 'Check the parameter values.'}`
    );
  }
  const saved = store.product.save(
    'model',
    prepared.value,
    modelId,
    prepared.expectedRevision
  ) as ModelPreset;
  return { ...view(store, saved), changed: saved.revision !== model.revision };
}
