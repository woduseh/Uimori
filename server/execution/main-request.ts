import { modelRequestFields } from '../../core/model-request-fields.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { storyUiPrompt } from '../story/story-ui.js';
import { generationWithDefaultAutomaticCache } from '../../core/model-capabilities.js';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { contextBudgetForModel, estimateContextInput } from '../../core/context-budget.js';
import {
  CONTEXT_RETRIEVAL_GUIDANCE,
  SEMANTIC_IR_RETRIEVAL_GUIDANCE,
} from '../../core/context-summary-policy.js';
import { MAIN_READ_TOOLS } from '../../core/read-tools.js';
import { CATALOG_READ_GUIDANCE } from '../../core/read-access.js';
import { compileSnapshotPrompt } from '../library/prompt-snapshot.js';
import { nativeRisuPresetPending } from '../risu/risu-native-preset.js';
import { nativeRisuPending } from '../risu/risu-native-run.js';
import { attachMainHostContext, requestInput } from './main-host-context.js';
import { buildMainInput, type MainInput } from '../../core/writer-tools.js';
import type { RunSnapshot, ToolEvent } from '../../core/types.js';
import {
  isGeminiProtocol,
  supportsBatchExecution,
  type Connection,
  type ModelPreset,
} from '../../core/product.js';
import { encodeOpenAIBatch } from '../../core/openai-batch-protocol.js';
import {
  nativeMessageMetadata,
  planNativeMessages,
  withNativeHostContext,
  type NativeMessageMetadata,
} from '../../core/provider-messages.js';
import {
  isSemanticProviderPrompt,
  providerPromptFromCompilation,
} from '../../core/provider-prompt.js';
import {
  appendSemanticToolHistory,
  SEMANTIC_PROMPT_IR_VERSION,
} from '../../core/semantic-prompt-ir.js';
import {
  STORY_WRITEBACK_GUIDANCE,
  writerWritebackContract,
  type WriterSceneField,
  WRITER_WRITEBACK_SCHEMA,
} from '../../core/writer-writeback.js';
import {
  ProviderContractError,
  validateRequest,
  type Json,
  type ProviderRequest,
  type ProviderTool,
} from '../../core/transport.js';
import { encodeResponses } from '../../core/openai-protocol.js';
import { encodeChat } from '../../core/openai-chat-protocol.js';
import { encodeAnthropic } from '../../core/anthropic-protocol.js';
import { diagnosticVertexBody, encodeVertex } from '../../core/vertex-protocol.js';
import {
  buildCodexDescriptor,
  buildCodexNativeRequest,
  codexSemanticWireBlockMap,
  prepareCodexNative,
} from '../../core/codex-protocol.js';

export const STORY_SUBMIT_MAX_CHARS = SOURCE_TEXT_MAX_CHARS;
function storySubmitTool(writeback?: Json): ProviderTool {
  return {
    name: 'story.submit',
    description: writeback
      ? 'Submit the finished reader-facing fiction in content (no preface, analysis, or commentary), optionally accompanied by structured narrative/state writeback. Call alone to complete the run.'
      : 'Submit the finished reader-facing fiction in content (no preface, analysis, or commentary). Call alone to complete the run.',
    inputSchema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          minLength: 1,
          maxLength: STORY_SUBMIT_MAX_CHARS,
          description: 'The finished fiction as the reader should see it.',
        },
        ...(writeback ? { writeback } : {}),
      },
      required: ['content'],
      additionalProperties: false,
    },
  };
}

// Non-semantic Risu programs retain their existing optional submission schema.
export const STORY_SUBMIT_TOOL = storySubmitTool(WRITER_WRITEBACK_SCHEMA);

