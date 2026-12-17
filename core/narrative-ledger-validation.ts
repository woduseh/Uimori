import {
  ACTION_OUTCOME_POLICIES,
  CREATIVE_FRAMES,
  CREATIVE_MODES,
  EPISTEMIC_MODES,
  LITERARY_FORMS,
  PERSPECTIVE_DISTANCES,
  PERSPECTIVE_PERSONS,
  RESPONSE_UNIT_POLICIES,
  USER_CHARACTER_AUTHORSHIPS,
  VOICE_CONTEXT_MODES,
  type ActionOutcomePolicy,
  type CreativeFrame,
  type CreativeMode,
  type CreativePolicy,
  type EpistemicMode,
  type LiteraryForm,
  type PerspectiveDistance,
  type PerspectivePerson,
  type ResponseUnitPolicy,
  type UserCharacterAuthorship,
  type VoiceContextMode,
} from './creative-policy.js';
import {
  EPISTEMIC_HOLDER_STATES,
  NARRATIVE_ID_PATTERN,
  validateVisibilityRule,
  type EpistemicHolderState,
  type VisibilityRule,
} from './narrative-entities.js';
import type {
  ChatNarrativeDefaults,
  EpistemicLedgerPayload,
  FactLedgerPayload,
  NarrativeLedgerPayload,
  NarrativeReadScope,
  NarrativeTimeAnchor,
  PartialCreativePolicyOverrides,
  PerspectiveOverride,
  RelationshipFactDetails,
  RevealAuthorization,
  ThreadLedgerPayload,
  TurnDirection,
} from './narrative-ledger.js';
import { ValidationError } from './validation-error.js';

export const NARRATIVE_LEDGER_KINDS = ['fact', 'epistemic', 'thread'] as const;
export type NarrativeLedgerKind = (typeof NARRATIVE_LEDGER_KINDS)[number];

export const NARRATIVE_LEDGER_OPS = ['assert', 'supersede', 'resolve', 'retract'] as const;
export type NarrativeLedgerOp = (typeof NARRATIVE_LEDGER_OPS)[number];

export const NARRATIVE_LEDGER_STATUSES = ['confirmed', 'proposed'] as const;
export type NarrativeLedgerStatus = (typeof NARRATIVE_LEDGER_STATUSES)[number];

export const NARRATIVE_LEDGER_ORIGINS = [
  'author',
  'mcp',
  'handover',
  'reanchored',
  'extracted',
  'writer',
] as const;
export type NarrativeLedgerOrigin = (typeof NARRATIVE_LEDGER_ORIGINS)[number];

export const FACT_TYPES = [
  'possession',
  'location',
  'injury',
  'status',
  'relationship',
  'event',
  'world',
] as const;
export type FactType = (typeof FACT_TYPES)[number];

export const NARRATIVE_LEDGER_MAX_EVENTS_PER_BACKUP = 10_000;
export const NARRATIVE_CLAIM_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,99}$/u;

const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const KIND_SET = new Set<string>(NARRATIVE_LEDGER_KINDS);
const OP_SET = new Set<string>(NARRATIVE_LEDGER_OPS);
const STATUS_SET = new Set<string>(NARRATIVE_LEDGER_STATUSES);
const ORIGIN_SET = new Set<string>(NARRATIVE_LEDGER_ORIGINS);
const FACT_TYPE_SET = new Set<string>(FACT_TYPES);
const HOLDER_STATE_SET = new Set<string>(EPISTEMIC_HOLDER_STATES);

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

function failLedger(reason: string): never {
  throw new ValidationError(400, 'NARRATIVE_LEDGER_INVALID', reason);
}

function failFrame(reason: string): never {
  throw new ValidationError(400, 'NARRATIVE_FRAME_INVALID', reason);
}

function assertPlainObject(
  value: unknown,
  allowed: readonly string[],
  fail: (reason: string) => never,
  reason: string
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allowed.includes(key))
  ) {
    fail(reason);
  }
  return value as Record<string, unknown>;
}

function assertSafeId(value: unknown, fail: (reason: string) => never, reason: string): string {
  if (typeof value !== 'string' || !NARRATIVE_ID_PATTERN.test(value) || FORBIDDEN_IDS.has(value)) {
    fail(reason);
  }
  return value;
}

function assertText(
  value: unknown,
  max: number,
  fail: (reason: string) => never,
  reason: string,
  allowEmpty = true
): string {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim())) {
    fail(reason);
  }
  return value;
}

function assertDedupIdList(
  value: unknown,
  max: number,
  fail: (reason: string) => never,
  reason: string
): string[] {
  if (!Array.isArray(value) || value.length > max) fail(reason);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const id = assertSafeId(item, fail, reason);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function assertUniqueIdList(
  value: unknown,
  max: number,
  fail: (reason: string) => never,
  reason: string
): string[] {
  if (!Array.isArray(value) || value.length > max) fail(reason);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const id = assertSafeId(item, fail, reason);
    if (seen.has(id)) fail(`${reason}:duplicate`);
    seen.add(id);
    out.push(id);
  }
  return out;
}

