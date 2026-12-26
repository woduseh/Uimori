export const BGM_PROVIDERS = ['jamendo', 'youtube'] as const;
export type BgmProvider = (typeof BGM_PROVIDERS)[number];

export const BGM_PROVIDER_MODES = [
  'youtube-then-jamendo',
  'jamendo-then-youtube',
  'jamendo',
  'youtube',
] as const;
export type BgmProviderMode = (typeof BGM_PROVIDER_MODES)[number];

export const BGM_VOCAL_MODES = ['instrumental', 'any'] as const;
export type BgmVocalMode = (typeof BGM_VOCAL_MODES)[number];

export const BGM_TEMPOS = ['slow', 'medium', 'fast'] as const;
export type BgmTempo = (typeof BGM_TEMPOS)[number];

export const BGM_MAX_BLOCKED_TRACKS = 300;
export const BGM_MAX_CANDIDATES = 8;
export const BGM_MAX_MIN_TURNS = 10;

export type BgmTrack = {
  key: string;
  provider: BgmProvider;
  trackId: string;
  title: string;
  artist: string;
  durationSec: number | null;
  thumbnailUrl?: string | null;
  externalUrl: string;
  tags?: string[];
  licenseUrl?: string | null;
};

export type BgmBlockedTrack = {
  key: string;
  provider: BgmProvider;
  trackId: string;
  title: string;
  artist: string;
  blockedAt: string;
};

export type BgmSettings = {
  revision: number;
  enabled: boolean;
  providerMode: BgmProviderMode;
  preferWorkBgm: boolean;
  vocalMode: BgmVocalMode;
  minTurnsBetweenAutoChanges: number;
  blockedTracks: BgmBlockedTrack[];
};

export type BgmCredentialStatus = {
  configured: boolean;
  revision: number;
};

export type BgmSettingsView = BgmSettings & {
  credentials: Record<BgmProvider, BgmCredentialStatus>;
};

export type ChatBgmStatus = 'idle' | 'selecting' | 'playing' | 'silent' | 'error';

export type ChatBgmState = {
  chatId: string;
  revision: number;
  status: ChatBgmStatus;
  enabled: boolean | null;
  providerOverride: BgmProviderMode | null;
  locked: boolean;
  sourceId: string | null;
  turnsSinceChange: number;
  currentTrack: BgmTrack | null;
  candidates: BgmTrack[];
  mood: string | null;
  reason: string | null;
  error: string | null;
  updatedAt: string;
};

export type BgmMoodBrief = {
  mood: string;
  reason: string;
  genre: string;
  tempo: BgmTempo;
  vocal: BgmVocalMode;
  jamendoTags: string[];
  youtubeQueries: string[];
};

export type BgmDirectorDecision =
  | { action: 'keep'; reason?: string }
  | { action: 'silence'; reason: string }
  | { action: 'change'; brief: BgmMoodBrief };

export type BgmRerankDecision = {
  rankedIndices: number[];
  reason?: string;
};

export function isBgmProvider(value: unknown): value is BgmProvider {
  return value === 'jamendo' || value === 'youtube';
}

export function isBgmProviderMode(value: unknown): value is BgmProviderMode {
  return typeof value === 'string' && (BGM_PROVIDER_MODES as readonly string[]).includes(value);
}

export function isBgmVocalMode(value: unknown): value is BgmVocalMode {
  return value === 'instrumental' || value === 'any';
}

export function bgmTrackKey(provider: BgmProvider, trackId: string): string {
  return `${provider}:${trackId.trim()}`;
}

export function defaultBgmSettings(): BgmSettings {
  return {
    revision: 0,
    enabled: false,
    providerMode: 'youtube-then-jamendo',
    preferWorkBgm: true,
    vocalMode: 'instrumental',
    minTurnsBetweenAutoChanges: 2,
    blockedTracks: [],
  };
}

export function emptyChatBgmState(chatId: string, now = new Date(0).toISOString()): ChatBgmState {
  return {
    chatId,
    revision: 0,
    status: 'idle',
    enabled: null,
    providerOverride: null,
    locked: false,
    sourceId: null,
    turnsSinceChange: 0,
    currentTrack: null,
    candidates: [],
    mood: null,
    reason: null,
    error: null,
    updatedAt: now,
  };
}

export function resolveBgmProviderOrder(
  mode: BgmProviderMode,
  configured: Readonly<Record<BgmProvider, boolean>>
): BgmProvider[] {
  const desired: BgmProvider[] =
    mode === 'jamendo'
      ? ['jamendo']
      : mode === 'youtube'
        ? ['youtube']
        : mode === 'jamendo-then-youtube'
          ? ['jamendo', 'youtube']
          : ['youtube', 'jamendo'];
  return desired.filter((provider) => configured[provider]);
}

