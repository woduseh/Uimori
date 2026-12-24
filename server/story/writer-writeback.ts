import { isDeepStrictEqual } from 'node:util';
import { isNativeWorkContent, type LibraryContent } from '../../core/content-model.js';
import { defaultCreativePolicy } from '../../core/creative-policy.js';
import type { NarrativeEntity, NarrativeEpistemic } from '../../core/narrative-entities.js';
import type {
  NarrativeLedgerPayload,
  NarrativeLedgerStatus,
  ReplayedFact,
  ReplayedThread,
} from '../../core/narrative-ledger.js';
import {
  evaluateNarrativeVisibility,
  type VisibilityNarration,
  type VisibilityScope,
} from '../../core/narrative-visibility.js';
import type { RunSnapshot } from '../../core/types.js';
import { mapJsonStrings } from '../../core/portable-media-refs.js';
import { ValidationError } from '../../core/validation-error.js';
import { assertValidWorkState } from '../../core/work-state-actions.js';
import {
  defaultWorkValues,
  normalizeWorkValues,
  type WorkField,
  type WorkValues,
} from '../../core/work-fields.js';
import type { WriterWritebackSubmission } from '../../core/writer-writeback.js';
import { AppError, validationAppError } from '../app-errors.js';
import { independentTextMedia } from '../chat/chat-media.js';
import {
  assertNoActiveRuns,
  indexSceneTree,
  readSceneCheckpoint,
  resolveEffectiveSceneCheckpoint,
  resolveWorkControlsAtRevision,
  resolveWorkStateAtRevision,
  type SceneTreeRow,
  type SceneWriterWritebackReceipt,
  writeSceneCheckpointRow,
  writeSceneCheckpointWorkControlsInTransaction,
  writeSceneCheckpointWorkStateInTransaction,
} from '../chat/scene-tree.js';
import { imageDataHashes, scheduleImageCleanup } from '../db/unused-data.js';
import { readNarrativeGraph } from '../library/narrative-graph-store.js';
import type { Store } from '../store.js';
import { collectLegacyOutfitKeysForEntity, resolveCanonicalOutfitValue } from './outfit-state.js';

export type HeadWriterWritebackSummary = {
  sourceId: string;
  eventCount: number;
  controlsUpdated: boolean;
  stateUpdated: boolean;
  appliedAt: string;
  undoneAt: string | null;
};

const normKey = (raw: string) =>
  raw
    .normalize('NFKC')
    .trim()
    .replace(/^entity:/iu, '')
    .replace(/^secret:/iu, '')
    .replace(/^epistemic:/iu, '')
    .toLowerCase();

function sanitizeClaimId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_.:-]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 96);
  return cleaned && /^[A-Za-z0-9]/u.test(cleaned) ? cleaned : undefined;
}

function createGraphResolvers(
  entities: readonly NarrativeEntity[],
  epistemics: readonly NarrativeEpistemic[]
) {
  const activeEntities = entities.filter((e) => !e.archived);
  const byEntityId = new Map(activeEntities.map((e) => [e.id, e]));
  const byEntitySlug = new Map(activeEntities.map((e) => [normKey(e.slug), e]));
  const byEntityName = new Map<string, NarrativeEntity | null>();
  for (const e of activeEntities) {
    for (const candidate of [e.name, ...e.aliases]) {
      const k = normKey(candidate);
      if (!k) continue;
      if (!byEntityName.has(k)) byEntityName.set(k, e);
      else if (byEntityName.get(k)?.id !== e.id) byEntityName.set(k, null);
    }
  }

  const resolveEntity = (ref: string | undefined, kindFilter?: NarrativeEntity['kind']) => {
    if (!ref) return undefined;
    const trimmed = ref.trim();
    const direct = byEntityId.get(trimmed);
    if (direct && (!kindFilter || direct.kind === kindFilter)) return direct;
    const k = normKey(trimmed);
    const slugMatch = byEntitySlug.get(k);
    if (slugMatch && (!kindFilter || slugMatch.kind === kindFilter)) return slugMatch;
    const nameMatch = byEntityName.get(k);
    if (nameMatch && (!kindFilter || nameMatch.kind === kindFilter)) return nameMatch;
    if (kindFilter) {
      const filtered = activeEntities.filter(
        (e) =>
          e.kind === kindFilter &&
          (normKey(e.name) === k || e.aliases.some((alias) => normKey(alias) === k))
      );
      if (filtered.length === 1) return filtered[0];
    }
    return undefined;
  };

  const byEpId = new Map(epistemics.map((ep) => [ep.id, ep]));
  const byEpSlug = new Map(epistemics.map((ep) => [normKey(ep.slug), ep]));
  const byEpTitle = new Map<string, NarrativeEpistemic | null>();
  for (const ep of epistemics) {
    const k = normKey(ep.title);
    if (!k) continue;
    if (!byEpTitle.has(k)) byEpTitle.set(k, ep);
    else if (byEpTitle.get(k)?.id !== ep.id) byEpTitle.set(k, null);
  }

  const resolveEpistemic = (ref: string | undefined) => {
    if (!ref) return undefined;
    const trimmed = ref.trim();
    const direct = byEpId.get(trimmed);
    if (direct) return direct;
    const k = normKey(trimmed);
    return byEpSlug.get(k) ?? byEpTitle.get(k) ?? undefined;
  };

  return { resolveEntity, resolveEpistemic };
}

