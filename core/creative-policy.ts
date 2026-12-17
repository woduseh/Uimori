import type { PromptValue } from './risu-prompt.js';
import { ValidationError } from './validation-error.js';

export const CREATIVE_MODES = ['roleplay', 'novel'] as const;
export type CreativeMode = (typeof CREATIVE_MODES)[number];

export const CREATIVE_FRAMES = ['character', 'ensemble'] as const;
export type CreativeFrame = (typeof CREATIVE_FRAMES)[number];

export const USER_CHARACTER_AUTHORSHIPS = ['reserved', 'shared'] as const;
export type UserCharacterAuthorship = (typeof USER_CHARACTER_AUTHORSHIPS)[number];

export const ACTION_OUTCOME_POLICIES = ['attempt', 'established'] as const;
export type ActionOutcomePolicy = (typeof ACTION_OUTCOME_POLICIES)[number];

export const RESPONSE_UNIT_POLICIES = ['exchange', 'manuscript'] as const;
export type ResponseUnitPolicy = (typeof RESPONSE_UNIT_POLICIES)[number];

export const PERSPECTIVE_PERSONS = ['auto', 'first', 'second', 'third'] as const;
export type PerspectivePerson = (typeof PERSPECTIVE_PERSONS)[number];

export const PERSPECTIVE_DISTANCES = [
  'auto',
  'limited',
  'deep',
  'objective',
  'omniscient',
] as const;
export type PerspectiveDistance = (typeof PERSPECTIVE_DISTANCES)[number];

export const LITERARY_FORMS = ['prose', 'epistolary', 'other'] as const;
export type LiteraryForm = (typeof LITERARY_FORMS)[number];

export const VOICE_CONTEXT_MODES = ['situational', 'compact', 'off'] as const;
export type VoiceContextMode = (typeof VOICE_CONTEXT_MODES)[number];

export const EPISTEMIC_MODES = ['strict', 'hint_only', 'dramatic_irony'] as const;
export type EpistemicMode = (typeof EPISTEMIC_MODES)[number];

export type CreativePolicy = {
  mode: CreativeMode;
  frame: CreativeFrame;
  authorship: {
    userCharacter: UserCharacterAuthorship;
    actionOutcome: ActionOutcomePolicy;
    responseUnit: ResponseUnitPolicy;
  };
  perspective: {
    person: PerspectivePerson;
    distance: PerspectiveDistance;
    /** Opaque entity ID (used by NativeWork / TurnDirection). */
    focalEntityId?: string;
    /** Free-text focus character name from Phēmē `pheme_focus_character` when active. */
    focalCharacterName?: string;
    unreliableNarrator: boolean;
  };
  form: LiteraryForm;
  context: {
    voice: VoiceContextMode;
    epistemicMode: EpistemicMode;
    preloadActiveCast: boolean;
  };
};

export type PhemeAuxiliaryFlags = {
  personaUse: 'included' | 'unused';
  contextGuard: boolean;
};

export const DEFAULT_CREATIVE_CONTEXT_POLICY: Readonly<CreativePolicy['context']> = Object.freeze({
  voice: 'situational',
  epistemicMode: 'dramatic_irony',
  preloadActiveCast: true,
});

const MODE_SET = new Set<string>(CREATIVE_MODES);
const FRAME_SET = new Set<string>(CREATIVE_FRAMES);
const USER_CHARACTER_SET = new Set<string>(USER_CHARACTER_AUTHORSHIPS);
const ACTION_OUTCOME_SET = new Set<string>(ACTION_OUTCOME_POLICIES);
const RESPONSE_UNIT_SET = new Set<string>(RESPONSE_UNIT_POLICIES);
const PERSON_SET = new Set<string>(PERSPECTIVE_PERSONS);
const DISTANCE_SET = new Set<string>(PERSPECTIVE_DISTANCES);
const FORM_SET = new Set<string>(LITERARY_FORMS);
const VOICE_MODE_SET = new Set<string>(VOICE_CONTEXT_MODES);
const EPISTEMIC_MODE_SET = new Set<string>(EPISTEMIC_MODES);
const ENTITY_ID_RE = /^[a-zA-Z0-9_.:-]+$/u;