function assertDedupTagList(
  value: unknown,
  max: number,
  fail: (reason: string) => never,
  reason: string
): string[] {
  if (!Array.isArray(value) || value.length > max) fail(reason);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') fail(reason);
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 80) fail(reason);
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function assertEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
  fail: (reason: string) => never,
  reason: string
): T {
  if (typeof value !== 'string' || !allowed.has(value)) fail(reason);
  return value as T;
}

function validateLedgerVisibility(value: unknown): VisibilityRule {
  try {
    return validateVisibilityRule(value);
  } catch (error) {
    if (error instanceof ValidationError) failLedger(error.message || 'LEDGER_VISIBILITY');
    throw error;
  }
}

export function validateLedgerKind(value: unknown): NarrativeLedgerKind {
  return assertEnum<NarrativeLedgerKind>(value, KIND_SET, failLedger, 'LEDGER_KIND');
}

export function validateLedgerOp(value: unknown): NarrativeLedgerOp {
  return assertEnum<NarrativeLedgerOp>(value, OP_SET, failLedger, 'LEDGER_OP');
}

export function validateLedgerStatus(value: unknown): NarrativeLedgerStatus {
  return assertEnum<NarrativeLedgerStatus>(value, STATUS_SET, failLedger, 'LEDGER_STATUS');
}

export function validateLedgerOrigin(value: unknown): NarrativeLedgerOrigin {
  return assertEnum<NarrativeLedgerOrigin>(value, ORIGIN_SET, failLedger, 'LEDGER_ORIGIN');
}

export function validateClaimId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !NARRATIVE_CLAIM_ID_PATTERN.test(value) ||
    FORBIDDEN_IDS.has(value)
  ) {
    failLedger('LEDGER_CLAIM_ID');
  }
  return value;
}

export function validateLedgerPayload(
  kind: NarrativeLedgerKind,
  op: NarrativeLedgerOp,
  value: unknown
): NarrativeLedgerPayload {
  const requireBody = op === 'assert' || op === 'supersede';
  if (kind === 'fact') {
    const raw = assertPlainObject(
      value,
      [
        'kind',
        'factType',
        'subjectEntityId',
        'entityIds',
        'locationId',
        'textMd',
        'relationship',
        'visibility',
        'evidenceQuote',
      ],
      failLedger,
      'LEDGER_FACT_FIELDS'
    );
    if (raw.kind !== 'fact') failLedger('LEDGER_PAYLOAD_KIND_MISMATCH');
    const factType = assertEnum<FactType>(
      raw.factType,
      FACT_TYPE_SET,
      failLedger,
      'LEDGER_FACT_TYPE'
    );
    const textMd = assertText(raw.textMd, 8_000, failLedger, 'LEDGER_FACT_TEXT', !requireBody);
    const out: FactLedgerPayload = { kind: 'fact', factType, textMd };
    if (raw.subjectEntityId !== undefined) {
      out.subjectEntityId = assertSafeId(raw.subjectEntityId, failLedger, 'LEDGER_FACT_SUBJECT_ID');
    }
    if (raw.entityIds !== undefined) {
      out.entityIds = assertUniqueIdList(raw.entityIds, 100, failLedger, 'LEDGER_FACT_ENTITY_IDS');
    }
    if (raw.locationId !== undefined) {
      out.locationId = assertSafeId(raw.locationId, failLedger, 'LEDGER_FACT_LOCATION_ID');
    }
    if (raw.relationship !== undefined) {
      if (factType !== 'relationship') failLedger('LEDGER_FACT_RELATIONSHIP_TYPE');
      const rel = assertPlainObject(
        raw.relationship,
        ['relationId', 'state', 'summaryMd', 'voiceHintMd'],
        failLedger,
        'LEDGER_FACT_RELATIONSHIP_FIELDS'
      );
      const relationId = assertSafeId(rel.relationId, failLedger, 'LEDGER_FACT_RELATION_ID');
      if (rel.state !== 'active' && rel.state !== 'inactive') {
        failLedger('LEDGER_FACT_RELATIONSHIP_STATE');
      }
      const details: RelationshipFactDetails = { relationId, state: rel.state };
      if (rel.summaryMd !== undefined) {
        details.summaryMd = assertText(
          rel.summaryMd,
          4_000,
          failLedger,
          'LEDGER_FACT_RELATIONSHIP_SUMMARY'
        );
      }
      if (rel.voiceHintMd !== undefined) {
        details.voiceHintMd = assertText(
          rel.voiceHintMd,
          4_000,
          failLedger,
          'LEDGER_FACT_RELATIONSHIP_VOICE_HINT'
        );
      }
      out.relationship = details;
    }
    if (raw.visibility !== undefined) {
      out.visibility = validateLedgerVisibility(raw.visibility);
    }
    if (raw.evidenceQuote !== undefined) {
      out.evidenceQuote = assertText(raw.evidenceQuote, 1_000, failLedger, 'LEDGER_EVIDENCE_QUOTE');
    }
    return out;
  }

  if (kind === 'epistemic') {
    const raw = assertPlainObject(
      value,
      ['kind', 'epistemicId', 'holderEntityId', 'state', 'perceivedMd', 'evidenceQuote'],
      failLedger,
      'LEDGER_EPISTEMIC_FIELDS'
    );
    if (raw.kind !== 'epistemic') failLedger('LEDGER_PAYLOAD_KIND_MISMATCH');
    const epistemicId = assertSafeId(raw.epistemicId, failLedger, 'LEDGER_EPISTEMIC_ID');
    const holderEntityId = assertSafeId(raw.holderEntityId, failLedger, 'LEDGER_HOLDER_ENTITY_ID');
    const state = assertEnum<EpistemicHolderState>(
      raw.state,
      HOLDER_STATE_SET,
      failLedger,
      'LEDGER_EPISTEMIC_STATE'
    );
    const out: EpistemicLedgerPayload = { kind: 'epistemic', epistemicId, holderEntityId, state };
    if (raw.perceivedMd !== undefined) {
      out.perceivedMd = assertText(raw.perceivedMd, 8_000, failLedger, 'LEDGER_PERCEIVED_MD');
    }
    if (raw.evidenceQuote !== undefined) {
      out.evidenceQuote = assertText(raw.evidenceQuote, 1_000, failLedger, 'LEDGER_EVIDENCE_QUOTE');
    }
    return out;
  }

  const raw = assertPlainObject(
    value,
    ['kind', 'title', 'summaryMd', 'entityIds', 'resolutionMd', 'visibility', 'evidenceQuote'],
    failLedger,
    'LEDGER_THREAD_FIELDS'
  );
  if (raw.kind !== 'thread') failLedger('LEDGER_PAYLOAD_KIND_MISMATCH');
  const title = assertText(raw.title, 200, failLedger, 'LEDGER_THREAD_TITLE', !requireBody);
  const summaryMd = assertText(
    raw.summaryMd,
    8_000,
    failLedger,
    'LEDGER_THREAD_SUMMARY',
    !requireBody
  );
  const out: ThreadLedgerPayload = { kind: 'thread', title, summaryMd };
  if (raw.entityIds !== undefined) {
    out.entityIds = assertUniqueIdList(raw.entityIds, 100, failLedger, 'LEDGER_THREAD_ENTITY_IDS');
  }
  if (raw.resolutionMd !== undefined) {
    out.resolutionMd = assertText(raw.resolutionMd, 8_000, failLedger, 'LEDGER_THREAD_RESOLUTION');
  }
  if (raw.visibility !== undefined) {
    out.visibility = validateLedgerVisibility(raw.visibility);
  }
  if (raw.evidenceQuote !== undefined) {
    out.evidenceQuote = assertText(raw.evidenceQuote, 1_000, failLedger, 'LEDGER_EVIDENCE_QUOTE');
  }
  return out;
}

