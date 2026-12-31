import { validateModelPricing, validatePricingSnapshot } from '../../core/model-pricing.js';
import {
  GENERATION_KEYS,
  generationFromModel,
  validateGenerationShape,
  validateModelOptions,
} from '../../core/model-capabilities.js';
import { validCredentialRef } from '../../core/credential-reference.js';
import { TOKENIZER_PROFILES } from '../../core/tokenizer-profiles.js';
import { ProviderOptionsError, validateProviderOptions } from '../../core/provider-options.js';
import { parseVertexEndpoint } from '../../core/vertex-location.js';
import {
  isBatchProtocol,
  supportsBatchExecution,
  validateProviderEndpoint,
  PROVIDER_PROTOCOLS,
  type ModelSnapshot,
  type Connection,
  type ModelPreset,
} from '../../core/product.js';
import {
  HttpError,
  archiveId,
  archiveList,
  archiveVersionBody,
  boolean,
  choice,
  fields,
  number,
  record,
  text,
} from '../request-validation.js';

type Row = Record<string, any>;
const json = JSON.stringify;

export const isProviderSetting = (kind: string) => kind === 'connection' || kind === 'model';

export function connectionEndpoint(value: unknown, protocol: Connection['protocol']) {
  const endpoint = text(value, 'endpoint', 2000);
  try {
    return validateProviderEndpoint(protocol, endpoint);
  } catch {
    throw new HttpError(400, 'Invalid provider endpoint');
  }
}

export const modelOptionKeys = [
  ...GENERATION_KEYS.filter(
    (key): key is Exclude<(typeof GENERATION_KEYS)[number], 'maxOutputTokens' | 'temperature'> =>
      key !== 'maxOutputTokens' && key !== 'temperature'
  ),
  'executionMode',
  'timeoutMs',
  'inputTokenLimit',
  'tokenizer',
  'providerOptions',
] as const;

export const SAVED_MODEL_INPUT_KEYS = [
  'title',
  'connectionId',
  'modelId',
  'maxOutputTokens',
  'temperature',
  ...modelOptionKeys,
  'enabled',
  'pricing',
] as const satisfies readonly (keyof ModelPreset)[];

type AssertNever<T extends never> = T;
export type SavedModelInputKeysComplete = AssertNever<
  Exclude<
    keyof Omit<ModelPreset, 'id' | 'revision' | 'capabilityProtocol' | 'source' | 'displayOrder'>,
    (typeof SAVED_MODEL_INPUT_KEYS)[number]
  >
>;

export function catalogTimestamp(value: unknown): string | null {
  if (value === null) return null;
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  )
    throw new HttpError(400, 'Invalid catalog timestamp');
  return value;
}

export function modelPricing(value: unknown) {
  try {
    return validateModelPricing(value);
  } catch {
    throw new HttpError(400, 'Invalid model pricing');
  }
}

export function validateModelMetadata(value: Row) {
  if (value.enabled !== undefined) boolean(value.enabled);
  if (value.displayOrder !== undefined)
    number(value.displayOrder, 'model display order', 0, 1_000_000_000);
  if (value.pricing !== undefined) modelPricing(value.pricing);
  if (value.source !== undefined) {
    const source = record(value.source);
    fields(source, ['kind', 'catalogUpdatedAt']);
    choice(source.kind, ['catalog', 'manual'], 'model source');
    catalogTimestamp(source.catalogUpdatedAt);
  }
}

export function validateModelGeneration(
  value: Row,
  protocol?: Connection['protocol'],
  endpoint?: string
) {
  if (value.executionMode !== undefined) {
    choice(value.executionMode, ['realtime', 'batch'], 'execution mode');
    if (
      value.executionMode === 'batch' &&
      protocol !== undefined &&
      !(endpoint === undefined
        ? isBatchProtocol(protocol)
        : supportsBatchExecution({ protocol, endpoint }))
    )
      throw new HttpError(
        400,
        'Batch execution requires an official OpenAI Responses (https://api.openai.com/v1), Anthropic Messages or Google Agent Platform (Vertex AI) connection'
      );
    if (
      value.executionMode === 'batch' &&
      protocol === 'vertex-gemini-v1' &&
      endpoint !== undefined &&
      parseVertexEndpoint(endpoint)?.location !== 'global'
    )
      throw new HttpError(
        400,
        'Vertex AI Deferred execution requires a global connection location'
      );
  }
  if (value.inputTokenLimit !== undefined)
    number(value.inputTokenLimit, 'input context limit', 8192, 1000000);
  if (value.tokenizer !== undefined)
    choice(
      value.tokenizer,
      TOKENIZER_PROFILES.map((profile) => profile.id),
      'tokenizer'
    );
  if (value.providerOptions !== undefined) {
    try {
      validateProviderOptions(value.providerOptions);
    } catch (error) {
      throw new HttpError(
        400,
        error instanceof ProviderOptionsError ? error.code : 'Invalid provider options'
      );
    }
    if (
      protocol !== undefined &&
      (protocol === 'codex-app-server-v1' || protocol === 'fixture-sse-v1')
    )
      throw new HttpError(400, 'providerOptions requires an HTTP provider connection');
  }
  if (value.timeoutMs !== undefined)
    number(value.timeoutMs, 'timeout', 1, protocol === 'fixture-sse-v1' ? 600000 : 1800000);
  const generation = generationFromModel(value as ModelPreset);
  try {
    if (protocol) validateModelOptions(generation, protocol);
    else validateGenerationShape(generation);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid model options');
  }
}

