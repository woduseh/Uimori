import { creativePolicyFromPhemeValues, phemeAuxiliaryFlags } from '../../core/creative-policy.js';
import {
  canonicalJson,
  classifyCreativePreset,
  computeNormalizedRisuPresetHash,
  PHEME_V611_BLOCK_IDS,
  resolvePhemeAdapter,
  resolveWritingEngine,
  VERIFIED_PHEME_V611_HASHES,
  type CreativePreset,
  type LegacyRisuFallbackReason,
  type PhemeAdapterMatch,
  type WritingEngineDecision,
} from '../../core/creative-preset.js';
import type { ResolvedPackage } from '../../core/package-context.js';
import type { MainInput } from '../../core/provider.js';
import {
  promptControls,
  resolveControlValues,
  type PromptCompilation,
  type PromptControl,
  type PromptValue,
  type RisuPrompt,
} from '../../core/risu-prompt.js';
import type { SemanticBlock } from '../../core/semantic-prompt-ir.js';
import { sha256Hex } from '../../core/sha256.js';
import type { RunSnapshot } from '../../core/types.js';
import { nativeCharacterExamples, nativePromptSlots } from './native-prompt-slots.js';
import {
  appendEntityIndexCanonBlock,
  appendNativeWorkCanonBlocks,
  assembleSemanticPromptZones,
  renderPolicyPerspectiveDirective,
} from './semantic-ir-assembler.js';

export {
  canonicalJson,
  classifyCreativePreset,
  computeNormalizedRisuPresetHash,
  PHEME_V611_BLOCK_IDS,
  resolvePhemeAdapter,
  resolveWritingEngine,
  VERIFIED_PHEME_V611_HASHES,
  type CreativePreset,
  type LegacyRisuFallbackReason,
  type PhemeAdapterMatch,
  type WritingEngineDecision,
};

const CONSTITUTION_BLOCK_IDS = [
  'pheme-v6-welcome',
  'pheme-v6-context-contract',
  'pheme-v6-mode-contract',
  'pheme-v6-character-engine',
  'pheme-v6-authorship-viewpoint',
  'pheme-v6-prose-world',
] as const;

export type CompilePhemeSemanticParams = {
  snapshot: RunSnapshot;
  adapter: PhemeAdapterMatch;
  evaluatedProgram: RisuPrompt;
  packages: readonly ResolvedPackage[];
  input: MainInput;
  controls?: PromptControl[];
  values?: Record<string, PromptValue>;
};

