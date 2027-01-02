import type {
  FrozenNarrativeInput,
  NarrativeVisualJevCandidate,
  NarrativeVoiceJevCandidate,
} from './entity-projection.js';
import type { VisibleEntity } from './narrative-visibility.js';
import type { SelectedVisualScene } from './native-visual-scene.js';
import { sha256Hex } from './sha256.js';
import { countTextTokens, textTokenExcerpt } from './text-tokens.js';
import type { NativeJevSupplement } from './lore-selection.js';
import type { Json } from './transport.js';
import {
  MAX_VOICE_SEEDS_PER_ENTITY,
  MAX_VOICE_TAG_SAMPLE_TOKENS,
  type UnmatchedVoiceTagCandidates,
} from './voice-selection.js';

export const NATIVE_JEV_POLICY = {
  visual: {
    maxCandidates: 48,
    cg: 3,
    background: 2,
    maxChars: 600,
    task: 'Would offering this optional scene CG or backdrop cue help illustrate the next reply to `request`, given `conversation`? Judge visual relevance only.',
  },
  voice: {
    maxSeedTokens: MAX_VOICE_TAG_SAMPLE_TOKENS,
    maxTokens: 1_000,
    perSpeaker: 1,
    task: "Does this speaker's situational tone or intent tag fit how the character is likely to speak or react in the next reply to `request`, given `conversation`?",
  },
} as const;

// Keep the model-facing projection explicit. A voice's representative example
// text stays local even when a package batch remaps the question IDs.
export function supplementJudgmentInstructions(item: NativeJevSupplement, id: string): Json {
  if ('imageId' in item) {
    return {
      task: NATIVE_JEV_POLICY.visual.task,
      entry: {
        id,
        role: item.role,
        title: item.label,
        ...(item.entityName ? { character: item.entityName } : {}),
        ...(item.locationName ? { location: item.locationName } : {}),
        description: item.description,
      },
    };
  }
  const situation = item.seed.title.trim();
  return {
    task: NATIVE_JEV_POLICY.voice.task,
    entry: {
      entityName: item.entityName,
      tags: item.tags,
      ...(situation ? { situation } : {}),
    },
  };
}

const ENTITY_JUDGMENT_CARD_TOKENS = 160;
const ENTITY_JUDGMENT_CACHE_LIMIT = 1_024;
const entityJudgmentCache = new Map<string, string>();

const normalizeCardLine = (value: string) =>
  value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();

function compactAliases(rawLine: string, title?: string): string {
  const rawList = rawLine.replace(/^별칭:\s*/u, '');
  const titleNorm = title ? normalizeCardLine(title) : '';
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const part of rawList.split(/[,，]/u)) {
    const clean = part.trim();
    if (!clean) continue;
    const norm = normalizeCardLine(clean);
    if (!norm || norm === titleNorm || seen.has(norm)) continue;
    seen.add(norm);
    unique.push(clean);
  }
  if (!unique.length) return '';
  return textTokenExcerpt(`별칭: ${unique.join(', ')}`, 24, { marker: '…' }).text;
}