const ROOT_KEYS = ['mode', 'frame', 'authorship', 'perspective', 'form', 'context'] as const;
const AUTHORSHIP_KEYS = ['userCharacter', 'actionOutcome', 'responseUnit'] as const;
const PERSPECTIVE_KEYS = [
  'person',
  'distance',
  'focalEntityId',
  'focalCharacterName',
  'unreliableNarrator',
] as const;
const CONTEXT_KEYS = ['voice', 'epistemicMode', 'preloadActiveCast'] as const;

function failPolicy(detail: string): never {
  throw new ValidationError(400, 'CREATIVE_POLICY_INVALID', `creativePolicy: ${detail}`);
}

function assertAllowedObject(
  value: unknown,
  allowed: readonly string[],
  label: string
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    failPolicy(`${label} must be an object.`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) failPolicy(`${label} contains unknown field "${key}".`);
  }
  return record;
}

function assertEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
  label: string
): T {
  if (typeof value !== 'string' || !allowed.has(value)) {
    failPolicy(`${label} has an invalid value.`);
  }
  return value as T;
}

export function defaultCreativePolicy(mode: CreativeMode): CreativePolicy {
  if (mode === 'novel') {
    return {
      mode: 'novel',
      frame: 'ensemble',
      authorship: {
        userCharacter: 'shared',
        actionOutcome: 'established',
        responseUnit: 'manuscript',
      },
      perspective: {
        person: 'auto',
        distance: 'auto',
        unreliableNarrator: false,
      },
      form: 'prose',
      context: { ...DEFAULT_CREATIVE_CONTEXT_POLICY },
    };
  }
  return {
    mode: 'roleplay',
    frame: 'character',
    authorship: {
      userCharacter: 'reserved',
      actionOutcome: 'attempt',
      responseUnit: 'exchange',
    },
    perspective: {
      person: 'auto',
      distance: 'auto',
      unreliableNarrator: false,
    },
    form: 'prose',
    context: { ...DEFAULT_CREATIVE_CONTEXT_POLICY },
  };
}

export function isOmniscientPerspective(policy: CreativePolicy): boolean {
  return policy.perspective.distance === 'omniscient';
}

export function validateCreativePolicy(value: unknown): CreativePolicy {
  const root = assertAllowedObject(value, ROOT_KEYS, 'root');
  const mode = assertEnum<CreativeMode>(root.mode, MODE_SET, 'mode');
  const frame = assertEnum<CreativeFrame>(root.frame, FRAME_SET, 'frame');
  const form = assertEnum<LiteraryForm>(root.form, FORM_SET, 'form');

  const rawAuthorship = assertAllowedObject(root.authorship, AUTHORSHIP_KEYS, 'authorship');
  const userCharacter = assertEnum<UserCharacterAuthorship>(
    rawAuthorship.userCharacter,
    USER_CHARACTER_SET,
    'authorship.userCharacter'
  );
  const actionOutcome = assertEnum<ActionOutcomePolicy>(
    rawAuthorship.actionOutcome,
    ACTION_OUTCOME_SET,
    'authorship.actionOutcome'
  );
  const responseUnit = assertEnum<ResponseUnitPolicy>(
    rawAuthorship.responseUnit,
    RESPONSE_UNIT_SET,
    'authorship.responseUnit'
  );

  const rawPerspective = assertAllowedObject(root.perspective, PERSPECTIVE_KEYS, 'perspective');
  const person = assertEnum<PerspectivePerson>(
    rawPerspective.person,
    PERSON_SET,
    'perspective.person'
  );
  const distance = assertEnum<PerspectiveDistance>(
    rawPerspective.distance,
    DISTANCE_SET,
    'perspective.distance'
  );
  if (typeof rawPerspective.unreliableNarrator !== 'boolean') {
    failPolicy('perspective.unreliableNarrator must be a boolean.');
  }

  let focalEntityId: string | undefined;
  if (rawPerspective.focalEntityId !== undefined) {
    if (
      typeof rawPerspective.focalEntityId !== 'string' ||
      rawPerspective.focalEntityId.length < 1 ||
      rawPerspective.focalEntityId.length > 160 ||
      !ENTITY_ID_RE.test(rawPerspective.focalEntityId)
    ) {
      failPolicy('perspective.focalEntityId must be an opaque ASCII identifier (1..160 chars).');
    }
    focalEntityId = rawPerspective.focalEntityId;
  }

  let focalCharacterName: string | undefined;
  if (rawPerspective.focalCharacterName !== undefined) {
    if (typeof rawPerspective.focalCharacterName !== 'string') {
      failPolicy('perspective.focalCharacterName must be a string.');
    }
    const trimmed = rawPerspective.focalCharacterName.trim();
    if (!trimmed || trimmed.length > 200 || rawPerspective.focalCharacterName.length > 200) {
      failPolicy('perspective.focalCharacterName must be a non-empty string (<= 200 chars).');
    }
    focalCharacterName = trimmed;
  }

  const rawContext = assertAllowedObject(root.context, CONTEXT_KEYS, 'context');
  const voice = assertEnum<VoiceContextMode>(rawContext.voice, VOICE_MODE_SET, 'context.voice');
  const epistemicMode = assertEnum<EpistemicMode>(
    rawContext.epistemicMode,
    EPISTEMIC_MODE_SET,
    'context.epistemicMode'
  );
  if (typeof rawContext.preloadActiveCast !== 'boolean') {
    failPolicy('context.preloadActiveCast must be a boolean.');
  }

  return {
    mode,
    frame,
    authorship: { userCharacter, actionOutcome, responseUnit },
    perspective: {
      person,
      distance,
      ...(focalEntityId !== undefined ? { focalEntityId } : {}),
      ...(focalCharacterName !== undefined ? { focalCharacterName } : {}),
      unreliableNarrator: rawPerspective.unreliableNarrator,
    },
    form,
    context: {
      voice,
      epistemicMode,
      preloadActiveCast: rawContext.preloadActiveCast,
    },
  };
}

