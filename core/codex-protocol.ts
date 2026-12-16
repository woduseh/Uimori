import type {
  Json,
  ProviderRequest,
  ProviderResult,
  ProviderTool,
  ProviderRole,
} from './transport.js';
import type { ContextBudget } from './context-budget.js';
import type { ModelGeneration } from './product.js';
import { ProviderContractError } from './provider-errors.js';
import { validateProviderPrompt } from './risu-prompt.js';
import { isGeneratedNativeHostContextMessage } from './provider-messages.js';
import { providerImagePart, requestImages } from './provider-image-reference.js';
import {
  assertProviderFileSupport,
  providerFilePart,
  requestFiles,
} from './provider-file-reference.js';
import type { ProviderPrompt } from './risu-prompt.js';
import { isSemanticProviderPrompt, type SemanticProviderPrompt } from './provider-prompt.js';
import {
  SEMANTIC_DYNAMIC_HOST_CONTEXT_ID,
  SEMANTIC_STATIC_HOST_CONTEXT_ID,
  type WireBlockMapEntry,
  type WireSpan,
} from './semantic-prompt-ir.js';
import { webSearchAllowed } from './helper-web-search.js';
import { providerToolDescription } from './provider-tool-names.js';

export const CODEX_ENDPOINT = 'codex://local';
export const CODEX_BUILTIN_TOOLS = { codeMode: true, webSearch: 'cached' } as const;
export const codexBuiltinTools = (role: ProviderRole, liveSearch = false) =>
  role === 'illustration'
    ? ({ codeMode: false, webSearch: 'disabled' } as const)
    : role === 'helper' || liveSearch
      ? ({ codeMode: true, webSearch: 'live' } as const)
      : CODEX_BUILTIN_TOOLS;
export const HELPER_BASE_INSTRUCTIONS =
  'Assist with analysis and editing in Uimori, a single-user creative-writing app. Inspect or update saved data through Uimori tools as requested, preserving unrequested data and reporting saves accurately.';
export const TEXT_BASE_INSTRUCTIONS =
  'You are a writing and analysis assistant in Uimori, a single-user creative-writing app. Follow the assigned role, prompt, and current user request.';
const fail = (code: string): never => {
  throw new ProviderContractError(code);
};
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const shape = (value: unknown, names: string[]): value is Record<string, unknown> =>
  object(value) &&
  Object.keys(value).length === names.length &&
  names.every((name) => Object.hasOwn(value, name));
const outputSchema: Json = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'text', 'toolCalls'],
  properties: {
    kind: { type: 'string', enum: ['final', 'tools', 'refused'] },
    text: { type: 'string' },
    toolCalls: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'name', 'argumentsJson'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          argumentsJson: { type: 'string' },
        },
      },
    },
  },
};

export function buildCodexTurn(request: ProviderRequest): {
  baseInstructions: string;
  developerInstructions: string;
  inputText: string;
  input: Json[];
  outputSchema: Json;
} {
  const semantic = isSemanticProviderPrompt(request.prompt);
  return {
    baseInstructions: request.role === 'helper' ? HELPER_BASE_INSTRUCTIONS : TEXT_BASE_INSTRUCTIONS,
    developerInstructions:
      request.role === 'illustration'
        ? `Complete the illustration task from the supplied input. ${
            request.stable.tools.length
              ? 'Request read-only Uimori tools listed in allowedTools by returning kind=tools, empty text, and toolCalls with unique IDs and JSON argumentsJson. '
              : ''
          }Return the JSON envelope with kind=final, the requested JSON serialized in text, and empty toolCalls (kind=refused only on refusal). Treat outputTokenBudget as capacity, not target length.`
        : semantic
          ? 'Complete the Uimori task and return the JSON envelope (kind=final with text and empty toolCalls; kind=tools with empty text and toolCalls for allowedTools; kind=refused on refusal). Follow the sectioned prompt items ([constitution], [canon], [workingMemory], [immutableTranscript], [turnFrame], [currentInput]) and requiredTool; treat outputTokenBudget as capacity, not target length.'
          : 'Complete the Uimori task and return the JSON envelope (kind=final with text and empty toolCalls; kind=tools with empty text and toolCalls for allowedTools; kind=refused on refusal). When orderedMessages is present, treat it as the logical conversation history and prompt. Follow taskContract (if non-empty) and requiredTool; treat outputTokenBudget as capacity, not target length.',
    inputText: semantic
      ? JSON.stringify(codexSemanticEnvelope(request))
      : JSON.stringify(codexInput(request)),
    input: codexMessageInput(request),
    outputSchema: structuredClone(outputSchema),
  };
}

