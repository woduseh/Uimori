import type { CreativePolicy } from '../../core/creative-policy.js';
import { canonicalJson } from '../../core/creative-preset.js';
import type { ResolvedPackage } from '../../core/package-context.js';
import { DEFAULT_MAIN_PROMPT, DEFAULT_NOVEL_MAIN_PROMPT } from '../../core/prompts.js';
import type { MainInput } from '../../core/provider.js';
import type { PromptCompilation } from '../../core/risu-prompt.js';
import type { SemanticBlock } from '../../core/semantic-prompt-ir.js';
import { sha256Hex } from '../../core/sha256.js';
import type { RunSnapshot } from '../../core/types.js';
import { nativePromptSlots } from './native-prompt-slots.js';
import {
  appendEntityIndexCanonBlock,
  appendNativeWorkCanonBlocks,
  assembleSemanticPromptZones,
  renderPolicyPerspectiveDirective,
} from './semantic-ir-assembler.js';

export { renderPolicyPerspectiveDirective };

function renderNativeWorkDirectives(policy: CreativePolicy): string {
  const sections: string[] = [];
  if (policy.mode === 'novel') {
    sections.push(
      policy.authorship.actionOutcome === 'attempt'
        ? '**Input Authority — Attempt.** Treat newly proposed actions as attempts shaped by situation and character state.'
        : '**Input Authority — Established Direction.** Carry forward user-supplied story direction naturally through character state and causality.'
    );
    sections.push(
      policy.authorship.userCharacter === 'shared'
        ? '**Authorship Scope — Shared.** Co-author all characters consistently with current input and established characterization.'
        : "**Authorship Scope — Reserved.** Leave the User Character's new choices, dialogue, and voluntary actions open to the user."
    );
  } else {
    sections.push(
      policy.authorship.userCharacter === 'shared'
        ? '**Authorship Scope — Shared.** Co-author the User Character consistently with current input and established characterization.'
        : "**Authorship Scope — Reserved.** Leave the User Character's new choices, dialogue, and voluntary actions open to the user."
    );
  }

  sections.push(
    policy.authorship.responseUnit === 'exchange'
      ? '**Response Unit — Exchange.** Complete one meaningful exchange with natural room for the next turn.'
      : '**Response Unit — Manuscript.** Develop the requested scene or passage naturally to a clean break.'
  );

  const povLine = renderPolicyPerspectiveDirective(policy);
  if (povLine) sections.push(povLine);

  if (policy.form === 'epistolary') {
    sections.push(
      '**Literary Form — Epistolary.** Shape the passage naturally in letter, message, or journal form suited to the scene.'
    );
  }

  return `<active_response_controls scope="current_response">\n${sections.join('\n\n')}\n</active_response_controls>`;
}

export function compileNativeWorkToSemanticIr(params: {
  snapshot: RunSnapshot;
  packages: readonly ResolvedPackage[];
  input: MainInput;
}): PromptCompilation {
  const { snapshot, packages, input } = params;
  const nativeWork = snapshot.profile!.nativeWork!;
  const effectivePolicy = snapshot.narrative?.effectivePolicy ?? nativeWork.work.defaultPolicy;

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

  // Zone 1: Constitution — avoid injecting RP-only "leave the player character's own decisions open"
  // when writing in novel mode or shared-authorship mode (Nia P2-2).
  const constitutionText =
    effectivePolicy.mode === 'novel' || effectivePolicy.authorship.userCharacter === 'shared'
      ? DEFAULT_NOVEL_MAIN_PROMPT
      : DEFAULT_MAIN_PROMPT;
  const constitution: SemanticBlock[] = [
    {
      id: 'uimori.constitution.main',
      zone: 'constitution',
      authority: 'creative-policy',
      stability: 'session-static',
      category: 'creative-policy',
      content: [{ type: 'text', text: constitutionText }],
      provenance: {
        blockId: 'uimori.constitution.main',
        origin: 'prompt',
        sourceKind: 'uimori-constitution',
      },
    },
  ];
  recordTrace('uimori.constitution.main', true, ['uimori.constitution.main']);

  // Zone 2: Leading Canon (persona + premiseMd + worldMd + Tier 0 entity index)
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
        { type: 'text', text: `<persona_reference>\n${slots.persona}\n</persona_reference>` },
      ],
      provenance: { blockId: 'semantic.canon.persona', origin: 'prompt', sourceKind: 'persona' },
    });
    recordTrace('semantic.canon.persona', true, ['semantic.canon.persona']);
  }

  appendNativeWorkCanonBlocks({ snapshot, canon, usedSlots, recordTrace });
  appendEntityIndexCanonBlock({ snapshot, canon, recordTrace });

  // Author's Note placed after story notes in Turn Context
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
        { type: 'text', text: `<author_note>\n${slots.authorNote.trim()}\n</author_note>` },
      ],
      provenance: {
        blockId: 'semantic.turn.author-note',
        origin: 'prompt',
        sourceKind: 'author-note',
      },
    });
    recordTrace('semantic.turn.author-note', true, ['semantic.turn.author-note']);
  }

  // Zone 5b: Turn Frame Directives (calm policy controls)
  const turnDirectives: SemanticBlock[] = [
    {
      id: 'semantic.turn.policy-controls',
      zone: 'turnFrame',
      authority: 'creative-policy',
      stability: 'volatile',
      category: 'turn-directive',
      content: [{ type: 'text', text: renderNativeWorkDirectives(effectivePolicy) }],
      provenance: {
        blockId: 'semantic.turn.policy-controls',
        origin: 'prompt',
        sourceKind: 'active-response-controls',
      },
    },
  ];
  recordTrace('semantic.turn.policy-controls', true, ['semantic.turn.policy-controls']);

  return assembleSemanticPromptZones({
    snapshot,
    packages,
    input,
    constitution,
    canon,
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
    meta: {
      presetFamily: 'uimori',
      presetEdition: 'native-work-v1',
      presetDialect: effectivePolicy.mode,
      creativePolicy: effectivePolicy,
      policyDigest: sha256Hex(canonicalJson(effectivePolicy)),
      ...(snapshot.narrative?.visibilityKey
        ? { visibilityKey: snapshot.narrative.visibilityKey }
        : {}),
      ...(snapshot.narrativeReceipt?.withheldSecretCount !== undefined
        ? { withheldSecretCount: snapshot.narrativeReceipt.withheldSecretCount }
        : {}),
    },
  });
}