function coerceControlPatch(
  fields: readonly WorkField[],
  base: WorkValues,
  patch: Record<string, string | number | boolean | null>
): { changed: boolean; values: WorkValues } {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const byLabel = new Map(fields.map((f) => [normKey(f.label), f]));
  const candidate: Record<string, unknown> = { ...base };
  let touched = false;

  for (const [rawKey, rawVal] of Object.entries(patch)) {
    const field = byId.get(rawKey) ?? byLabel.get(normKey(rawKey));
    if (!field || rawVal === null) continue;
    if (field.type === 'boolean') {
      if (typeof rawVal === 'boolean') {
        candidate[field.id] = rawVal;
        touched = true;
      } else if (typeof rawVal === 'string' || typeof rawVal === 'number') {
        const lower = String(rawVal).trim().toLowerCase();
        if (['true', '1', 'on', 'yes'].includes(lower)) {
          candidate[field.id] = true;
          touched = true;
        } else if (['false', '0', 'off', 'no'].includes(lower)) {
          candidate[field.id] = false;
          touched = true;
        }
      }
    } else if (field.type === 'select') {
      const str = String(rawVal).trim();
      const matchedOpt = field.options.find(
        (opt) => opt.id === str || normKey(opt.label) === normKey(str)
      );
      if (matchedOpt) {
        candidate[field.id] = matchedOpt.id;
        touched = true;
      } else if (field.allowCustomText && str.length > 0) {
        candidate[field.id] = {
          customText: field.customMaxLength ? str.slice(0, field.customMaxLength) : str,
        };
        touched = true;
      }
    } else if (field.type === 'multi') {
      const tokens = String(rawVal)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const matchedIds = tokens
        .map(
          (tok) =>
            field.options.find((opt) => opt.id === tok || normKey(opt.label) === normKey(tok))?.id
        )
        .filter((id): id is string => Boolean(id));
      if (matchedIds.length > 0 || String(rawVal).trim() === '') {
        candidate[field.id] =
          field.maxSelected !== undefined ? matchedIds.slice(0, field.maxSelected) : matchedIds;
        touched = true;
      }
    } else if (field.type === 'number') {
      const parsed =
        typeof rawVal === 'number'
          ? rawVal
          : typeof rawVal === 'string' && rawVal.trim() !== ''
            ? Number(rawVal.trim())
            : Number.NaN;
      if (Number.isFinite(parsed)) {
        let clamped = parsed;
        if (field.min !== undefined && clamped < field.min) clamped = field.min;
        if (field.max !== undefined && clamped > field.max) clamped = field.max;
        candidate[field.id] = clamped;
        touched = true;
      }
    } else if (field.type === 'text') {
      const str = String(rawVal);
      candidate[field.id] = field.maxLength ? str.slice(0, field.maxLength) : str;
      touched = true;
    }
  }

  if (!touched) return { changed: false, values: base };
  try {
    const normalized = normalizeWorkValues(fields, candidate);
    return { changed: !isDeepStrictEqual(normalized, base), values: normalized };
  } catch {
    return { changed: false, values: base };
  }
}

