import type { InputSuggestionVoiceScope } from '#contracts';
import { projectStoryUiText } from '#story-ui';
import { stripBotAssetTagsForModel } from '../../core/bot-assets.js';
import type {
  InputSuggestionPersona,
  InputSuggestionVoicePalette,
} from '../../core/input-suggestion.js';
import type { ChatNarrativeDefaults } from '../../core/narrative-ledger.js';
import {
  isLegacyRisuContent,
  isNativePersonaContent,
  type ContentRef,
} from '../../core/product.js';
import { validateTranslationArtifact } from '../execution/translation-artifacts.js';
import type { Store } from '../store.js';
import { readEnabledSceneRequests } from './scene-context.js';

const SAME_CHAT_HISTORY_SCAN = 200;
const OTHER_CHAT_SCAN = 400;
const MAX_SAME_CHAT_SAMPLES = 6;
const MAX_RING2_SAMPLES = 8;
const MAX_RING3_SAMPLES = 8;
const MAX_WORK_ONLY_RING2_SAMPLES = 14;

type VoiceBucket = 'terse' | 'dialogue' | 'long' | 'directing';

const DIALOGUE_QUOTE_RE = /["'“”‘’「」『』]/u;
const CONTROL_TAG_RE = /\{\{|<\/?(?:think|analysis|tool_call|uimori|script)\b/iu;

function cleanSample(raw: string): string {
  return stripBotAssetTagsForModel(projectStoryUiText(raw)).replace(/\r\n?/gu, '\n').trim();
}

function normalizedKey(text: string): string {
  return text.replace(/\s+/gu, ' ').toLowerCase();
}

function classifyBucket(text: string): VoiceBucket {
  const length = [...text].length;
  if (length <= 35) return 'terse';
  if (length >= 181) return 'long';
  return DIALOGUE_QUOTE_RE.test(text) ? 'dialogue' : 'directing';
}

function shuffleWithJitter<T>(items: readonly T[], random: () => number): T[] {
  // Recency-biased jitter: preserve general freshness while varying combinations across calls.
  return items
    .map((item, index) => ({
      item,
      score: index * 0.35 + random() * Math.max(4, items.length * 0.65),
    }))
    .sort((a, b) => a.score - b.score)
    .map((entry) => entry.item);
}

function pickDiverseSamples(
  candidates: readonly string[],
  limit: number,
  seen: Set<string>,
  random: () => number
): string[] {
  if (limit <= 0 || !candidates.length) return [];
  const buckets: Record<VoiceBucket, string[]> = {
    terse: [],
    dialogue: [],
    long: [],
    directing: [],
  };
  for (const raw of candidates) {
    const cleaned = cleanSample(raw);
    if (!cleaned || CONTROL_TAG_RE.test(cleaned)) continue;
    const key = normalizedKey(cleaned);
    if (seen.has(key)) continue;
    seen.add(key);
    buckets[classifyBucket(cleaned)].push(cleaned);
  }
  const order: VoiceBucket[] = ['dialogue', 'terse', 'directing', 'long'];
  const queues = order.map((name) => shuffleWithJitter(buckets[name], random));
  const selected: string[] = [];
  let progressed = true;
  while (selected.length < limit && progressed) {
    progressed = false;
    for (const queue of queues) {
      if (selected.length >= limit) break;
      const next = queue.shift();
      if (next) {
        selected.push(next);
        progressed = true;
      }
    }
  }
  return selected;
}

function extractPersonaIdFromProfile(body: string | null): string | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as {
      packageAttachments?: { id?: unknown; role?: unknown }[];
    };
    const found = parsed.packageAttachments?.find((item) => item?.role === 'persona');
    return typeof found?.id === 'string' ? found.id : null;
  } catch {
    return null;
  }
}

function extractOmittedIdsFromDefaults(defaultsJson: string | null): Set<string> {
  const omitted = new Set<string>();
  if (!defaultsJson) return omitted;
  try {
    const parsed = JSON.parse(defaultsJson) as ChatNarrativeDefaults;
    for (const [id, override] of Object.entries(parsed.sceneOverrides ?? {})) {
      if (override?.kind === 'omitted') omitted.add(id);
    }
  } catch {
    // ignore malformed defaults JSON
  }
  return omitted;
}

function readEntityNamesByContentIds(
  store: Store,
  contentIds: readonly string[]
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const unique = [...new Set(contentIds.filter(Boolean))];
  if (!unique.length) return result;
  const add = (id: string, raw: string | null | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || [...trimmed].length < 2) return;
    const list = result.get(id) ?? [];
    list.push(trimmed);
    result.set(id, list);
  };
  const versionRows = store.db
    .prepare(
      `SELECT id, COALESCE(title, json_extract(body, '$.title')) AS title
       FROM versions
       WHERE kind='content' AND id IN (SELECT value FROM json_each(?))`
    )
    .all(JSON.stringify(unique)) as { id: string; title: string | null }[];
  for (const row of versionRows) add(row.id, row.title);

  const entityRows = store.db
    .prepare(
      `SELECT content_id AS contentId, name, aliases_json AS aliasesJson
       FROM narrative_entities
       WHERE content_kind='content' AND archived=0 AND content_id IN (SELECT value FROM json_each(?))`
    )
    .all(JSON.stringify(unique)) as { contentId: string; name: string; aliasesJson: string }[];
  for (const row of entityRows) {
    add(row.contentId, row.name);
    try {
      const aliases = JSON.parse(row.aliasesJson);
      if (Array.isArray(aliases)) {
        for (const alias of aliases) {
          if (typeof alias === 'string') add(row.contentId, alias);
        }
      }
    } catch {
      // ignore malformed aliases
    }
  }
  return result;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

const ASCII_WORD_EDGE_START = /^[A-Za-z0-9_]/u;
const ASCII_WORD_EDGE_END = /[A-Za-z0-9_]$/u;

export function maskForeignNames(
  text: string,
  foreignNames: readonly string[],
  allowedLower: ReadonlySet<string>
): string {
  const targets = [...new Set(foreignNames)]
    .map((name) => name.trim())
    .filter((name) => [...name].length >= 2 && !allowedLower.has(name.toLowerCase()))
    .sort((a, b) => b.length - a.length);
  if (!targets.length) return text;
  // Single-pass alternation prevents re-matching inside previously inserted "[인물]" markers.
  const parts = targets.map((name) => {
    const escaped = escapeRegExp(name);
    const prefix = ASCII_WORD_EDGE_START.test(name) ? '\\b' : '';
    const suffix = ASCII_WORD_EDGE_END.test(name) ? '\\b' : '';
    return `${prefix}${escaped}${suffix}`;
  });
  return text.replace(new RegExp(parts.join('|'), 'giu'), '[인물]');
}

export function readPersonaSummary(
  store: Store,
  personaRef: ContentRef | undefined
): InputSuggestionPersona | undefined {
  if (!personaRef) return undefined;
  const stored = store.product.stored('content', personaRef.id, personaRef.revision);
  const title = stored.title?.trim() ?? '';
  let profile = '';
  if (isNativePersonaContent(stored)) {
    // persona.note is library-only; never project it into model requests.
    profile = stored.persona.profileMd ?? '';
  } else if (isLegacyRisuContent(stored)) {
    profile = stored.text?.trim() ? stored.text : (stored.description ?? '');
  }
  const cleanedProfile = cleanSample(profile);
  if (!title && !cleanedProfile) return undefined;
  return {
    title,
    ...(cleanedProfile ? { profile: cleanedProfile } : {}),
  };
}

export function readCompletedSceneTranslations(
  store: Store,
  chatId: string,
  sourceIds: readonly string[]
): Map<string, string> {
  const map = new Map<string, string>();
  if (!sourceIds.length) return map;
  const rows = store.db
    .prepare(`
      SELECT s.id AS sourceId,
        COALESCE(
          (SELECT e.hash FROM source_edits e WHERE e.source_id=s.id ORDER BY e.revision DESC LIMIT 1),
          s.hash
        ) AS effectiveHash,
        j.source_hash AS jobSourceHash,
        r.result AS resultJson
      FROM sources s
      JOIN jobs j ON j.id = (
        SELECT t.id FROM jobs t
        JOIN job_results jr ON jr.job_id = t.id
        WHERE t.source_revision = s.id
          AND t.chat_id = s.chat_id
          AND t.kind = 'translation'
          AND t.status = 'completed'
          AND t.source_hash = COALESCE(
            (SELECT e.hash FROM source_edits e WHERE e.source_id=s.id ORDER BY e.revision DESC LIMIT 1),
            s.hash
          )
        ORDER BY t.revision DESC, t.created_at DESC, t.id DESC
        LIMIT 1
      )
      JOIN job_results r ON r.job_id = j.id
      WHERE s.chat_id = ? AND s.id IN (SELECT value FROM json_each(?))
    `)
    .all(chatId, JSON.stringify(sourceIds)) as {
    sourceId: string;
    effectiveHash: string;
    jobSourceHash: string;
    resultJson: string;
  }[];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.resultJson);
      validateTranslationArtifact(
        { result: parsed, sourceHash: row.jobSourceHash },
        { id: row.sourceId, hash: row.effectiveHash }
      );
      if (typeof parsed.text === 'string' && parsed.text.trim()) {
        map.set(row.sourceId, parsed.text);
      }
    } catch {
      // Ignore invalid or unverified translation artifacts.
    }
  }
  return map;
}

