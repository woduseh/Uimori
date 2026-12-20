import type { CreativePolicy } from './creative-policy.js';
import {
  createEmptyNativeCreativeProgram,
  createEmptyNativeTranslationProgram,
  isNativeCreativeProgram,
  isNativePromptProgram,
  isNativeTranslationProgram,
  NATIVE_CREATIVE_PROGRAM_KIND,
  NATIVE_CREATIVE_SECTION_MAX_CHARS,
  NATIVE_PRESET_CHOICES_MAX,
  NATIVE_PRESET_CONTROLS_MAX,
  NATIVE_TRANSLATION_PROGRAM_KIND,
  validateMainWritingProgram,
  validateNativeCreativeProgram,
  validateNativeTranslationProgram,
  type MainWritingProgram,
  type NativeCreativeProgramOrigin,
  type NativeCreativeProgramV1,
  type NativePresetControl,
  type NativeTranslationProgramOrigin,
  type NativeTranslationProgramV1,
  type PromptProgram,
} from './native-creative-program.js';
import type { ResolvedPackage } from './package-context.js';
import type { MainInput } from './provider.js';
import { nativeRisuTriggers } from './risu-native.js';
import {
  PROMPT_COMPILER_VERSION,
  RisuPromptError,
  type PromptCompilerVersion,
  type RisuPrompt,
} from './risu-prompt.js';
import { SEMANTIC_PROMPT_IR_VERSION } from './semantic-prompt-ir.js';
import { sha256Hex } from './sha256.js';
import type { RunSnapshot } from './types.js';

export {
  createEmptyNativeCreativeProgram,
  createEmptyNativeTranslationProgram,
  isNativeCreativeProgram,
  isNativePromptProgram,
  isNativeTranslationProgram,
  NATIVE_CREATIVE_PROGRAM_KIND,
  NATIVE_CREATIVE_SECTION_MAX_CHARS,
  NATIVE_PRESET_CHOICES_MAX,
  NATIVE_PRESET_CONTROLS_MAX,
  NATIVE_TRANSLATION_PROGRAM_KIND,
  validateMainWritingProgram,
  validateNativeCreativeProgram,
  validateNativeTranslationProgram,
  type MainWritingProgram,
  type NativeCreativeProgramOrigin,
  type NativeCreativeProgramV1,
  type NativePresetControl,
  type NativeTranslationProgramOrigin,
  type NativeTranslationProgramV1,
  type PromptProgram,
};

export function computeNativeCreativeProgramDigest(program: NativeCreativeProgramV1): string {
  const validated = validateNativeCreativeProgram(program);
  return sha256Hex(canonicalJson(validated));
}

export type NativeSemanticPreset = {
  kind: 'native-semantic';
  family: 'pheme' | 'uimori';
  edition: string;
  defaultPolicy: CreativePolicy;
  program: NativeCreativeProgramV1;
};

export type LegacyRisuPreset = {
  kind: 'legacy-risu';
  family: 'custom';
  program: RisuPrompt;
};

export type CreativePreset = NativeSemanticPreset | LegacyRisuPreset;

export type LegacyRisuFallbackReason = 'explicit-compiler-override' | 'unverified-preset-program';

export type WritingEngineDecision =
  | {
      engine: 'semantic-ir';
      compilerVersion: typeof SEMANTIC_PROMPT_IR_VERSION;
      nativeProgram: NativeCreativeProgramV1;
    }
  | {
      engine: 'legacy-risu';
      compilerVersion: typeof PROMPT_COMPILER_VERSION;
      reason: LegacyRisuFallbackReason;
    };

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${entries.join(',')}}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function classifyCreativePreset(authored: MainWritingProgram): CreativePreset {
  if (isNativeCreativeProgram(authored)) {
    const validated = validateNativeCreativeProgram(authored);
    return {
      kind: 'native-semantic',
      family: validated.origin?.family ?? 'uimori',
      edition: validated.origin?.edition ?? 'v1',
      defaultPolicy: validated.defaultPolicy,
      program: validated,
    };
  }
  if (isNativeTranslationProgram(authored)) {
    throw new RisuPromptError('PROMPT_UNSUPPORTED_SEMANTIC_PROGRAM');
  }
  return {
    kind: 'legacy-risu',
    family: 'custom',
    program: authored,
  };
}

function attachedNativeTriggers(snapshot: RunSnapshot): Record<string, unknown>[] {
  return (snapshot.profile?.packageAttachments ?? []).flatMap((attachment) => {
    const pkg = snapshot.profile?.packages?.find(
      (entry) => entry.id === attachment.id && entry.revision === attachment.revision
    );
    return pkg?.nativeRisu ? nativeRisuTriggers(pkg.nativeRisu) : [];
  });
}

function legacy(reason: LegacyRisuFallbackReason): WritingEngineDecision {
  return {
    engine: 'legacy-risu',
    compilerVersion: PROMPT_COMPILER_VERSION,
    reason,
  };
}

const LUA_EDIT_REQUEST_RE = /\beditRequest\b/u;
const LUA_DYNAMIC_LISTEN_EDIT_RE =
  /\blistenEdit\s*\(\s*(?!['"](?:editDisplay|editInput|editOutput)['"]\s*,)/u;

/**
 * Returns true when an attached Risu card/module declares a request-mutating `editRequest`
 * or `request` trigger, or a Lua script that registers/references an `editRequest` listener.
 * Pure `triggerlua` scripts (`onStart`, `onInput`, `onOutput`, `onButtonClick`, `editDisplay`,
 * `editInput`, `editOutput`) return false and can run directly on Semantic IR with Native presets.
 */
export function hasNativeEditRequestHook(snapshot: RunSnapshot): boolean {
  const triggers = attachedNativeTriggers(snapshot);
  for (const trigger of triggers) {
    if (trigger.type === 'editRequest' || trigger.type === 'request') return true;
    const effects = Array.isArray(trigger.effect) ? trigger.effect : [];
    for (const effect of effects) {
      const entry = asRecord(effect);
      if (entry.type !== 'triggerlua') continue;
      const code = typeof entry.code === 'string' ? entry.code : '';
      if (LUA_EDIT_REQUEST_RE.test(code) || LUA_DYNAMIC_LISTEN_EDIT_RE.test(code)) return true;
    }
  }
  return false;
}

export function resolveWritingEngine(
  _snapshot: RunSnapshot,
  authored: MainWritingProgram,
  _packages: readonly ResolvedPackage[],
  _input: Pick<MainInput, 'pinnedSources'>,
  options: { compilerVersion?: PromptCompilerVersion } = {}
): WritingEngineDecision {
  if (isNativeCreativeProgram(authored)) {
    if (options.compilerVersion === PROMPT_COMPILER_VERSION) {
      throw new RisuPromptError('NATIVE_CREATIVE_PROGRAM_REQUIRES_SEMANTIC_IR');
    }
    const validated = validateNativeCreativeProgram(authored);
    return {
      engine: 'semantic-ir',
      compilerVersion: SEMANTIC_PROMPT_IR_VERSION,
      nativeProgram: validated,
    };
  }

  if (options.compilerVersion === PROMPT_COMPILER_VERSION) {
    return legacy('explicit-compiler-override');
  }

  if (options.compilerVersion === SEMANTIC_PROMPT_IR_VERSION) {
    throw new RisuPromptError('PROMPT_UNSUPPORTED_SEMANTIC_PROGRAM');
  }

  return legacy('unverified-preset-program');
}