export function applyWriterWritebackInTransaction(
  store: Store,
  chatId: string,
  sourceId: string,
  submission: WriterWritebackSubmission,
  options: {
    parentRevision: string | null;
    isFlashback?: boolean;
    runSnapshot?: RunSnapshot;
  }
): SceneWriterWritebackReceipt | null {
  store.assertInTransaction();
  if (options.isFlashback) return null;

  const chat = store.chat(chatId);
  let bot: LibraryContent | undefined;
  if (chat.botId) {
    try {
      bot = store.product.stored('content', chat.botId);
    } catch {
      bot = undefined;
    }
  }

  const ledgerEventIds: string[] = [];
  let resolveEntityForState: (
    ref: string | undefined,
    kindFilter?: NarrativeEntity['kind']
  ) => NarrativeEntity | undefined = () => undefined;

  if (bot) {
    const graph = readNarrativeGraph(store.db, chat.botId);
    const beforeLedger = store.narrativeLedger.readReplayedState(chatId, options.parentRevision);
    const frameDefaults = store.narrativeLedger.readFrame(chatId).defaults;
    const snapPolicy = options.runSnapshot?.narrative?.effectivePolicy;
    const basePolicy =
      snapPolicy ??
      (isNativeWorkContent(bot) ? bot.work.defaultPolicy : defaultCreativePolicy('novel'));
    const rawDistance =
      snapPolicy?.perspective.distance ??
      frameDefaults.defaultPerspective?.distance ??
      basePolicy.perspective.distance;
    const narration: VisibilityNarration =
      rawDistance === 'omniscient'
        ? 'omniscient'
        : rawDistance === 'objective'
          ? 'objective'
          : 'limited';
    const rawFocalId =
      snapPolicy !== undefined
        ? snapPolicy.perspective.focalEntityId
        : frameDefaults.defaultPerspective?.focalEntityId !== undefined
          ? (frameDefaults.defaultPerspective.focalEntityId ?? undefined)
          : basePolicy.perspective.focalEntityId;
    const focalEntityId = narration === 'limited' ? rawFocalId : undefined;
    const epistemicMode =
      snapPolicy?.context.epistemicMode ??
      frameDefaults.creativeOverrides?.context?.epistemicMode ??
      basePolicy.context.epistemicMode;
    const consumedAuths =
      options.runSnapshot?.narrativeReceipt?.consumedDirection?.revealAuthorizations ??
      options.runSnapshot?.turnDirection?.revealAuthorizations ??
      [];
    const authorizedSecretIds = [...new Set(consumedAuths.map((item) => item.secretId))].sort();
    const authorizedRecipientsBySecret: Record<string, readonly string[]> = {};
    for (const auth of consumedAuths) {
      if (auth.intendedRecipients?.length) {
        authorizedRecipientsBySecret[auth.secretId] = [...auth.intendedRecipients];
      }
    }

    const scope: VisibilityScope = {
      ...(focalEntityId ? { focalEntityId } : {}),
      audience: 'writer',
      narration,
      epistemicMode,
      authorizedSecretIds,
      ...(Object.keys(authorizedRecipientsBySecret).length > 0
        ? { authorizedRecipientsBySecret }
        : {}),
      branchHead: options.parentRevision,
    };
    const history = options.runSnapshot?.history ?? store.history(options.parentRevision);
    const visible = evaluateNarrativeVisibility(
      graph,
      beforeLedger.state,
      scope,
      history,
      frameDefaults.sceneOverrides,
      isNativeWorkContent(bot) ? bot.work.defaultLocationId : undefined
    );

    // Formal Non-Interference: ONLY secrets whose truth was visible to the writer on this turn
    // can be resolved or written back. Withheld / surface-only secrets are unresolvable.
    const truthVisibleSet = new Set(visible.truthVisibleEpistemicIds);
    const { resolveEntity, resolveEpistemic } = createGraphResolvers(
      graph.entities,
      graph.epistemics.filter((ep) => truthVisibleSet.has(ep.id))
    );
    resolveEntityForState = resolveEntity;

    const visibleFactClaims = new Set(visible.facts.map((f) => f.claimId));
    const hiddenFactClaims = new Set(
      beforeLedger.state.facts
        .filter((f) => !visibleFactClaims.has(f.claimId))
        .map((f) => f.claimId)
    );
    const activeFactsByClaim = new Map(visible.facts.map((f) => [f.claimId, f]));

    const activeHoldersByPair = new Map<
      string,
      (typeof beforeLedger.state.epistemicStates)[string][string]
    >();
    for (const [epId, holdersByEntity] of Object.entries(beforeLedger.state.epistemicStates)) {
      if (!truthVisibleSet.has(epId)) continue;
      for (const holderState of Object.values(holdersByEntity)) {
        activeHoldersByPair.set(
          `${holderState.epistemicId}:${holderState.holderEntityId}`,
          holderState
        );
      }
    }

    const visibleThreadClaims = new Set(visible.openThreads.map((t) => t.claimId));
    const hiddenThreadClaims = new Set(
      beforeLedger.state.openThreads
        .filter((t) => !visibleThreadClaims.has(t.claimId))
        .map((t) => t.claimId)
    );
    const openThreadsByClaim = new Map(visible.openThreads.map((t) => [t.claimId, t]));
    const openThreadsByTitle = new Map(visible.openThreads.map((t) => [normKey(t.title), t]));

    const tryAppend = (
      input: Omit<Parameters<typeof store.narrativeLedger.appendEvent>[1], 'status'> & {
        status?: NarrativeLedgerStatus;
      }
    ) => {
      try {
        const created = store.narrativeLedger.appendEvent(chatId, {
          ...input,
          sourceId,
          status: input.status ?? 'confirmed',
          origin: 'writer',
        });
        ledgerEventIds.push(created.id);
        return created;
      } catch {
        return null;
      }
    };

    const resolveVisibility = (
      vis: 'public' | 'known-by' | undefined,
      knownByRefs: readonly string[] | undefined
    ): ReplayedFact['visibility'] | 'invalid' | undefined => {
      if (!vis) return undefined;
      if (vis === 'public') return { kind: 'public' };
      const resolvedIds = [
        ...new Set(
          (knownByRefs ?? [])
            .map((ref) => resolveEntity(ref)?.id)
            .filter((id): id is string => Boolean(id))
        ),
      ];
      if (resolvedIds.length === 0) return 'invalid';
      return { kind: 'known-by', entityIds: resolvedIds };
    };

    // 1) sceneState.location -> location fact transition (strictly matching visible global location fact)
    if (submission.sceneState?.location) {
      const locEntity = resolveEntity(submission.sceneState.location, 'location');
      if (locEntity && locEntity.id !== visible.currentLocationId) {
        const prevLocFact = !hiddenFactClaims.has('scene.location')
          ? (activeFactsByClaim.get('scene.location') ??
            visible.facts.find(
              (f) => f.factType === 'location' && !f.subjectEntityId && f.entityIds.length === 0
            ))
          : undefined;
        const locClaim = hiddenFactClaims.has('scene.location') ? undefined : 'scene.location';
        const created = tryAppend({
          kind: 'fact',
          op: prevLocFact ? 'supersede' : 'assert',
          ...(prevLocFact
            ? { claimId: prevLocFact.claimId, supersedesEventId: prevLocFact.eventId }
            : locClaim
              ? { claimId: locClaim }
              : {}),
          payload: {
            kind: 'fact',
            factType: 'location',
            locationId: locEntity.id,
            textMd: `현재 장소: ${locEntity.name}`,
          },
        });
        if (created) {
          activeFactsByClaim.set(created.claimId, {
            claimId: created.claimId,
            eventId: created.id,
            sourceId,
            sourceEditedAfterEvent: false,
            origin: 'writer',
            factType: 'location',
            locationId: locEntity.id,
            entityIds: [],
            textMd: `현재 장소: ${locEntity.name}`,
            visibility: { kind: 'public' },
          });
        }
      }
    }

    // 2) Facts
    for (const item of submission.facts ?? []) {
      const resolvedVis = resolveVisibility(item.visibility, item.knownBy);
      if (resolvedVis === 'invalid') continue;
      const rawClaim = sanitizeClaimId(item.claimId);
      const explicitClaim = rawClaim && !hiddenFactClaims.has(rawClaim) ? rawClaim : undefined;
      const existing = explicitClaim ? activeFactsByClaim.get(explicitClaim) : undefined;

      if (item.op === 'retract') {
        if (!existing) continue;
        const created = tryAppend({
          kind: 'fact',
          op: 'retract',
          claimId: existing.claimId,
          supersedesEventId: existing.eventId,
          payload: { kind: 'fact', factType: existing.factType, textMd: existing.textMd },
        });
        if (created) activeFactsByClaim.delete(existing.claimId);
        continue;
      }

      if (!item.textMd) continue;
      const subjectEntity = resolveEntity(item.subject);
      const locationEntity =
        resolveEntity(item.location, 'location') ?? resolveEntity(item.location);
      const entityIds = [
        ...new Set(
          (item.entities ?? [])
            .map((ref) => resolveEntity(ref)?.id)
            .filter((id): id is string => Boolean(id))
        ),
      ];
      const effectiveOp = existing ? 'supersede' : 'assert';
      const payload: NarrativeLedgerPayload = {
        kind: 'fact',
        factType: item.factType,
        ...(subjectEntity ? { subjectEntityId: subjectEntity.id } : {}),
        ...(entityIds.length > 0 ? { entityIds } : {}),
        ...(locationEntity ? { locationId: locationEntity.id } : {}),
        textMd: item.textMd,
        ...(resolvedVis ? { visibility: resolvedVis } : {}),
      };
      const created = tryAppend({
        kind: 'fact',
        op: effectiveOp,
        ...(explicitClaim ? { claimId: explicitClaim } : {}),
        ...(existing ? { supersedesEventId: existing.eventId } : {}),
        payload,
      });
      if (created) {
        activeFactsByClaim.set(created.claimId, {
          claimId: created.claimId,
          eventId: created.id,
          sourceId,
          sourceEditedAfterEvent: false,
          origin: 'writer',
          factType: item.factType,
          ...(subjectEntity ? { subjectEntityId: subjectEntity.id } : {}),
          entityIds,
          ...(locationEntity ? { locationId: locationEntity.id } : {}),
          textMd: item.textMd,
          visibility: resolvedVis ?? { kind: 'public' },
        });
      }
    }

    // 3) Epistemics
    for (const item of submission.epistemics ?? []) {
      const ep = resolveEpistemic(item.secret);
      const holder = resolveEntity(item.holder, 'character') ?? resolveEntity(item.holder);
      if (!ep || !holder) continue;
      const pairKey = `${ep.id}:${holder.id}`;
      const existing = activeHoldersByPair.get(pairKey);
      if (
        existing &&
        existing.state === item.state &&
        (item.perceivedMd ?? '') === (existing.perceivedMd ?? '')
      ) {
        continue;
      }
      const hasPriorEvent = Boolean(existing?.eventId && existing?.claimId);
      const defaultClaim = sanitizeClaimId(
        `epistemic.${ep.slug || ep.id}.${holder.slug || holder.id}`
      );
      const created = tryAppend({
        kind: 'epistemic',
        op: hasPriorEvent ? 'supersede' : 'assert',
        status: 'confirmed',
        ...(existing?.claimId
          ? { claimId: existing.claimId }
          : defaultClaim
            ? { claimId: defaultClaim }
            : {}),
        ...(hasPriorEvent ? { supersedesEventId: existing!.eventId } : {}),
        payload: {
          kind: 'epistemic',
          epistemicId: ep.id,
          holderEntityId: holder.id,
          state: item.state,
          ...(item.perceivedMd ? { perceivedMd: item.perceivedMd } : {}),
        },
      });
      if (created) {
        activeHoldersByPair.set(pairKey, {
          epistemicId: ep.id,
          holderEntityId: holder.id,
          state: item.state,
          ...(item.perceivedMd ? { perceivedMd: item.perceivedMd } : {}),
          claimId: created.claimId,
          eventId: created.id,
          sourceId,
          sourceEditedAfterEvent: false,
        });
      }
    }

    // 4) Threads
    for (const item of submission.threads ?? []) {
      const resolvedVis = resolveVisibility(item.visibility, item.knownBy);
      if (resolvedVis === 'invalid') continue;
      const rawClaim = sanitizeClaimId(item.claimId);
      const explicitClaim = rawClaim && !hiddenThreadClaims.has(rawClaim) ? rawClaim : undefined;
      const existing =
        (explicitClaim ? openThreadsByClaim.get(explicitClaim) : undefined) ??
        (!rawClaim || !hiddenThreadClaims.has(rawClaim)
          ? item.title
            ? openThreadsByTitle.get(normKey(item.title))
            : undefined
          : undefined);

      if (item.op === 'retract') {
        if (!existing) continue;
        const created = tryAppend({
          kind: 'thread',
          op: 'retract',
          claimId: existing.claimId,
          supersedesEventId: existing.eventId,
          payload: {
            kind: 'thread',
            title: existing.title,
            summaryMd: existing.summaryMd,
          },
        });
        if (created) {
          openThreadsByClaim.delete(existing.claimId);
          openThreadsByTitle.delete(normKey(existing.title));
        }
        continue;
      }

      if (item.op === 'resolve') {
        if (!existing) continue;
        const created = tryAppend({
          kind: 'thread',
          op: 'resolve',
          claimId: existing.claimId,
          supersedesEventId: existing.eventId,
          payload: {
            kind: 'thread',
            title: item.title ?? existing.title,
            summaryMd: item.summaryMd ?? existing.summaryMd,
            ...(item.resolutionMd ? { resolutionMd: item.resolutionMd } : {}),
            ...(existing.entityIds.length > 0 ? { entityIds: existing.entityIds } : {}),
            ...(existing.visibility ? { visibility: existing.visibility } : {}),
          },
        });
        if (created) {
          openThreadsByClaim.delete(existing.claimId);
          openThreadsByTitle.delete(normKey(existing.title));
        }
        continue;
      }

      const title = item.title ?? existing?.title;
      const summaryMd = item.summaryMd ?? existing?.summaryMd ?? title;
      if (!title || !summaryMd) continue;
      const entityIds = [
        ...new Set(
          (item.entities ?? [])
            .map((ref) => resolveEntity(ref)?.id)
            .filter((id): id is string => Boolean(id))
        ),
      ];
      const effectiveVis = resolvedVis ?? existing?.visibility;
      const created = tryAppend({
        kind: 'thread',
        op: existing ? 'supersede' : 'assert',
        ...(existing
          ? { claimId: existing.claimId, supersedesEventId: existing.eventId }
          : explicitClaim
            ? { claimId: explicitClaim }
            : {}),
        payload: {
          kind: 'thread',
          title,
          summaryMd,
          ...(entityIds.length > 0
            ? { entityIds }
            : existing?.entityIds.length
              ? { entityIds: existing.entityIds }
              : {}),
          ...(effectiveVis ? { visibility: effectiveVis } : {}),
        },
      });
      if (created) {
        const nextThread: ReplayedThread = {
          claimId: created.claimId,
          eventId: created.id,
          sourceId,
          sourceEditedAfterEvent: false,
          origin: 'writer',
          status: 'open',
          title,
          summaryMd,
          entityIds: entityIds.length > 0 ? entityIds : (existing?.entityIds ?? []),
          visibility: effectiveVis ?? { kind: 'public' },
        };
        openThreadsByClaim.set(created.claimId, nextThread);
        openThreadsByTitle.set(normKey(title), nextThread);
      }
    }
  }

  // 5) workControls & workState (outfits, bgm, custom state)
  let previousWorkControls: WorkValues | null | undefined;
  let previousWorkControlsRevision: number | undefined;
  let profile = store.product.profile(chatId);
  if (
    submission.sceneState?.workControls &&
    !profile.workSession?.fields.length &&
    bot &&
    isNativeWorkContent(bot) &&
    bot.work.controls?.length
  ) {
    store.product.setProfileWorkSessionInTransaction(chatId, {
      fields: structuredClone(bot.work.controls),
      initialValues: defaultWorkValues(bot.work.controls),
    });
    profile = store.product.profile(chatId);
  }
  const needsParentControls = Boolean(
    submission.sceneState?.workControls &&
      profile.workSession &&
      profile.workSession.fields.length > 0
  );
  const needsParentState = Boolean(
    submission.sceneState &&
      (submission.sceneState.outfits?.length ||
        submission.sceneState.bgm !== undefined ||
        submission.sceneState.workState ||
        submission.sceneState.appendState?.length)
  );
  const parentCp =
    needsParentControls || needsParentState
      ? resolveEffectiveSceneCheckpoint(store, chatId, options.parentRevision).checkpoint
      : undefined;

  if (needsParentControls && submission.sceneState?.workControls && profile.workSession) {
    const baseControls =
      resolveWorkControlsAtRevision(store, chatId, options.parentRevision, {
        profile,
        checkpoint: parentCp,
      }) ?? {};
    const baseRev = parentCp?.workControlsRevision ?? 0;
    const patched = coerceControlPatch(
      profile.workSession.fields,
      baseControls,
      mapJsonStrings(submission.sceneState.workControls, (value) =>
        independentTextMedia(store, value)
      )
    );
    if (patched.changed) {
      previousWorkControls = parentCp?.workControls ? structuredClone(parentCp.workControls) : null;
      previousWorkControlsRevision = baseRev;
      writeSceneCheckpointWorkControlsInTransaction(
        store,
        chatId,
        sourceId,
        patched.values,
        baseRev + 1
      );
    }
  }

  let previousWorkState: Record<string, unknown> | null | undefined;
  let previousWorkStateRevision: number | undefined;
  if (needsParentState && submission.sceneState) {
    const inheritedState = resolveWorkStateAtRevision(store, chatId, options.parentRevision, {
      checkpoint: parentCp,
    });
    const nextState: Record<string, unknown> = structuredClone(inheritedState.values);
    let stateTouched = false;

    if (submission.sceneState.outfits?.length) {
      const prevOutfits =
        nextState.outfits &&
        typeof nextState.outfits === 'object' &&
        !Array.isArray(nextState.outfits)
          ? { ...(nextState.outfits as Record<string, string>) }
          : {};
      let outfitsChanged = false;
      for (const entry of submission.sceneState.outfits) {
        const resolved =
          resolveEntityForState(entry.entity, 'character') ?? resolveEntityForState(entry.entity);
        const key = resolved ? resolved.id : entry.entity;
        if (resolved) {
          for (const legacyKey of collectLegacyOutfitKeysForEntity(
            resolved,
            Object.keys(prevOutfits)
          )) {
            delete prevOutfits[legacyKey];
            outfitsChanged = true;
          }
        }
        const canonicalOutfit = resolveCanonicalOutfitValue(resolved, entry.outfit);
        if (prevOutfits[key] !== canonicalOutfit) {
          prevOutfits[key] = canonicalOutfit;
          outfitsChanged = true;
        }
      }
      if (outfitsChanged) {
        nextState.outfits = prevOutfits;
        stateTouched = true;
      }
    }

    if (submission.sceneState.bgm !== undefined && nextState.bgm !== submission.sceneState.bgm) {
      if (submission.sceneState.bgm === null) {
        if ('bgm' in nextState) {
          delete nextState.bgm;
          stateTouched = true;
        }
      } else {
        nextState.bgm = submission.sceneState.bgm;
        stateTouched = true;
      }
    }

    if (submission.sceneState.workState) {
      for (const [k, v] of Object.entries(submission.sceneState.workState)) {
        if (!isDeepStrictEqual(nextState[k], v)) {
          nextState[k] = structuredClone(v);
          stateTouched = true;
        }
      }
    }

    if (submission.sceneState.appendState?.length) {
      for (const entry of submission.sceneState.appendState) {
        if (entry.key === '__proto__' || entry.key === 'constructor' || entry.key === 'prototype') {
          continue;
        }
        const current = Array.isArray(nextState[entry.key])
          ? [...(nextState[entry.key] as unknown[])]
          : [];
        const maxLength = entry.maxLength ?? 500;
        const clonedItem = structuredClone(entry.item);
        if (entry.dedupeBy === '$value') {
          const idx = current.findIndex((item) => isDeepStrictEqual(item, clonedItem));
          if (idx >= 0) current.splice(idx, 1);
          current.push(clonedItem);
        } else if (
          entry.dedupeBy &&
          clonedItem !== null &&
          typeof clonedItem === 'object' &&
          !Array.isArray(clonedItem) &&
          Object.hasOwn(clonedItem, entry.dedupeBy)
        ) {
          const matchVal = (clonedItem as Record<string, unknown>)[entry.dedupeBy];
          const idx = current.findIndex(
            (item) =>
              item !== null &&
              typeof item === 'object' &&
              !Array.isArray(item) &&
              Object.hasOwn(item, entry.dedupeBy!) &&
              isDeepStrictEqual((item as Record<string, unknown>)[entry.dedupeBy!], matchVal)
          );
          if (idx >= 0) current[idx] = clonedItem;
          else current.push(clonedItem);
        } else {
          current.push(clonedItem);
        }
        const trimmed =
          current.length > maxLength ? current.slice(current.length - maxLength) : current;
        if (!isDeepStrictEqual(nextState[entry.key], trimmed)) {
          nextState[entry.key] = trimmed;
          stateTouched = true;
        }
      }
    }

    if (stateTouched) {
      const promotedState = mapJsonStrings(nextState, (value) =>
        independentTextMedia(store, value)
      );
      try {
        assertValidWorkState(promotedState);
      } catch (error) {
        if (error instanceof ValidationError) throw validationAppError(error);
        throw error;
      }
      previousWorkState =
        Object.keys(inheritedState.values).length > 0 || inheritedState.revision > 0
          ? structuredClone(inheritedState.values)
          : null;
      previousWorkStateRevision = inheritedState.revision;
      writeSceneCheckpointWorkStateInTransaction(
        store,
        chatId,
        sourceId,
        promotedState,
        inheritedState.revision + 1
      );
    }
  }

  if (
    ledgerEventIds.length === 0 &&
    previousWorkControls === undefined &&
    previousWorkState === undefined
  ) {
    return null;
  }

  const receipt: SceneWriterWritebackReceipt = {
    ledgerEventIds,
    ...(previousWorkControls !== undefined
      ? {
          previousWorkControls,
          previousWorkControlsRevision: previousWorkControlsRevision ?? 0,
        }
      : {}),
    ...(previousWorkState !== undefined
      ? {
          previousWorkState,
          previousWorkStateRevision: previousWorkStateRevision ?? 0,
        }
      : {}),
    appliedAt: new Date().toISOString(),
  };
  const currentCp = readSceneCheckpoint(store, chatId, sourceId);
  if (currentCp) {
    writeSceneCheckpointRow(store, chatId, sourceId, {
      ...currentCp,
      writerWriteback: receipt,
    });
  }
  return receipt;
}

