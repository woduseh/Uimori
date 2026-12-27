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

// Absence inherits each individual field, including booleans. A work cannot
// reserve the user's character or choose the response unit for a prompt.
export type NativeWorkPolicy = {
  frame?: CreativeFrame;
  form?: LiteraryForm;
  perspective?: Partial<CreativePolicy['perspective']>;
  context?: Partial<CreativePolicy['context']>;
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

export function resolveCreativePolicy(
  preset: CreativePolicy = defaultCreativePolicy('novel'),
  policy?: NativeWorkPolicy
): CreativePolicy {
  const pov = policy?.perspective;
  const perspective = { ...preset.perspective, ...pov };
  if (pov?.focalEntityId || pov?.focalCharacterName) {
    // An explicitly chosen focus supersedes a preset's name or non-focal distance.
    if (!pov.focalEntityId) delete perspective.focalEntityId;
    if (!pov.focalCharacterName) delete perspective.focalCharacterName;
    if (
      !pov.distance &&
      (perspective.distance === 'omniscient' || perspective.distance === 'objective')
    ) {
      perspective.distance = 'limited';
    }
  }
  return {
    mode: preset.mode,
    authorship: { ...preset.authorship },
    frame: policy?.frame ?? preset.frame,
    form: policy?.form ?? preset.form,
    perspective,
    context: { ...preset.context, ...policy?.context },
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

// Reuse the complete policy validator (including trimming and ID checks)
// without materializing defaults for fields the author didn't specify.
export function validateNativeWorkPolicy(value: unknown): NativeWorkPolicy | undefined {
  const raw = assertAllowedObject(
    value,
    ['frame', 'form', 'perspective', 'context'],
    'work.policy'
  );
  const base = defaultCreativePolicy('novel');
  const perspective =
    raw.perspective === undefined
      ? {}
      : assertAllowedObject(raw.perspective, PERSPECTIVE_KEYS, 'perspective');
  const context =
    raw.context === undefined ? {} : assertAllowedObject(raw.context, CONTEXT_KEYS, 'context');
  const checked = validateCreativePolicy({
    ...base,
    ...raw,
    perspective: { ...base.perspective, ...perspective },
    context: { ...base.context, ...context },
  });
  const policy: NativeWorkPolicy = {};
  if (raw.frame !== undefined) policy.frame = checked.frame;
  if (raw.form !== undefined) policy.form = checked.form;
  const selectedPerspective = Object.entries(checked.perspective).filter(([key]) =>
    Object.hasOwn(perspective, key)
  );
  const selectedContext = Object.entries(checked.context).filter(([key]) =>
    Object.hasOwn(context, key)
  );
  if (selectedPerspective.length) policy.perspective = Object.fromEntries(selectedPerspective);
  if (selectedContext.length) policy.context = Object.fromEntries(selectedContext);
  return Object.keys(policy).length ? policy : undefined;
}

/**
 * Single authoritative POV / narrator perspective directive renderer shared across
 * NativeWork and Native Creative Presets.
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