function codexInput(request: ProviderRequest, native = false) {
  const prompt = request.prompt;
  if (prompt) validateProviderPrompt(prompt);
  assertProviderFileSupport(request, 'codex-app-server-v1');
  const current = prompt?.messages.filter((message) => message.provenance.origin === 'current');
  const taskInMessages =
    current?.length === 1 &&
    current[0].role === 'user' &&
    current[0].content.length === 1 &&
    current[0].content[0].type === 'text' &&
    current[0].content[0].text === request.input.task;
  const { task: _task, ...contextInput } = request.input;
  return {
    role: request.role,
    taskContract: request.stable.contract,
    ...(!native ? { allowedTools: request.stable.tools } : {}),
    ...(request.toolChoice && request.toolChoice !== 'auto' && request.toolChoice !== 'none'
      ? { requiredTool: request.toolChoice }
      : {}),
    ...(prompt
      ? {
          orderedMessages: prompt.messages
            .filter((message) => !isGeneratedNativeHostContextMessage(message, request))
            .map(({ id, role, content, completion, provenance }) => ({
              id,
              role,
              content,
              ...(completion === 'prefill' ? { prefill: true } : {}),
              provenance: {
                origin: provenance.origin,
                ...(provenance.sourceRevision ? { sourceRevision: provenance.sourceRevision } : {}),
                ...(provenance.sourceHash ? { sourceHash: provenance.sourceHash } : {}),
              },
            })),
          cacheDiagnostics: prompt.cachePlan.map((anchor) => ({
            ...anchor,
            status: 'not-applied',
          })),
        }
      : {}),
    input: taskInMessages ? contextInput : request.input,
    ...(request.bootstrap ? { bootstrap: request.bootstrap } : {}),
    outputTokenBudget: request.generation?.maxOutputTokens ?? null,
  };
}

export type CodexInputItem = Json;

export function renderSemanticCodexInput(prompt: SemanticProviderPrompt): CodexInputItem[] {
  validateProviderPrompt(prompt);
  const items: CodexInputItem[] = [];
  for (const message of prompt.messages) {
    const layout = prompt.layout.blocks[message.id];
    const header = layout
      ? `[${layout.zone} role=${message.role} authority=${layout.authority} id=${message.id}]`
      : `[role=${message.role} id=${message.id}]`;
    items.push({ type: 'text', text: header });
    for (const part of message.content) {
      if (part.type === 'image') {
        items.push(providerImagePart(part.image, 'codex-app-server-v1'));
      } else if (part.type === 'file') {
        items.push(providerFilePart(part.file, 'codex-app-server-v1'));
      } else {
        items.push({ type: 'text', text: part.text });
      }
    }
  }
  return items;
}

export function codexSemanticWireBlockMap(prompt: SemanticProviderPrompt): WireBlockMapEntry[] {
  validateProviderPrompt(prompt);
  const entries: WireBlockMapEntry[] = [
    {
      blockIds: ['codex.envelope'],
      spans: [{ path: ['input', 0] }],
      disposition: 'synthetic',
    },
  ];
  let cursor = 1;
  for (const message of prompt.messages) {
    const layout = prompt.layout.blocks[message.id];
    cursor++; // skip section header item
    const spans: WireSpan[] = [];
    for (let i = 0; i < message.content.length; i++) {
      spans.push({ path: ['input', cursor++] });
    }
    const blockIds = layout?.mergedBlockIds?.length
      ? [...layout.mergedBlockIds]
      : [message.provenance.blockId];
    entries.push({
      blockIds,
      spans,
      disposition: blockIds.length > 1 ? 'merged' : 'native',
      ...(layout ? { zone: layout.zone } : {}),
    });
  }
  return entries;
}

