import { modelRequestFields } from '../../core/model-request-fields.js';
import { storyUiPrompt } from '../story/story-ui.js';
import { generationFromModel } from '../../core/model-capabilities.js';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { contextBudgetForModel, estimateContextInput } from '../../core/context-budget.js';
import {
  CONTEXT_CONTINUATION_GUIDANCE,
  CONTEXT_DERIVED_GUIDANCE,
  CONTEXT_RETRIEVAL_GUIDANCE,
} from '../../core/context-summary-policy.js';
import { MAIN_READ_TOOLS } from '../../core/read-tools.js';
import { CATALOG_READ_GUIDANCE } from '../../core/read-access.js';
import { compileSnapshotPrompt } from '../library/prompt-snapshot.js';
import { nativeRisuPresetPending } from '../risu/risu-native-preset.js';
import { nativeRisuPending } from '../risu/risu-native-run.js';
import { attachMainHostContext, requestInput } from './main-host-context.js';
import { buildMainInput, type MainInput } from '../../core/provider.js';
import type { RunSnapshot, ToolEvent } from '../../core/types.js';
import { isGeminiProtocol, type Connection, type ModelPreset } from '../../core/product.js';
import {
  nativeMessageMetadata,
  planNativeMessages,
  withNativeHostContext,
  type NativeMessageMetadata,
} from '../../core/provider-messages.js';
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
  prepareCodexNative,
} from '../../core/codex-protocol.js';

