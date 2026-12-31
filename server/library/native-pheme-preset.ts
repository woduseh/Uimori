import {
  resolveCreativePolicy,
  renderCreativePolicyDirectives,
  type CreativePolicy,
} from '../../core/creative-policy.js';
import {
  canonicalJson,
  validateNativeCreativeProgram,
  type NativeCreativeProgramV1,
} from '../../core/creative-preset.js';
import { renderNativePresetControlDirectives } from '../../core/native-preset-controls.js';
import type { ResolvedPackage } from '../../core/package-context.js';
import type { MainInput } from '../../core/writer-tools.js';
import {
  promptControls,
  resolveControlValues,
  type PromptCompilation,
  type PromptValue,
} from '../../core/risu-prompt.js';
import type { SemanticBlock } from '../../core/semantic-prompt-ir.js';
import { sha256Hex } from '../../core/sha256.js';
import type { RunSnapshot } from '../../core/types.js';
import { nativeCharacterExamples, nativePromptSlots } from './native-prompt-slots.js';
import {
  appendEntityIndexCanonBlock,
  appendNativeWorkCanonBlocks,
  assembleSemanticPromptZones,
} from './semantic-ir-assembler.js';

function renderModeContractBlock(policy: CreativePolicy): string {
  if (policy.mode === 'novel') {
    return (
      '<mode_contract family="fiction" mode="novel_writing">\n' +
      'Write the requested manuscript unit, weaving supplied scenes, imagery, beats, and dialogue into the prose with their force and voice intact. Treat author notes as direction outside the manuscript. Where the setting is open, create the people and circumstances the work needs and carry them forward. Without a narrower brief, open directly in a scene or passage. An absent Persona does not imply a User Character.\n\n' +
      'Complete the unit within Authorship Scope. Pause sooner if the next step requires a choice reserved to the user. If the unit exceeds one response, stop at a natural break.\n' +
      '</mode_contract>'
    );
  }
  return (
    '<mode_contract family="fiction" mode="roleplay">\n' +
    "Continue the story from the user's turn without retelling it. Treat narration and dialogue as in-world contributions and author notes as direction. When an exchange settles or the user leaves an opening, let other characters or unfolding events move the story forward. Where the setting is open, create the people and circumstances the scene needs and carry them forward. If no User Character is established, offer a way into the scene while leaving the user's identity and actions to them.\n\n" +
    'Complete one meaningful exchange with room to respond, or the larger unit requested. Pause sooner if the next step requires a choice reserved to the user. If the unit exceeds one response, stop at a natural break.\n' +
    '</mode_contract>'
  );
}