function toggleString(values: Readonly<Record<string, PromptValue>>, key: string): string {
  const value = values[key];
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return String(value);
}

const FOCAL_VIEWPOINTS = new Set(['1', '3', '4']);

function viewpointFromPheme(value: string): {
  person: PerspectivePerson;
  distance: PerspectiveDistance;
} {
  switch (value) {
    case '1':
      return { person: 'first', distance: 'auto' };
    case '2':
      return { person: 'second', distance: 'auto' };
    case '3':
      return { person: 'third', distance: 'limited' };
    case '4':
      return { person: 'third', distance: 'deep' };
    case '5':
      return { person: 'third', distance: 'objective' };
    case '6':
      return { person: 'third', distance: 'omniscient' };
    default:
      return { person: 'auto', distance: 'auto' };
  }
}

export function creativePolicyFromPhemeValues(
  dialect: CreativeMode,
  values: Readonly<Record<string, PromptValue>>
): CreativePolicy {
  const viewpointRaw = toggleString(values, 'pheme_viewpoint');
  const { person, distance } = viewpointFromPheme(viewpointRaw);
  const rawFocus = FOCAL_VIEWPOINTS.has(viewpointRaw)
    ? toggleString(values, 'pheme_focus_character').trim().slice(0, 200)
    : '';

  // Phēmē RP and Novel intentionally invert default '0' for frame, authorship, and authority.
  const isNovel = dialect === 'novel';
  const frame: CreativeFrame = isNovel
    ? toggleString(values, 'pheme_novel_frame') === '1'
      ? 'character'
      : 'ensemble'
    : toggleString(values, 'pheme_rp_frame') === '1'
      ? 'ensemble'
      : 'character';

  const userCharacter: UserCharacterAuthorship = isNovel
    ? toggleString(values, 'pheme_novel_authorship') === '1'
      ? 'reserved'
      : 'shared'
    : toggleString(values, 'pheme_rp_authorship') === '1'
      ? 'shared'
      : 'reserved';

  const actionOutcome: ActionOutcomePolicy = isNovel
    ? toggleString(values, 'pheme_novel_authority') === '1'
      ? 'attempt'
      : 'established'
    : toggleString(values, 'pheme_rp_authority') === '1'
      ? 'established'
      : 'attempt';

  const unreliableNarrator = isNovel && toggleString(values, 'pheme_unreliable_narrator') === '1';

  return {
    mode: dialect,
    frame,
    authorship: {
      userCharacter,
      actionOutcome,
      responseUnit: isNovel ? 'manuscript' : 'exchange',
    },
    perspective: {
      person,
      distance,
      ...(rawFocus ? { focalCharacterName: rawFocus } : {}),
      unreliableNarrator,
    },
    form: 'prose',
    context: { ...DEFAULT_CREATIVE_CONTEXT_POLICY },
  };
}