export function validatePerspectiveOverride(value: unknown): PerspectiveOverride {
  const raw = assertPlainObject(
    value,
    ['person', 'distance', 'focalEntityId', 'unreliableNarrator'],
    failFrame,
    'PERSPECTIVE_OVERRIDE_FIELDS'
  );
  const out: PerspectiveOverride = {};
  if (raw.person !== undefined) {
    out.person = assertEnum<PerspectivePerson>(
      raw.person,
      PERSON_SET,
      failFrame,
      'PERSPECTIVE_PERSON'
    );
  }
  if (raw.distance !== undefined) {
    out.distance = assertEnum<PerspectiveDistance>(
      raw.distance,
      DISTANCE_SET,
      failFrame,
      'PERSPECTIVE_DISTANCE'
    );
  }
  if (raw.focalEntityId !== undefined) {
    out.focalEntityId =
      raw.focalEntityId === null
        ? null
        : assertSafeId(raw.focalEntityId, failFrame, 'PERSPECTIVE_FOCAL_ENTITY_ID');
  }
  if (raw.unreliableNarrator !== undefined) {
    if (typeof raw.unreliableNarrator !== 'boolean') {
      failFrame('PERSPECTIVE_UNRELIABLE_NARRATOR');
    }
    out.unreliableNarrator = raw.unreliableNarrator;
  }
  return out;
}