export function validateProviderSettingVersion(row: Row): void {
  const body = archiveVersionBody(row);
  text(body.title, 'title', 200);
  if (row.kind === 'connection') {
    fields(body, [
      'id',
      'revision',
      'title',
      'protocol',
      'endpoint',
      'credentialRef',
      'enabled',
      'displayOrder',
      'catalog',
      'catalogError',
      'catalogUpdatedAt',
    ]);
    const protocol = choice(body.protocol, [...PROVIDER_PROTOCOLS], 'protocol');
    if (body.catalogUpdatedAt !== undefined) catalogTimestamp(body.catalogUpdatedAt);
    connectionEndpoint(body.endpoint, protocol);
    if (protocol === 'codex-app-server-v1' && body.credentialRef !== undefined)
      throw new HttpError(400, 'Invalid Codex authority');
    boolean(body.enabled);
    if (body.displayOrder !== undefined)
      number(body.displayOrder, 'provider display order', 0, 1_000_000_000);
    if (
      body.credentialRef !== undefined &&
      !validCredentialRef(text(body.credentialRef, 'credential reference', 200))
    )
      throw new HttpError(400, 'Invalid credential reference');
    archiveList(body.catalog, 5000).forEach((raw) => {
      const model = record(raw);
      fields(model, [
        'id',
        'name',
        'capabilities',
        'priceRevision',
        'limits',
        'options',
        'pricing',
      ]);
      text(model.id, 'catalog ID', 300);
      text(model.name, 'catalog name', 400);
      const capabilities = record(model.capabilities);
      if (Object.values(capabilities).some((v) => v !== null && typeof v !== 'boolean'))
        throw new HttpError(400, 'Invalid catalog capabilities');
      if (model.priceRevision !== null) text(model.priceRevision, 'price revision', 200);
      if (model.pricing !== undefined) {
        const pricing = record(model.pricing);
        fields(pricing, ['rates', 'longContext', 'serviceTiers']);
        const validateRateSet = (entry: Row) => {
          fields(entry, ['rates', 'longContext']);
          modelPricing({ mode: 'manual', rates: entry.rates });
          if (entry.longContext !== undefined) {
            const long = record(entry.longContext);
            fields(long, ['aboveInputTokens', 'rates']);
            number(long.aboveInputTokens, 'pricing threshold', 1, 100_000_000);
            modelPricing({ mode: 'manual', rates: long.rates });
          }
        };
        validateRateSet({
          rates: pricing.rates,
          ...(pricing.longContext ? { longContext: pricing.longContext } : {}),
        });
        if (pricing.serviceTiers !== undefined) {
          const tiers = record(pricing.serviceTiers);
          if (
            Object.keys(tiers).length > 20 ||
            Object.keys(tiers).some(
              (tier) =>
                !/^[a-z][a-z0-9_-]{0,39}$/.test(tier) ||
                ['constructor', 'prototype', '__proto__'].includes(tier)
            )
          )
            throw new HttpError(400, 'Invalid catalog pricing tiers');
          for (const value of Object.values(tiers)) validateRateSet(record(value));
        }
      }
      if (model.limits !== undefined) {
        const limits = record(model.limits);
        fields(limits, ['maxOutputTokens', 'inputTokenLimit']);
        for (const value of Object.values(limits))
          if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 100_000_000)
            throw new HttpError(400, 'Invalid catalog limit');
      }
      if (model.options !== undefined) {
        const options = record(model.options);
        fields(options, ['thinking', 'thinkingModes']);
        for (const list of Object.values(options)) {
          if (!Array.isArray(list) || list.length > 20)
            throw new HttpError(400, 'Invalid catalog options');
          for (const item of list) text(item, 'catalog option', 40);
        }
      }
    });
    if (body.catalogError !== null) text(body.catalogError, 'catalog error', 2000);
  } else if (row.kind === 'model') {
    fields(body, [
      'id',
      'revision',
      'title',
      'connectionId',
      'modelId',
      'maxOutputTokens',
      'temperature',
      ...modelOptionKeys,
      'evaluationTools',
      'enabled',
      'displayOrder',
      'pricing',
      'source',
      'capabilityProtocol',
    ]);
    archiveId(body.connectionId);
    text(body.modelId, 'model ID', 300);
    validateModelGeneration(
      body,
      body.capabilityProtocol === undefined
        ? undefined
        : choice(body.capabilityProtocol, [...PROVIDER_PROTOCOLS], 'model protocol')
    );
    validateModelMetadata(body);
  } else throw new HttpError(400, 'Invalid archive version kind');
}
export function validateModelSnapshot(value: unknown): ModelSnapshot {
  const snapshot = record(value),
    { connection: rawConnection, pricingSnapshot, ...model } = snapshot,
    connection = record(rawConnection);
  validateProviderSettingVersion({
    kind: 'model',
    id: model.id,
    revision: model.revision,
    body: json(model),
  });
  validateProviderSettingVersion({
    kind: 'connection',
    id: connection.id,
    revision: connection.revision,
    body: json(connection),
  });
  if (model.connectionId !== connection.id)
    throw new HttpError(400, 'Model snapshot connection mismatch');
  if (model.capabilityProtocol !== undefined && model.capabilityProtocol !== connection.protocol)
    throw new HttpError(400, 'Model snapshot protocol mismatch');
  validateModelGeneration(model, connection.protocol);
  if (pricingSnapshot !== undefined) {
    validatePricingSnapshot(pricingSnapshot);
    if (
      pricingSnapshot.modelId !== model.modelId ||
      pricingSnapshot.protocol !== connection.protocol
    )
      throw new HttpError(400, 'Pricing snapshot model mismatch');
  }
  const cleaned = structuredClone(snapshot);
  delete cleaned.evaluationTools;
  return cleaned as ModelSnapshot;
}
