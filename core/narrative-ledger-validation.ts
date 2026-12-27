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

export const NARRATIVE_LEDGER_STATUSES = ['confirmed'] as const;
export type NarrativeLedgerStatus = (typeof NARRATIVE_LEDGER_STATUSES)[number];

export const NARRATIVE_LEDGER_ORIGINS = ['author', 'mcp', 'reanchored', 'writer'] as const;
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

export function validateChatNarrativeDefaults(value: unknown): ChatNarrativeDefaults {
  const raw = assertPlainObject(value, ['sceneOverrides'], failFrame, 'NARRATIVE_DEFAULTS_FIELDS');
  if (raw.sceneOverrides === undefined) return {};
  if (
    !raw.sceneOverrides ||
    typeof raw.sceneOverrides !== 'object' ||
    Array.isArray(raw.sceneOverrides)
  ) {
    failFrame('NARRATIVE_DEFAULTS_SCENE_OVERRIDES');
  }
  const entries = Object.entries(raw.sceneOverrides);
  if (entries.length > 500) failFrame('NARRATIVE_DEFAULTS_SCENE_OVERRIDES_LIMIT');
  const sceneOverrides: NonNullable<ChatNarrativeDefaults['sceneOverrides']> = {};
  for (const [sourceId, rule] of entries) {
    const safeId = assertSafeId(sourceId, failFrame, 'NARRATIVE_DEFAULTS_SCENE_OVERRIDE_ID');
    const { kind } = assertPlainObject(
      rule,
      ['kind'],
      failFrame,
      'NARRATIVE_DEFAULTS_SCENE_OVERRIDE_FIELDS'
    );
    if (kind !== 'omitted') failFrame('NARRATIVE_DEFAULTS_SCENE_OVERRIDE_KIND');
    sceneOverrides[safeId] = { kind };
  }
  return entries.length ? { sceneOverrides } : {};
}

/** Command identity requires stable order and distinguishes explicit clears ([] / null) from omission. */
export function validateTurnDirection(value: unknown): TurnDirection {
  const raw = assertPlainObject(
    value,
    ['revealAuthorizations', 'timeAnchor'],
    failFrame,
    'TURN_DIRECTION_FIELDS'
  );
  const out: TurnDirection = {};
  if (raw.revealAuthorizations !== undefined) {
    if (!Array.isArray(raw.revealAuthorizations) || raw.revealAuthorizations.length > 50) {
      failFrame('TURN_DIRECTION_REVEAL_AUTHORIZATIONS');
    }
    const authorizations: RevealAuthorization[] = [];
    for (const item of raw.revealAuthorizations) {
      const r = assertPlainObject(
        item,
        ['secretId', 'intendedRecipients', 'scope'],
        failFrame,
        'TURN_DIRECTION_REVEAL_ITEM'
      );
      if (r.scope !== 'next-generation') failFrame('TURN_DIRECTION_REVEAL_SCOPE');
      const secretId = assertSafeId(r.secretId, failFrame, 'TURN_DIRECTION_REVEAL_SECRET_ID');
      const auth: RevealAuthorization = { secretId, scope: r.scope };
      if (r.intendedRecipients !== undefined) {
        if (!Array.isArray(r.intendedRecipients) || r.intendedRecipients.length > 50) {
          failFrame('TURN_DIRECTION_REVEAL_RECIPIENTS');
        }
        auth.intendedRecipients = r.intendedRecipients.map((id) =>
          assertSafeId(id, failFrame, 'TURN_DIRECTION_REVEAL_RECIPIENTS')
        );
      }
      authorizations.push(auth);
    }
    out.revealAuthorizations = canonicalReveals(authorizations);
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

function canonicalReveals(authorizations: readonly RevealAuthorization[]): RevealAuthorization[] {
  // An omitted recipient list authorizes everyone. An empty one must never mean that.
  const bySecret = new Map<string, Set<string> | null>();
  for (const { secretId, intendedRecipients } of authorizations) {
    if (!intendedRecipients) {
      bySecret.set(secretId, null);
      continue;
    }
    if (!intendedRecipients.length) failFrame('TURN_DIRECTION_REVEAL_RECIPIENTS_EMPTY');
    const previous = bySecret.get(secretId);
    if (previous === null) continue;
    const recipients = previous ?? new Set<string>();
    for (const id of intendedRecipients) recipients.add(id);
    bySecret.set(secretId, recipients);
  }
  return [...bySecret.keys()].sort().map((secretId) => {
    const recipients = bySecret.get(secretId);
    // A merged grant must itself pass the same validation when the frame is read back.
    if (recipients && recipients.size > 50) failFrame('TURN_DIRECTION_REVEAL_RECIPIENTS');
    return {
      secretId,
      ...(recipients ? { intendedRecipients: [...recipients].sort() } : {}),
      scope: 'next-generation',
    };
  });
}

/** Resolve clears once. Stored frames and receipts carry only active instructions. */
export function mergeTurnDirections(
  saved: TurnDirection | null | undefined,
  inline?: TurnDirection | null
): TurnDirection | null {
  const revealAuthorizations = inline?.revealAuthorizations ?? saved?.revealAuthorizations;
  const timeAnchor = inline?.timeAnchor === undefined ? saved?.timeAnchor : inline.timeAnchor;
  if (!revealAuthorizations?.length && !timeAnchor) return null;
  return {
    ...(revealAuthorizations?.length ? { revealAuthorizations } : {}),
    ...(timeAnchor ? { timeAnchor } : {}),
  };
}

export function stripRevealAuthorizations(
  direction: TurnDirection | null | undefined
): TurnDirection | undefined {
  return mergeTurnDirections(direction, { revealAuthorizations: [] }) ?? undefined;
}

export function pruneTurnDirectionRefs(
  direction: TurnDirection,
  hasEntity: (id: string) => boolean,
  hasEpistemic: (id: string) => boolean
): TurnDirection | null {
  const kept: RevealAuthorization[] = [];
  for (const auth of direction.revealAuthorizations ?? []) {
    if (!hasEpistemic(auth.secretId)) continue;
    if (!auth.intendedRecipients) {
      kept.push(auth);
      continue;
    }
    // Dropping the last recipient revokes the grant instead of broadcasting the secret.
    const intendedRecipients = auth.intendedRecipients.filter(hasEntity);
    if (intendedRecipients.length) kept.push({ ...auth, intendedRecipients });
  }
  return mergeTurnDirections({ revealAuthorizations: kept, timeAnchor: direction.timeAnchor });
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