/**
 * Returns ordered visible scene IDs along the active branch without loading scene prose bodies.
 */
export function readVisibleBranchSceneIds(
  store: Store,
  headSourceId: string,
  sceneOverrides: ChatNarrativeDefaults['sceneOverrides'] | undefined
): string[] {
  const allMeta = store.sources.historyMeta(headSourceId);
  if (!allMeta.length) return [];
  const candidateIds = allMeta
    .map((item) => item.revision)
    .filter((id) => sceneOverrides?.[id]?.kind !== 'omitted');
  if (!candidateIds.length) return [];
  const rows = store.db
    .prepare(`
      SELECT branch.value AS id
      FROM json_each(?) branch
      LEFT JOIN scene_context sc ON sc.source_id = branch.value
      WHERE sc.scene_enabled IS NOT 0
      ORDER BY branch.key
    `)
    .all(JSON.stringify(candidateIds)) as { id: string }[];
  return rows.map((row) => row.id);
}

type OtherChatMeta = {
  botId: string | null;
  personaId: string | null;
  activeBranchIds: Set<string>;
  omittedIds: Set<string>;
};

function loadOtherChatMetadata(
  store: Store,
  chatIds: readonly string[]
): Map<string, OtherChatMeta> {
  const result = new Map<string, OtherChatMeta>();
  const unique = [...new Set(chatIds.filter(Boolean))];
  if (!unique.length) return result;
  const rows = store.db
    .prepare(`
      SELECT c.id AS chatId,
        c.head_revision AS headRevision,
        co.bot_id AS botId,
        p.body AS profileBody,
        f.defaults_json AS defaultsJson
      FROM chats c
      LEFT JOIN chat_organization co ON co.chat_id = c.id
      LEFT JOIN profiles p ON p.chat_id = c.id
      LEFT JOIN chat_turn_frame f ON f.chat_id = c.id
      WHERE c.id IN (SELECT value FROM json_each(?))
    `)
    .all(JSON.stringify(unique)) as {
    chatId: string;
    headRevision: string | null;
    botId: string | null;
    profileBody: string | null;
    defaultsJson: string | null;
  }[];
  for (const row of rows) {
    const activeBranchIds = new Set<string>();
    if (row.headRevision) {
      try {
        for (const meta of store.sources.historyMeta(row.headRevision)) {
          activeBranchIds.add(meta.revision);
        }
      } catch {
        // Skip chats with unavailable head ancestry.
      }
    }
    result.set(row.chatId, {
      botId: row.botId,
      personaId: extractPersonaIdFromProfile(row.profileBody),
      activeBranchIds,
      omittedIds: extractOmittedIdsFromDefaults(row.defaultsJson),
    });
  }
  return result;
}

