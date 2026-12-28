import type { Connection, ModelFamily, ProviderProtocol } from './product.js';
import { effectiveModelFamily, modelFamilyProfile } from './model-family.js';
import {
  modelCapability,
  PROTOCOL_OPTION_VALUES,
  protocolOptionKeys,
  type ModelCapability,
} from './model-capabilities.js';

export type ThinkingField = 'thinkingLevel' | 'reasoningEffort' | 'outputEffort';
export type HintSource = 'catalog' | 'reviewed' | 'none';
export type ModelHints = {
  source: HintSource;
  capability?: ModelCapability;
  maxOutputTokens?: number;
  inputTokenLimit?: number;
  thinking?: {
    field: ThinkingField;
    wire: string;
    gateway: boolean;
    known?: readonly string[];
    all: readonly string[];
  };
  thinkingModes?: { known?: readonly string[]; all: readonly string[] };
  family?: ModelFamily;
};
export function thinkingField(protocol: ProviderProtocol): ThinkingField | undefined {
  if (protocol === 'vercel-chat-v1') return 'reasoningEffort';
  const keys = protocolOptionKeys(protocol);
  return keys.includes('thinkingLevel')
    ? 'thinkingLevel'
    : keys.includes('outputEffort')
      ? 'outputEffort'
      : keys.includes('reasoningEffort')
        ? 'reasoningEffort'
        : undefined;
}
export function thinkingWireField(protocol: ProviderProtocol): string | undefined {
  switch (protocol) {
    case 'openai-responses-v1':
      return 'reasoning.effort';
    case 'openai-chat-v1':
    case 'vercel-chat-v1':
      return 'reasoning_effort';
    case 'deepseek-chat-v1':
      return 'thinking.type, reasoning_effort';
    case 'anthropic-messages-v1':
      return 'output_config.effort';
    case 'vertex-gemini-v1':
    case 'google-gemini-v1':
      return 'generation_config.thinking_level';
    case 'codex-app-server-v1':
      return 'effort';
    case 'fixture-sse-v1':
      return 'thinkingLevel';
    default:
      return undefined;
  }
}
export function verbosityWireField(protocol: ProviderProtocol): string | undefined {
  switch (protocol) {
    case 'openai-responses-v1':
      return 'text.verbosity';
    case 'vercel-chat-v1':
      return 'providerOptions.openai.textVerbosity';
    case 'codex-app-server-v1':
      return 'config.model_verbosity';
    default:
      return undefined;
  }
}
export function maxOutputTokensWireField(protocol: ProviderProtocol): string | undefined {
  switch (protocol) {
    case 'openai-responses-v1':
      return 'max_output_tokens';
    case 'vertex-gemini-v1':
    case 'google-gemini-v1':
      return 'generation_config.max_output_tokens';
    case 'anthropic-messages-v1':
    case 'deepseek-chat-v1':
      return 'max_tokens';
    case 'openai-chat-v1':
    case 'vercel-chat-v1':
      return 'max_completion_tokens';
    default:
      return undefined;
  }
}
export function stopSequencesWireField(protocol: ProviderProtocol): string | undefined {
  switch (protocol) {
    case 'vertex-gemini-v1':
    case 'google-gemini-v1':
      return 'generation_config.stop_sequences';
    case 'anthropic-messages-v1':
      return 'stop_sequences';
    case 'openai-chat-v1':
    case 'vercel-chat-v1':
    case 'deepseek-chat-v1':
      return 'stop';
    default:
      return undefined;
  }
}
export function cacheModeWireField(protocol: ProviderProtocol): string | undefined {
  switch (protocol) {
    case 'anthropic-messages-v1':
      return 'cache_control';
    case 'openai-responses-v1':
      return 'prompt_cache_options.mode';
    default:
      return undefined;
  }
}
export function cacheTtlWireField(protocol: ProviderProtocol): string | undefined {
  switch (protocol) {
    case 'anthropic-messages-v1':
      return 'cache_control.ttl';
    case 'openai-responses-v1':
      return 'prompt_cache_options.ttl';
    default:
      return undefined;
  }
}
export function modelHints(
  connection: Pick<Connection, 'protocol' | 'catalog'>,
  modelId: string,
  selectedFamily?: ModelFamily | ''
): ModelHints {
  const family = effectiveModelFamily(connection.protocol, modelId, selectedFamily);
  const profile = family ? modelFamilyProfile(family) : undefined;
  const capability = modelCapability(connection.protocol, modelId);
  const listed = connection.catalog.find((item) => item.id === modelId);
  const fromList = listed?.limits !== undefined || listed?.options !== undefined;
  const protocolField = thinkingField(connection.protocol);
  const field =
    connection.protocol === 'vercel-chat-v1'
      ? ((['thinkingLevel', 'outputEffort', 'reasoningEffort'] as const).find((key) =>
          profile?.optionKeys.includes(key)
        ) ?? protocolField)
      : protocolField;
  const reviewedThinking =
    field === 'thinkingLevel'
      ? capability?.thinkingLevels
      : field === 'outputEffort'
        ? capability?.outputEfforts
        : capability?.reasoningEfforts;
  const maxOutputTokens = listed?.limits?.maxOutputTokens ?? capability?.maxOutputTokens;
  return {
    source: fromList ? 'catalog' : capability ? 'reviewed' : 'none',
    ...(capability ? { capability } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(listed?.limits?.inputTokenLimit !== undefined
      ? { inputTokenLimit: listed.limits.inputTokenLimit }
      : {}),
    ...(field
      ? {
          thinking: {
            field,
            wire:
              connection.protocol === 'vercel-chat-v1'
                ? family === 'anthropic'
                  ? 'providerOptions.anthropic.effort'
                  : family === 'google'
                    ? 'providerOptions.google.thinkingConfig.thinkingLevel'
                    : 'reasoning_effort'
                : (thinkingWireField(connection.protocol) ?? field),
            gateway: ['vercel-chat-v1', 'openai-chat-v1'].includes(connection.protocol),
            known:
              (field === protocolField ? listed?.options?.thinking : undefined) ?? reviewedThinking,
            all: PROTOCOL_OPTION_VALUES[field],
          },
        }
      : {}),
    ...(protocolOptionKeys(connection.protocol).includes('thinkingMode') &&
    (connection.protocol !== 'vercel-chat-v1' || profile?.optionKeys.includes('thinkingMode'))
      ? {
          thinkingModes: {
            known:
              connection.protocol === 'vercel-chat-v1'
                ? capability?.thinkingModes
                : (listed?.options?.thinkingModes ?? capability?.thinkingModes),
            all: PROTOCOL_OPTION_VALUES.thinkingMode,
          },
        }
      : {}),
    ...(family ? { family } : {}),
  };
}
