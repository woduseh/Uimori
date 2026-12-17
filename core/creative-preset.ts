import {
  promptCacheIsolateDynamicLoreEnabled,
  promptCacheOptimizePromptEnabled,
} from './chat-settings.js';
import type { CreativeMode, CreativePolicy } from './creative-policy.js';
import { dynamicPinnedLoreIds } from './dynamic-cbs.js';
import {
  createEmptyNativeCreativeProgram,
  isNativeCreativeProgram,
  NATIVE_CREATIVE_PROGRAM_KIND,
  NATIVE_CREATIVE_SECTION_MAX_CHARS,
  NATIVE_PRESET_CHOICES_MAX,
  NATIVE_PRESET_CONTROLS_MAX,
  validateMainWritingProgram,
  validateNativeCreativeProgram,
  type MainWritingProgram,
  type NativeCreativeProgramOrigin,
  type NativeCreativeProgramV1,
  type NativePresetControl,
} from './native-creative-program.js';
import type { ResolvedPackage } from './package-context.js';
import type { MainInput } from './provider.js';
import { nativeRisuTriggers } from './risu-native.js';
import { nativeRisuPresetSource } from './risu-native-preset.js';
import {
  PROMPT_COMPILER_VERSION,
  RisuPromptError,
  validateEditableRisuPrompt,
  type PromptCompilerVersion,
  type RisuPrompt,
} from './risu-prompt.js';
import { SEMANTIC_PROMPT_IR_VERSION } from './semantic-prompt-ir.js';
import { sha256Hex } from './sha256.js';
import type { RunSnapshot } from './types.js';

export {
  createEmptyNativeCreativeProgram,
  isNativeCreativeProgram,
  NATIVE_CREATIVE_PROGRAM_KIND,
  NATIVE_CREATIVE_SECTION_MAX_CHARS,
  NATIVE_PRESET_CHOICES_MAX,
  NATIVE_PRESET_CONTROLS_MAX,
  validateMainWritingProgram,
  validateNativeCreativeProgram,
  type MainWritingProgram,
  type NativeCreativeProgramOrigin,
  type NativeCreativeProgramV1,
  type NativePresetControl,
};

export function computeNativeCreativeProgramDigest(program: NativeCreativeProgramV1): string {
  const validated = validateNativeCreativeProgram(program);
  return sha256Hex(canonicalJson(validated));
}

export const PHEME_V611_BLOCK_IDS = [
  'pheme-v6-welcome',
  'pheme-v6-context-contract',
  'pheme-v6-mode-contract',
  'pheme-v6-character-engine',
  'pheme-v6-authorship-viewpoint',
  'pheme-v6-prose-world',
  'pheme-v3-persona-slot',
  'pheme-v3-character-setting-slot',
  'pheme-v311-stable-session-cache',
  'pheme-v3-lorebook-slot',
  'pheme-v3151-stable-lorebook-cache',
  'pheme-v3-previous-context-introduction',
  'pheme-v3-previous-context-slot',
  'pheme-v3151-rolling-history-cache',
  'pheme-v3-previous-context-close',
  'pheme-v3-past-summary-slot',
  'pheme-v3-global-note',
  'pheme-v3-reader-context',
  'pheme-v3-author-note',
  'pheme-v3-post-everything-slot',
  'pheme-v6-active-response-controls',
  'pheme-v6-user-handoff',
  'pheme-v3-current-input-slot',
] as const;

const PHEME_V611_EXPECTED_TYPES: Readonly<Record<(typeof PHEME_V611_BLOCK_IDS)[number], string>> = {
  'pheme-v6-welcome': 'plain',
  'pheme-v6-context-contract': 'plain',
  'pheme-v6-mode-contract': 'plain',
  'pheme-v6-character-engine': 'plain',
  'pheme-v6-authorship-viewpoint': 'plain',
  'pheme-v6-prose-world': 'plain',
  'pheme-v3-persona-slot': 'persona',
  'pheme-v3-character-setting-slot': 'description',
  'pheme-v311-stable-session-cache': 'cache',
  'pheme-v3-lorebook-slot': 'lorebook',
  'pheme-v3151-stable-lorebook-cache': 'cache',
  'pheme-v3-previous-context-introduction': 'plain',
  'pheme-v3-previous-context-slot': 'chat',
  'pheme-v3151-rolling-history-cache': 'cache',
  'pheme-v3-previous-context-close': 'plain',
  'pheme-v3-past-summary-slot': 'memory',
  'pheme-v3-global-note': 'plain',
  'pheme-v3-reader-context': 'plain',
  'pheme-v3-author-note': 'authornote',
  'pheme-v3-post-everything-slot': 'postEverything',
  'pheme-v6-active-response-controls': 'plain',
  'pheme-v6-user-handoff': 'plain',
  'pheme-v3-current-input-slot': 'chat',
};

export type PhemeAdapterMatch = {
  family: 'pheme';
  edition: 'v6.1.1';
  dialect: CreativeMode;
  revisionTag: string;
  normalizedHash: string;
  /** True only when normalizedHash matches an exact unmodified bundled Phēmē V6.1.1 hash. */
  verifiedBuiltin: boolean;
};