function validatePartialCreativeOverrides(value: unknown): PartialCreativePolicyOverrides {
  const raw = assertPlainObject(
    value,
    ['mode', 'frame', 'authorship', 'form', 'context'],
    failFrame,
    'CREATIVE_OVERRIDES_FIELDS'
  );
  const out: PartialCreativePolicyOverrides = {};
  if (raw.mode !== undefined) {
    out.mode = assertEnum<CreativeMode>(raw.mode, MODE_SET, failFrame, 'CREATIVE_OVERRIDES_MODE');
  }
  if (raw.frame !== undefined) {
    out.frame = assertEnum<CreativeFrame>(
      raw.frame,
      FRAME_SET,
      failFrame,
      'CREATIVE_OVERRIDES_FRAME'
    );
  }
  if (raw.form !== undefined) {
    out.form = assertEnum<LiteraryForm>(raw.form, FORM_SET, failFrame, 'CREATIVE_OVERRIDES_FORM');
  }
  if (raw.authorship !== undefined) {
    const rawAuth = assertPlainObject(
      raw.authorship,
      ['userCharacter', 'actionOutcome', 'responseUnit'],
      failFrame,
      'CREATIVE_OVERRIDES_AUTHORSHIP'
    );
    const authorship: Partial<CreativePolicy['authorship']> = {};
    if (rawAuth.userCharacter !== undefined) {
      authorship.userCharacter = assertEnum<UserCharacterAuthorship>(
        rawAuth.userCharacter,
        USER_CHARACTER_SET,
        failFrame,
        'CREATIVE_OVERRIDES_USER_CHARACTER'
      );
    }
    if (rawAuth.actionOutcome !== undefined) {
      authorship.actionOutcome = assertEnum<ActionOutcomePolicy>(
        rawAuth.actionOutcome,
        ACTION_OUTCOME_SET,
        failFrame,
        'CREATIVE_OVERRIDES_ACTION_OUTCOME'
      );
    }
    if (rawAuth.responseUnit !== undefined) {
      authorship.responseUnit = assertEnum<ResponseUnitPolicy>(
        rawAuth.responseUnit,
        RESPONSE_UNIT_SET,
        failFrame,
        'CREATIVE_OVERRIDES_RESPONSE_UNIT'
      );
    }
    if (Object.keys(authorship).length) out.authorship = authorship;
  }
  if (raw.context !== undefined) {
    const rawCtx = assertPlainObject(
      raw.context,
      ['voice', 'epistemicMode', 'preloadActiveCast'],
      failFrame,
      'CREATIVE_OVERRIDES_CONTEXT'
    );
    const context: Partial<CreativePolicy['context']> = {};
    if (rawCtx.voice !== undefined) {
      context.voice = assertEnum<VoiceContextMode>(
        rawCtx.voice,
        VOICE_MODE_SET,
        failFrame,
        'CREATIVE_OVERRIDES_VOICE'
      );
    }
    if (rawCtx.epistemicMode !== undefined) {
      context.epistemicMode = assertEnum<EpistemicMode>(
        rawCtx.epistemicMode,
        EPISTEMIC_MODE_SET,
        failFrame,
        'CREATIVE_OVERRIDES_EPISTEMIC_MODE'
      );
    }
    if (rawCtx.preloadActiveCast !== undefined) {
      if (typeof rawCtx.preloadActiveCast !== 'boolean') {
        failFrame('CREATIVE_OVERRIDES_PRELOAD_ACTIVE_CAST');
      }
      context.preloadActiveCast = rawCtx.preloadActiveCast;
    }
    if (Object.keys(context).length) out.context = context;
  }
  return out;
}

export function validateChatNarrativeDefaults(value: unknown): ChatNarrativeDefaults {
  const raw = assertPlainObject(
    value,
    ['defaultPerspective', 'creativeOverrides', 'autoExtract', 'sceneOverrides'],
    failFrame,
    'NARRATIVE_DEFAULTS_FIELDS'
  );
  const out: ChatNarrativeDefaults = {};
  if (raw.defaultPerspective !== undefined) {
    const perspective = validatePerspectiveOverride(raw.defaultPerspective);
    if (Object.keys(perspective).length) out.defaultPerspective = perspective;
  }
  if (raw.creativeOverrides !== undefined) {
    const overrides = validatePartialCreativeOverrides(raw.creativeOverrides);
    if (Object.keys(overrides).length) out.creativeOverrides = overrides;
  }
  if (raw.autoExtract !== undefined) {
    if (typeof raw.autoExtract !== 'boolean') failFrame('NARRATIVE_DEFAULTS_AUTO_EXTRACT');
    out.autoExtract = raw.autoExtract;
  }
  if (raw.sceneOverrides !== undefined) {
    if (
      !raw.sceneOverrides ||
      typeof raw.sceneOverrides !== 'object' ||
      Array.isArray(raw.sceneOverrides)
    ) {
      failFrame('NARRATIVE_DEFAULTS_SCENE_OVERRIDES');
    }
    const entries = Object.entries(raw.sceneOverrides as Record<string, unknown>);
    if (entries.length > 500) failFrame('NARRATIVE_DEFAULTS_SCENE_OVERRIDES_LIMIT');
    const validated: NonNullable<ChatNarrativeDefaults['sceneOverrides']> = {};
    for (const [sourceId, rawRule] of entries) {
      const safeSourceId = assertSafeId(
        sourceId,
        failFrame,
        'NARRATIVE_DEFAULTS_SCENE_OVERRIDE_ID'
      );
      if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
        failFrame('NARRATIVE_DEFAULTS_SCENE_OVERRIDE');
      }
      const ruleObj = rawRule as Record<string, unknown>;
      if (ruleObj.kind === 'omitted') {
        assertPlainObject(ruleObj, ['kind'], failFrame, 'NARRATIVE_DEFAULTS_SCENE_OVERRIDE_FIELDS');
        validated[safeSourceId] = { kind: 'omitted' };
      } else if (ruleObj.kind === 'restricted') {
        assertPlainObject(
          ruleObj,
          ['kind', 'visibleText', 'sourceHash'],
          failFrame,
          'NARRATIVE_DEFAULTS_SCENE_OVERRIDE_FIELDS'
        );
        if (typeof ruleObj.visibleText !== 'string' || ruleObj.visibleText.length > 64_000) {
          failFrame('NARRATIVE_DEFAULTS_SCENE_OVERRIDE_TEXT');
        }
        if (
          ruleObj.sourceHash !== undefined &&
          (typeof ruleObj.sourceHash !== 'string' || !/^[a-f0-9]{64}$/iu.test(ruleObj.sourceHash))
        ) {
          failFrame('NARRATIVE_DEFAULTS_SCENE_OVERRIDE_HASH');
        }
        validated[safeSourceId] = {
          kind: 'restricted',
          visibleText: ruleObj.visibleText,
          ...(ruleObj.sourceHash !== undefined ? { sourceHash: ruleObj.sourceHash } : {}),
        };
      } else {
        failFrame('NARRATIVE_DEFAULTS_SCENE_OVERRIDE_KIND');
      }
    }
    if (Object.keys(validated).length) out.sceneOverrides = validated;
  }
  return out;
}

