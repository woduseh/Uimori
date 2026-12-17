import { validateGenerationShape } from './model-capabilities.js';
import { EXECUTION_INPUT_MAX_CHARS } from './content-limits.js';
import {
  validateProviderEndpoint,
  PROVIDER_PROTOCOLS,
  MODEL_ROLES,
  type ModelRole,
  type ProviderProtocol,
} from './product.js';
import { validateProviderPrompt } from './risu-prompt.js';
import { ProviderContractError } from './provider-errors.js';
import {
  isVertexFileReference,
  validVertexFileReference,
  validCredentialRef,
  VERTEX_ADC_ENV,
} from './credential-reference.js';
import { validateContextBudget } from './context-budget.js';
import { validatePricingSnapshot } from './model-pricing.js';
import { ProviderOptionsError, validateProviderOptions } from './provider-options.js';
import type { CatalogModel, ProviderConnection, ProviderRequest } from './transport.js';
import { continuationInputText } from './provider-messages.js';
import { requestImages } from './provider-image-reference.js';
import { requestFiles } from './provider-file-reference.js';
import { webSearchAllowed } from './helper-web-search.js';
import { validateRequestImage } from './request-images.js';

function isStrictJson(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isStrictJson(item, depth + 1));
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).every((item) =>
      isStrictJson(item, depth + 1)
    );
  }
  return false;
}

export function reject(code: string): never {
  throw new ProviderContractError(code);
}
export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export function keys(
  value: unknown,
  allowed: readonly string[]
): asserts value is Record<string, unknown> {
  if (!object(value) || Object.keys(value).some((key) => !allowed.includes(key)))
    reject('UNSUPPORTED_OPTIONS');
}
export function string(value: unknown, max = 200): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) reject('INVALID_STRING');
}
export function numeric(value: unknown, integer = false): number | null {
  if (value === null || value === undefined) return null;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    (integer && !Number.isSafeInteger(value))
  )
    reject('INVALID_USAGE');
  return value;
}

export function validateConnection(value: unknown): ProviderConnection {
  keys(value, ['id', 'protocol', 'endpoint', 'credentialRef']);
  string(value.id);
  string(value.endpoint, 2048);
  if (!PROVIDER_PROTOCOLS.includes(value.protocol as ProviderProtocol))
    reject('UNSUPPORTED_PROTOCOL');
  if (value.protocol === 'codex-app-server-v1') {
    if (value.endpoint !== 'codex://local' || value.credentialRef !== undefined)
      reject('INVALID_CODEX_CONNECTION');
    return { id: value.id, protocol: value.protocol, endpoint: value.endpoint };
  }
  let url: URL;
  try {
    url = new URL(value.endpoint);
  } catch {
    return reject('INVALID_ENDPOINT');
  }
  if (url.username || url.password || url.search || url.hash) reject('INVALID_ENDPOINT');
  if (
    value.protocol === 'fixture-sse-v1' &&
    (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname))
  )
    reject('FIXTURE_REQUIRES_LOOPBACK');
  try {
    validateProviderEndpoint(value.protocol as ProviderProtocol, url.href);
  } catch {
    reject(
      value.protocol === 'vertex-gemini-v1'
        ? 'INVALID_VERTEX_ENDPOINT'
        : value.protocol === 'google-gemini-v1'
          ? 'INVALID_GEMINI_ENDPOINT'
          : 'INVALID_PROVIDER_ENDPOINT'
    );
  }
  if (value.credentialRef !== undefined && !validCredentialRef(value.credentialRef))
    reject('INVALID_CREDENTIAL_REFERENCE');
  if (value.protocol === 'google-gemini-v1' && value.credentialRef === VERTEX_ADC_ENV)
    reject('INVALID_CREDENTIAL_REFERENCE');
  if (
    typeof value.credentialRef === 'string' &&
    isVertexFileReference(value.credentialRef) &&
    (value.protocol !== 'vertex-gemini-v1' || !validVertexFileReference(value.credentialRef))
  )
    reject('INVALID_CREDENTIAL_REFERENCE');
  return {
    id: value.id,
    protocol: value.protocol as ProviderProtocol,
    endpoint: url.href,
    ...(value.credentialRef ? { credentialRef: value.credentialRef as string } : {}),
  };
}

