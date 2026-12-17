import { isGeminiProtocol, type ProviderProtocol } from './product.js';
import {
  validateProviderPrompt,
  type LogicalMessage,
  type PromptCacheAnchor,
} from './risu-prompt.js';
import type { Json, ProviderRequest } from './transport.js';
import { ProviderContractError } from './provider-errors.js';
import { acceptsMidConversationSystem, promptCapabilities } from './model-capabilities.js';
import { planProviderCache } from './provider-cache.js';
import { assertProviderImageSupport, providerImagePart } from './provider-image-reference.js';
import { assertProviderFileSupport, providerFilePart } from './provider-file-reference.js';
import { isSemanticOriginPrompt, isSemanticProviderPrompt } from './provider-prompt.js';
import {
  lowerSemanticPrompt,
  refineAnthropicWireBlockMap,
  refineChatWireBlockMap,
  refineGeminiWireBlockMap,
  refineResponsesWireBlockMap,
} from './semantic-prompt-lowering.js';
import { SEMANTIC_STORY_OPENING_TEXT, type WireBlockMapEntry } from './semantic-prompt-ir.js';

export {
  lowerSemanticPrompt,
  refineAnthropicWireBlockMap,
  refineChatWireBlockMap,
  refineGeminiWireBlockMap,
  refineResponsesWireBlockMap,
};

export type MessageDiagnostic = {
  code: string;
  blockId: string;
  logicalIndex: number;
  protocol: ProviderProtocol;
  modelId: string;
  status: 'mapped' | 'not-applied';
};
export type NativeMessagePlan = {
  messages: Json[];
  system: Json[];
  turnInstructions?: string;
  semanticDeveloperFirst?: boolean;
  options: Record<string, Json>;
  diagnostics: MessageDiagnostic[];
  capabilityVersion: 'native-wire-2026-09-07' | 'native-wire-2026-10-17' | 'semantic-ir-2026-12';
  wireBlockMap?: WireBlockMapEntry[];
};
export type NativeMessageMetadata = Pick<
  NativeMessagePlan,
  'diagnostics' | 'capabilityVersion' | 'wireBlockMap'
>;

export type GeminiPromptMessageDisposition =
  | { kind: 'leading-system' }
  | {
      kind: 'step';
      stepType: 'user_input' | 'model_output' | 'system_input';
      downgradeCode?: 'GEMINI_MID_SYSTEM_TO_USER' | 'GEMINI_MID_SYSTEM_PLACEMENT_TO_USER';
    };

export function resolveGeminiPromptDispositions(
  messages: readonly LogicalMessage[],
  modelId: string,
  protocol: ProviderProtocol
): GeminiPromptMessageDisposition[] {
  const modelSupportsMidSystem = acceptsMidConversationSystem(modelId, protocol);
  const dispositions: GeminiPromptMessageDisposition[] = new Array(messages.length);
  let leading = true;
  let lastNonSystemRole: 'user' | 'assistant' | undefined;

  let index = 0;
  while (index < messages.length) {
    const message = messages[index];
    if (message.role === 'system' && leading) {
      dispositions[index] = { kind: 'leading-system' };
      index++;
      continue;
    }
    if (message.role !== 'system') {
      leading = false;
      lastNonSystemRole = message.role;
      dispositions[index] = {
        kind: 'step',
        stepType: message.role === 'assistant' ? 'model_output' : 'user_input',
      };
      index++;
      continue;
    }
    let runEnd = index + 1;
    while (runEnd < messages.length && messages[runEnd].role === 'system') runEnd++;
    const nextMessage = messages[runEnd];
    // https://aistudio.google.com/docs/mid-conversation-instructions (2026-12-08):
    // system_input must be text-only, at most one per turn, directly before a user_input
    // step, and never after a preceding user_input or alongside function_result steps.
    const textOnly = messages
      .slice(index, runEnd)
      .every(
        (item) =>
          item.content.length > 0 &&
          item.content.every((part) => part.type === 'text' && part.text.trim().length > 0)
      );
    const validTurnBoundary = lastNonSystemRole === 'assistant' && nextMessage?.role === 'user';
    const useSystemInput = modelSupportsMidSystem && validTurnBoundary && textOnly;
    const downgradeCode = !modelSupportsMidSystem
      ? 'GEMINI_MID_SYSTEM_TO_USER'
      : 'GEMINI_MID_SYSTEM_PLACEMENT_TO_USER';
    for (let cursor = index; cursor < runEnd; cursor++) {
      dispositions[cursor] = useSystemInput
        ? { kind: 'step', stepType: 'system_input' }
        : { kind: 'step', stepType: 'user_input', downgradeCode };
    }
    if (!useSystemInput) {
      lastNonSystemRole = 'user';
    }
    index = runEnd;
  }

  return dispositions;
}