export function validateTurnDirection(value: unknown): TurnDirection {
  const raw = assertPlainObject(
    value,
    [
      'includeIds',
      'excludeIds',
      'locationId',
      'perspective',
      'revealAuthorizations',
      'situationTags',
      'timeAnchor',
    ],
    failFrame,
    'TURN_DIRECTION_FIELDS'
  );
  const out: TurnDirection = {};
  if (raw.includeIds !== undefined) {
    const ids = assertDedupIdList(raw.includeIds, 100, failFrame, 'TURN_DIRECTION_INCLUDE_IDS');
    if (ids.length) out.includeIds = ids;
  }
  if (raw.excludeIds !== undefined) {
    const ids = assertDedupIdList(raw.excludeIds, 100, failFrame, 'TURN_DIRECTION_EXCLUDE_IDS');
    if (ids.length) out.excludeIds = ids;
  }
  if (out.includeIds && out.excludeIds) {
    const excluded = new Set(out.excludeIds);
    for (const id of out.includeIds) {
      if (excluded.has(id)) failFrame('TURN_DIRECTION_INCLUDE_EXCLUDE_OVERLAP');
    }
  }
  if (raw.locationId !== undefined) {
    out.locationId =
      raw.locationId === null
        ? null
        : assertSafeId(raw.locationId, failFrame, 'TURN_DIRECTION_LOCATION_ID');
  }
  if (raw.perspective !== undefined) {
    const perspective = validatePerspectiveOverride(raw.perspective);
    if (Object.keys(perspective).length) out.perspective = perspective;
  }
  if (raw.revealAuthorizations !== undefined) {
    if (!Array.isArray(raw.revealAuthorizations) || raw.revealAuthorizations.length > 50) {
      failFrame('TURN_DIRECTION_REVEAL_AUTHORIZATIONS');
    }
    const bySecret = new Map<string, RevealAuthorization>();
    for (const item of raw.revealAuthorizations) {
      const r = assertPlainObject(
        item,
        ['secretId', 'intendedRecipients', 'scope'],
        failFrame,
        'TURN_DIRECTION_REVEAL_ITEM'
      );
      if (r.scope !== 'next-generation') failFrame('TURN_DIRECTION_REVEAL_SCOPE');
      const secretId = assertSafeId(r.secretId, failFrame, 'TURN_DIRECTION_REVEAL_SECRET_ID');
      let intendedRecipients: string[] | undefined;
      if (r.intendedRecipients !== undefined) {
        intendedRecipients = assertDedupIdList(
          r.intendedRecipients,
          50,
          failFrame,
          'TURN_DIRECTION_REVEAL_RECIPIENTS'
        );
        if (intendedRecipients.length === 0) {
          failFrame('TURN_DIRECTION_REVEAL_RECIPIENTS_EMPTY');
        }
      }
      const prev = bySecret.get(secretId);
      if (!prev) {
        bySecret.set(secretId, {
          secretId,
          ...(intendedRecipients ? { intendedRecipients } : {}),
          scope: 'next-generation',
        });
      } else if (!prev.intendedRecipients || !intendedRecipients) {
        bySecret.set(secretId, { secretId, scope: 'next-generation' });
      } else {
        bySecret.set(secretId, {
          secretId,
          intendedRecipients: [...new Set([...prev.intendedRecipients, ...intendedRecipients])],
          scope: 'next-generation',
        });
      }
    }
    out.revealAuthorizations = [...bySecret.values()];
  }
  if (raw.situationTags !== undefined) {
    const tags = assertDedupTagList(
      raw.situationTags,
      30,
      failFrame,
      'TURN_DIRECTION_SITUATION_TAGS'
    );
    if (tags.length) out.situationTags = tags;
  }
  if (raw.timeAnchor !== undefined) {
    if (raw.timeAnchor === null) {
      out.timeAnchor = null;
    } else {
      const anchor = assertPlainObject(
        raw.timeAnchor,
        ['sourceId', 'sourceHash'],
        failFrame,
        'TURN_DIRECTION_TIME_ANCHOR_FIELDS'
      );
      const sourceId = assertSafeId(anchor.sourceId, failFrame, 'TURN_DIRECTION_TIME_ANCHOR_ID');
      if (typeof anchor.sourceHash !== 'string' || !/^[a-f0-9]{64}$/iu.test(anchor.sourceHash)) {
        failFrame('TURN_DIRECTION_TIME_ANCHOR_HASH');
      }
      out.timeAnchor = { sourceId, sourceHash: anchor.sourceHash.toLowerCase() };
    }
  }
  return out;
}