function cleanEntityCardSection(
  section: string,
  seenLines: Set<string>,
  seenTexts: string[],
  titleNorm: string
): { heading: string; body: string } | undefined {
  const lines = section.trim().split(/\r?\n/u);
  const heading = lines[0]?.trim() ?? '';
  if (!heading.startsWith('## ')) return undefined;
  const kept: string[] = [];
  let sawContent = false;
  for (let i = 1; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) {
      if (kept.length > 0 && kept[kept.length - 1] !== '') kept.push('');
      continue;
    }
    // Strip redundant leading H1 title (e.g. `# 쿄야마 카즈사 (杏山 カズサ)`) already sent in `entry.title`.
    if (!sawContent && /^#\s+\S/u.test(trimmed) && titleNorm) {
      const h1Norm = normalizeCardLine(trimmed.replace(/^#+\s+/u, ''));
      if (h1Norm === titleNorm || h1Norm.startsWith(titleNorm)) continue;
    }
    const norm = normalizeCardLine(trimmed);
    const isSubheading = /^#{3,6}\s+\S/u.test(trimmed);
    if (
      !isSubheading &&
      (seenLines.has(norm) || (norm.length >= 24 && seenTexts.some((prev) => prev.includes(norm))))
    ) {
      continue;
    }
    kept.push(trimmed);
    sawContent = true;
    if (!isSubheading) {
      seenLines.add(norm);
      if (norm.length >= 24) seenTexts.push(norm);
    }
  }
  // Drop orphaned ### sub-headings whose body was deduplicated away.
  const pruned: string[] = [];
  for (let i = 0; i < kept.length; i++) {
    const line = kept[i]!;
    if (/^#{3,6}\s+\S/u.test(line)) {
      let hasBody = false;
      for (let j = i + 1; j < kept.length; j++) {
        const next = kept[j]!;
        if (!next) continue;
        if (/^#{3,6}\s+\S/u.test(next)) break;
        hasBody = true;
        break;
      }
      if (!hasBody) continue;
    }
    pruned.push(line);
  }
  while (pruned.length > 0 && pruned[pruned.length - 1] === '') pruned.pop();
  const body = pruned.join('\n').trim();
  return body ? { heading, body } : undefined;
}

function fitEntitySection(heading: string, body: string, budget: number): string {
  const full = `${heading}\n${body}`;
  if (countTextTokens(full) <= budget) return full;
  const excerpt = (value: string, limit: number) =>
    textTokenExcerpt(value, Math.max(4, limit), { marker: '…' }).text;
  const subParts = body
    .split(/(?=^### )/mu)
    .map((part) => part.trim())
    .filter(Boolean);
  const subs = subParts.filter((part) => part.startsWith('### '));
  if (subs.length < 2) return excerpt(full, budget);

  const headingCost = countTextTokens(`${heading}\n`);
  let left = Math.max(12, budget - headingCost);
  const out: string[] = [heading];
  const intro = subParts[0] && !subParts[0].startsWith('### ') ? subParts[0] : '';
  if (intro) {
    const introCap = Math.min(24, Math.floor(left * 0.25));
    if (introCap >= 8) {
      const snippet = excerpt(intro, introCap);
      out.push(snippet);
      left = Math.max(8, left - countTextTokens(snippet + '\n'));
    }
  }
  if (subs.length <= 6) {
    const perSub = Math.max(10, Math.floor(left / subs.length));
    for (const sub of subs) out.push(excerpt(sub, perSub));
    return excerpt(out.join('\n'), budget);
  }
  // Compendium-style sheet with many ### entries: preview the first three and list the remaining headings.
  const preview = subs.slice(0, 3);
  const restTitles = subs
    .slice(3)
    .map((sub) =>
      sub
        .split(/\r?\n/u, 1)[0]!
        .replace(/^###\s+/u, '')
        .trim()
    )
    .filter(Boolean);
  const restLine = restTitles.length ? `외 항목: ${restTitles.join(', ')}` : '';
  const restBudget = restLine
    ? Math.min(Math.floor(left * 0.45), countTextTokens(restLine) + 2)
    : 0;
  const previewBudget = Math.max(12, left - restBudget);
  const perPreview = Math.max(10, Math.floor(previewBudget / preview.length));
  for (const sub of preview) out.push(excerpt(sub, perPreview));
  if (restLine && restBudget >= 8) out.push(excerpt(restLine, restBudget));
  return excerpt(out.join('\n'), budget);
}

// Keep the title and summary in their existing question fields. Preserve aliases,
// deduplicated scene brief cues, multi-subheading structure, and relations within 160 tokens.
export function entityJudgmentText(
  text: string,
  meta?: { title?: string; description?: string }
): string {
  const cacheKey = `${meta?.title ?? ''}\0${meta?.description ?? ''}\0${text}`;
  const cached = entityJudgmentCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const store = (result: string) => {
    if (entityJudgmentCache.size >= ENTITY_JUDGMENT_CACHE_LIMIT) {
      const oldest = entityJudgmentCache.keys().next().value;
      if (oldest !== undefined) entityJudgmentCache.delete(oldest);
    }
    entityJudgmentCache.set(cacheKey, result);
    return result;
  };

  const excerpt = (value: string, limit: number) =>
    textTokenExcerpt(value, limit, { marker: '…' }).text;
  if (countTextTokens(text) <= ENTITY_JUDGMENT_CARD_TOKENS) return store(text);

  const parts = text.split(/(?=^## )/mu);
  const aliasLine = parts[0]
    ?.split(/\r?\n/u)
    .find((line) => line.startsWith('별칭:'))
    ?.trim();
  const aliasPrefix = aliasLine ? compactAliases(aliasLine, meta?.title) : '';
  const aliasCost = aliasPrefix ? countTextTokens(aliasPrefix + '\n') : 0;
  const remainingBudget = Math.max(48, ENTITY_JUDGMENT_CARD_TOKENS - aliasCost - 2);

  const titleNorm = meta?.title ? normalizeCardLine(meta.title) : '';
  const seenLines = new Set<string>();
  const seenTexts: string[] = [];
  if (meta?.description?.trim()) {
    const descNorm = normalizeCardLine(meta.description);
    if (descNorm) {
      seenLines.add(descNorm);
      if (descNorm.length >= 16) seenTexts.push(descNorm);
    }
  }

  const rawSections = parts
    .filter((part) => /^## (?:장면 브리프|상세 설정|기본 말투|관계)\r?\n/u.test(part))
    .slice(0, 4);
  const cleaned: { heading: string; body: string; tokens: number }[] = [];
  for (const part of rawSections) {
    const next = cleanEntityCardSection(part, seenLines, seenTexts, titleNorm);
    if (next) cleaned.push({ ...next, tokens: countTextTokens(`${next.heading}\n${next.body}`) });
  }
  if (!cleaned.length) {
    const body = excerpt(text, remainingBudget);
    const result = aliasPrefix && !body.startsWith('별칭:') ? `${aliasPrefix}\n${body}` : body;
    return store(
      countTextTokens(result) <= ENTITY_JUDGMENT_CARD_TOKENS
        ? result
        : excerpt(result, ENTITY_JUDGMENT_CARD_TOKENS)
    );
  }

  // Reallocate surplus tokens from short sections (e.g. concise brief / relations) to longer ones.
  const budgets = new Array<number>(cleaned.length).fill(0);
  const unassigned = new Set(cleaned.map((_, index) => index));
  let pool = remainingBudget;
  while (unassigned.size > 0) {
    const share = Math.max(20, Math.floor(pool / unassigned.size));
    let settledAny = false;
    for (const index of [...unassigned]) {
      if (cleaned[index]!.tokens <= share) {
        budgets[index] = cleaned[index]!.tokens;
        pool = Math.max(0, pool - cleaned[index]!.tokens);
        unassigned.delete(index);
        settledAny = true;
      }
    }
    if (!settledAny) {
      const equal = Math.max(20, Math.floor(pool / unassigned.size));
      for (const index of unassigned) budgets[index] = equal;
      break;
    }
  }

  const body = cleaned
    .map((sec, index) => fitEntitySection(sec.heading, sec.body, budgets[index]!))
    .join('\n');
  const combined = aliasPrefix ? `${aliasPrefix}\n${body}` : body;
  return store(
    countTextTokens(combined) <= ENTITY_JUDGMENT_CARD_TOKENS
      ? combined
      : excerpt(combined, ENTITY_JUDGMENT_CARD_TOKENS)
  );
}

type EntityNameLookup = ReadonlyMap<string, Pick<VisibleEntity, 'name' | 'kind'>>;

function visualOptions(
  workId: string,
  scene: SelectedVisualScene,
  entitiesById?: EntityNameLookup
) {
  const options: NarrativeVisualJevCandidate[] = [];
  // Interleave both ranked queues so a large CG collection leaves room for transitions.
  const { overflowCgs, overflowBackdrops } = scene;
  const limit = NATIVE_JEV_POLICY.visual.maxCandidates;
  const compact = (value: string, max: number) =>
    Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, max).join('');
  for (let i = 0; i < Math.max(overflowCgs.length, overflowBackdrops.length); i++) {
    for (const item of [overflowCgs[i], overflowBackdrops[i]]) {
      if (!item?.canonicalAlias || (item.role !== 'cg' && item.role !== 'background')) continue;
      const owner = item.entityId ? entitiesById?.get(item.entityId) : undefined;
      const entityName = owner && owner.kind !== 'location' ? owner.name : undefined;
      const locationName =
        (item.locationId ? entitiesById?.get(item.locationId)?.name : undefined) ??
        (owner?.kind === 'location' ? owner.name : undefined);
      const baseLabel = compact(item.event || item.alt || item.title || item.canonicalAlias, 72);
      const label =
        entityName && !baseLabel.toLowerCase().includes(entityName.toLowerCase())
          ? compact(`${entityName} · ${baseLabel}`, 72)
          : baseLabel;
      const details = new Set([
        ...item.tags,
        ...item.aliases,
        item.alt,
        item.title,
        item.description,
      ]);
      details.delete(baseLabel);
      details.delete(label);
      options.push({
        id: `visual:${workId}:${item.imageId}`,
        imageId: item.imageId,
        role: item.role,
        canonicalAlias: item.canonicalAlias,
        label,
        description: compact([...details].filter(Boolean).join(' · '), 240),
        ...(entityName ? { entityName } : {}),
        ...(locationName ? { locationName } : {}),
      });
      if (options.length >= limit) return options;
    }
  }
  return options;
}

type Options = {
  scene?: SelectedVisualScene;
  voice?: UnmatchedVoiceTagCandidates;
  entitiesById?: EntityNameLookup;
};

// Rank and cap *before* considering writer-only disclosures. A private image can
// otherwise displace a public cue, or a private example can fill a speaker's last
// slot, changing the questions even if the private item itself is filtered out.
export function freezeNativeJevOptions(workId: string, reader: Options, writer: Options) {
  const visual = reader.scene ? visualOptions(workId, reader.scene, reader.entitiesById) : [];
  const voice =
    reader.voice?.candidates.map((candidate) => ({
      id: `voice:${workId}:${candidate.entityId}:${sha256Hex(JSON.stringify(candidate.tags))}`,
      ...candidate,
    })) ?? [];
  const unavailable: string[] = [];
  if (visual.length && reader.scene !== writer.scene) {
    const overflow = new Map(
      [...(writer.scene?.overflowCgs ?? []), ...(writer.scene?.overflowBackdrops ?? [])].map(
        (item) => [item.imageId, item.canonicalAlias]
      )
    );
    for (const item of visual) {
      if (overflow.get(item.imageId) !== item.canonicalAlias) unavailable.push(item.id);
    }
  }
  if (voice.length && reader.voice !== writer.voice) {
    const full = new Set(
      writer.voice?.voices
        .filter((entry) => entry.seeds.length >= MAX_VOICE_SEEDS_PER_ENTITY)
        .map((entry) => entry.entityId)
    );
    for (const item of voice) {
      if (full.has(item.entityId)) unavailable.push(item.id);
    }
  }
  return {
    ...(visual.length ? { visualJevCandidates: visual } : {}),
    ...(voice.length
      ? { voiceJevCandidates: voice, voiceJevRemainingTokens: writer.voice!.remainingTokens }
      : {}),
    ...(unavailable.length ? { unavailableJevCandidateIds: unavailable } : {}),
  };
}

export function renderVisualJevOptions(items: readonly NarrativeVisualJevCandidate[]): string {
  if (!items.length) return '';
  return [
    '## 장면 그림 · 추가 참고 (선택 사항)',
    ...items.map((item) => `- {{img::${item.canonicalAlias}}} (${item.label})`),
  ].join('\n');
}

export function renderVoiceJevOptions(items: readonly NarrativeVoiceJevCandidate[]): string {
  if (!items.length) return '';
  return [
    '## 상황별 말투 참고 (선택)',
    ...items.map(({ entityName, tags, seed }) => {
      const title = seed.title.trim();
      const header = title
        ? `- **${entityName}** — ${title} (상황: ${tags.join(', ')})`
        : `- **${entityName}** (상황: ${tags.join(', ')})`;
      return `${header}\n  ${seed.textMd.trim().replace(/\r?\n/gu, '\n  ')}`;
    }),
  ].join('\n');
}

// Admit whole cues and examples in score order. Include headings and formatting
// in the Zone 5 limits, and charge the original examples to the shared voice cap.
export function createNativeJevBudget(narrative: FrozenNarrativeInput | undefined) {
  const unavailable = new Set(narrative?.unavailableJevCandidateIds);
  const visuals: NarrativeVisualJevCandidate[] = [];
  const voices: NarrativeVoiceJevCandidate[] = [];
  const { visual, voice } = NATIVE_JEV_POLICY;
  let remaining = Math.min(voice.maxTokens, narrative?.voiceJevRemainingTokens ?? voice.maxTokens);
  return (item: NativeJevSupplement) => {
    if (unavailable.has(item.id)) return false;
    if ('imageId' in item) {
      if (visuals.filter((v) => v.role === item.role).length >= visual[item.role]) return false;
      if (renderVisualJevOptions([...visuals, item]).length > visual.maxChars) return false;
      visuals.push(item);
    } else {
      if (item.seed.tokens > remaining || item.seed.tokens > voice.maxSeedTokens) return false;
      if (voices.filter((v) => v.entityId === item.entityId).length >= voice.perSpeaker)
        return false;
      if (countTextTokens(renderVoiceJevOptions([...voices, item])) > voice.maxTokens) return false;
      voices.push(item);
      remaining -= item.seed.tokens;
    }
    return true;
  };
}
