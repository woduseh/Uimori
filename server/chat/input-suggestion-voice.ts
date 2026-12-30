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
const OTHER_CHAT_SCAN = 240;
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
      `SELECT id, title FROM versions WHERE kind='content' AND id IN (SELECT value FROM json_each(?))`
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

function maskForeignNames(
  text: string,
  foreignNames: readonly string[],
  allowedLower: ReadonlySet<string>
): string {
  const targets = [...new Set(foreignNames)]
    .map((name) => name.trim())
    .filter((name) => [...name].length >= 2 && !allowedLower.has(name.toLowerCase()))
    .sort((a, b) => b.length - a.length);
  if (!targets.length) return text;
  let output = text;
  for (const name of targets) {
    const asciiWord = /^[A-Za-z0-9 _-]+$/u.test(name);
    const pattern = asciiWord
      ? new RegExp(`\\b${escapeRegExp(name)}\\b`, 'giu')
      : new RegExp(escapeRegExp(name), 'gu');
    output = output.replace(pattern, '[인물]');
  }
  return output;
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

export function countVisibleBranchScenes(
  store: Store,
  headSourceId: string,
  sceneOverrides: ChatNarrativeDefaults['sceneOverrides'] | undefined
): number {
  const allMeta = store.sources.historyMeta(headSourceId);
  if (!allMeta.length) return 0;
  const candidateIds = allMeta
    .map((item) => item.revision)
    .filter((id) => sceneOverrides?.[id]?.kind !== 'omitted');
  if (!candidateIds.length) return 0;
  const row = store.db
    .prepare(`
      SELECT COUNT(*) AS count
      FROM json_each(?) branch
      LEFT JOIN scene_context sc ON sc.source_id = branch.value
      WHERE sc.scene_enabled IS NOT 0
    `)
    .get(JSON.stringify(candidateIds)) as { count: number } | undefined;
  return Number(row?.count ?? 0);
}

export function sampleVoicePalette(
  store: Store,
  params: {
    chatId: string;
    botId: string | null;
    personaId: string | null;
    headSourceId: string;
    sceneOverrides?: ChatNarrativeDefaults['sceneOverrides'];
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

  // Ring 1: Earlier turns from the SAME visible branch (beyond the active Zone 2+3 window).
  const fullBranch = store.sources.history(params.headSourceId, {
    maxScenes: SAME_CHAT_HISTORY_SCAN,
    sceneOverrides: params.sceneOverrides,
  });
  const earlierIds = fullBranch
    .map((entry) => entry.revision)
    .filter((id) => !params.windowSourceIds.has(id));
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

  // Ring 2 & Ring 3: Recent enabled requests from OTHER chats.
  const otherRows = store.db
    .prepare(`
      SELECT s.chat_id AS chatId,
        co.bot_id AS botId,
        p.body AS profileBody,
        COALESCE(sc.request_text, r.request, s.request_text) AS request
      FROM sources s
      JOIN chats c ON c.id = s.chat_id
      LEFT JOIN chat_organization co ON co.chat_id = s.chat_id
      LEFT JOIN runs r ON r.id = s.run_id
      LEFT JOIN scene_context sc ON sc.source_id = s.id
      LEFT JOIN profiles p ON p.chat_id = s.chat_id
      WHERE s.chat_id != ?
        AND COALESCE(sc.request_enabled, 1) = 1
        AND COALESCE(sc.scene_enabled, 1) = 1
        AND trim(COALESCE(sc.request_text, r.request, s.request_text, '')) != ''
      ORDER BY s.created_at DESC, s.rowid DESC
      LIMIT ?
    `)
    .all(params.chatId, OTHER_CHAT_SCAN) as {
    chatId: string;
    botId: string | null;
    profileBody: string | null;
    request: string;
  }[];

  const foreignContentIds = new Set<string>();
  const ring2Raw: { request: string; botId: string | null; personaId: string | null }[] = [];
  const ring3Raw: { request: string; botId: string | null; personaId: string | null }[] = [];

  for (const row of otherRows) {
    const rowPersonaId = extractPersonaIdFromProfile(row.profileBody);
    const sameBot = Boolean(params.botId && row.botId && row.botId === params.botId);
    const samePersona = Boolean(
      params.personaId && rowPersonaId && rowPersonaId === params.personaId
    );
    const entry = { request: row.request, botId: row.botId, personaId: rowPersonaId };
    if (sameBot || samePersona) {
      ring2Raw.push(entry);
      if (!sameBot && row.botId) foreignContentIds.add(row.botId);
      if (!samePersona && rowPersonaId) foreignContentIds.add(rowPersonaId);
    } else if (scope === 'workspace') {
      ring3Raw.push(entry);
      if (row.botId) foreignContentIds.add(row.botId);
      if (rowPersonaId) foreignContentIds.add(rowPersonaId);
    }
  }

  const allowedIds = [params.botId ?? '', params.personaId ?? ''].filter(Boolean);
  const allowedByContent = readEntityNamesByContentIds(store, allowedIds);
  const allowedLower = new Set<string>();
  for (const names of allowedByContent.values()) {
    for (const name of names) allowedLower.add(name.toLowerCase());
  }
  const foreignByContent = readEntityNamesByContentIds(store, [...foreignContentIds]);

  const maskEntry = (entry: {
    request: string;
    botId: string | null;
    personaId: string | null;
  }) => {
    const names: string[] = [];
    if (entry.botId && entry.botId !== params.botId) {
      names.push(...(foreignByContent.get(entry.botId) ?? []));
    }
    if (entry.personaId && entry.personaId !== params.personaId) {
      names.push(...(foreignByContent.get(entry.personaId) ?? []));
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