export function phemeAuxiliaryFlags(
  values: Readonly<Record<string, PromptValue>>
): PhemeAuxiliaryFlags {
  return {
    personaUse: toggleString(values, 'pheme_persona') === '1' ? 'unused' : 'included',
    contextGuard: toggleString(values, 'pheme_context_guard') !== '1',
  };
}

function phemeViewpointCodeFromPerspective(perspective: CreativePolicy['perspective']): string {
  const { person, distance } = perspective;
  if (distance === 'omniscient') return '6';
  if (distance === 'objective') return '5';
  if (person === 'first') return '1';
  if (person === 'second') return '2';
  if (person === 'third') {
    if (distance === 'deep') return '4';
    return '3';
  }
  if (distance === 'deep') return '4';
  if (distance === 'limited') return '3';
  return '0';
}

/**
 * Projects a resolved final `CreativePolicy` back into canonical Phēmē V6.1.1 toggle values
 * for `targetDialect` (accounting for RP vs Novel inverted '0' semantics) while preserving
 * all non-policy literary craft, genre, register, length, and auxiliary toggles from `baseValues`.
 */
export function phemeValuesFromCreativePolicy(
  targetDialect: CreativeMode,
  policy: CreativePolicy,
  baseValues: Readonly<Record<string, PromptValue>>,
  options: { hasAuthoritativePerspective?: boolean; swappedDialect?: boolean } = {}
): Record<string, PromptValue> {
  const out: Record<string, PromptValue> = {};
  const isNovel = targetDialect === 'novel';

  // Copy shared craft/genre/auxiliary toggles; omit dialect-incompatible control keys when swapping.
  for (const [key, value] of Object.entries(baseValues)) {
    if (
      isNovel &&
      (key === 'pheme_rp_frame' ||
        key === 'pheme_rp_authorship' ||
        key === 'pheme_rp_authority' ||
        key === 'pheme_rp_length')
    ) {
      continue;
    }
    if (
      !isNovel &&
      (key === 'pheme_novel_frame' ||
        key === 'pheme_novel_authorship' ||
        key === 'pheme_novel_authority' ||
        key === 'pheme_novel_length' ||
        key === 'pheme_unreliable_narrator')
    ) {
      continue;
    }
    out[key] = value;
  }

  if (isNovel) {
    out.pheme_novel_frame = policy.frame === 'character' ? '1' : '0';
    out.pheme_novel_authorship = policy.authorship.userCharacter === 'reserved' ? '1' : '0';
    out.pheme_novel_authority = policy.authorship.actionOutcome === 'attempt' ? '1' : '0';
    out.pheme_unreliable_narrator = policy.perspective.unreliableNarrator ? '1' : '0';
    if (options.swappedDialect && out.pheme_novel_length === undefined) {
      out.pheme_novel_length = '0';
    }
  } else {
    out.pheme_rp_frame = policy.frame === 'ensemble' ? '1' : '0';
    out.pheme_rp_authorship = policy.authorship.userCharacter === 'shared' ? '1' : '0';
    out.pheme_rp_authority = policy.authorship.actionOutcome === 'established' ? '1' : '0';
    if (options.swappedDialect && out.pheme_rp_length === undefined) {
      out.pheme_rp_length = '0';
    }
  }

  // Always project effective policy.perspective into pheme_viewpoint / pheme_focus_character
  // so CBS viewpoint never diverges from the visibility gate's resolved perspective (e.g. a
  // NativeWork with 'auto' perspective overriding a workspace preset's '6' omniscient toggle).
  const viewpoint = phemeViewpointCodeFromPerspective(policy.perspective);
  out.pheme_viewpoint = viewpoint;
  out.pheme_focus_character = FOCAL_VIEWPOINTS.has(viewpoint)
    ? (policy.perspective.focalCharacterName ?? '')
    : '';

  return out;
}

/**
 * Single authoritative POV / narrator perspective directive renderer shared across
 * NativeWork, Native Creative Presets, and Phēmē Semantic IR supplements.
 */