export function sampleVoicePalette(
  store: Store,
  params: {
    chatId: string;
    botId: string | null;
    personaId: string | null;
    headSourceId: string;
    sceneOverrides?: ChatNarrativeDefaults['sceneOverrides'];
    visibleBranchIds?: readonly string[];
    windowSourceIds: ReadonlySet<string>;
    recentWindowUserTexts: readonly string[];
    scope: InputSuggestionVoiceScope;
    pinnedExamples: readonly string[];
    random?: () => number;
  }
): InputSuggestionVoicePalette {
  const { scope } = params;
  if (scope === 'off') return {};

  const pinnedExamples = params.pinnedExamples.map((item) => item.trim()).filter(Boolean);
  if (scope === 'pinned') {
    return pinnedExamples.length ? { pinnedExamples } : {};
  }

  const random = params.random ?? Math.random;
  const seen = new Set<string>();
  for (const text of params.recentWindowUserTexts) {
    const cleaned = cleanSample(text);
    if (cleaned) seen.add(normalizedKey(cleaned));
  }
  for (const text of pinnedExamples) {
    const cleaned = cleanSample(text);
    if (cleaned) seen.add(normalizedKey(cleaned));
  }

  // Ring 1: Earlier turns from the SAME visible branch without loading scene prose bodies.
  const branchIds =
    params.visibleBranchIds ??
    readVisibleBranchSceneIds(store, params.headSourceId, params.sceneOverrides);
  const earlierIds = branchIds
    .filter((id) => !params.windowSourceIds.has(id))
    .slice(-SAME_CHAT_HISTORY_SCAN);
  const earlierRequestMap = readEnabledSceneRequests(store, earlierIds);
  const earlierCandidates = earlierIds
    .slice()
    .reverse()
    .map((id) => earlierRequestMap.get(id) ?? '')
    .filter(Boolean);
  const earlierInThisChat = pickDiverseSamples(
    earlierCandidates,
    MAX_SAME_CHAT_SAMPLES,
    seen,
    random
  );

  // Ring 2 & Ring 3: Reverse rowid B-tree scan (O(LIMIT), no full table scan over sources.text).
  const candidateRows = store.db
    .prepare(`
      SELECT s.id AS sourceId,
        s.chat_id AS chatId,
        COALESCE(sc.request_text, r.request, s.request_text) AS request
      FROM (
        SELECT rowid, id, chat_id, run_id, request_text
        FROM sources
        WHERE chat_id != ?
        ORDER BY rowid DESC
        LIMIT ?
      ) s
      LEFT JOIN runs r ON r.id = s.run_id
      LEFT JOIN scene_context sc ON sc.source_id = s.id
      WHERE COALESCE(sc.request_enabled, 1) = 1
        AND COALESCE(sc.scene_enabled, 1) = 1
        AND trim(COALESCE(sc.request_text, r.request, s.request_text, '')) != ''
      ORDER BY s.rowid DESC
    `)
    .all(params.chatId, OTHER_CHAT_SCAN) as {
    sourceId: string;
    chatId: string;
    request: string;
  }[];

  // Resolve per-chat active branch, omitted overrides, botId and personaId once per distinct chat.
  const chatMetaMap = loadOtherChatMetadata(
    store,
    candidateRows.map((row) => row.chatId)
  );

  const maskContentIds = new Set<string>();
  const ring2Raw: { request: string; botId: string | null; personaId: string | null }[] = [];
  const ring3Raw: { request: string; botId: string | null; personaId: string | null }[] = [];

  for (const row of candidateRows) {
    const meta = chatMetaMap.get(row.chatId);
    if (!meta) continue;
    // Only sample from the other chat's active branch and non-omitted scenes.
    if (!meta.activeBranchIds.has(row.sourceId) || meta.omittedIds.has(row.sourceId)) continue;
    const sameBot = Boolean(params.botId && meta.botId && meta.botId === params.botId);
    const samePersona = Boolean(
      params.personaId && meta.personaId && meta.personaId === params.personaId
    );
    const entry = { request: row.request, botId: meta.botId, personaId: meta.personaId };
    if (sameBot || samePersona) {
      ring2Raw.push(entry);
    } else if (scope === 'workspace') {
      ring3Raw.push(entry);
    } else {
      continue;
    }
    // Always mask character/bot names from other chats (even same-bot alternate runs) so
    // late-story spoilers from another playthrough never leak as real names into this chat.
    if (meta.botId) maskContentIds.add(meta.botId);
    if (meta.personaId && meta.personaId !== params.personaId) maskContentIds.add(meta.personaId);
  }

  // Only the current chat's own persona name stays unmasked in other-chat style samples.
  const allowedByContent = params.personaId
    ? readEntityNamesByContentIds(store, [params.personaId])
    : new Map<string, string[]>();
  const allowedLower = new Set<string>();
  for (const names of allowedByContent.values()) {
    for (const name of names) allowedLower.add(name.toLowerCase());
  }
  const maskByContent = readEntityNamesByContentIds(store, [...maskContentIds]);

  const maskEntry = (entry: {
    request: string;
    botId: string | null;
    personaId: string | null;
  }) => {
    const names: string[] = [];
    if (entry.botId) {
      names.push(...(maskByContent.get(entry.botId) ?? []));
    }
    if (entry.personaId && entry.personaId !== params.personaId) {
      names.push(...(maskByContent.get(entry.personaId) ?? []));
    }
    return names.length ? maskForeignNames(entry.request, names, allowedLower) : entry.request;
  };

  const ring2Limit =
    scope === 'work' || ring3Raw.length === 0 ? MAX_WORK_ONLY_RING2_SAMPLES : MAX_RING2_SAMPLES;
  const ring2Picked = pickDiverseSamples(ring2Raw.map(maskEntry), ring2Limit, seen, random);
  const ring3Picked =
    scope === 'workspace'
      ? pickDiverseSamples(ring3Raw.map(maskEntry), MAX_RING3_SAMPLES, seen, random)
      : [];
  const otherChatSamples = [...ring2Picked, ...ring3Picked];

  return {
    ...(pinnedExamples.length ? { pinnedExamples } : {}),
    ...(earlierInThisChat.length ? { earlierInThisChat } : {}),
    ...(otherChatSamples.length ? { otherChatSamples } : {}),
  };
}
