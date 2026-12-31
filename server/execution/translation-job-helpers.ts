import { measureProviderRequest } from './main-request.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { generationWithDefaultAutomaticCache } from '../../core/model-capabilities.js';
import { visibleStoryHistory } from '../../core/narrative-visibility.js';
import { sceneInContext } from '../../core/scene-context.js';
import { textTokenExcerpt } from '../../core/text-tokens.js';
import { withNativeHostContext } from '../../core/provider-messages.js';
import { providerPromptFromCompilation } from '../../core/provider-prompt.js';
import { modelUserNotes } from '../../core/user-notes.js';
import { MAIN_READ_TOOLS, WEB_SEARCH_TOOL_NAME } from '../../core/read-tools.js';
import { modelRequestFields } from '../../core/model-request-fields.js';
import type { ToolAction } from '../../core/writer-tools.js';
import type { ModelSnapshot } from '../../core/product.js';
import type { RunSnapshot, ToolEvent } from '../../core/types.js';
import type { ProviderRequest, ProviderTool, Json } from '../../core/transport.js';
import {
  TRANSLATION_READ_MAX_CHARS,
  TRANSLATION_READ_MAX_TOKENS,
} from '../../core/translation-context.js';
import {
  compileTranslationPrompt,
  isTranslationContextDelivered,
  translationPromptContext,
  type TranslationExecutionInput,
  type SourceTimeContext,
} from '../../core/translation-execution.js';
import { projectStoryUiText } from '#story-ui';

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