export function validateNarrativeReadScope(value: unknown): NarrativeReadScope {
  const raw = assertPlainObject(
    value,
    ['writeParentRevision', 'readThroughRevision', 'mode'],
    failFrame,
    'NARRATIVE_READ_SCOPE_FIELDS'
  );
  if (raw.mode !== 'present' && raw.mode !== 'flashback') {
    failFrame('NARRATIVE_READ_SCOPE_MODE');
  }
  const writeParentRevision =
    raw.writeParentRevision === null
      ? null
      : assertSafeId(raw.writeParentRevision, failFrame, 'NARRATIVE_READ_SCOPE_WRITE_PARENT');
  const readThroughRevision =
    raw.readThroughRevision === null
      ? null
      : assertSafeId(raw.readThroughRevision, failFrame, 'NARRATIVE_READ_SCOPE_READ_THROUGH');
  return {
    writeParentRevision,
    readThroughRevision,
    mode: raw.mode,
  };
}

export function canonicalTurnDirection(direction: TurnDirection): TurnDirection {
  const out: TurnDirection = {};
  if (direction.includeIds?.length) {
    out.includeIds = [...new Set(direction.includeIds)].sort();
  }
  if (direction.excludeIds?.length) {
    out.excludeIds = [...new Set(direction.excludeIds)].sort();
  }
  if (direction.locationId !== undefined) {
    out.locationId = direction.locationId;
  }
  if (direction.perspective && Object.keys(direction.perspective).length) {
    const p: PerspectiveOverride = {};
    if (direction.perspective.person !== undefined) p.person = direction.perspective.person;
    if (direction.perspective.distance !== undefined) p.distance = direction.perspective.distance;
    if (direction.perspective.focalEntityId !== undefined) {
      p.focalEntityId = direction.perspective.focalEntityId;
    }
    if (direction.perspective.unreliableNarrator !== undefined) {
      p.unreliableNarrator = direction.perspective.unreliableNarrator;
    }
    if (Object.keys(p).length) out.perspective = p;
  }
  if (direction.revealAuthorizations !== undefined) {
    if (direction.revealAuthorizations.length === 0) {
      out.revealAuthorizations = [];
    } else {
      const bySecret = new Map<string, RevealAuthorization>();
      for (const auth of direction.revealAuthorizations) {
        const recipients = auth.intendedRecipients?.length
          ? [...new Set(auth.intendedRecipients)].sort()
          : undefined;
        const prev = bySecret.get(auth.secretId);
        if (!prev) {
          bySecret.set(auth.secretId, {
            secretId: auth.secretId,
            ...(recipients ? { intendedRecipients: recipients } : {}),
            scope: 'next-generation',
          });
        } else if (!prev.intendedRecipients || !recipients) {
          bySecret.set(auth.secretId, { secretId: auth.secretId, scope: 'next-generation' });
        } else {
          bySecret.set(auth.secretId, {
            secretId: auth.secretId,
            intendedRecipients: [...new Set([...prev.intendedRecipients, ...recipients])].sort(),
            scope: 'next-generation',
          });
        }
      }
      out.revealAuthorizations = [...bySecret.values()].sort((a, b) =>
        a.secretId < b.secretId ? -1 : a.secretId > b.secretId ? 1 : 0
      );
    }
  }
  if (direction.situationTags?.length) {
    out.situationTags = [...new Set(direction.situationTags)].sort();
  }
  if (direction.timeAnchor !== undefined) {
    out.timeAnchor =
      direction.timeAnchor === null
        ? null
        : {
            sourceId: direction.timeAnchor.sourceId,
            sourceHash: direction.timeAnchor.sourceHash.toLowerCase(),
          };
  }
  return out;
}

export function hasNonEmptyTurnDirection(direction: TurnDirection | null | undefined): boolean {
  if (!direction) return false;
  return Boolean(
    direction.includeIds?.length ||
      direction.excludeIds?.length ||
      direction.locationId !== undefined ||
      (direction.perspective && Object.keys(direction.perspective).length > 0) ||
      direction.revealAuthorizations?.length ||
      direction.situationTags?.length ||
      (direction.timeAnchor !== undefined && direction.timeAnchor !== null)
  );
}

export function hasNonEmptyNarrativeDefaults(
  defaults: ChatNarrativeDefaults | null | undefined
): boolean {
  if (!defaults) return false;
  return Boolean(
    (defaults.defaultPerspective && Object.keys(defaults.defaultPerspective).length > 0) ||
      (defaults.creativeOverrides && Object.keys(defaults.creativeOverrides).length > 0) ||
      defaults.autoExtract !== undefined ||
      (defaults.sceneOverrides && Object.keys(defaults.sceneOverrides).length > 0)
  );
}