export function validateRequest(value: unknown): ProviderRequest {
  keys(value, [
    'webSearch',
    'pricingSnapshot',
    'role',
    'modelId',
    'stable',
    'generation',
    'contextBudget',
    'providerOptions',
    'input',
    'opaqueState',
    'continuationInput',
    'prompt',
    'bootstrap',
    'toolImages',
    'toolChoice',
    'thoughtSummary',
  ]);
  if (value.thoughtSummary !== undefined && value.thoughtSummary !== true)
    reject('INVALID_THOUGHT_SUMMARY');
  if (value.pricingSnapshot !== undefined) validatePricingSnapshot(value.pricingSnapshot);
  continuationInputText(value as ProviderRequest);
  if (value.prompt !== undefined) {
    try {
      validateProviderPrompt(value.prompt);
    } catch (error) {
      reject(error instanceof Error ? error.message : 'INVALID_PROMPT');
    }
  }
  if (!MODEL_ROLES.includes(value.role as ModelRole)) reject('INVALID_ROLE');
  if (
    value.webSearch !== undefined &&
    (value.webSearch !== true || !webSearchAllowed(value as ProviderRequest))
  )
    reject('INVALID_WEB_SEARCH');
  string(value.modelId);
  if (value.generation !== undefined) validateGenerationShape(value.generation);
  if (value.providerOptions !== undefined) {
    try {
      validateProviderOptions(value.providerOptions);
    } catch (error) {
      reject(error instanceof ProviderOptionsError ? error.code : 'PROVIDER_OPTIONS_JSON');
    }
  }
  if (value.contextBudget !== undefined) validateContextBudget(value.contextBudget);
  if (value.bootstrap !== undefined) {
    if (!Array.isArray(value.bootstrap) || value.bootstrap.length > 8) reject('INVALID_BOOTSTRAP');
    const ids = new Set<string>();
    for (const item of value.bootstrap) {
      keys(item, ['callId', 'name', 'args', 'result', 'denied']);
      string(item.callId);
      string(item.name);
      if (
        ids.has(item.callId) ||
        !object(item.args) ||
        !isStrictJson(item.args) ||
        typeof item.denied !== 'boolean' ||
        !Object.hasOwn(item, 'result') ||
        !isStrictJson(item.result)
      )
        reject('INVALID_BOOTSTRAP');
      ids.add(item.callId);
    }
  }
  if (value.toolImages !== undefined) {
    if (!Array.isArray(value.toolImages) || value.toolImages.length > 64)
      reject('INVALID_TOOL_IMAGES');
    const seenCalls = new Set<string>();
    for (const entry of value.toolImages) {
      if (!object(entry) || Object.keys(entry).some((k) => k !== 'callId' && k !== 'images'))
        reject('INVALID_TOOL_IMAGES');
      if (
        typeof entry.callId !== 'string' ||
        !entry.callId.trim() ||
        entry.callId.length > 200 ||
        seenCalls.has(entry.callId) ||
        !Array.isArray(entry.images) ||
        entry.images.length > 16
      )
        reject('INVALID_TOOL_IMAGES');
      seenCalls.add(entry.callId);
      for (const image of entry.images) {
        try {
          validateRequestImage(image);
        } catch {
          reject('INVALID_TOOL_IMAGES');
        }
      }
    }
  }
  keys(value.stable, ['contract', 'tools']);
  if (typeof value.stable.contract !== 'string') reject('INVALID_STRING');
  if (!Array.isArray(value.stable.tools) || value.stable.tools.length > 128)
    reject('INVALID_TOOLS');
  const names = new Set<string>();
  for (const tool of value.stable.tools) {
    keys(tool, ['name', 'description', 'inputSchema']);
    string(tool.name);
    string(tool.description, 4000);
    if (names.has(tool.name) || !object(tool.inputSchema)) reject('INVALID_TOOLS');
    if (
      tool.inputSchema.type !== 'object' ||
      'oneOf' in tool.inputSchema ||
      'anyOf' in tool.inputSchema ||
      'allOf' in tool.inputSchema
    )
      reject('INVALID_TOOLS');
    names.add(tool.name);
  }
  if (value.toolChoice !== undefined) {
    string(value.toolChoice);
    if (value.toolChoice !== 'auto' && value.toolChoice !== 'none' && !names.has(value.toolChoice))
      reject('INVALID_TOOL_CHOICE');
  }
  keys(value.input, [
    'task',
    'controls',
    'source',
    'catalog',
    'matchingReferences',
    'results',
    'history',
  ]);
  if (typeof value.input.task !== 'string' || value.input.task.length > EXECUTION_INPUT_MAX_CHARS)
    reject('INVALID_STRING');
  if (
    !value.input.task.trim() &&
    value.prompt === undefined &&
    !requestImages(value as ProviderRequest).length &&
    !requestFiles(value as ProviderRequest).length
  )
    reject('INVALID_STRING');
  if (
    !object(value.input.controls) ||
    Object.entries(value.input.controls).some(
      ([key, val]) =>
        key.length > 100 ||
        (val !== null && !['string', 'number', 'boolean'].includes(typeof val)) ||
        (typeof val === 'number' && !Number.isFinite(val))
    )
  )
    reject('INVALID_CONTROLS');
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    return reject('INVALID_JSON');
  }
  if (encoded.length > EXECUTION_INPUT_MAX_CHARS) reject('REQUEST_TOO_LARGE');
  return JSON.parse(encoded) as ProviderRequest;
}

export function parseCatalog(value: unknown): CatalogModel[] {
  keys(value, ['models']);
  if (!Array.isArray(value.models) || value.models.length > 5000) reject('INVALID_CATALOG');
  const ids = new Set<string>();
  return value.models.map((raw) => {
    keys(raw, ['id', 'label', 'capabilities', 'pricing']);
    string(raw.id);
    string(raw.label, 400);
    if (ids.has(raw.id)) reject('DUPLICATE_MODEL');
    ids.add(raw.id);
    const cap = raw.capabilities ?? {};
    keys(cap, ['tools', 'structuredOutput']);
    if (Object.values(cap).some((v) => v !== null && typeof v !== 'boolean'))
      reject('INVALID_CAPABILITY');
    const price = raw.pricing ?? {};
    keys(price, ['inputUsdPerMillion', 'outputUsdPerMillion', 'revision']);
    if (price.revision !== undefined && price.revision !== null) string(price.revision);
    return {
      id: raw.id,
      label: raw.label,
      capabilities: {
        tools: (cap.tools ?? null) as boolean | null,
        structuredOutput: (cap.structuredOutput ?? null) as boolean | null,
      },
      pricing: {
        inputUsdPerMillion: numeric(price.inputUsdPerMillion),
        outputUsdPerMillion: numeric(price.outputUsdPerMillion),
        revision: (price.revision ?? null) as string | null,
      },
      origin: 'catalog',
    };
  });
}
