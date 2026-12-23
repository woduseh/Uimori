import { countTextTokens } from './text-tokens.js';
import { ProviderContractError } from './provider-errors.js';
import { modelCapability } from './model-capabilities.js';
import { isGeminiProtocol, type ProviderProtocol } from './product.js';
import { isTokenizerProfileId, type TokenizerProfileId } from './tokenizer-profiles.js';
import { plannedImageMetadata } from './provider-image-reference.js';

export const DEFAULT_INPUT_TOKEN_LIMIT = 450_000;
export const MIN_INPUT_TOKEN_LIMIT = 8_192;
export const MAX_INPUT_TOKEN_LIMIT = 1_000_000;
export const CONTEXT_ESTIMATOR = 'o200k_base-v1' as const;
export const MODEL_CONTEXT_ESTIMATOR = 'model-local-v1' as const;
export type ContextBudget =
  | { inputTokenLimit: number; estimator: typeof CONTEXT_ESTIMATOR }
  | {
      inputTokenLimit: number;
      estimator: typeof MODEL_CONTEXT_ESTIMATOR;
      tokenizer: TokenizerProfileId;
    };

export function validateContextBudget(value: unknown): ContextBudget {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    !Object.hasOwn(value, 'inputTokenLimit') ||
    !Object.hasOwn(value, 'estimator')
  ) {
    throw new ProviderContractError('INVALID_CONTEXT_BUDGET');
  }
  const budget = value as ContextBudget;
  if (
    !Number.isSafeInteger(budget.inputTokenLimit) ||
    budget.inputTokenLimit < MIN_INPUT_TOKEN_LIMIT ||
    budget.inputTokenLimit > MAX_INPUT_TOKEN_LIMIT
  ) {
    throw new ProviderContractError('INVALID_CONTEXT_BUDGET');
  }
  if (budget.estimator === CONTEXT_ESTIMATOR && Object.keys(value).length === 2)
    return { inputTokenLimit: budget.inputTokenLimit, estimator: CONTEXT_ESTIMATOR };
  if (
    budget.estimator === MODEL_CONTEXT_ESTIMATOR &&
    Object.keys(value).length === 3 &&
    Object.hasOwn(value, 'tokenizer') &&
    isTokenizerProfileId(budget.tokenizer)
  )
    return {
      inputTokenLimit: budget.inputTokenLimit,
      estimator: MODEL_CONTEXT_ESTIMATOR,
      tokenizer: budget.tokenizer,
    };
  throw new ProviderContractError('INVALID_CONTEXT_BUDGET');
}

export function contextBudgetForModel(model: {
  inputTokenLimit?: number;
  modelId?: string;
  maxOutputTokens?: number;
  tokenizer?: TokenizerProfileId;
  connection?: { protocol: ProviderProtocol };
}): ContextBudget {
  const configured = validateContextBudget({
    inputTokenLimit:
      model.inputTokenLimit === undefined ? DEFAULT_INPUT_TOKEN_LIMIT : model.inputTokenLimit,
    ...(model.tokenizer === undefined
      ? { estimator: CONTEXT_ESTIMATOR }
      : {
          estimator: MODEL_CONTEXT_ESTIMATOR,
          tokenizer: model.tokenizer,
        }),
  });
  const protocol = model.connection?.protocol;
  const capability =
    protocol && model.modelId ? modelCapability(protocol, model.modelId) : undefined;
  const window = isGeminiProtocol(capability?.protocol)
    ? 1_048_576
    : capability?.protocol === 'anthropic-messages-v1' ||
        capability?.protocol === 'deepseek-chat-v1'
      ? 1_000_000
      : capability?.protocol === 'openai-responses-v1' || capability?.protocol === 'openai-chat-v1'
        ? 1_050_000
        : undefined;
  if (window === undefined) return configured;
  const reservedOutput = model.maxOutputTokens ?? capability!.maxOutputTokens;
  if (
    !Number.isSafeInteger(reservedOutput) ||
    reservedOutput < 1 ||
    reservedOutput > capability!.maxOutputTokens
  )
    throw new ProviderContractError('INVALID_CONTEXT_BUDGET');
  return validateContextBudget({
    ...configured,
    inputTokenLimit: Math.min(
      configured.inputTokenLimit,
      window - reservedOutput,
      MAX_INPUT_TOKEN_LIMIT
    ),
  });
}