export function compilePhemeToSemanticIr(params: CompilePhemeSemanticParams): PromptCompilation {
  const { snapshot, adapter, evaluatedProgram, packages, input, controls, values } = params;
  const resolvedValues = resolveControlValues(
    controls ?? promptControls(evaluatedProgram),
    values ?? {}
  );
  const baseCreativePolicy = creativePolicyFromPhemeValues(adapter.dialect, resolvedValues);
  const creativePolicy = snapshot.narrative?.effectivePolicy ?? baseCreativePolicy;
  const aux = phemeAuxiliaryFlags(resolvedValues);

  const rawTemplate = evaluatedProgram.nativeRisuPreset.preset.promptTemplate as Record<
    string,
    unknown
  >[];
  const blockById = new Map(rawTemplate.map((raw) => [String(raw.id), raw]));
  const blockField = (id: string, field: string): string => {
    const raw = blockById.get(id)?.[field];
    return typeof raw === 'string' ? raw : '';
  };

  const trace: PromptCompilation['trace'] = [];
  const warnings: string[] = [];
  const usedSlots = new Set<string>();
  const recordTrace = (
    blockId: string,
    included: boolean,
    messageIds: string[],
    reason?: string
  ) => {
    trace.push({ blockId, included, messageIds, ...(reason ? { reason } : {}) });
  };

  // Zone 1: Constitution (Phēmē Blocks 1–6)
  const constitution: SemanticBlock[] = [];
  for (const blockId of CONSTITUTION_BLOCK_IDS) {
    const rawText = blockField(blockId, 'text');
    const text = blockId === 'pheme-v6-context-contract' ? rawText.trimEnd() : rawText;
    if (text.trim().length > 0) {
      constitution.push({
        id: blockId,
        zone: 'constitution',
        authority: 'creative-policy',
        stability: 'session-static',
        category: 'creative-policy',
        content: [{ type: 'text', text }],
        provenance: { blockId, origin: 'prompt', sourceKind: 'pheme-constitution' },
      });
      recordTrace(blockId, true, [blockId]);
    } else {
      recordTrace(blockId, false, [], 'empty-block');
    }
  }

  // Zone 2: Leading Canon (Persona, Native Work / Character Setting, Entity Index, Examples)
  const canon: SemanticBlock[] = [];
  const slots = nativePromptSlots(snapshot, input, { includeNarrativeSlots: false });

  // Block 7: Persona Slot (retained in canon for cache stability even when pheme_persona='1')
  if (slots.persona.trim().length > 0) {
    usedSlots.add('persona');
    const innerFormat = blockField('pheme-v3-persona-slot', 'innerFormat');
    const text = innerFormat ? innerFormat.replace('{{slot}}', () => slots.persona) : slots.persona;
    canon.push({
      id: 'pheme-v3-persona-slot',
      zone: 'canon',
      authority: 'reference',
      stability: 'session-static',
      category: 'canon-persona',
      content: [{ type: 'text', text }],
      provenance: { blockId: 'pheme-v3-persona-slot', origin: 'prompt', sourceKind: 'persona' },
    });
    recordTrace('pheme-v3-persona-slot', true, ['pheme-v3-persona-slot']);
  } else {
    recordTrace('pheme-v3-persona-slot', false, [], 'empty-slot');
  }

  // Block 8: Character or Setting Slot (or NativeWork Premise & World)
  if (snapshot.profile?.nativeWork) {
    const { emittedNativeCanon } = appendNativeWorkCanonBlocks({
      snapshot,
      canon,
      usedSlots,
      recordTrace,
    });
    recordTrace(
      'pheme-v3-character-setting-slot',
      false,
      [],
      emittedNativeCanon ? 'replaced-by-native-work-canon' : 'empty-slot'
    );
  } else if (slots.description.trim().length > 0) {
    usedSlots.add('description');
    const innerFormat = blockField('pheme-v3-character-setting-slot', 'innerFormat').trim();
    const text = innerFormat
      ? innerFormat.replace('{{slot}}', () => slots.description)
      : slots.description;
    canon.push({
      id: 'pheme-v3-character-setting-slot',
      zone: 'canon',
      authority: 'reference',
      stability: 'session-static',
      category: creativePolicy.frame === 'character' ? 'canon-character' : 'canon-world',
      content: [{ type: 'text', text }],
      provenance: {
        blockId: 'pheme-v3-character-setting-slot',
        origin: 'prompt',
        sourceKind: 'description',
      },
    });
    recordTrace('pheme-v3-character-setting-slot', true, ['pheme-v3-character-setting-slot']);
  } else {
    recordTrace('pheme-v3-character-setting-slot', false, [], 'empty-slot');
  }

  // Tier 0 Entity Mention Index (public entities only, epoch-stable inside canon)
  appendEntityIndexCanonBlock({ snapshot, canon, recordTrace });

  // Block 9: Stable session cache anchor (recomputed into semantic.cache.static)
  recordTrace('pheme-v311-stable-session-cache', false, [], 'semantic-cache-recomputed');

  // Character dialogue examples (mes_example) stay in canon, never polluting immutableTranscript
  const examples = nativeCharacterExamples(snapshot, packages);
  if (examples && examples.messages.length > 0) {
    const charLabel = examples.names.char.trim() || examples.source.sourceName || 'Character';
    const userLabel = examples.names.user.trim() || 'User';
    const rendered = examples.messages
      .map((msg) => `${msg.role === 'user' ? userLabel : charLabel}: ${msg.text}`)
      .join('\n\n');
    canon.push({
      id: 'semantic.canon.examples',
      zone: 'canon',
      authority: 'reference',
      stability: 'session-static',
      category: 'canon-character',
      content: [{ type: 'text', text: `<character_examples>\n${rendered}\n</character_examples>` }],
      provenance: {
        blockId: 'semantic.canon.examples',
        origin: 'prompt',
        sourceKind: 'character-examples',
      },
    });
    recordTrace('semantic.canon.examples', true, ['semantic.canon.examples']);
  }

  // Phēmē-specific Turn Context blocks before story notes (Reader Preference & Global Note)
  const turnContextBeforeNotes: SemanticBlock[] = [];
  const readerContext = blockField('pheme-v3-reader-context', 'text').trim();
  if (readerContext.length > 0) {
    turnContextBeforeNotes.push({
      id: 'pheme-v3-reader-context',
      zone: 'turnFrame',
      authority: 'reference',
      stability: 'volatile',
      category: 'turn-context',
      content: [{ type: 'text', text: readerContext }],
      provenance: {
        blockId: 'pheme-v3-reader-context',
        origin: 'prompt',
        sourceKind: 'reader-preference',
      },
    });
    recordTrace('pheme-v3-reader-context', true, ['pheme-v3-reader-context']);
  } else {
    recordTrace('pheme-v3-reader-context', false, [], 'empty-slot');
  }

  const globalNote = blockField('pheme-v3-global-note', 'text').trim();
  if (globalNote.length > 0) {
    turnContextBeforeNotes.push({
      id: 'pheme-v3-global-note',
      zone: 'turnFrame',
      authority: 'author-direction',
      stability: 'volatile',
      category: 'turn-context',
      content: [{ type: 'text', text: globalNote }],
      provenance: {
        blockId: 'pheme-v3-global-note',
        origin: 'prompt',
        sourceKind: 'global-note',
      },
    });
    recordTrace('pheme-v3-global-note', true, ['pheme-v3-global-note']);
  } else {
    recordTrace('pheme-v3-global-note', false, [], 'empty-slot');
  }

  // Phēmē-specific Turn Context blocks after story notes (Author's Note, Post-Everything, User Trust Handoff)
  const turnContextAfterNotes: SemanticBlock[] = [];
  const authorNoteContent = slots.authorNote || blockField('pheme-v3-author-note', 'defaultText');
  if (authorNoteContent.trim().length > 0) {
    usedSlots.add('authorNote');
    const innerFormat = blockField('pheme-v3-author-note', 'innerFormat');
    const text = innerFormat
      ? innerFormat.replace('{{slot}}', () => authorNoteContent)
      : authorNoteContent;
    turnContextAfterNotes.push({
      id: 'pheme-v3-author-note',
      zone: 'turnFrame',
      authority: 'author-direction',
      stability: 'volatile',
      category: 'turn-context',
      content: [{ type: 'text', text }],
      provenance: {
        blockId: 'pheme-v3-author-note',
        origin: 'prompt',
        sourceKind: 'author-note',
      },
    });
    recordTrace('pheme-v3-author-note', true, ['pheme-v3-author-note']);
  } else {
    recordTrace('pheme-v3-author-note', false, [], 'empty-slot');
  }

  if (slots.postEverything.trim().length > 0) {
    usedSlots.add('postEverything');
    turnContextAfterNotes.push({
      id: 'pheme-v3-post-everything-slot',
      zone: 'turnFrame',
      authority: 'author-direction',
      stability: 'volatile',
      category: 'turn-context',
      content: [{ type: 'text', text: slots.postEverything }],
      provenance: {
        blockId: 'pheme-v3-post-everything-slot',
        origin: 'prompt',
        sourceKind: 'post-everything',
      },
    });
    recordTrace('pheme-v3-post-everything-slot', true, ['pheme-v3-post-everything-slot']);
  } else {
    recordTrace('pheme-v3-post-everything-slot', false, [], 'empty-slot');
  }

  // Block 22 — User Trust Handoff (preserved verbatim right before currentInput)
  const userHandoff = blockField('pheme-v6-user-handoff', 'text');
  if (userHandoff.trim().length > 0) {
    turnContextAfterNotes.push({
      id: 'pheme-v6-user-handoff',
      zone: 'turnFrame',
      authority: 'author-direction',
      stability: 'volatile',
      category: 'turn-context',
      content: [{ type: 'text', text: userHandoff }],
      provenance: {
        blockId: 'pheme-v6-user-handoff',
        origin: 'prompt',
        sourceKind: 'user-handoff',
      },
    });
    recordTrace('pheme-v6-user-handoff', true, ['pheme-v6-user-handoff']);
  } else {
    recordTrace('pheme-v6-user-handoff', false, [], 'empty-block');
  }

  // Zone 5b: Turn Frame Directives (Block 21 — active response controls, strictly text-only)
  const turnDirectives: SemanticBlock[] = [];
  let activeControls = blockField('pheme-v6-active-response-controls', 'text').trim();
  if (snapshot.narrative) {
    const supplements: string[] = [];
    if (
      snapshot.narrative.hasAuthoritativePerspective &&
      !activeControls.includes('**Selected POV —**') &&
      (creativePolicy.perspective.person !== 'auto' ||
        creativePolicy.perspective.distance !== 'auto' ||
        creativePolicy.perspective.focalCharacterName)
    ) {
      const povLine = renderPolicyPerspectiveDirective(creativePolicy);
      if (povLine) supplements.push(povLine);
    } else if (
      creativePolicy.perspective.unreliableNarrator &&
      !activeControls.includes('Narrator — Unreliable')
    ) {
      supplements.push(
        '**Narrator — Unreliable.** Keep causal reality intact while letting bias, rationalization, or blind spots color the narration naturally.'
      );
    }
    if (creativePolicy.form === 'epistolary' && !activeControls.includes('Epistolary')) {
      supplements.push(
        '**Literary Form — Epistolary.** Shape the passage naturally in letter, message, or journal form suited to the scene.'
      );
    }
    if (supplements.length > 0) {
      const joined = supplements.join('\n\n');
      if (activeControls.includes('</active_response_controls>')) {
        activeControls = activeControls.replace(
          '</active_response_controls>',
          `\n\n${joined}\n</active_response_controls>`
        );
      } else if (activeControls) {
        activeControls = `${activeControls}\n\n${joined}`;
      } else {
        activeControls = `<active_response_controls scope="current_response">\n${joined}\n</active_response_controls>`;
      }
    }
  }
  if (activeControls.length > 0) {
    turnDirectives.push({
      id: 'pheme-v6-active-response-controls',
      zone: 'turnFrame',
      authority: 'creative-policy',
      stability: 'volatile',
      category: 'turn-directive',
      content: [{ type: 'text', text: activeControls }],
      provenance: {
        blockId: 'pheme-v6-active-response-controls',
        origin: 'prompt',
        sourceKind: 'active-response-controls',
      },
    });
    recordTrace('pheme-v6-active-response-controls', true, ['pheme-v6-active-response-controls']);
  } else {
    recordTrace('pheme-v6-active-response-controls', false, [], 'empty-block');
  }

  return assembleSemanticPromptZones({
    snapshot,
    packages,
    input,
    constitution,
    canon,
    turnContextBeforeNotes,
    turnContextAfterNotes,
    turnDirectives,
    blockIds: {
      lorebook: 'pheme-v3-lorebook-slot',
      workingMemory: 'pheme-v3-past-summary-slot',
      transcript: 'pheme-v3-previous-context-slot',
      currentInput: 'pheme-v3-current-input-slot',
    },
    usedSlots,
    trace,
    warnings,
    values: resolvedValues,
    ...(evaluatedProgram.execution ? { execution: { ...evaluatedProgram.execution } } : {}),
    recordEmptySlots: true,
    requestText: snapshot.nativeRisuExecution?.request ?? snapshot.request,
    onAfterStaticLore: () => {
      recordTrace('pheme-v3151-stable-lorebook-cache', false, [], 'semantic-cache-recomputed');
    },
    onAfterWorkingMemory: () => {
      recordTrace('pheme-v3-previous-context-introduction', false, [], 'semantic-wrapper-removed');
    },
    onAfterTranscript: () => {
      recordTrace('pheme-v3151-rolling-history-cache', false, [], 'semantic-cache-recomputed');
      recordTrace('pheme-v3-previous-context-close', false, [], 'semantic-wrapper-removed');
    },
    meta: {
      presetFamily: adapter.family,
      presetEdition: adapter.edition,
      presetDialect: adapter.dialect,
      creativePolicy,
      policyDigest: sha256Hex(canonicalJson(creativePolicy)),
      compilerDigest: adapter.normalizedHash,
      ...(snapshot.narrative?.visibilityKey
        ? { visibilityKey: snapshot.narrative.visibilityKey }
        : {}),
      ...(snapshot.narrativeReceipt?.withheldSecretCount !== undefined
        ? { withheldSecretCount: snapshot.narrativeReceipt.withheldSecretCount }
        : {}),
      personaUse: aux.personaUse,
      contextGuard: aux.contextGuard,
    },
  });
}