export type PhemeBuiltinPreset = {
  kind: 'pheme-builtin';
  family: 'pheme';
  edition: 'v6.1.1';
  dialect: CreativeMode;
  revisionTag: string;
  normalizedHash: string;
  verifiedBuiltin: boolean;
  program: RisuPrompt;
};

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

export type CreativePreset = PhemeBuiltinPreset | NativeSemanticPreset | LegacyRisuPreset;

export const VERIFIED_PHEME_V611_HASHES: ReadonlyMap<
  string,
  { family: 'pheme'; edition: 'v6.1.1'; dialect: CreativeMode; revisionTag: string }
> = new Map([
  [
    'a415ab3f893938e4f27420ab04fba25eeb3469fb5b51d3aa810dcf676cfced3a',
    { family: 'pheme', edition: 'v6.1.1', dialect: 'roleplay', revisionTag: 'v6.1.1-5dcf87f7' },
  ],
  [
    'f459f6cde8255d08c3d8297252e69e320b1020b9c505a58351dc33551d5c59fe',
    { family: 'pheme', edition: 'v6.1.1', dialect: 'novel', revisionTag: 'v6.1.1-5dcf87f7' },
  ],
  [
    '43b04fa90955c83b3d909d335f8e3beafcd45495716c442711e4fa145aca3fc2',
    { family: 'pheme', edition: 'v6.1.1', dialect: 'roleplay', revisionTag: 'v6.1.1-fe14a0d1' },
  ],
  [
    '3434c26600a6fd948226b6101fbe3ed5f7a821b92dc09c31ec56d521a2b04458',
    { family: 'pheme', edition: 'v6.1.1', dialect: 'novel', revisionTag: 'v6.1.1-fe14a0d1' },
  ],
]);

export type LegacyRisuFallbackReason =
  | 'explicit-compiler-override'
  | 'unverified-preset-program'
  | 'native-preset-cbs-pending'
  | 'prompt-cache-optimization-disabled'
  | 'dynamic-lore-isolation-disabled'
  | 'native-lua-trigger-present'
  | 'native-edit-request-trigger-present'
  | 'native-positioned-lore-present'
  | 'current-input-omitted-by-native-script';