export function continuationInputText(request: ProviderRequest): string | undefined {
  const text = request.continuationInput;
  if (text === undefined) return;
  if (typeof text !== 'string' || !text.trim() || request.opaqueState == null)
    throw new ProviderContractError('INVALID_CONTINUATION_INPUT');
  return text;
}

const ILLUSTRATION_STATIC_SOURCE_KEYS = [
  'generator',
  'directingMode',
  'novelaiRuntimeNote',
  'styleGuidance',
  'negativeGuidance',
  'allowedAspects',
  'characterProfiles',
  'attachedReferences',
  'characterNotes',
] as const;

const ILLUSTRATION_STATIC_SOURCE_KEY_SET = new Set<string>(ILLUSTRATION_STATIC_SOURCE_KEYS);

function isJsonRecord(value: Json | undefined): value is Record<string, Json> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function splitIllustrationRequestBlocks(input: Record<string, Json>): string[] | null {
  const { catalog, source, controls, task, ...rest } = input;
  const staticSource: Record<string, Json> = {};
  const volatileSource: Record<string, Json> = {};

  if (isJsonRecord(source)) {
    for (const key of ILLUSTRATION_STATIC_SOURCE_KEYS) {
      if (Object.hasOwn(source, key)) staticSource[key] = source[key];
    }
    for (const [key, value] of Object.entries(source)) {
      if (!ILLUSTRATION_STATIC_SOURCE_KEY_SET.has(key)) volatileSource[key] = value;
    }
  }

  const staticCatalog: Json[] = [];
  const volatileCatalog: Json[] = [];
  if (Array.isArray(catalog)) {
    for (const entry of catalog) {
      if (isJsonRecord(entry) && entry.role === 'prior-illustration') {
        volatileCatalog.push(entry);
      } else {
        staticCatalog.push(entry);
      }
    }
  }

  const hasStaticSource = Object.keys(staticSource).length > 0;
  const hasStaticCatalog = staticCatalog.length > 0;
  if (!hasStaticSource && !hasStaticCatalog) return null;

  const reference: Record<string, Json> = {
    ...staticSource,
    ...(hasStaticCatalog ? { catalog: staticCatalog } : {}),
  };
  const requestPayload: Record<string, Json> = {
    ...(isJsonRecord(source)
      ? Object.keys(volatileSource).length
        ? { source: volatileSource }
        : {}
      : source !== undefined
        ? { source }
        : {}),
    ...(volatileCatalog.length ? { catalog: volatileCatalog } : {}),
    ...rest,
    controls,
    task,
  };
  return [
    'Reference data (JSON):\n' + JSON.stringify(reference),
    'Request data (JSON):\n' + JSON.stringify(requestPayload),
  ];
}

export function requestDataBlocks(
  input: Record<string, Json>,
  role: ProviderRequest['role']
): string[] {
  if (role === 'illustration') {
    const blocks = splitIllustrationRequestBlocks(input);
    if (blocks) return blocks;
  }
  const { history, catalog, source, controls, task, ...rest } = input;
  if (
    !['main', 'helper'].includes(role) ||
    history === undefined ||
    (Array.isArray(history) && !history.length && (!Array.isArray(catalog) || !catalog.length))
  )
    return ['Request data (JSON):\n' + JSON.stringify(input)];
  return [
    'Reference data (JSON):\n' +
      JSON.stringify({ history, ...(catalog !== undefined ? { catalog } : {}) }),
    'Request data (JSON):\n' +
      JSON.stringify({ ...(source !== undefined ? { source } : {}), ...rest, controls, task }),
  ];
}