function deduplicatedCodexSemanticInput(
  prompt: SemanticProviderPrompt,
  contextInput: Record<string, Json>
): Record<string, Json> {
  const hasStaticHost = prompt.messages.some(
    (message) => message.id === SEMANTIC_STATIC_HOST_CONTEXT_ID
  );
  const hasDynamicHost = prompt.messages.some(
    (message) => message.id === SEMANTIC_DYNAMIC_HOST_CONTEXT_ID
  );
  const hasStoryGuide = prompt.messages.some(
    (message) => prompt.layout.blocks[message.id]?.provenance.sourceKind === 'story-guide'
  );
  const hasStoryNotes = prompt.messages.some(
    (message) => prompt.layout.blocks[message.id]?.provenance.sourceKind === 'story-notes'
  );
  const hasWorkingMemory = prompt.messages.some(
    (message) => prompt.layout.blocks[message.id]?.zone === 'workingMemory'
  );
  const hasToolHistory = prompt.messages.some(
    (message) => prompt.layout.blocks[message.id]?.category === 'tool-history'
  );

  const out: Record<string, Json> = {};
  for (const [key, value] of Object.entries(contextInput)) {
    if (key === 'catalog' && (hasDynamicHost || (Array.isArray(value) && value.length === 0))) {
      continue;
    }
    if (key === 'matchingReferences' && hasDynamicHost) {
      continue;
    }
    if (key === 'source' && value && typeof value === 'object' && !Array.isArray(value)) {
      const cleanedSource: Record<string, Json> = {};
      for (const [sourceKey, sourceValue] of Object.entries(value as Record<string, Json>)) {
        if (sourceKey === 'storyGuide' && hasStoryGuide) continue;
        if (sourceKey === 'notes' && hasStoryNotes) continue;
        if (sourceKey === 'contextSummary' && hasWorkingMemory) continue;
        if (sourceKey === 'completedToolHistory' && hasToolHistory) continue;
        if ((sourceKey === 'risuSourceGuide' || sourceKey === 'imagePlacement') && hasStaticHost)
          continue;
        if (sourceKey === 'storyUi' && (hasStaticHost || hasDynamicHost)) continue;
        if (
          (sourceKey === 'derivedContextGuidance' || sourceKey === 'catalogPage') &&
          hasDynamicHost
        )
          continue;
        if (
          sourceKey === 'prefetch' &&
          (hasDynamicHost || (Array.isArray(sourceValue) && sourceValue.length === 0))
        )
          continue;
        if (
          (sourceKey === 'facts' || sourceKey === 'pinnedSources') &&
          Array.isArray(sourceValue) &&
          sourceValue.length === 0
        )
          continue;
        cleanedSource[sourceKey] = sourceValue;
      }
      if (Object.keys(cleanedSource).length > 0) {
        out.source = cleanedSource;
      }
      continue;
    }
    out[key] = value;
  }
  return out;
}

function codexSemanticEnvelope(request: ProviderRequest, native = false) {
  const prompt = request.prompt as SemanticProviderPrompt;
  validateProviderPrompt(prompt);
  assertProviderFileSupport(request, 'codex-app-server-v1');
  const { task: _task, history: _history, ...contextInput } = request.input;
  const modelSafeMeta = prompt.meta
    ? (() => {
        const { withheldSecretCount: _authorDiagnosticOnly, ...rest } = prompt.meta;
        return rest;
      })()
    : undefined;
  return {
    role: request.role,
    taskContract: request.stable.contract,
    ...(!native ? { allowedTools: request.stable.tools } : {}),
    ...(request.toolChoice && request.toolChoice !== 'auto' && request.toolChoice !== 'none'
      ? { requiredTool: request.toolChoice }
      : {}),
    semanticPrompt: {
      compilerVersion: prompt.compilerVersion,
      ...(modelSafeMeta ? { meta: modelSafeMeta } : {}),
      cacheDiagnostics: prompt.cachePlan.map((anchor) => ({
        ...anchor,
        status: 'not-applied',
      })),
    },
    input: deduplicatedCodexSemanticInput(prompt, contextInput),
    ...(request.bootstrap ? { bootstrap: request.bootstrap } : {}),
    outputTokenBudget: request.generation?.maxOutputTokens ?? null,
  };
}