export function summarizeSceneWriterWriteback(
  store: Store,
  chatId: string,
  sourceId: string | null
): HeadWriterWritebackSummary | null {
  if (!sourceId) return null;
  const receipt = readSceneCheckpoint(store, chatId, sourceId)?.writerWriteback;
  if (!receipt) return null;
  return {
    sourceId,
    eventCount: receipt.ledgerEventIds.length,
    controlsUpdated: receipt.previousWorkControls !== undefined,
    stateUpdated: receipt.previousWorkState !== undefined,
    appliedAt: receipt.appliedAt,
    undoneAt: receipt.undoneAt ?? null,
  };
}

export function undoWriterWriteback(
  store: Store,
  chatId: string,
  options: { sourceId?: string } = {}
): {
  chatId: string;
  sourceId: string;
  undone: boolean;
  removedEventCount: number;
  controlsRestored: boolean;
  stateRestored: boolean;
} {
  return store.transaction(() => {
    const chat = store.writableChat(chatId);
    const targetSourceId = options.sourceId ?? chat.headRevision;
    if (!targetSourceId) {
      throw new AppError(404, 'READING_SCENE_NOT_FOUND');
    }
    let targetSource: { id: string; chatId: string; parentRevision: string | null };
    try {
      targetSource = store.source(targetSourceId);
    } catch {
      throw new AppError(404, 'READING_SCENE_NOT_FOUND');
    }
    if (targetSource.chatId !== chatId) {
      throw new AppError(404, 'READING_SCENE_NOT_FOUND');
    }
    assertNoActiveRuns(store, chatId);

    const cp = readSceneCheckpoint(store, chatId, targetSourceId);
    const receipt = cp?.writerWriteback;
    if (!cp || !receipt || receipt.undoneAt) {
      return {
        chatId,
        sourceId: targetSourceId,
        undone: false,
        removedEventCount: 0,
        controlsRestored: false,
        stateRestored: false,
      };
    }

    let removedEventCount = 0;
    const removedPayloads: string[] = [];
    const receiptEventSet = new Set(receipt.ledgerEventIds);
    const selectEvent = store.db.prepare(
      "SELECT id, payload FROM narrative_ledger_events WHERE chat_id=? AND id=? AND source_id=? AND origin='writer'"
    );
    const selectNonWriterChild = store.db.prepare(
      'SELECT id FROM narrative_ledger_events WHERE chat_id=? AND supersedes_event_id=?'
    );
    const deleteStmt = store.db.prepare(
      'DELETE FROM narrative_ledger_events WHERE chat_id=? AND id=?'
    );

    // Delete in reverse insertion order so internal writer supersede chains unwind cleanly.
    for (const evId of [...receipt.ledgerEventIds].reverse()) {
      const row = selectEvent.get(chatId, evId, targetSourceId) as
        | { id: string; payload: string }
        | undefined;
      if (!row) continue;
      const children = selectNonWriterChild.all(chatId, evId) as { id: string }[];
      if (children.some((c) => !receiptEventSet.has(String(c.id)))) {
        continue;
      }
      removedPayloads.push(String(row.payload));
      deleteStmt.run(chatId, evId);
      removedEventCount++;
    }

    if (removedPayloads.length > 0) {
      const candidates = new Set<string>();
      for (const payload of removedPayloads) {
        for (const hash of imageDataHashes(payload)) candidates.add(hash);
      }
      if (candidates.size > 0) {
        scheduleImageCleanup(store, candidates);
      }
      store.event(chatId, 'narrative.ledger.updated', targetSourceId);
    }

    const nextCp = structuredClone(cp);
    let controlsRestored = false;
    let restoredControlsForPropagation: WorkValues | null = null;
    const expectedWriterControlsRev = (receipt.previousWorkControlsRevision ?? 0) + 1;
    if (
      receipt.previousWorkControls !== undefined &&
      (cp.workControlsRevision ?? 0) === expectedWriterControlsRev
    ) {
      const restoredControls =
        receipt.previousWorkControls !== null
          ? structuredClone(receipt.previousWorkControls)
          : resolveWorkControlsAtRevision(store, chatId, targetSource.parentRevision);
      if (restoredControls !== null) {
        nextCp.workControls = restoredControls;
        nextCp.workControlsRevision = expectedWriterControlsRev + 1;
        restoredControlsForPropagation = restoredControls;
      } else {
        delete nextCp.workControls;
        delete nextCp.workControlsRevision;
      }
      controlsRestored = true;
    }

    let stateRestored = false;
    let restoredStateForPropagation: Record<string, unknown> | null = null;
    const expectedWriterStateRev = (receipt.previousWorkStateRevision ?? 0) + 1;
    if (
      receipt.previousWorkState !== undefined &&
      (cp.workStateRevision ?? 0) === expectedWriterStateRev
    ) {
      const restoredState = receipt.previousWorkState
        ? structuredClone(receipt.previousWorkState)
        : {};
      nextCp.workState = restoredState;
      nextCp.workStateRevision = expectedWriterStateRev + 1;
      restoredStateForPropagation = restoredState;
      stateRestored = true;
    }

    const undone = removedEventCount > 0 || controlsRestored || stateRestored;
    if (!undone) {
      return {
        chatId,
        sourceId: targetSourceId,
        undone: false,
        removedEventCount: 0,
        controlsRestored: false,
        stateRestored: false,
      };
    }

    nextCp.writerWriteback = {
      ...receipt,
      undoneAt: new Date().toISOString(),
    };
    writeSceneCheckpointRow(store, chatId, targetSourceId, nextCp);

    // Propagate restored workControls / workState to descendant checkpoints that inherited
    // the unedited writer values from targetSourceId.
    if (controlsRestored || stateRestored) {
      const rows = store.db
        .prepare(
          'SELECT id, parent_revision AS parentRevision, created_at AS createdAt FROM sources WHERE chat_id=?'
        )
        .all(chatId) as SceneTreeRow[];
      const { childrenByParent } = indexSceneTree(rows);
      const queue = [...(childrenByParent.get(targetSourceId) ?? [])];
      while (queue.length > 0) {
        const child = queue.shift()!;
        const childCp = readSceneCheckpoint(store, chatId, child.id);
        let childTouched = false;
        const nextChildCp = childCp ? structuredClone(childCp) : undefined;
        let stopControlsSubtree = false;
        let stopStateSubtree = false;

        if (controlsRestored && nextChildCp) {
          if (
            nextChildCp.workControls !== undefined &&
            (nextChildCp.workControlsRevision ?? 0) === 0 &&
            isDeepStrictEqual(nextChildCp.workControls, cp.workControls)
          ) {
            if (restoredControlsForPropagation !== null) {
              nextChildCp.workControls = structuredClone(restoredControlsForPropagation);
            } else {
              delete nextChildCp.workControls;
              delete nextChildCp.workControlsRevision;
            }
            childTouched = true;
          } else if (
            nextChildCp.workControls !== undefined &&
            (nextChildCp.workControlsRevision ?? 0) > 0
          ) {
            stopControlsSubtree = true;
          }
        }
        if (stateRestored && nextChildCp) {
          if (
            nextChildCp.workState !== undefined &&
            (nextChildCp.workStateRevision ?? 0) === 0 &&
            isDeepStrictEqual(nextChildCp.workState, cp.workState)
          ) {
            nextChildCp.workState = structuredClone(restoredStateForPropagation ?? {});
            childTouched = true;
          } else if (
            nextChildCp.workState !== undefined &&
            (nextChildCp.workStateRevision ?? 0) > 0
          ) {
            stopStateSubtree = true;
          }
        }
        if (childTouched && nextChildCp) {
          writeSceneCheckpointRow(store, chatId, child.id, nextChildCp);
        }
        if (!(stopControlsSubtree && stopStateSubtree)) {
          queue.push(...(childrenByParent.get(child.id) ?? []));
        }
      }
    }

    if (controlsRestored) {
      store.event(chatId, 'work-controls.updated', chatId);
    }
    store.event(chatId, 'context.updated', chatId);

    return {
      chatId,
      sourceId: targetSourceId,
      undone: true,
      removedEventCount,
      controlsRestored,
      stateRestored,
    };
  });
}