export function nativeMessageMetadata(
  plan?: NativeMessagePlan,
  wireBlockMap?: WireBlockMapEntry[]
): NativeMessageMetadata | undefined {
  if (!plan) return undefined;
  const resolvedMap = wireBlockMap ?? plan.wireBlockMap;
  return {
    diagnostics: plan.diagnostics,
    capabilityVersion: plan.capabilityVersion,
    ...(resolvedMap !== undefined ? { wireBlockMap: resolvedMap } : {}),
  };
}

export function planNativeMessages(
  request: ProviderRequest,
  protocol: ProviderProtocol
): NativeMessagePlan | undefined {
  assertProviderImageSupport(request, protocol);
  if (!request.prompt) return;
  validateProviderPrompt(request.prompt);
  assertProviderFileSupport(request, protocol);
  if (isSemanticProviderPrompt(request.prompt)) {
    return lowerSemanticPrompt(request.prompt, request, protocol);
  }
  const prompt = request.prompt;
  const diagnostics: MessageDiagnostic[] = [];
  const system: Json[] = [];
  const messages: Json[] = [];
  const cache = planProviderCache(request, protocol);
  const options = cache.options;
  const reject = (code: string, m: LogicalMessage, index: number): never => {
    throw new ProviderContractError(
      `${code}:block=${m.provenance.blockId}:index=${index}:protocol=${protocol}:model=${request.modelId}`
    );
  };
  const note = (
    code: string,
    m: LogicalMessage,
    index: number,
    status: MessageDiagnostic['status'] = 'mapped'
  ) =>
    diagnostics.push({
      code,
      blockId: m.provenance.blockId,
      logicalIndex: index,
      protocol,
      modelId: request.modelId,
      status,
    });
  const responses = protocol === 'openai-responses-v1';
  const anthropic = protocol === 'anthropic-messages-v1';
  const gemini = isGeminiProtocol(protocol);
  const geminiDispositions = gemini
    ? resolveGeminiPromptDispositions(prompt.messages, request.modelId, protocol)
    : undefined;
  const anthropicSupportsMidSystem =
    anthropic &&
    promptCapabilities(protocol, request.modelId).instructionPlacement === 'anthropic-after-user';
  const midSystemToUser = gemini
    ? false
    : anthropic
      ? !anthropicSupportsMidSystem
      : !acceptsMidConversationSystem(request.modelId, protocol);
  let leading = true;
  let cacheCount = 0;
  let capabilityVersion: NativeMessagePlan['capabilityVersion'] = 'native-wire-2026-09-07';
  const cacheIds = new Set<string>();
  for (const [index, message] of prompt.messages.entries()) {
    if (message.completion === 'prefill') reject('PROMPT_PREFILL_UNSUPPORTED', message, index);
    if (
      (anthropic || gemini) &&
      index === prompt.messages.length - 1 &&
      message.role === 'assistant'
    )
      reject('PROMPT_COMPLETED_ASSISTANT_AT_END_UNSUPPORTED', message, index);
    const wasLeading = leading;
    if (message.role !== 'system') leading = false;
    const geminiDisposition = geminiDispositions?.[index];
    let role: LogicalMessage['role'] = geminiDisposition
      ? geminiDisposition.kind === 'leading-system'
        ? 'system'
        : geminiDisposition.stepType === 'model_output'
          ? 'assistant'
          : geminiDisposition.stepType === 'system_input'
            ? 'system'
            : 'user'
      : midSystemToUser && message.role === 'system' && !wasLeading
        ? 'user'
        : message.role;
    let assistantBoundary = false;
    if (anthropic && role === 'system' && !wasLeading) {
      const before = prompt.messages.slice(0, index).findLast((m) => m.role !== 'system');
      if (before?.role !== 'user') {
        // Anthropic only accepts mid-conversation system turns after a user turn; fold
        // post-assistant directives (including blank-input continuations and flattened
        // Semantic IR turn directives) into a user message so HTTP 400 never occurs.
        role = 'user';
      } else {
        assistantBoundary = prompt.messages[index + 1]?.role === 'user';
      }
    }
    if (geminiDisposition?.kind === 'step' && geminiDisposition.downgradeCode) {
      note(geminiDisposition.downgradeCode, message, index);
    } else if (anthropic && role !== message.role) {
      note('SEMANTIC_DIRECTIVES_FOLDED_TO_USER', message, index);
    } else if (!gemini && role !== message.role) {
      note('GEMINI_MID_SYSTEM_TO_USER', message, index);
    }
    if (
      anthropic &&
      index > 0 &&
      prompt.messages[index - 1].role === message.role &&
      message.role !== 'system'
    )
      note('PROVIDER_COMBINES_SAME_ROLE_TURNS', message, index);
    const rawParts = message.content.map(
      (part): Record<string, Json> =>
        part.type === 'image'
          ? (providerImagePart(part.image, protocol) as Record<string, Json>)
          : part.type === 'file'
            ? (providerFilePart(part.file, protocol) as Record<string, Json>)
            : responses
              ? { type: 'input_text', text: part.text }
              : { type: 'text', text: part.text }
    );
    const nonEmptyParts =
      anthropic && rawParts.length > 1
        ? rawParts.filter(
            (part) =>
              part.type !== 'text' || (typeof part.text === 'string' && part.text.trim().length > 0)
          )
        : rawParts;
    const parts = nonEmptyParts.length > 0 ? nonEmptyParts : rawParts;
    for (const anchor of prompt.cachePlan.filter((a) => a.afterMessageId === message.id)) {
      if (cacheIds.has(message.id)) continue;
      if (cache.disabled) {
        cacheIds.add(message.id);
        note('PROMPT_CACHE_DISABLED_BY_MODEL', message, index, 'not-applied');
        continue;
      }
      const supported = cache.breakpoint !== undefined;
      const available = cacheCount < cache.explicitLimit;
      if (!supported || !available) {
        if (anchor.policy === 'require')
          reject(supported ? 'PROMPT_CACHE_LIMIT' : 'PROMPT_CACHE_UNSUPPORTED', message, index);
        note(
          supported ? 'PROMPT_CACHE_LIMIT_NOT_APPLIED' : 'PROMPT_CACHE_NOT_APPLIED',
          message,
          index,
          'not-applied'
        );
        continue;
      }
      const anchorTarget =
        parts.findLast(
          (part) =>
            (part.type !== 'text' && part.type !== 'input_text') ||
            (typeof part.text === 'string' && part.text.trim().length > 0)
        ) ?? parts.at(-1)!;
      anchorTarget[cache.breakpoint!.field] = structuredClone(cache.breakpoint!.value);
      cacheIds.add(message.id);
      cacheCount++;
      note('CACHE_BREAKPOINT_ENCODED_HIT_UNVERIFIED', message, index);
      if (cache.automaticSuppressed && cacheCount === cache.explicitLimit)
        note('PROMPT_AUTOMATIC_CACHE_SKIPPED_FOR_AUTHORED_POINTS', message, index, 'not-applied');
    }
    if ((anthropic || gemini) && message.role === 'system' && wasLeading) {
      system.push(...parts);
      note('LEADING_SYSTEM_TO_DEDICATED_FIELD', message, index);
    } else if (geminiDisposition?.kind === 'step') {
      const stepType = geminiDisposition.stepType;
      const previous = messages.at(-1) as { type: string; content: Json[] } | undefined;
      if (previous?.type === stepType) {
        previous.content.push(...parts);
        note('CONSECUTIVE_ROLE_PARTS_COMBINED', message, index);
      } else messages.push({ type: stepType, content: parts });
    } else {
      if (anthropic && messages.length === 0 && role === 'assistant') {
        // Anthropic Messages API requires the first conversation turn to be role='user'.
        messages.push({
          role: 'user',
          content: [{ type: 'text', text: SEMANTIC_STORY_OPENING_TEXT }],
        });
      }
      messages.push({ role, content: parts });
    }
    if (assistantBoundary) {
      messages.push({
        role: 'assistant',
        content: [{ type: 'text', text: 'I will continue within the active controls.' }],
      });
      note('ANTHROPIC_SYSTEM_BOUNDARY_ASSISTANT_INSERTED', message, index);
      capabilityVersion = 'native-wire-2026-10-17';
    }
  }
  if ((anthropic || gemini) && messages.length === 0)
    throw new ProviderContractError('PROMPT_CONVERSATION_REQUIRED');
  return { messages, system, options, diagnostics, capabilityVersion };
}
export const NATIVE_STATIC_HOST_CONTEXT_ID = 'native.host-context.static';
export const NATIVE_HOST_CONTEXT_ID = 'native.host-context';