function withoutEmptyTurnDirectionSentinels(direction: TurnDirection): TurnDirection {
  let next = direction;
  if (next.revealAuthorizations && next.revealAuthorizations.length === 0) {
    const { revealAuthorizations: _empty, ...rest } = next;
    next = rest;
  }
  if (next.timeAnchor === null) {
    const { timeAnchor: _cleared, ...rest } = next;
    next = rest;
  }
  return next;
}

export function mergeTurnDirections(
  saved: TurnDirection | null | undefined,
  inline: TurnDirection | null | undefined
): TurnDirection | null {
  const hasSaved = hasNonEmptyTurnDirection(saved);
  const hasInline =
    hasNonEmptyTurnDirection(inline) ||
    inline?.revealAuthorizations !== undefined ||
    inline?.timeAnchor === null;
  if (!hasSaved && !hasInline) return null;
  if (!hasSaved) {
    const cleaned = withoutEmptyTurnDirectionSentinels(canonicalTurnDirection(inline!));
    return hasNonEmptyTurnDirection(cleaned) ? cleaned : null;
  }
  if (!hasInline) {
    const cleaned = withoutEmptyTurnDirectionSentinels(canonicalTurnDirection(saved!));
    return hasNonEmptyTurnDirection(cleaned) ? cleaned : null;
  }

  const s = saved!;
  const i = inline!;
  let includeIds = i.includeIds !== undefined ? i.includeIds : s.includeIds;
  let excludeIds = i.excludeIds !== undefined ? i.excludeIds : s.excludeIds;
  if (i.includeIds !== undefined && i.excludeIds === undefined && excludeIds?.length) {
    const inc = new Set(i.includeIds);
    excludeIds = excludeIds.filter((id) => !inc.has(id));
  } else if (i.excludeIds !== undefined && i.includeIds === undefined && includeIds?.length) {
    const exc = new Set(i.excludeIds);
    includeIds = includeIds.filter((id) => !exc.has(id));
  }
  const revealAuthorizations =
    i.revealAuthorizations !== undefined ? i.revealAuthorizations : s.revealAuthorizations;
  const timeAnchor: NarrativeTimeAnchor | null | undefined =
    i.timeAnchor !== undefined ? i.timeAnchor : s.timeAnchor;
  const merged: TurnDirection = {
    ...(includeIds?.length ? { includeIds } : {}),
    ...(excludeIds?.length ? { excludeIds } : {}),
    ...(i.locationId !== undefined
      ? { locationId: i.locationId }
      : s.locationId !== undefined
        ? { locationId: s.locationId }
        : {}),
    ...(s.perspective || i.perspective
      ? { perspective: { ...s.perspective, ...i.perspective } }
      : {}),
    ...(revealAuthorizations?.length ? { revealAuthorizations } : {}),
    ...(i.situationTags !== undefined
      ? { situationTags: i.situationTags }
      : s.situationTags !== undefined
        ? { situationTags: s.situationTags }
        : {}),
    ...(timeAnchor !== undefined && timeAnchor !== null ? { timeAnchor } : {}),
  };
  const canonical = withoutEmptyTurnDirectionSentinels(canonicalTurnDirection(merged));
  return hasNonEmptyTurnDirection(canonical) ? canonical : null;
}

export function stripRevealAuthorizations(
  direction: TurnDirection | null | undefined
): TurnDirection | undefined {
  if (!direction) return undefined;
  const { revealAuthorizations: _stripped, ...rest } = direction;
  const canonical = canonicalTurnDirection(rest);
  return hasNonEmptyTurnDirection(canonical) ? canonical : undefined;
}

export function resolveEffectivePerspective(
  defaults: ChatNarrativeDefaults | null | undefined,
  direction: TurnDirection | null | undefined
): PerspectiveOverride | undefined {
  const base = defaults?.defaultPerspective;
  const override = direction?.perspective;
  if (!base && !override) return undefined;
  const merged: PerspectiveOverride = { ...base, ...override };
  return Object.keys(merged).length ? merged : undefined;
}

function remapVisibilityRule(
  visibility: VisibilityRule,
  entityIdMap: ReadonlyMap<string, string>,
  epistemicIdMap: ReadonlyMap<string, string>
): VisibilityRule {
  if (visibility.kind === 'known-by') {
    return {
      kind: 'known-by',
      entityIds: visibility.entityIds.map((id) => entityIdMap.get(id) ?? id),
    };
  }
  if (visibility.kind === 'requires-secret') {
    return {
      kind: 'requires-secret',
      secretId: epistemicIdMap.get(visibility.secretId) ?? visibility.secretId,
    };
  }
  return visibility;
}