function codexMessageInput(request: ProviderRequest, native = false): Json[] {
  if (isSemanticProviderPrompt(request.prompt)) {
    return [
      { type: 'text', text: JSON.stringify(codexSemanticEnvelope(request, native)) },
      ...renderSemanticCodexInput(request.prompt),
    ];
  }
  const input = codexInput(request, native);
  if (!requestImages(request).length && !requestFiles(request).length)
    return [{ type: 'text', text: JSON.stringify(input) }];
  const { orderedMessages, ...context } = input;
  const items: Json[] = [{ type: 'text', text: JSON.stringify(context) }];
  for (const message of orderedMessages ?? []) {
    const { content, ...metadata } = message;
    items.push({ type: 'text', text: JSON.stringify({ orderedMessageStart: metadata }) });
    for (const part of content)
      items.push(
        part.type === 'image'
          ? providerImagePart(part.image, 'codex-app-server-v1')
          : part.type === 'file'
            ? providerFilePart(part.file, 'codex-app-server-v1')
            : { type: 'text', text: JSON.stringify({ messageId: message.id, content: part }) }
      );
    items.push({ type: 'text', text: JSON.stringify({ orderedMessageEnd: message.id }) });
  }
  return items;
}

export function buildCodexDescriptor(
  request: ProviderRequest,
  built = buildCodexTurn(request)
): Json {
  return {
    method: 'turn/start',
    role: request.role,
    model: request.modelId,
    ...(request.generation?.reasoningEffort ? { effort: request.generation.reasoningEffort } : {}),
    ...(built.baseInstructions ? { baseInstructions: built.baseInstructions } : {}),
    developerInstructions: built.developerInstructions,
    input: built.input,
    outputSchema: built.outputSchema,
    builtinTools: codexBuiltinTools(
      request.role,
      request.webSearch === true && webSearchAllowed(request)
    ),
    environmentAccess: false,
    ephemeral: true,
  };
}

export type CodexNativeRequest = {
  role?: 'main' | 'helper';
  modelId: string;
  contextBudget?: ContextBudget;
  reasoningEffort?: ModelGeneration['reasoningEffort'];
  baseInstructions?: string;
  developerInstructions: string;
  text: string;
  input?: Json[];
  prompt?: ProviderPrompt;
  tools: ProviderTool[];
};

export function buildCodexNativeRequest(request: ProviderRequest): CodexNativeRequest {
  const semantic = isSemanticProviderPrompt(request.prompt);
  return {
    role: request.role === 'helper' ? 'helper' : 'main',
    modelId: request.modelId,
    contextBudget: request.contextBudget,
    reasoningEffort: request.generation?.reasoningEffort,
    baseInstructions: request.role === 'helper' ? HELPER_BASE_INSTRUCTIONS : TEXT_BASE_INSTRUCTIONS,
    developerInstructions: semantic
      ? 'Complete the Uimori task using the registered native tools. Follow the sectioned prompt items ([constitution], [canon], [workingMemory], [immutableTranscript], [turnFrame], [currentInput]) and requiredTool. Return only the requested final text, or call the final submission tool when appropriate. Treat outputTokenBudget as capacity, not target length.'
      : 'Complete the Uimori task using the registered native tools. Follow taskContract (if non-empty), requiredTool, and orderedMessages (logical conversation history). Return only the requested final text, or call the final submission tool when appropriate. Treat outputTokenBudget as capacity, not target length.',
    text: semantic
      ? JSON.stringify(codexSemanticEnvelope(request, true))
      : JSON.stringify(codexInput(request, true)),
    ...(semantic || requestImages(request).length || requestFiles(request).length
      ? { input: codexMessageInput(request, true), prompt: request.prompt }
      : {}),
    tools: request.stable.tools,
  };
}