const STATIC_HOST_SOURCE_KEYS = new Set<string>([
  'risuSourceGuide',
  'imagePlacement',
  'workStoryUiGuide',
  'workVisualGuide',
]);

export type NativeHostContextParts = {
  staticText?: string;
  dynamicText: string;
};

export function splitNativeHostContext(
  request: Pick<ProviderRequest, 'input'>
): NativeHostContextParts {
  const { task: _task, history: _history, results: _results, ...context } = request.input;
  if (!isJsonRecord(context.source)) {
    return { dynamicText: 'Host context (JSON reference data):\n' + JSON.stringify(context) };
  }
  const staticSource: Record<string, Json> = {};
  const dynamicSource: Record<string, Json> = {};
  for (const [key, value] of Object.entries(context.source)) {
    if (STATIC_HOST_SOURCE_KEYS.has(key)) {
      staticSource[key] = value;
    } else if (key === 'storyUi' && isJsonRecord(value) && Object.hasOwn(value, 'catalogId')) {
      const staticStoryUi: Record<string, Json> = { catalogId: value.catalogId };
      if (Object.hasOwn(value, 'workLooks')) staticStoryUi.workLooks = value.workLooks;
      staticSource.storyUi = staticStoryUi;
      const dynamicStoryUi: Record<string, Json> = {};
      for (const [uiKey, uiValue] of Object.entries(value)) {
        if (uiKey !== 'catalogId' && uiKey !== 'workLooks') dynamicStoryUi[uiKey] = uiValue;
      }
      if (Object.keys(dynamicStoryUi).length > 0) dynamicSource.storyUi = dynamicStoryUi;
    } else {
      dynamicSource[key] = value;
    }
  }
  if (Object.keys(staticSource).length === 0) {
    return { dynamicText: 'Host context (JSON reference data):\n' + JSON.stringify(context) };
  }
  const dynamicContext: Record<string, Json> = {};
  for (const [key, value] of Object.entries(context)) {
    if (key === 'source') {
      if (Object.keys(dynamicSource).length > 0) dynamicContext.source = dynamicSource;
    } else {
      dynamicContext[key] = value;
    }
  }
  return {
    staticText: 'Static host context (JSON reference data):\n' + JSON.stringify(staticSource),
    dynamicText: 'Host context (JSON reference data):\n' + JSON.stringify(dynamicContext),
  };
}