export function mapLedgerPayloadTexts(
  payload: NarrativeLedgerPayload,
  transform: (value: string) => string
): NarrativeLedgerPayload {
  if (payload.kind === 'fact') {
    return {
      ...payload,
      textMd: transform(payload.textMd),
      ...(payload.relationship !== undefined
        ? {
            relationship: {
              ...payload.relationship,
              ...(payload.relationship.summaryMd !== undefined
                ? { summaryMd: transform(payload.relationship.summaryMd) }
                : {}),
              ...(payload.relationship.voiceHintMd !== undefined
                ? { voiceHintMd: transform(payload.relationship.voiceHintMd) }
                : {}),
            },
          }
        : {}),
      ...(payload.evidenceQuote !== undefined
        ? { evidenceQuote: transform(payload.evidenceQuote) }
        : {}),
    };
  }
  if (payload.kind === 'epistemic') {
    return {
      ...payload,
      ...(payload.perceivedMd !== undefined ? { perceivedMd: transform(payload.perceivedMd) } : {}),
      ...(payload.evidenceQuote !== undefined
        ? { evidenceQuote: transform(payload.evidenceQuote) }
        : {}),
    };
  }
  return {
    ...payload,
    summaryMd: transform(payload.summaryMd),
    ...(payload.resolutionMd !== undefined
      ? { resolutionMd: transform(payload.resolutionMd) }
      : {}),
    ...(payload.evidenceQuote !== undefined
      ? { evidenceQuote: transform(payload.evidenceQuote) }
      : {}),
  };
}

export function remapLedgerPayloadIds(
  payload: NarrativeLedgerPayload,
  entityIdMap: ReadonlyMap<string, string>,
  epistemicIdMap: ReadonlyMap<string, string>,
  relationIdMap?: ReadonlyMap<string, string>
): NarrativeLedgerPayload {
  if (payload.kind === 'fact') {
    return {
      ...payload,
      ...(payload.subjectEntityId !== undefined
        ? { subjectEntityId: entityIdMap.get(payload.subjectEntityId) ?? payload.subjectEntityId }
        : {}),
      ...(payload.entityIds !== undefined
        ? { entityIds: payload.entityIds.map((id) => entityIdMap.get(id) ?? id) }
        : {}),
      ...(payload.locationId !== undefined
        ? { locationId: entityIdMap.get(payload.locationId) ?? payload.locationId }
        : {}),
      ...(payload.relationship !== undefined
        ? {
            relationship: {
              ...payload.relationship,
              relationId:
                relationIdMap?.get(payload.relationship.relationId) ??
                payload.relationship.relationId,
            },
          }
        : {}),
      ...(payload.visibility !== undefined
        ? { visibility: remapVisibilityRule(payload.visibility, entityIdMap, epistemicIdMap) }
        : {}),
    };
  }
  if (payload.kind === 'epistemic') {
    return {
      ...payload,
      epistemicId: epistemicIdMap.get(payload.epistemicId) ?? payload.epistemicId,
      holderEntityId: entityIdMap.get(payload.holderEntityId) ?? payload.holderEntityId,
    };
  }
  return {
    ...payload,
    ...(payload.entityIds !== undefined
      ? { entityIds: payload.entityIds.map((id) => entityIdMap.get(id) ?? id) }
      : {}),
    ...(payload.visibility !== undefined
      ? { visibility: remapVisibilityRule(payload.visibility, entityIdMap, epistemicIdMap) }
      : {}),
  };
}

export function remapNarrativeDefaultsIds(
  defaults: ChatNarrativeDefaults,
  entityIdMap: ReadonlyMap<string, string>
): ChatNarrativeDefaults {
  if (!defaults.defaultPerspective?.focalEntityId) return defaults;
  return {
    ...defaults,
    defaultPerspective: {
      ...defaults.defaultPerspective,
      focalEntityId:
        entityIdMap.get(defaults.defaultPerspective.focalEntityId) ??
        defaults.defaultPerspective.focalEntityId,
    },
  };
}

export function remapTurnDirectionIds(
  direction: TurnDirection,
  entityIdMap: ReadonlyMap<string, string>,
  epistemicIdMap: ReadonlyMap<string, string>
): TurnDirection {
  return {
    ...direction,
    ...(direction.includeIds !== undefined
      ? { includeIds: direction.includeIds.map((id) => entityIdMap.get(id) ?? id) }
      : {}),
    ...(direction.excludeIds !== undefined
      ? { excludeIds: direction.excludeIds.map((id) => entityIdMap.get(id) ?? id) }
      : {}),
    ...(direction.locationId !== undefined
      ? {
          locationId:
            direction.locationId === null
              ? null
              : (entityIdMap.get(direction.locationId) ?? direction.locationId),
        }
      : {}),
    ...(direction.perspective
      ? {
          perspective: {
            ...direction.perspective,
            ...(direction.perspective.focalEntityId !== undefined
              ? {
                  focalEntityId:
                    direction.perspective.focalEntityId === null
                      ? null
                      : (entityIdMap.get(direction.perspective.focalEntityId) ??
                        direction.perspective.focalEntityId),
                }
              : {}),
          },
        }
      : {}),
    ...(direction.revealAuthorizations !== undefined
      ? {
          revealAuthorizations: direction.revealAuthorizations.map((auth) => ({
            ...auth,
            secretId: epistemicIdMap.get(auth.secretId) ?? auth.secretId,
            ...(auth.intendedRecipients !== undefined
              ? {
                  intendedRecipients: auth.intendedRecipients.map(
                    (id) => entityIdMap.get(id) ?? id
                  ),
                }
              : {}),
          })),
        }
      : {}),
  };
}
