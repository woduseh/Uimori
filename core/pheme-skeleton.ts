import type { CreativeMode } from './creative-policy.js';
import { isNativeCreativeProgram, type MainWritingProgram } from './native-creative-program.js';
import type { RisuPrompt } from './risu-prompt.js';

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

/**
 * Exact canonical body text of the two Phēmē V6.1.1 wrapper blocks that `compilePhemeToSemanticIr`
 * removes when projecting to Semantic Prompt IR. If a user edits either block, structural matching
 * must reject so the preset safely falls back to `legacy-risu` without silently dropping user instructions.
 */
export const PHEME_V611_REMOVED_WRAPPER_TEXTS: Readonly<Record<string, string>> = {
  'pheme-v3-previous-context-introduction':
    '<previous_context>\nVisible history prior to the current request, supplying recent scene or task continuity:',
  'pheme-v3-previous-context-close': '</previous_context>',
};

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

export type PhemeStructuralSkeletonMatch = {
  dialect: CreativeMode;
};

/**
 * Browser-safe structural validator for Phēmē V6.1.1 `.risup` presets (no `node:crypto`).
 * Verifies the exact 23-block skeleton, block types, chat ranges, empty regex arrays,
 * clean `promptSettings`, and unambiguous dialect signal.
 */
export function matchPhemeStructuralSkeleton(
  authored: RisuPrompt
): PhemeStructuralSkeletonMatch | undefined {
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
    const expectedWrapperText = PHEME_V611_REMOVED_WRAPPER_TEXTS[expectedId];
    if (expectedWrapperText !== undefined) {
      if (
        typeof block.text !== 'string' ||
        block.text.replace(/\r\n/gu, '\n') !== expectedWrapperText
      ) {
        return undefined;
      }
      if (block.type2 !== undefined && block.type2 !== 'normal') {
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

  const dialect = inferPhemeStructuralDialect(preset, normalizedBlocks);
  if (!dialect) return undefined;
  return { dialect };
}

/** Browser-safe check: true for NativeCreativeProgramV1 or Phēmē V6.1.1 structural presets. */
export function isSemanticCompatibleMainProgram(program: MainWritingProgram): boolean {
  if (isNativeCreativeProgram(program)) return true;
  return Boolean(matchPhemeStructuralSkeleton(program));
}