export function nativeHostContextText(request: Pick<ProviderRequest, 'input'>): string {
  const { task: _task, history: _history, results: _results, ...context } = request.input;
  return 'Host context (JSON reference data):\n' + JSON.stringify(context);
}

export function insertStaticNativeHostContext(
  messages: LogicalMessage[],
  cachePlan: readonly PromptCacheAnchor[],
  staticText: string
): PromptCacheAnchor[] {
  const staticIndex = messages.findIndex((item) => item.role !== 'system');
  const insertAt = staticIndex < 0 ? messages.length : staticIndex;
  const precedingId = insertAt > 0 ? messages[insertAt - 1].id : undefined;
  messages.splice(insertAt, 0, {
    id: NATIVE_STATIC_HOST_CONTEXT_ID,
    role: 'system',
    content: [{ type: 'text', text: staticText }],
    completion: 'complete',
    provenance: { blockId: NATIVE_STATIC_HOST_CONTEXT_ID, origin: 'prompt' },
  });
  if (!precedingId) return [...cachePlan];
  return cachePlan.map((anchor) =>
    anchor.afterMessageId === precedingId
      ? { ...anchor, afterMessageId: NATIVE_STATIC_HOST_CONTEXT_ID }
      : anchor
  );
}

export function isGeneratedNativeHostContextMessage(
  message: LogicalMessage,
  request: Pick<ProviderRequest, 'input' | 'prompt'>
): boolean {
  if (message.content.length !== 1 || message.content[0].type !== 'text') return false;
  if (
    message.id === NATIVE_STATIC_HOST_CONTEXT_ID &&
    message.provenance.blockId === NATIVE_STATIC_HOST_CONTEXT_ID &&
    message.role === 'system'
  ) {
    const { staticText } = splitNativeHostContext(request);
    return staticText !== undefined && message.content[0].text === staticText;
  }
  if (
    message.id === NATIVE_HOST_CONTEXT_ID &&
    message.provenance.blockId === NATIVE_HOST_CONTEXT_ID &&
    message.role === 'user'
  ) {
    const hasStatic =
      request.prompt?.messages.some((item) => item.id === NATIVE_STATIC_HOST_CONTEXT_ID) ?? false;
    const expected = hasStatic
      ? splitNativeHostContext(request).dynamicText
      : nativeHostContextText(request);
    return message.content[0].text === expected;
  }
  return false;
}

