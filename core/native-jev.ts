import type {
  FrozenNarrativeInput,
  NarrativeVisualJevCandidate,
  NarrativeVoiceJevCandidate,
} from './entity-projection.js';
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
// stays local even when a package batch remaps the question IDs.
export function supplementJudgmentInstructions(item: NativeJevSupplement, id: string): Json {
  if ('imageId' in item) {
    return {
      task: NATIVE_JEV_POLICY.visual.task,
      entry: { id, role: item.role, title: item.label, description: item.description },
    };
  }
  return {
    task: NATIVE_JEV_POLICY.voice.task,
    entry: { entityName: item.entityName, tags: item.tags },
  };
}

// Keep the title and summary in their existing question fields. Preserve aliases
// and scene brief cues alongside the material beyond the summary even on long sheets.
export function entityJudgmentText(text: string): string {
  const excerpt = (value: string, limit: number) =>
    textTokenExcerpt(value, limit, { marker: '…' }).text;
  if (countTextTokens(text) <= 160) return text;
  const parts = text.split(/(?=^## )/mu);
  const aliasLine = parts[0]
    ?.split(/\r?\n/u)
    .find((line) => line.startsWith('별칭:'))
    ?.trim();
  const aliasPrefix = aliasLine ? excerpt(aliasLine, 24) : '';
  const remainingBudget = aliasPrefix ? 136 : 156;
  const sections = parts
    .filter((part) => /^## (?:장면 브리프|상세 설정|기본 말투|관계)\r?\n/u.test(part))
    .slice(0, 4);
  if (!sections.length) {
    const body = excerpt(text, remainingBudget);
    return aliasPrefix && !body.startsWith('별칭:') ? `${aliasPrefix}\n${body}` : body;
  }
  const perSection = Math.max(24, Math.floor(remainingBudget / sections.length));
  const body = sections.map((part) => excerpt(part.trim(), perSection)).join('\n');
  return aliasPrefix ? `${aliasPrefix}\n${body}` : body;
}

function visualOptions(workId: string, scene: SelectedVisualScene) {
  const options: NarrativeVisualJevCandidate[] = [];
  // Interleave both ranked queues so a large CG collection leaves room for transitions.
  const { overflowCgs, overflowBackdrops } = scene;
  const limit = NATIVE_JEV_POLICY.visual.maxCandidates;
  const compact = (value: string, limit: number) =>
    Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, limit).join('');
  for (let i = 0; i < Math.max(overflowCgs.length, overflowBackdrops.length); i++) {
    for (const item of [overflowCgs[i], overflowBackdrops[i]]) {
      if (!item?.canonicalAlias || (item.role !== 'cg' && item.role !== 'background')) continue;
      const label = compact(item.event || item.alt || item.title || item.canonicalAlias, 72);
      const details = new Set([
        ...item.tags,
        ...item.aliases,
        item.alt,
        item.title,
        item.description,
      ]);
      details.delete(label);
      options.push({
        id: `visual:${workId}:${item.imageId}`,
        imageId: item.imageId,
        role: item.role,
        canonicalAlias: item.canonicalAlias,
        label,
        description: compact([...details].filter(Boolean).join(' · '), 240),
      });
      if (options.length >= limit) return options;
    }
  }
  return options;
}

type Options = {
  scene?: SelectedVisualScene;
  voice?: UnmatchedVoiceTagCandidates;
};

// Rank and cap *before* considering writer-only disclosures. A private image can
// otherwise displace a public cue, or a private example can fill a speaker's last
// slot, changing the questions even if the private item itself is filtered out.
export function freezeNativeJevOptions(workId: string, reader: Options, writer: Options) {
  const visual = reader.scene ? visualOptions(workId, reader.scene) : [];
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
    ...items.map(
      ({ entityName, tags, seed }) =>
        `- **${entityName}** (상황: ${tags.join(', ')})\n  ${seed.textMd.trim().replace(/\r?\n/gu, '\n  ')}`
    ),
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