export function jamendoStreamPath(trackId: string): string {
  return `/api/bgm/stream/jamendo/${encodeURIComponent(trackId)}`;
}

export function youtubeEmbedUrl(videoId: string, origin?: string): string {
  const params = new URLSearchParams({
    enablejsapi: '1',
    playsinline: '1',
    rel: '0',
    modestbranding: '1',
    iv_load_policy: '3',
  });
  if (origin) params.set('origin', origin);
  return `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?${params.toString()}`;
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/iu);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {}
  }
  return null;
}

function cleanString(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/gu, ' ').trim().slice(0, maxLength);
}

function cleanStringList(value: unknown, maxItems: number, maxItemLength: number): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[,;/]+/u)
      : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    const cleaned = cleanString(item, maxItemLength);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
    if (result.length >= maxItems) break;
  }
  return result;
}

export function normalizeJamendoTag(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32);
}

export function parseBgmDirectorResponse(
  raw: string,
  defaultVocal: BgmVocalMode = 'instrumental'
): BgmDirectorDecision | null {
  const obj = extractJsonObject(raw);
  if (!obj) return null;
  const action = cleanString(obj.action, 20).toLowerCase();
  if (action === 'keep') {
    const reason = cleanString(obj.reason, 160);
    return reason ? { action: 'keep', reason } : { action: 'keep' };
  }
  if (action === 'silence' || action === 'stop' || action === 'off') {
    const reason = cleanString(obj.reason, 160) || '정적이 어울리는 장면';
    return { action: 'silence', reason };
  }
  if (action !== 'change' && action !== 'play' && action !== 'switch') return null;

  const mood = cleanString(obj.mood, 80);
  const genre = cleanString(obj.genre, 80);
  const reason = cleanString(obj.reason, 160) || mood || genre || '장면 분위기에 맞춘 선곡';
  const rawTempo = cleanString(obj.tempo, 16).toLowerCase();
  const tempo: BgmTempo = rawTempo === 'slow' || rawTempo === 'fast' ? rawTempo : 'medium';
  const rawVocal = cleanString(obj.vocal, 20).toLowerCase();
  const vocal: BgmVocalMode =
    rawVocal === 'any' || rawVocal === 'vocal'
      ? 'any'
      : rawVocal === 'instrumental'
        ? 'instrumental'
        : defaultVocal;

  const jamendoTags = cleanStringList(obj.jamendoTags, 5, 32)
    .map(normalizeJamendoTag)
    .filter((tag) => tag.length >= 2);
  const youtubeQueries = cleanStringList(obj.youtubeQueries, 3, 120);

  if (jamendoTags.length === 0 && youtubeQueries.length === 0) {
    const fallbackTerms = cleanStringList(`${genre},${mood}`, 3, 32)
      .map(normalizeJamendoTag)
      .filter((tag) => tag.length >= 2);
    if (fallbackTerms.length === 0 && !mood && !genre) return null;
    if (fallbackTerms.length > 0) jamendoTags.push(...fallbackTerms);
    const fallbackQuery = `${mood || genre} bgm instrumental`.trim();
    if (fallbackQuery) youtubeQueries.push(fallbackQuery);
  }

  return {
    action: 'change',
    brief: {
      mood: mood || genre || 'ambient',
      reason,
      genre: genre || 'cinematic',
      tempo,
      vocal,
      jamendoTags: jamendoTags.length > 0 ? jamendoTags : ['ambient', 'cinematic'],
      youtubeQueries:
        youtubeQueries.length > 0
          ? youtubeQueries
          : [`${mood || genre || 'cinematic ambient'} bgm instrumental`],
    },
  };
}

export function parseBgmRerankResponse(
  raw: string,
  candidateCount: number
): BgmRerankDecision | null {
  if (candidateCount <= 0) return null;
  const obj = extractJsonObject(raw);
  if (!obj) return null;
  const indicesSource = Array.isArray(obj.rankedIndices)
    ? obj.rankedIndices
    : Array.isArray(obj.order)
      ? obj.order
      : typeof obj.bestIndex === 'number'
        ? [obj.bestIndex]
        : [];
  const rankedIndices: number[] = [];
  const seen = new Set<number>();
  for (const item of indicesSource) {
    const num = typeof item === 'number' ? item : Number(item);
    if (!Number.isInteger(num) || num < 0 || num >= candidateCount || seen.has(num)) continue;
    seen.add(num);
    rankedIndices.push(num);
  }
  if (rankedIndices.length === 0) return null;
  const reason = cleanString(obj.reason, 160);
  return { rankedIndices, ...(reason ? { reason } : {}) };
}