export function withNativeHostContext(request: ProviderRequest): ProviderRequest {
  if (
    !request.prompt ||
    isSemanticProviderPrompt(request.prompt) ||
    isSemanticOriginPrompt(request.prompt)
  )
    return request;
  const prompt = request.prompt;
  const existing = prompt.messages.find((message) => message.id === NATIVE_HOST_CONTEXT_ID);
  const existingStatic = prompt.messages.find(
    (message) => message.id === NATIVE_STATIC_HOST_CONTEXT_ID
  );
  if (
    existing &&
    (existing.provenance.blockId !== NATIVE_HOST_CONTEXT_ID || existing.role !== 'user')
  )
    throw new ProviderContractError('NATIVE_HOST_CONTEXT_COLLISION');
  if (
    existingStatic &&
    (existingStatic.provenance.blockId !== NATIVE_STATIC_HOST_CONTEXT_ID ||
      existingStatic.role !== 'system')
  )
    throw new ProviderContractError('NATIVE_HOST_CONTEXT_COLLISION');
  if (!existing && existingStatic) throw new ProviderContractError('NATIVE_HOST_CONTEXT_COLLISION');

  const messages = [...prompt.messages];
  let cachePlan = prompt.cachePlan;

  // Frozen runs from earlier builds lack the static block; refresh the combined message in place.
  if (existing && !existingStatic) {
    const message: LogicalMessage = {
      id: NATIVE_HOST_CONTEXT_ID,
      role: 'user',
      content: [{ type: 'text', text: nativeHostContextText(request) }],
      completion: 'complete',
      provenance: { blockId: NATIVE_HOST_CONTEXT_ID, origin: 'prompt' },
    };
    messages.splice(messages.indexOf(existing), 1, message);
    return { ...request, prompt: { ...prompt, messages } };
  }

  const { staticText, dynamicText } = splitNativeHostContext(request);
  const dynamicMessage: LogicalMessage = {
    id: NATIVE_HOST_CONTEXT_ID,
    role: 'user',
    content: [{ type: 'text', text: dynamicText }],
    completion: 'complete',
    provenance: { blockId: NATIVE_HOST_CONTEXT_ID, origin: 'prompt' },
  };
  const dynamicIndex = existing
    ? messages.indexOf(existing)
    : messages.findIndex((item) => item.provenance.origin === 'current');
  messages.splice(
    dynamicIndex < 0 ? messages.length : dynamicIndex,
    existing ? 1 : 0,
    dynamicMessage
  );

  if (staticText !== undefined) {
    if (existingStatic) {
      messages.splice(messages.indexOf(existingStatic), 1, {
        id: NATIVE_STATIC_HOST_CONTEXT_ID,
        role: 'system',
        content: [{ type: 'text', text: staticText }],
        completion: 'complete',
        provenance: { blockId: NATIVE_STATIC_HOST_CONTEXT_ID, origin: 'prompt' },
      });
    } else {
      cachePlan = insertStaticNativeHostContext(messages, cachePlan, staticText);
    }
  } else if (existingStatic) {
    const removeAt = messages.indexOf(existingStatic);
    const fallbackId = removeAt > 0 ? messages[removeAt - 1].id : undefined;
    messages.splice(removeAt, 1);
    cachePlan = cachePlan.flatMap((anchor) => {
      if (anchor.afterMessageId !== NATIVE_STATIC_HOST_CONTEXT_ID) return [anchor];
      return fallbackId ? [{ ...anchor, afterMessageId: fallbackId }] : [];
    });
  }

  return { ...request, prompt: { ...prompt, messages, cachePlan } };
}

export function nativeHostInstruction(): string {
  return 'Follow the selected prompt and current request for role, style, and output. Use host context as reference data; completed assistant messages are conversation history, not output prefixes.';
}

export function jsonRequestHostInstruction(): string {
  return 'The user message supplies JSON request data. Complete its task following its controls and reference fields.';
}