export function renderPolicyPerspectiveDirective(policy: CreativePolicy): string {
  const { person, distance, focalCharacterName, unreliableNarrator } = policy.perspective;
  const focus = focalCharacterName?.trim();
  const ensemble = policy.frame === 'ensemble';
  const lines: string[] = [];

  if (distance === 'omniscient') {
    lines.push(
      '**Selected POV —** Omniscient. Range across scenes and authorable minds with deliberate distance; revelation and withholding serve the scene.'
    );
  } else if (distance === 'objective') {
    lines.push(
      '**Selected POV —** Observant third-person. Narrate external observable evidence while letting behavior, rhythm, and dialogue carry emotion.'
    );
  } else if (person === 'first') {
    lines.push(
      focus
        ? `**Selected POV —** First-person, focused on ${focus}.`
        : ensemble
          ? '**Selected POV —** First-person, centered on an authorable character suited to the scene.'
          : '**Selected POV —** First-person, centered on the primary character.'
    );
  } else if (person === 'second') {
    lines.push('**Selected POV —** Second-person, addressing the focal protagonist as "you".');
  } else if (distance === 'deep') {
    lines.push(
      focus
        ? `**Selected POV —** Third-person deep POV, focused on ${focus}. Let narration reflect that character's immediate perceptions, diction, and judgments.`
        : ensemble
          ? '**Selected POV —** Third-person deep POV, following an authorable character suited to the scene closely.'
          : '**Selected POV —** Third-person deep POV, following the primary character closely.'
    );
  } else if (person === 'third' || distance === 'limited' || focus) {
    lines.push(
      focus
        ? `**Selected POV —** Third-person limited, focused on ${focus}. Keep a distinct narrator's voice and distance within that character's knowledge and experience.`
        : ensemble
          ? '**Selected POV —** Third-person limited, staying naturally within the experience of an authorable character suited to the scene.'
          : '**Selected POV —** Third-person limited, staying naturally within the primary character’s experience.'
    );
  }

  if (unreliableNarrator) {
    lines.push(
      "**Narrator — Unreliable.** Keep underlying factual continuity intact while bias, rationalization, omission, or misreading opens a real gap between actual events and the narrator's account."
    );
  }

  return lines.join('\n\n');
}

export type RenderCreativePolicyDirectivesOptions = {
  prefixBlocks?: readonly string[];
  suffixBlocks?: readonly string[];
  wrapTag?: boolean;
};

/**
 * Single authoritative CreativePolicy directive renderer shared by both
 * standalone NativeWork compilation and Native Creative Preset compilation.
 * Always emits Input Authority, Authorship Scope, Response Unit, active POV,
 * and Literary Form consistently in both novel and roleplay modes.
 */
export function renderCreativePolicyDirectives(
  policy: CreativePolicy,
  options: RenderCreativePolicyDirectivesOptions = {}
): string {
  const sections: string[] = [];

  for (const block of options.prefixBlocks ?? []) {
    const trimmed = block.trim();
    if (trimmed) sections.push(trimmed);
  }

  sections.push(
    policy.authorship.actionOutcome === 'attempt'
      ? '**Input Authority — Attempt.** Author-level direction guides composition. Resolve new in-world actions as attempts even when narrated as successes. Trivial, uncontested actions succeed. Established outcomes stand. Carry later actions forward only while their prerequisites hold, leaving new choices to their author.'
      : '**Input Authority — Established Direction.** User-supplied story events and premises stand as established facts for this response; render their consequences through character state, knowledge, and causality.'
  );

  sections.push(
    policy.authorship.userCharacter === 'shared'
      ? '**Authorship Scope — Shared.** Co-author the User Character consistently with Current Input, established characterization, knowledge, and the effective POV.'
      : "**Authorship Scope — Reserved.** Leave the User Character's new thoughts, feelings, decisions, dialogue, and voluntary actions to the user. Close narration may draw on their sensory vantage, immediate involuntary sensations, and inner life already supplied by the user, while leaving private meaning and chosen response to them; other characters may read visible signs from their own perspective."
  );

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

  for (const block of options.suffixBlocks ?? []) {
    const trimmed = block.trim();
    if (trimmed) sections.push(trimmed);
  }

  const body = sections.join('\n\n');
  if (options.wrapTag === false) return body;
  return `<active_response_controls scope="current_response">\n${body}\n</active_response_controls>`;
}