export function compileNativePresetToSemanticIr(params: {
  snapshot: RunSnapshot;
  program: NativeCreativeProgramV1;
  packages: readonly ResolvedPackage[];
  input: MainInput;
  values?: Readonly<Record<string, PromptValue>>;
}): PromptCompilation {
  const { snapshot, packages, input } = params;
  const program = validateNativeCreativeProgram(params.program);
  const effectivePolicy =
    snapshot.narrative?.effectivePolicy ??
    resolveCreativePolicy(program.defaultPolicy, snapshot.profile?.nativeWork?.work.policy);

  const declaredControls = promptControls(program);
  const declaredIds = new Set(declaredControls.map((control) => control.id));
  const scopedValues: Record<string, PromptValue> = {};
  if (params.values) {
    for (const [key, val] of Object.entries(params.values)) {
      if (declaredIds.has(key)) scopedValues[key] = val;
    }
  }
  const resolvedControlValues = resolveControlValues(declaredControls, scopedValues);
  const renderedControls = renderNativePresetControlDirectives(
    program.controls,
    resolvedControlValues
  );

  const trace: PromptCompilation['trace'] = [];
  const usedSlots = new Set<string>();
  const recordTrace = (
    blockId: string,
    included: boolean,
    messageIds: string[],
    reason?: string
  ) => {
    trace.push({ blockId, included, messageIds, ...(reason ? { reason } : {}) });
  };

  // Zone 1: Constitution (editable literary craft sections + policy mode contract — strictly static!)
  const constitution: SemanticBlock[] = [];
  const pushConstitution = (id: string, text: string | undefined, sourceKind: string) => {
    const trimmed = text?.trim() ?? '';
    if (!trimmed) return;
    constitution.push({
      id,
      zone: 'constitution',
      authority: 'creative-policy',
      stability: 'session-static',
      category: 'creative-policy',
      content: [{ type: 'text', text: trimmed }],
      provenance: { blockId: id, origin: 'prompt', sourceKind },
    });
    recordTrace(id, true, [id]);
  };

  const customModeContract = program.constitution.modeContractMd?.trim() ?? '';
  const isOocMode = customModeContract.includes('family="ooc"');

  pushConstitution('native.constitution.welcome', program.constitution.welcomeMd, 'native-welcome');
  pushConstitution(
    'native.constitution.principles',
    program.constitution.creativePrinciplesMd,
    'native-principles'
  );
  pushConstitution(
    'native.constitution.mode-contract',
    customModeContract || renderModeContractBlock(effectivePolicy),
    'native-mode-contract'
  );
  pushConstitution(
    'native.constitution.character-craft',
    program.constitution.characterCraftMd,
    'native-character-craft'
  );
  pushConstitution(
    'native.constitution.prose-craft',
    program.constitution.proseCraftMd,
    'native-prose-craft'
  );

  // Zone 2: Leading Canon (persona + NativeWork premise/world OR legacy bot description + entity index + examples)
  // Persona stays in canon even when persona_unused is active so Zone 1-4 prefix cache never breaks.
  const canon: SemanticBlock[] = [];
  const slots = nativePromptSlots(snapshot, input, { includeNarrativeSlots: false });

  if (slots.persona.trim().length > 0) {
    usedSlots.add('persona');
    canon.push({
      id: 'semantic.canon.persona',
      zone: 'canon',
      authority: 'reference',
      stability: 'session-static',
      category: 'canon-persona',
      content: [
        {
          type: 'text',
          text: `<persona_reference user_side="true" purpose="stable_context">\n${slots.persona}\n</persona_reference>`,
        },
      ],
      provenance: { blockId: 'semantic.canon.persona', origin: 'prompt', sourceKind: 'persona' },
    });
    recordTrace('semantic.canon.persona', true, ['semantic.canon.persona']);
  }

  if (snapshot.profile?.nativeWork) {
    appendNativeWorkCanonBlocks({
      snapshot,
      canon,
      usedSlots,
      recordTrace,
      frame: effectivePolicy.frame,
    });
  } else if (slots.description.trim().length > 0) {
    usedSlots.add('description');
    const wrapped = isOocMode
      ? `<session_reference purpose="ooc_source_material">\n${slots.description}\n</session_reference>`
      : effectivePolicy.frame === 'character'
        ? `<character primary_ai_authored="true">\n${slots.description}\n</character>`
        : `<roleplay_setting>\n${slots.description}\n</roleplay_setting>`;
    canon.push({
      id: 'semantic.canon.description',
      zone: 'canon',
      authority: 'reference',
      stability: 'session-static',
      category: effectivePolicy.frame === 'character' ? 'canon-character' : 'canon-world',
      content: [{ type: 'text', text: wrapped }],
      provenance: {
        blockId: 'semantic.canon.description',
        origin: 'prompt',
        sourceKind: 'description',
      },
    });
    recordTrace('semantic.canon.description', true, ['semantic.canon.description']);
  }

  appendEntityIndexCanonBlock({ snapshot, canon, recordTrace });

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

  // Zone 5a: Turn Context around Story Notes (volatile — declarative reader-preference controls land here!)
  const turnContextBeforeNotes: SemanticBlock[] = [];
  const readerPreferenceParts = [
    program.direction.readerPreferencesMd?.trim() ?? '',
    ...renderedControls.readerPreferenceBlocks,
  ].filter(Boolean);
  if (readerPreferenceParts.length > 0) {
    turnContextBeforeNotes.push({
      id: 'native.turn.reader-preference',
      zone: 'turnFrame',
      authority: 'reference',
      stability: 'volatile',
      category: 'turn-context',
      content: [
        {
          type: 'text',
          text: `<reader_preference priority="soft">\n${readerPreferenceParts.join('\n\n')}\n</reader_preference>`,
        },
      ],
      provenance: {
        blockId: 'native.turn.reader-preference',
        origin: 'prompt',
        sourceKind: 'reader-preference',
      },
    });
    recordTrace('native.turn.reader-preference', true, ['native.turn.reader-preference']);
  }

  const globalNote = (slots.globalNote ?? '').replace(/\{\{original\}\}/giu, '').trim();
  if (globalNote.length > 0) {
    usedSlots.add('globalNote');
    turnContextBeforeNotes.push({
      id: 'semantic.turn.global-note',
      zone: 'turnFrame',
      authority: 'author-direction',
      stability: 'volatile',
      category: 'turn-context',
      content: [{ type: 'text', text: globalNote }],
      provenance: {
        blockId: 'semantic.turn.global-note',
        origin: 'prompt',
        sourceKind: 'global-note',
      },
    });
    recordTrace('semantic.turn.global-note', true, ['semantic.turn.global-note']);
  }

  const turnContextAfterNotes: SemanticBlock[] = [];
  if (slots.authorNote.trim().length > 0) {
    usedSlots.add('authorNote');
    turnContextAfterNotes.push({
      id: 'semantic.turn.author-note',
      zone: 'turnFrame',
      authority: 'author-direction',
      stability: 'volatile',
      category: 'turn-context',
      content: [
        {
          type: 'text',
          text: `<authors_note>\nCurrent-response steering:\n\n${slots.authorNote.trim()}\n</authors_note>`,
        },
      ],
      provenance: {
        blockId: 'semantic.turn.author-note',
        origin: 'prompt',
        sourceKind: 'author-note',
      },
    });
    recordTrace('semantic.turn.author-note', true, ['semantic.turn.author-note']);
  }

  if (slots.postEverything.trim().length > 0) {
    usedSlots.add('postEverything');
    turnContextAfterNotes.push({
      id: 'semantic.turn.post-everything',
      zone: 'turnFrame',
      authority: 'author-direction',
      stability: 'volatile',
      category: 'turn-context',
      content: [{ type: 'text', text: slots.postEverything.trim() }],
      provenance: {
        blockId: 'semantic.turn.post-everything',
        origin: 'prompt',
        sourceKind: 'post-everything',
      },
    });
    recordTrace('semantic.turn.post-everything', true, ['semantic.turn.post-everything']);
  }

  if (program.direction.handoffMd?.trim()) {
    turnContextAfterNotes.push({
      id: 'native.turn.user-handoff',
      zone: 'turnFrame',
      authority: 'author-direction',
      stability: 'volatile',
      category: 'turn-context',
      content: [{ type: 'text', text: program.direction.handoffMd.trim() }],
      provenance: {
        blockId: 'native.turn.user-handoff',
        origin: 'prompt',
        sourceKind: 'user-handoff',
      },
    });
    recordTrace('native.turn.user-handoff', true, ['native.turn.user-handoff']);
  }

  // Zone 5b: Turn Frame Directives (volatile — declarative response-style controls + free responseStyleMd + unified CreativePolicy)
  const directivePrefixBlocks = [
    ...renderedControls.responseStyleBlocks,
    ...(program.direction.responseStyleMd?.trim()
      ? [program.direction.responseStyleMd.trim()]
      : []),
  ];
  const turnDirectives: SemanticBlock[] = [];
  if (isOocMode) {
    if (directivePrefixBlocks.length > 0) {
      turnDirectives.push({
        id: 'native.turn.response-controls',
        zone: 'turnFrame',
        authority: 'creative-policy',
        stability: 'volatile',
        category: 'turn-directive',
        content: [
          {
            type: 'text',
            text: `<active_response_controls scope="current_response">\n${directivePrefixBlocks.join('\n\n')}\n</active_response_controls>`,
          },
        ],
        provenance: {
          blockId: 'native.turn.response-controls',
          origin: 'prompt',
          sourceKind: 'active-response-controls',
        },
      });
      recordTrace('native.turn.response-controls', true, ['native.turn.response-controls']);
    }
  } else {
    turnDirectives.push({
      id: 'native.turn.response-controls',
      zone: 'turnFrame',
      authority: 'creative-policy',
      stability: 'volatile',
      category: 'turn-directive',
      content: [
        {
          type: 'text',
          text: renderCreativePolicyDirectives(effectivePolicy, {
            prefixBlocks: directivePrefixBlocks,
          }),
        },
      ],
      provenance: {
        blockId: 'native.turn.response-controls',
        origin: 'prompt',
        sourceKind: 'active-response-controls',
      },
    });
    recordTrace('native.turn.response-controls', true, ['native.turn.response-controls']);
  }

  const personaUse =
    resolvedControlValues.persona_unused === true ? ('unused' as const) : ('included' as const);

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
      lorebook: 'semantic.canon.lorebook',
      workingMemory: 'semantic.memory.summary',
      transcript: 'semantic.transcript',
      currentInput: 'semantic.current-input',
    },
    usedSlots,
    trace,
    values: resolvedControlValues,
    includePositionedLore: true,
    requestText: snapshot.nativeRisuExecution?.request ?? snapshot.request,
    meta: {
      presetFamily: program.origin?.family ?? 'uimori',
      presetEdition: program.origin?.edition ? `${program.origin.edition}-native` : 'native-v1',
      presetDialect: effectivePolicy.mode,
      creativePolicy: effectivePolicy,
      policyDigest: sha256Hex(canonicalJson(effectivePolicy)),
      ...(snapshot.narrative?.visibilityKey
        ? { visibilityKey: snapshot.narrative.visibilityKey }
        : {}),
      ...(snapshot.narrativeReceipt?.withheldSecretCount !== undefined
        ? { withheldSecretCount: snapshot.narrativeReceipt.withheldSecretCount }
        : {}),
      ...(Object.hasOwn(resolvedControlValues, 'persona_unused') ? { personaUse } : {}),
    },
  });
}
