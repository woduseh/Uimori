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
  epistemicMode: 'strict',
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