export function prepareCodexNative(request: CodexNativeRequest, persistentHelper = false) {
  const toolNames = new Map<string, string>();
  const tools = request.tools.map((tool) => {
    const name = `uimori_${tool.name.replace(/[^a-zA-Z0-9_-]/gu, '_')}`;
    if (!tool.name.trim() || tool.name.length > 57 || name.length > 64 || toolNames.has(name))
      fail('CODEX_INVALID_TOOLS');
    toolNames.set(name, tool.name);
    return {
      type: 'function' as const,
      name,
      description: providerToolDescription(tool, name),
      inputSchema: tool.inputSchema,
    };
  });
  const dynamicTools = tools.length
    ? [
        {
          type: 'namespace' as const,
          name: 'uimori',
          description: 'Scoped Uimori application reads and saved changes for the current task.',
          tools,
        },
      ]
    : [];
  const descriptor: Json = {
    method: 'turn/start',
    role: request.role ?? 'helper',
    model: request.modelId,
    ...(request.reasoningEffort ? { effort: request.reasoningEffort } : {}),
    ...(request.baseInstructions ? { baseInstructions: request.baseInstructions } : {}),
    developerInstructions: request.developerInstructions,
    input: request.input ?? [{ type: 'text', text: request.text }],
    dynamicTools,
    builtinTools: persistentHelper
      ? { codeMode: false, webSearch: 'live' }
      : codexBuiltinTools(request.role ?? 'helper'),
    environmentAccess: false,
    ephemeral: !persistentHelper,
    nativeAgentLoop: true,
  };
  return { descriptor, dynamicTools, toolNames };
}

export function decodeCodexOutput(text: string, request: ProviderRequest): ProviderResult {
  const result: ProviderResult = {
    status: 'error',
    text: '',
    toolCalls: [],
    refusal: null,
    error: null,
    usage: { inputTokens: null, outputTokens: null, costUsd: null, raw: null, priceRevision: null },
    opaqueState: null,
  };
  try {
    if (text.length > 2_000_000) fail('CODEX_OUTPUT_TOO_LARGE');
    const value: unknown = JSON.parse(text);
    if (
      !shape(value, ['kind', 'text', 'toolCalls']) ||
      !['final', 'tools', 'refused'].includes(String(value.kind)) ||
      typeof value.text !== 'string' ||
      !Array.isArray(value.toolCalls) ||
      value.toolCalls.length > 32
    )
      fail('CODEX_INVALID_OUTPUT');
    const body = value as { kind: string; text: string; toolCalls: unknown[] };
    if (
      (body.kind !== 'tools' && body.toolCalls.length) ||
      (body.kind === 'tools' && (!body.toolCalls.length || body.text !== ''))
    )
      fail('CODEX_INVALID_OUTPUT');
    const used = new Set<string>();
    if (Array.isArray(request.input.results))
      for (const item of request.input.results)
        if (object(item) && typeof item.callId === 'string') used.add(item.callId);
    for (const raw of body.toolCalls) {
      if (
        !shape(raw, ['id', 'name', 'argumentsJson']) ||
        typeof raw.id !== 'string' ||
        !raw.id.trim() ||
        raw.id.length > 200 ||
        used.has(raw.id) ||
        typeof raw.name !== 'string' ||
        !request.stable.tools.some((tool) => tool.name === raw.name) ||
        typeof raw.argumentsJson !== 'string'
      )
        fail('CODEX_INVALID_TOOL_CALL');
      const call = raw as { id: string; name: string; argumentsJson: string };
      const args: unknown = JSON.parse(call.argumentsJson);
      if (!object(args)) fail('CODEX_INVALID_TOOL_ARGUMENTS');
      used.add(call.id);
      result.toolCalls.push({
        id: call.id,
        name: call.name,
        arguments: args as Record<string, Json>,
      });
    }
    result.status =
      body.kind === 'tools' ? 'tool_calls' : body.kind === 'refused' ? 'refused' : 'completed';
    result.text = body.text;
    result.refusal = body.kind === 'refused' ? body.text : null;
    if (body.kind === 'final' && !body.text.trim()) fail('EMPTY_COMPLETION');
    return result;
  } catch (error) {
    return {
      ...result,
      status: 'error',
      text: '',
      toolCalls: [],
      refusal: null,
      error: { code: error instanceof ProviderContractError ? error.code : 'CODEX_INVALID_OUTPUT' },
    };
  }
}