export const TRANSLATION_READ_TOOLS: ProviderTool[] = [
  ...MAIN_READ_TOOLS.filter((tool) => tool.name !== WEB_SEARCH_TOOL_NAME),
  {
    name: 'translation.search',
    description:
      'Search the earlier translations available to this job to see how a name, term or tone was rendered before, so the new translation stays consistent. Every whitespace-separated term must occur in the original or its translation; omit query to list the available translations. Results are metadata with ids for translation.read. Earlier translations are a wording reference only and never establish new story facts.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          maxLength: 512,
          description: 'Terms to find, all required. Omit to list the available translations.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Result offset. Pass the previous nextOffset.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum results per page. Default 20.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'translation.read',
    description:
      'Read one earlier translation found by translation.search, with its exact source provenance and the range that was returned. Follow nextOffset for the rest of a long text.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Id from translation.search.' },
        offset: {
          type: 'integer',
          minimum: 0,
          description:
            'Start position in the text, in UTF-16 code units. Pass nextOffset to continue.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: TRANSLATION_READ_MAX_CHARS,
          description:
            'Optional hard cap on the returned text, in UTF-16 code units. Normally omit it and size the read with maxTokens.',
        },
        maxTokens: {
          type: 'integer',
          minimum: 1,
          maximum: TRANSLATION_READ_MAX_TOKENS,
          description: `Text budget in locally estimated tokens. Default ${TRANSLATION_READ_MAX_TOKENS}.`,
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

export function sourceTimeContext(
  snapshot: RunSnapshot,
  previousSceneTokens?: number
): SourceTimeContext {
  const profile = snapshot.profile;
  const target = profile?.models.translation;
  const previousSources: SourceTimeContext['previousSources'] = [];
  let remaining = previousSceneTokens;
  for (const item of visibleStoryHistory(snapshot).filter(sceneInContext).slice(-2).reverse()) {
    if (remaining === 0) break;
    const text = projectStoryUiText(item.text);
    if (remaining === undefined) {
      previousSources.unshift({
        revision: item.revision,
        text,
        ...(item.contentHash ? { contentHash: item.contentHash } : {}),
      });
    } else {
      const excerpt = textTokenExcerpt(text, remaining, {
        side: 'end',
        marker: '…',
        profile: target?.tokenizer,
      });
      if (excerpt.text && !(excerpt.truncated && excerpt.text === '…'))
        previousSources.unshift({ revision: item.revision, text: excerpt.text });
      remaining -= excerpt.tokens;
    }
  }
  return {
    revision: profile
      ? `${profile.chatId}@${profile.revision}`
      : `${snapshot.chatId}@settings-${snapshot.settingsRevision}`,
    bot: null,
    persona: null,
    references: [],
    scene:
      'Use the supplied source blocks and source-time references; later revisions are excluded.',
    previousSources,
    instructionRevision: profile?.promptPresets?.translation
      ? `prompt:${profile.promptPresets.translation.id}@${profile.promptPresets.translation.revision}`
      : 'default-translation-1',
    modelPresetRevision: target ? `${target.id}@${target.revision}` : 'scripted-mock-1',
  };
}

export type TranslationPartialContinuationInput = {
  text: string;
  instruction: string;
  jsonInstruction?: string;
};

export function applyTranslationPartialContinuation(
  base: ProviderRequest,
  partialContinuation: TranslationPartialContinuationInput
): ProviderRequest {
  if (base.prompt) {
    return {
      ...base,
      prompt: {
        ...base.prompt,
        messages: [
          ...base.prompt.messages,
          {
            id: 'translation.partial-prefix',
            role: 'assistant',
            content: [{ type: 'text', text: partialContinuation.text }],
            completion: 'complete',
            provenance: { blockId: 'translation.partial-prefix', origin: 'prompt' },
          },
          {
            id: 'translation.partial-continue',
            role: 'user',
            content: [{ type: 'text', text: partialContinuation.instruction }],
            completion: 'complete',
            provenance: { blockId: 'translation.partial-continue', origin: 'prompt' },
          },
        ],
      },
    };
  }
  const sourceRecord =
    base.input.source && typeof base.input.source === 'object' && !Array.isArray(base.input.source)
      ? (base.input.source as Record<string, Json>)
      : {};
  return {
    ...base,
    input: {
      ...base.input,
      task: partialContinuation.jsonInstruction ?? partialContinuation.instruction,
      source: {
        ...sourceRecord,
        partialTranslation: partialContinuation.text,
      },
    },
  };
}

export function translationProviderRequest(
  input: TranslationExecutionInput,
  model: ModelSnapshot,
  opaqueState: Json | undefined,
  snapshot: RunSnapshot,
  partialContinuation?: TranslationPartialContinuationInput
): ProviderRequest {
  const generation = generationWithDefaultAutomaticCache(model, model.connection.protocol);
  const modelFields = modelRequestFields(model);
  const task = input.customPrompt
    ? 'Translate the entire source according to the selected prompt. Return only translated text.'
    : 'Translate the entire source into Korean. Return only translated text.';
  const compilation = compileTranslationPrompt(input, snapshot, task);
  const delivered = (slot: string, value: string) =>
    !!value &&
    !!compilation?.usedSlots?.includes(slot) &&
    compilation.messages.some((message) =>
      message.content.some((part) => part.type === 'text' && part.text.includes(value))
    );
  const sourceOnly = input.contextMode === 'source-only';
  const context = translationPromptContext(input);
  const notes = !sourceOnly ? modelUserNotes(snapshot.story?.notes ?? []) : undefined;
  const base = withNativeHostContext({
    role: input.role,
    ...modelFields,
    stable: {
      contract: input.contract + (input.referencePolicy ? '\n' + input.referencePolicy : ''),
      tools: TRANSLATION_READ_TOOLS.filter((tool) => input.tools.includes(tool.name)).map((tool) =>
        structuredClone(tool)
      ),
    },
    generation,
    ...(compilation
      ? {
          prompt: providerPromptFromCompilation(compilation),
        }
      : {}),
    input: {
      task,
      controls: sourceOnly
        ? input.customPrompt
          ? { customPrompt: true }
          : {}
        : {
            instructionRevision: input.context.instructionRevision,
            modelPresetRevision: input.context.modelPresetRevision,
            ...(input.customPrompt ? { customPrompt: true } : {}),
          },
      source: json({
        sourceRevision: input.sourceRevision,
        sourceHash: input.sourceHash,
        ...(!compilation && input.dynamicGuidance
          ? { dynamicGuidance: input.dynamicGuidance }
          : {}),
        ...(!isTranslationContextDelivered(compilation, context) ? { context } : {}),
        ...(!delivered('source', input.sourceText ?? '') ? { text: input.sourceText } : {}),
        ...(notes?.length && !delivered('notes', JSON.stringify(notes)) ? { notes } : {}),
        ...(input.catalogPage ? { catalogPage: input.catalogPage } : {}),
        outputSchema: input.outputSchema,
      }),
      ...((!compilation || input.catalog.length > 0) &&
      !delivered('catalog', JSON.stringify(input.catalog))
        ? {
            catalog: json(input.catalog),
          }
        : {}),
      results: json(input.results),
    },
    ...(opaqueState !== undefined ? { opaqueState } : {}),
  });
  const request = partialContinuation
    ? applyTranslationPartialContinuation(base, partialContinuation)
    : base;
  return { ...request, contextBudget: contextBudgetForModel(model) };
}

export function fitTranslationToolEvent(
  event: ToolEvent,
  next: TranslationExecutionInput,
  remainingActions: readonly ToolAction[],
  activeTarget: ModelSnapshot | undefined,
  providerRequest: (next: TranslationExecutionInput, model: ModelSnapshot) => ProviderRequest
): ToolEvent {
  if (!activeTarget || event.denied) return event;
  const tooLarge = (event: ToolEvent): ToolEvent => ({
    ...event,
    denied: true,
    errorKind: 'recoverable',
    result: {
      code: 'TOOL_CONTEXT_LIMIT_EXCEEDED',
      returned: false,
      guidance:
        'This optional read was not supplied. Request a narrower range or finish translating the complete current source with the evidence already available.',
    },
  });
  // Reserve room for a denial for each remaining action before accepting this read.
  const body = providerRequest(
    {
      ...next,
      results: [
        ...(next.results ?? []),
        ...remainingActions.map((action) =>
          tooLarge({
            callId: action.callId,
            name: action.name,
            args: action.args,
            result: null,
            denied: false,
          })
        ),
      ],
    },
    activeTarget
  );
  if (
    measureProviderRequest(body, activeTarget).estimatedInputTokens <=
    body.contextBudget!.inputTokenLimit
  )
    return event;
  return tooLarge(event);
}