export type WritingEngineDecision =
  | {
      engine: 'semantic-ir';
      compilerVersion: typeof SEMANTIC_PROMPT_IR_VERSION;
      adapter: PhemeAdapterMatch;
      nativeProgram?: undefined;
    }
  | {
      engine: 'semantic-ir';
      compilerVersion: typeof SEMANTIC_PROMPT_IR_VERSION;
      adapter?: undefined;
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

export function computeNormalizedRisuPresetHash(program: RisuPrompt): string {
  const validated = validateEditableRisuPrompt(structuredClone(program));
  const normalized = nativeRisuPresetSource(validated.nativeRisuPreset.preset);
  const { name: _displayOnlyName, ...presetWithoutName } = normalized.preset;
  return sha256Hex(canonicalJson({ version: normalized.version, preset: presetWithoutName }));
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function inferPhemeStructuralDialect(
  preset: Record<string, unknown>,
  template: readonly Record<string, unknown>[]
): CreativeMode | undefined {
  const blockText = (id: string, field: 'text' | 'innerFormat' = 'text'): string => {
    const raw = template.find((item) => item.id === id)?.[field];
    return typeof raw === 'string' ? raw : '';
  };
  const toggleDecl =
    typeof preset.customPromptTemplateToggle === 'string' ? preset.customPromptTemplateToggle : '';
  const modeContract = blockText('pheme-v6-mode-contract');
  const charSetting = blockText('pheme-v3-character-setting-slot', 'innerFormat');
  const activeControls = blockText('pheme-v6-active-response-controls');

  const hasNovelSignal =
    modeContract.includes('mode="novel_writing"') ||
    toggleDecl.includes('pheme_novel_frame=') ||
    charSetting.includes('pheme_novel_frame') ||
    activeControls.includes('pheme_novel_authority');
  const hasRpSignal =
    modeContract.includes('mode="roleplay"') ||
    toggleDecl.includes('pheme_rp_frame=') ||
    charSetting.includes('pheme_rp_frame') ||
    activeControls.includes('pheme_rp_authority');

  if (hasNovelSignal && !hasRpSignal) return 'novel';
  if (hasRpSignal && !hasNovelSignal) return 'roleplay';
  return undefined;
}

export function resolvePhemeAdapter(authored: MainWritingProgram): PhemeAdapterMatch | undefined {
  if (isNativeCreativeProgram(authored)) return undefined;
  let normalizedHash: string;
  try {
    normalizedHash = computeNormalizedRisuPresetHash(authored);
  } catch {
    return undefined;
  }

  const preset = asRecord(authored.nativeRisuPreset?.preset);
  const template = preset.promptTemplate;
  if (!Array.isArray(template) || template.length !== PHEME_V611_BLOCK_IDS.length) {
    return undefined;
  }
  const normalizedBlocks: Record<string, unknown>[] = [];
  for (let i = 0; i < PHEME_V611_BLOCK_IDS.length; i++) {
    const expectedId = PHEME_V611_BLOCK_IDS[i]!;
    const block = asRecord(template[i]);
    if (block.id !== expectedId) return undefined;
    if (block.type !== PHEME_V611_EXPECTED_TYPES[expectedId]) return undefined;
    if (expectedId === 'pheme-v3-previous-context-slot') {
      if ((block.rangeStart ?? 0) !== 0 || block.rangeEnd !== -1) return undefined;
    } else if (expectedId === 'pheme-v3-current-input-slot') {
      if (block.rangeStart !== -1 || (block.rangeEnd !== 'end' && block.rangeEnd !== undefined)) {
        return undefined;
      }
    }
    normalizedBlocks.push(block);
  }
  if (Array.isArray(preset.regex) && preset.regex.length > 0) return undefined;
  if (Array.isArray(preset.presetRegex) && preset.presetRegex.length > 0) return undefined;

  const settings = asRecord(preset.promptSettings);
  if (
    (typeof settings.assistantPrefill === 'string' && settings.assistantPrefill.length > 0) ||
    (typeof settings.postEndInnerFormat === 'string' && settings.postEndInnerFormat.length > 0) ||
    settings.sendChatAsSystem === true ||
    settings.sendName === true ||
    settings.utilOverride === true ||
    settings.customChainOfThought === true
  ) {
    return undefined;
  }

  const verified = VERIFIED_PHEME_V611_HASHES.get(normalizedHash);
  if (verified) {
    return { ...verified, normalizedHash, verifiedBuiltin: true };
  }

  const dialect = inferPhemeStructuralDialect(preset, normalizedBlocks);
  if (!dialect) return undefined;

  return {
    family: 'pheme',
    edition: 'v6.1.1',
    dialect,
    revisionTag: 'v6.1.1-custom',
    normalizedHash,
    verifiedBuiltin: false,
  };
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
  const adapter = resolvePhemeAdapter(authored);
  if (adapter) {
    return {
      kind: 'pheme-builtin',
      ...adapter,
      program: authored,
    };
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

export function hasIncompatibleNativePresetRisuHook(_snapshot: RunSnapshot): boolean {
  return false;
}

export function assertNativePresetRisuCompatibility(
  _snapshot: RunSnapshot,
  _authored: MainWritingProgram
): void {
  // Pure triggerlua runs directly on Semantic IR, and editRequest hooks are safely
  // bridged via in-memory flattened messages in prepareNativeRisuRequest.
}

export function resolveWritingEngine(
  snapshot: RunSnapshot,
  authored: MainWritingProgram,
  packages: readonly ResolvedPackage[],
  input: Pick<MainInput, 'pinnedSources'>,
  options: { compilerVersion?: PromptCompilerVersion } = {}
): WritingEngineDecision {
  if (isNativeCreativeProgram(authored)) {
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

  const adapter = resolvePhemeAdapter(authored);
  if (!adapter) {
    if (options.compilerVersion === SEMANTIC_PROMPT_IR_VERSION) {
      throw new RisuPromptError('PROMPT_UNSUPPORTED_SEMANTIC_PROGRAM');
    }
    return legacy('unverified-preset-program');
  }

  if (!snapshot.nativeRisuPresetProgram) {
    return legacy('native-preset-cbs-pending');
  }

  if (!promptCacheOptimizePromptEnabled(snapshot.settings)) {
    return legacy('prompt-cache-optimization-disabled');
  }

  if (snapshot.nativeRisuExecution?.requestPresent === false) {
    return legacy('current-input-omitted-by-native-script');
  }

  const triggers = attachedNativeTriggers(snapshot);
  for (const trigger of triggers) {
    const effects = Array.isArray(trigger.effect) ? trigger.effect : [];
    if (effects.some((effect) => asRecord(effect).type === 'triggerlua')) {
      return legacy('native-lua-trigger-present');
    }
  }
  if (triggers.some((trigger) => trigger.type === 'editRequest' || trigger.type === 'request')) {
    return legacy('native-edit-request-trigger-present');
  }

  const hasPositionedLore =
    (input.pinnedSources ?? []).some((entry) =>
      Boolean(entry.nativeRisuPosition && entry.text.trim())
    ) ||
    packages.some((pkg) =>
      pkg.selectedLore.some((entry) => Boolean(entry.nativeRisuPosition && entry.text.trim()))
    ) ||
    (snapshot.loreContext?.entries ?? []).some((entry) =>
      Boolean(entry.nativeRisuPosition && entry.text.trim())
    );
  if (hasPositionedLore) {
    return legacy('native-positioned-lore-present');
  }

  if (
    !promptCacheIsolateDynamicLoreEnabled(snapshot.settings) &&
    (dynamicPinnedLoreIds(snapshot).size > 0 || (snapshot.loreContext?.entries.length ?? 0) > 0)
  ) {
    return legacy('dynamic-lore-isolation-disabled');
  }

  return {
    engine: 'semantic-ir',
    compilerVersion: SEMANTIC_PROMPT_IR_VERSION,
    adapter,
  };
}