function semanticWriteback(snapshot: RunSnapshot) {
  // Only authored resources and exported hooks can change the stable prefix.
  // Never branch on this turn's cast, disclosed secrets, ledger counts or state values.
  const work = snapshot.profile?.nativeWork?.work;
  const graph = Boolean(snapshot.narrative?.canonEntityIndexMd);
  const managed = snapshot.narrative?.scriptStateOwner === 'script';
  const fields: WriterSceneField[] = [];
  if (graph) fields.push('location');
  if (work && !managed) {
    if (graph) fields.push('outfits');
    if (work.audio?.tracks?.some((track) => track.kind === 'bgm')) fields.push('bgm');
    if (work.controls?.length || snapshot.profile?.workSession?.fields.length)
      fields.push('controls');
    if (snapshot.narrative?.scriptStateOwner === 'writer' || (graph && !work.scripts))
      fields.push('state', 'appendState');
  }
  return writerWritebackContract(graph, fields);
}

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
export function storySubmissionEnabled(snapshot: RunSnapshot): boolean {
  return snapshot.promptCompilation?.execution?.storySubmission === true;
}
export function buildMainProviderRequest(
  snapshot: RunSnapshot,
  options: {
    results?: readonly ToolEvent[];
    opaqueState?: Json;
    completedToolHistory?: readonly ToolEvent[];
  } = {}
): { snapshot: RunSnapshot; input: MainInput; request: ProviderRequest } {
  if (nativeRisuPending(snapshot)) throw new ProviderContractError('RISU_NATIVE_EXECUTION_PENDING');
  if (nativeRisuPresetPending(snapshot))
    throw new ProviderContractError('RISU_NATIVE_PRESET_PENDING');

  const compiled = snapshot.promptCompilation ? snapshot : compileSnapshotPrompt(snapshot);
  const isSemantic = compiled.promptCompilation?.compilerVersion === SEMANTIC_PROMPT_IR_VERSION;
  const fixed = isSemantic ? compiled : attachMainHostContext(compiled),
    target = fixed.profile?.models.main;
  if (!target) throw new ProviderContractError('MAIN_MODEL_REQUIRED');
  const input = buildMainInput(fixed, options.results ?? []),
    terminal = storySubmissionEnabled(fixed);
  const readTools = [...input.tools];
  const writeback = isSemantic ? semanticWriteback(fixed) : undefined;

  if (terminal) input.tools = [...input.tools, STORY_SUBMIT_TOOL.name];
  let contract = input.contract;
  if (
    isSemantic ||
    readTools.length ||
    (fixed.promptCompilation &&
      fixed.loreContext?.entries.some((entry) => entry.retention !== 'selection'))
  )
    contract += '\n' + (isSemantic ? SEMANTIC_IR_RETRIEVAL_GUIDANCE : CONTEXT_RETRIEVAL_GUIDANCE);
  if (fixed.settings.storyUi) {
    contract +=
      '\n\n' +
      storyUiPrompt({
        botAssets: botAssetsEnabled(fixed.settings),
      });
  }
  if (terminal) {
    contract +=
      '\nSubmit the finished story via story.submit (plain final text also works as fallback).';
    if (writeback) contract += '\n' + STORY_WRITEBACK_GUIDANCE;
  } else if (writeback) {
    contract += '\n' + writeback.stream;
  }
  const knowledge = readTools.includes('knowledge.read');
  if (knowledge) contract += '\n' + CATALOG_READ_GUIDANCE;
  const providerInput = requestInput(fixed, input);
  if (!isSemantic && options.completedToolHistory?.length)
    providerInput.source = {
      ...(providerInput.source as Record<string, Json>),
      completedToolHistory: {
        kind: 'host-completed-tool-history',
        events: json(options.completedToolHistory),
        guidance: 'Continue the current request using these earlier findings as reference.',
      },
    };
  let resolvedPrompt = fixed.promptCompilation
    ? providerPromptFromCompilation(fixed.promptCompilation)
    : undefined;
  if (
    resolvedPrompt &&
    isSemanticProviderPrompt(resolvedPrompt) &&
    options.completedToolHistory?.length
  ) {
    resolvedPrompt = appendSemanticToolHistory(resolvedPrompt, options.completedToolHistory);
  }
  const request: ProviderRequest = {
    role: 'main',
    ...modelRequestFields(target),
    stable: {
      contract,
      tools: [
        ...MAIN_READ_TOOLS.filter((tool) => input.tools.includes(tool.name)).map((tool) =>
          structuredClone(tool)
        ),
        ...(terminal
          ? [structuredClone(isSemantic ? storySubmitTool(writeback?.schema) : STORY_SUBMIT_TOOL)]
          : []),
      ],
    },
    generation: generationWithDefaultAutomaticCache(target, target.connection.protocol),
    contextBudget: contextBudgetForModel(target),
    input: providerInput,
    ...(resolvedPrompt ? { prompt: resolvedPrompt } : {}),
    ...(options.opaqueState !== undefined ? { opaqueState: options.opaqueState } : {}),
  };
  const finalized = isSemantic ? request : withNativeHostContext(request);
  return { snapshot: fixed, input, request: validateRequest(finalized) };
}
export function encodeMainPreview(
  request: ProviderRequest,
  target: ModelPreset & { connection: Connection },
  options: { codexNative?: boolean } = {}
) {
  const checked = validateRequest(request),
    protocol = target.connection.protocol;
  let encoded: { body: Json; messageMetadata?: NativeMessageMetadata };
  if (
    protocol === 'openai-responses-v1' &&
    target.executionMode === 'batch' &&
    supportsBatchExecution(target.connection)
  )
    encoded = encodeOpenAIBatch(checked, protocol);
  else if (protocol === 'openai-responses-v1') encoded = encodeResponses(checked);
  else if (protocol === 'anthropic-messages-v1') encoded = encodeAnthropic(checked);
  else if (isGeminiProtocol(protocol))
    encoded = encodeVertex(checked, protocol, {
      executionMode:
        protocol === 'vertex-gemini-v1' && target.executionMode === 'batch' ? 'batch' : 'realtime',
    });
  else if (
    protocol === 'openai-chat-v1' ||
    protocol === 'vercel-chat-v1' ||
    protocol === 'deepseek-chat-v1'
  )
    encoded = encodeChat(checked, protocol);
  else {
    const plan = planNativeMessages(checked, protocol);
    const codexWireMap =
      protocol === 'codex-app-server-v1' && isSemanticProviderPrompt(checked.prompt)
        ? codexSemanticWireBlockMap(checked.prompt)
        : undefined;
    encoded = {
      body:
        protocol === 'codex-app-server-v1'
          ? options.codexNative
            ? prepareCodexNative(buildCodexNativeRequest(checked)).descriptor
            : buildCodexDescriptor(checked)
          : json(checked),
      messageMetadata: nativeMessageMetadata(plan, codexWireMap),
    };
  }
  return {
    protocol,
    modelId: target.modelId,
    kind: checked.prompt?.messages.some((message) =>
      message.content.some((part) => part.type === 'image')
    )
      ? ('request-descriptor' as const)
      : ('exact-request-body' as const),
    body: encoded.body,
    diagnostics: encoded.messageMetadata?.diagnostics ?? [],
    capabilityVersion: encoded.messageMetadata?.capabilityVersion ?? 'fixture-only',
    ...(encoded.messageMetadata?.wireBlockMap
      ? { wireBlockMap: encoded.messageMetadata.wireBlockMap }
      : {}),
  };
}

export function measureProviderRequest(
  request: ProviderRequest,
  target: ModelPreset & { connection: Connection },
  options: { codexNative?: boolean } = {}
) {
  const { body, protocol, diagnostics, capabilityVersion, wireBlockMap } = encodeMainPreview(
    request,
    target,
    options
  );
  const estimate = estimateContextInput(
    isGeminiProtocol(protocol) ? diagnosticVertexBody(body) : body,
    request.contextBudget
  );
  return {
    body,
    modelId: target.modelId,
    estimatedInputTokens: estimate.totalTokens,
    imageCount: estimate.imageCount,
    estimatedImageTokens: estimate.imageTokens,
    imageEstimate: estimate.imageEstimate,
    diagnostics,
    capabilityVersion,
    ...(wireBlockMap ? { wireBlockMap } : {}),
  };
}