export function estimateContextTokens(value: unknown, budget?: ContextBudget): number {
  return estimateContextInput(value, budget).totalTokens;
}

export function estimateImageTokens(width: number, height: number): number {
  const clampedWidth = Math.min(Math.max(width, 1), 2048);
  const clampedHeight = Math.min(Math.max(height, 1), 2048);
  return Math.min(2048, Math.max(256, Math.ceil((clampedWidth * clampedHeight) / 750) + 85));
}

export function estimateContextInput(value: unknown, budget?: ContextBudget) {
  if (
    value === undefined ||
    typeof value === 'function' ||
    typeof value === 'symbol' ||
    typeof value === 'bigint'
  ) {
    throw new ProviderContractError('INVALID_CONTEXT_INPUT');
  }
  const checked = budget === undefined ? undefined : validateContextBudget(budget);
  const profile = checked?.estimator === MODEL_CONTEXT_ESTIMATOR ? checked.tokenizer : undefined;

  let imageTokens = 0;
  let imageCount = 0;
  let rawTokens = 0;

  let commaTokens: number | undefined;
  let openBraceTokens: number | undefined;
  let closeBraceTokens: number | undefined;
  let openBracketTokens: number | undefined;
  let closeBracketTokens: number | undefined;

  const countPiece = (text: string) => {
    rawTokens += countTextTokens(text, profile);
  };
  const getCommaTokens = () => (commaTokens ??= countTextTokens(',', profile));
  const getOpenBraceTokens = () => (openBraceTokens ??= countTextTokens('{', profile));
  const getCloseBraceTokens = () => (closeBraceTokens ??= countTextTokens('}', profile));
  const getOpenBracketTokens = () => (openBracketTokens ??= countTextTokens('[', profile));
  const getCloseBracketTokens = () => (closeBracketTokens ??= countTextTokens(']', profile));

  const seen = new Set<object>();

  const resolveValue = (key: string, input: unknown): unknown => {
    let current = input;
    if (current !== null && (typeof current === 'object' || typeof current === 'function')) {
      const toJson = (current as { toJSON?: unknown }).toJSON;
      if (typeof toJson === 'function') {
        current = toJson.call(current, key);
      }
    }
    if (current instanceof String || current instanceof Number || current instanceof Boolean) {
      current = current.valueOf();
    }
    return current;
  };

  const serializePrimitive = (val: unknown): string | undefined => {
    if (val === null) return 'null';
    const type = typeof val;
    if (type === 'boolean') return val ? 'true' : 'false';
    if (type === 'number') return Number.isFinite(val) ? String(val) : 'null';
    if (type === 'string') return JSON.stringify(val);
    if (type === 'bigint') throw new ProviderContractError('INVALID_CONTEXT_INPUT');
    return undefined;
  };

  const walk = (key: string, input: unknown, inArray: boolean, isRoot: boolean): boolean => {
    const resolved = resolveValue(key, input);
    const image = plannedImageMetadata(resolved);
    if (image) {
      imageCount++;
      imageTokens += estimateImageTokens(image.width, image.height);
      countPiece(JSON.stringify({ type: 'image', width: image.width, height: image.height }));
      return true;
    }

    if (resolved === undefined || typeof resolved === 'function' || typeof resolved === 'symbol') {
      if (isRoot) throw new ProviderContractError('INVALID_CONTEXT_INPUT');
      if (inArray) {
        countPiece('null');
        return true;
      }
      return false;
    }

    const primitive = serializePrimitive(resolved);
    if (primitive !== undefined) {
      countPiece(primitive);
      return true;
    }

    const obj = resolved as object;
    walkContainer(obj);
    return true;
  };

  const walkContainer = (obj: object): void => {
    if (seen.has(obj)) throw new ProviderContractError('INVALID_CONTEXT_INPUT');
    seen.add(obj);
    try {
      if (Array.isArray(obj)) {
        if (obj.length === 0) {
          countPiece('[]');
        } else {
          rawTokens += getOpenBracketTokens();
          for (let i = 0; i < obj.length; i++) {
            if (i > 0) rawTokens += getCommaTokens();
            walk(String(i), obj[i], true, false);
          }
          rawTokens += getCloseBracketTokens();
        }
        return;
      }
      const keys = Object.keys(obj);
      const record = obj as Record<string, unknown>;
      const resolvedEntries: Array<{
        key: string;
        primitive?: string;
        container?: object;
        image?: { width: number; height: number };
      }> = [];
      let isLeaf = true;
      for (let i = 0; i < keys.length; i++) {
        const propKey = keys[i]!;
        const propResolved = resolveValue(propKey, record[propKey]);
        const propImage = plannedImageMetadata(propResolved);
        if (propImage) {
          isLeaf = false;
          resolvedEntries.push({ key: propKey, image: propImage });
          continue;
        }
        if (
          propResolved === undefined ||
          typeof propResolved === 'function' ||
          typeof propResolved === 'symbol'
        ) {
          continue;
        }
        const propPrimitive = serializePrimitive(propResolved);
        if (propPrimitive !== undefined) {
          resolvedEntries.push({ key: propKey, primitive: propPrimitive });
        } else {
          isLeaf = false;
          resolvedEntries.push({ key: propKey, container: propResolved as object });
        }
      }
      if (resolvedEntries.length === 0) {
        countPiece('{}');
        return;
      }
      if (isLeaf) {
        let leafJson = '{';
        for (let i = 0; i < resolvedEntries.length; i++) {
          if (i > 0) leafJson += ',';
          const entry = resolvedEntries[i]!;
          leafJson += `${JSON.stringify(entry.key)}:${entry.primitive}`;
        }
        leafJson += '}';
        countPiece(leafJson);
        return;
      }
      rawTokens += getOpenBraceTokens();
      for (let i = 0; i < resolvedEntries.length; i++) {
        if (i > 0) rawTokens += getCommaTokens();
        const entry = resolvedEntries[i]!;
        if (entry.image) {
          imageCount++;
          imageTokens += estimateImageTokens(entry.image.width, entry.image.height);
          countPiece(
            `${JSON.stringify(entry.key)}:${JSON.stringify({
              type: 'image',
              width: entry.image.width,
              height: entry.image.height,
            })}`
          );
        } else if (entry.primitive !== undefined) {
          countPiece(`${JSON.stringify(entry.key)}:${entry.primitive}`);
        } else {
          countPiece(`${JSON.stringify(entry.key)}:`);
          walkContainer(entry.container!);
        }
      }
      rawTokens += getCloseBraceTokens();
    } finally {
      seen.delete(obj);
    }
  };

  try {
    walk('', value, false, true);
  } catch (error) {
    if (error instanceof ProviderContractError) throw error;
    throw new ProviderContractError('INVALID_CONTEXT_INPUT');
  }

  const textTokens = Math.ceil((rawTokens * 11) / 10);
  return {
    textTokens,
    imageTokens,
    imageCount,
    imageEstimate: imageCount ? ('conservative-dimensions-v1' as const) : null,
    totalTokens: textTokens + imageTokens,
  };
}

export function assertContextBudget(body: unknown, budget?: ContextBudget): void {
  if (budget === undefined) return;
  const checked = validateContextBudget(budget);
  if (estimateContextTokens(body, checked) > checked.inputTokenLimit)
    throw new ProviderContractError('INPUT_CONTEXT_LIMIT_EXCEEDED');
}