export const STORY_SUBMIT_MAX_CHARS = SOURCE_TEXT_MAX_CHARS;
export const STORY_SUBMIT_TOOL: ProviderTool = {
  name: 'story.submit',
  description:
    'Submit the finished reader-facing fiction in content (no preface, analysis, or commentary). Call alone to complete the run.',
  inputSchema: {
    type: 'object',
    properties: {
      content: {
        type: 'string',
        minLength: 1,
        maxLength: STORY_SUBMIT_MAX_CHARS,
        description: 'The finished fiction as the reader should see it.',
      },
    },
    required: ['content'],
    additionalProperties: false,
  },
};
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

  const fixed = attachMainHostContext(
      snapshot.promptCompilation ? snapshot : compileSnapshotPrompt(snapshot)
    ),
    target = fixed.profile?.models.main;
  if (!target) throw new ProviderContractError('MAIN_MODEL_REQUIRED');
  const input = buildMainInput(fixed, options.results ?? []),
    terminal = storySubmissionEnabled(fixed);
  const readTools = [...input.tools];

  if (terminal) input.tools = [...input.tools, STORY_SUBMIT_TOOL.name];
  let contract = input.contract;
  if (input.contextSummary || (fixed.storyGuide?.config.enabled && fixed.storyGuide.brief))
    contract += '\n' + CONTEXT_DERIVED_GUIDANCE;
  if (
    readTools.length ||
    (fixed.promptCompilation &&
      fixed.loreContext?.entries.some((entry) => entry.retention !== 'selection'))
  )
    contract += '\n' + CONTEXT_RETRIEVAL_GUIDANCE;
  if (fixed.settings.storyUi) {
    contract += '\n\n' + storyUiPrompt();
    if (input.imagePlacement?.owner === 'jev')
      contract +=
        '\nJEV places prose images only; you may still use known card image names inside <a2ui> blocks.';
    if (fixed.storyUiAction)
      contract +=
        fixed.storyUiAction.mode === 'short'
          ? '\nShort UI interaction: continue only this exchange concisely using submittedAction and referenceLayout in host context, keeping the submitted input and recorded roll as-is.'
          : '\nContinue the story from submittedAction in host context, preserving its content and any recorded roll.';
  }
  if (terminal)
    contract +=
      '\nSubmit the finished story via story.submit (plain final text also works as fallback).';
  const knowledge = readTools.includes('knowledge.read');
  if (knowledge) contract += '\n' + CATALOG_READ_GUIDANCE;
  const providerInput = requestInput(fixed, input);
  if (options.completedToolHistory?.length)
    providerInput.source = {
      ...(providerInput.source as Record<string, Json>),
      completedToolHistory: {
        kind: 'host-completed-tool-history',
        events: json(options.completedToolHistory),
        guidance:
          'Completed tool exchanges from earlier in this run (do not replay completed writes).',
      },
    };
  const carried = options.completedToolHistory ?? [];
  const continuation = carried.length
    ? {
        kind: 'host-request-continuation',
        state: 'same-request-in-progress',
        reason: 'read-results-compacted',
        completedExchanges: carried.map(({ callId, name, denied }) => ({ callId, name, denied })),
      }
    : undefined;
  if (continuation) {
    contract += '\n' + CONTEXT_CONTINUATION_GUIDANCE;
    if (!fixed.promptCompilation)
      providerInput.source = {
        ...(providerInput.source as Record<string, Json>),
        requestContinuation: continuation,
      };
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
        ...(terminal ? [structuredClone(STORY_SUBMIT_TOOL)] : []),
      ],
    },
    generation: generationFromModel(target),
    contextBudget: contextBudgetForModel(target),
    input: providerInput,
    ...(fixed.promptCompilation
      ? {
          prompt: {
            compilerVersion: fixed.promptCompilation.compilerVersion,
            messages: fixed.promptCompilation.messages,
            cachePlan: fixed.promptCompilation.cachePlan,
            values: fixed.promptCompilation.values,
          },
        }
      : {}),
    ...(options.opaqueState !== undefined ? { opaqueState: options.opaqueState } : {}),
  };
  if (continuation && request.prompt) {
    const id = 'native.request-continuation';
    if (request.prompt.messages.some((message) => message.id === id))
      throw new ProviderContractError('NATIVE_HOST_CONTINUATION_COLLISION');
    request.prompt = {
      ...request.prompt,
      messages: [
        ...request.prompt.messages,
        {
          id,
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                'Host continuation for this in-flight request (reference metadata):\n' +
                JSON.stringify(continuation) +
                '\n' +
                CONTEXT_CONTINUATION_GUIDANCE,
            },
          ],
          completion: 'complete',
          provenance: { blockId: id, origin: 'prompt' },
        },
      ],
    };
  }
  return { snapshot: fixed, input, request: validateRequest(withNativeHostContext(request)) };
}
export function encodeMainPreview(
  request: ProviderRequest,
  target: ModelPreset & { connection: Connection },
  options: { codexNative?: boolean } = {}
) {
  const checked = validateRequest(request),
    protocol = target.connection.protocol;
  let encoded: { body: Json; messageMetadata?: NativeMessageMetadata };
  if (protocol === 'openai-responses-v1') encoded = encodeResponses(checked);
  else if (protocol === 'anthropic-messages-v1') encoded = encodeAnthropic(checked);
  else if (isGeminiProtocol(protocol)) encoded = encodeVertex(checked, protocol);
  else if (
    protocol === 'openai-chat-v1' ||
    protocol === 'vercel-chat-v1' ||
    protocol === 'deepseek-chat-v1'
  )
    encoded = encodeChat(checked, protocol);
  else {
    const plan = planNativeMessages(checked, protocol);
    encoded = {
      body:
        protocol === 'codex-app-server-v1'
          ? options.codexNative
            ? prepareCodexNative(buildCodexNativeRequest(checked)).descriptor
            : buildCodexDescriptor(checked)
          : json(checked),
      messageMetadata: nativeMessageMetadata(plan),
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
  };
}

export function measureProviderRequest(
  request: ProviderRequest,
  target: ModelPreset & { connection: Connection },
  options: { codexNative?: boolean } = {}
) {
  const { body, protocol } = encodeMainPreview(request, target, options);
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
    ...(estimate.fileCount
      ? {
          fileCount: estimate.fileCount,
          estimatedFileTokens: estimate.fileTokens,
          fileTokensUnknown: estimate.fileTokensUnknown,
          fileEstimate: estimate.fileEstimate,
        }
      : {}),
  };
}
