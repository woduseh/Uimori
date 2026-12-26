import type { DatabaseSync } from 'node:sqlite';
import {
  BGM_MAX_CANDIDATES,
  bgmTrackKey,
  normalizeJamendoTag,
  type BgmMoodBrief,
  type BgmProvider,
  type BgmTempo,
  type BgmTrack,
  type BgmVocalMode,
} from '../../core/bgm.js';
import { BGM_CACHE_KEY } from './bgm-settings.js';

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 120;
const STREAM_URL_TTL_MS = 10 * 60 * 1000;
const MIN_JAMENDO_DURATION_SEC = 40;
const MIN_YOUTUBE_DURATION_SEC = 60;
const MAX_BGM_DURATION_SEC = 20 * 60; // 20 minutes: avoid 1-10 hour compilations

const YOUTUBE_NOISE_TITLE_RE =
  /\b(reaction|reacts|review|tutorial|lesson|how\s+to\s+play|karaoke|nightcore|sped\s*up|slowed\s*\+?\s*reverb|podcast|interview|unboxing|teaser|trailer|shorts?|live\s+concert|1\s*hour|2\s*hours?|3\s*hours?|10\s*hours?)\b/iu;
const YOUTUBE_VOCAL_NOISE_RE =
  /\b(official\s+music\s+video|official\s+mv|lyrics?\s+video|가사)\b/iu;

export type BgmFetch = typeof fetch;

export type BgmProviderSearchInput = {
  provider: BgmProvider;
  credential: string;
  brief: BgmMoodBrief;
  vocalMode: BgmVocalMode;
  signal?: AbortSignal;
};

export type BgmProviderSearchFn = (input: BgmProviderSearchInput) => Promise<BgmTrack[]>;

type CacheEntry = {
  key: string;
  cachedAt: number;
  tracks: BgmTrack[];
};

const jamendoStreamUrlCache = new Map<string, { url: string; expiresAt: number }>();

export function clearJamendoStreamCache(): void {
  jamendoStreamUrlCache.clear();
}

export function isSafeJamendoStreamUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'jamendo.com' || host.endsWith('.jamendo.com');
  } catch {
    return false;
  }
}

export function unescapeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/gu, '&')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&#(\d+);/gu, (_, code: string) => {
      const n = Number(code);
      return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    });
}

export function parseIso8601DurationSec(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = raw.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/u);
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  const total = hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) && total > 0 ? total : null;
}

function jamendoSpeedParam(tempo: BgmTempo): string | null {
  if (tempo === 'slow') return 'verylow+low';
  if (tempo === 'fast') return 'high+veryhigh';
  return null;
}

function readSearchCache(db: DatabaseSync): CacheEntry[] {
  const row = db.prepare('SELECT value FROM app_metadata WHERE key=?').get(BGM_CACHE_KEY);
  if (!row) return [];
  try {
    const parsed = JSON.parse(String(row.value));
    return Array.isArray(parsed) ? (parsed as CacheEntry[]) : [];
  } catch {
    return [];
  }
}

function writeSearchCache(db: DatabaseSync, entries: CacheEntry[]): void {
  db.prepare(
    'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).run(BGM_CACHE_KEY, JSON.stringify(entries.slice(0, CACHE_MAX_ENTRIES)));
}

export function readCachedBgmSearch(
  db: DatabaseSync,
  cacheKey: string,
  now = Date.now()
): BgmTrack[] | null {
  const entries = readSearchCache(db);
  const hit = entries.find(
    (entry) => entry.key === cacheKey && now - entry.cachedAt < CACHE_TTL_MS
  );
  return hit ? hit.tracks : null;
}

export function storeCachedBgmSearch(
  db: DatabaseSync,
  cacheKey: string,
  tracks: BgmTrack[],
  now = Date.now()
): void {
  if (tracks.length === 0) return;
  const existing = readSearchCache(db).filter(
    (entry) => entry.key !== cacheKey && now - entry.cachedAt < CACHE_TTL_MS
  );
  existing.unshift({ key: cacheKey, cachedAt: now, tracks: tracks.slice(0, BGM_MAX_CANDIDATES) });
  writeSearchCache(db, existing);
}

export function buildSearchCacheKey(
  provider: BgmProvider,
  brief: BgmMoodBrief,
  vocalMode: BgmVocalMode
): string {
  const effectiveVocal = vocalMode === 'instrumental' ? 'instrumental' : brief.vocal;
  if (provider === 'jamendo') {
    const tags = brief.jamendoTags
      .map(normalizeJamendoTag)
      .filter(Boolean)
      .sort()
      .slice(0, 4)
      .join('+');
    return `jamendo:${effectiveVocal}:${brief.tempo}:${tags || 'ambient'}`;
  }
  const query = (brief.youtubeQueries[0] ?? brief.mood).toLowerCase().replace(/\s+/gu, ' ').trim();
  return `youtube:${effectiveVocal}:${query}`;
}

async function queryJamendoOnce(
  clientId: string,
  params: { tags: string[]; vocal: BgmVocalMode; speed?: string | null },
  fetchImpl: BgmFetch,
  signal?: AbortSignal
): Promise<BgmTrack[]> {
  const url = new URL('https://api.jamendo.com/v3.0/tracks/');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('format', 'json');
  url.searchParams.set('limit', '14');
  url.searchParams.set('include', 'musicinfo');
  url.searchParams.set('audioformat', 'mp32');
  url.searchParams.set('order', 'popularity_week');
  if (params.vocal === 'instrumental') {
    url.searchParams.set('vocalinstrumental', 'instrumental');
  }
  if (params.tags.length > 0) {
    url.searchParams.set('fuzzytags', params.tags.join('+'));
  }
  if (params.speed) {
    url.searchParams.set('speed', params.speed);
  }

  const response = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) {
    throw new Error(`JAMENDO_HTTP_${response.status}`);
  }
  const payload = (await response.json()) as {
    headers?: { status?: string; code?: number; error_message?: string };
    results?: Array<{
      id?: string;
      name?: string;
      artist_name?: string;
      duration?: number;
      image?: string;
      shareurl?: string;
      audio?: string;
      license_ccurl?: string;
      musicinfo?: {
        tags?: { genres?: string[]; instruments?: string[]; vartags?: string[] };
      };
    }>;
  };
  if (payload.headers?.status === 'failed') {
    throw new Error(`JAMENDO_API_ERROR:${payload.headers.code ?? 'unknown'}`);
  }
  const results = Array.isArray(payload.results) ? payload.results : [];
  const tracks: BgmTrack[] = [];
  const now = Date.now();
  for (const item of results) {
    const trackId = String(item.id ?? '').trim();
    if (!/^\d{1,16}$/u.test(trackId)) continue;
    const durationSec =
      typeof item.duration === 'number' && Number.isFinite(item.duration)
        ? Math.round(item.duration)
        : null;
    if (
      durationSec !== null &&
      (durationSec < MIN_JAMENDO_DURATION_SEC || durationSec > MAX_BGM_DURATION_SEC)
    ) {
      continue;
    }
    const streamUrl = typeof item.audio === 'string' ? item.audio.trim() : '';
    if (!streamUrl || !isSafeJamendoStreamUrl(streamUrl)) continue;
    jamendoStreamUrlCache.set(trackId, { url: streamUrl, expiresAt: now + STREAM_URL_TTL_MS });

    const tagBag = [
      ...(item.musicinfo?.tags?.genres ?? []),
      ...(item.musicinfo?.tags?.instruments ?? []),
      ...(item.musicinfo?.tags?.vartags ?? []),
    ]
      .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      .slice(0, 12);
    tracks.push({
      key: bgmTrackKey('jamendo', trackId),
      provider: 'jamendo',
      trackId,
      title: (item.name ?? '').trim().slice(0, 300) || `Jamendo #${trackId}`,
      artist: (item.artist_name ?? '').trim().slice(0, 200) || 'Jamendo',
      durationSec,
      thumbnailUrl: typeof item.image === 'string' && item.image.trim() ? item.image.trim() : null,
      externalUrl:
        typeof item.shareurl === 'string' && item.shareurl.trim()
          ? item.shareurl.trim()
          : `https://www.jamendo.com/track/${trackId}`,
      ...(tagBag.length > 0 ? { tags: tagBag } : {}),
      ...(typeof item.license_ccurl === 'string' && item.license_ccurl.trim()
        ? { licenseUrl: item.license_ccurl.trim() }
        : {}),
    });
  }
  return tracks;
}

export async function searchJamendoTracks(
  clientId: string,
  brief: BgmMoodBrief,
  vocalMode: BgmVocalMode,
  options: { fetchImpl?: BgmFetch; signal?: AbortSignal } = {}
): Promise<BgmTrack[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const effectiveVocal = vocalMode === 'instrumental' ? 'instrumental' : brief.vocal;
  const cleanTags = brief.jamendoTags
    .map(normalizeJamendoTag)
    .filter((tag) => tag.length >= 2)
    .slice(0, 4);
  const attempts: { tags: string[]; speed: string | null }[] = [];
  if (cleanTags.length > 0) {
    attempts.push({ tags: cleanTags.slice(0, 3), speed: jamendoSpeedParam(brief.tempo) });
    if (cleanTags.length > 1) {
      attempts.push({ tags: cleanTags.slice(0, 2), speed: null });
    }
    attempts.push({ tags: [cleanTags[0]!], speed: null });
  }
  attempts.push({ tags: ['ambient'], speed: null });

  const collected: BgmTrack[] = [];
  const seen = new Set<string>();
  for (const attempt of attempts) {
    const batch = await queryJamendoOnce(
      clientId,
      { tags: attempt.tags, vocal: effectiveVocal, speed: attempt.speed },
      fetchImpl,
      options.signal
    );
    for (const track of batch) {
      if (seen.has(track.key)) continue;
      seen.add(track.key);
      collected.push(track);
      if (collected.length >= BGM_MAX_CANDIDATES) return collected;
    }
    if (collected.length >= 4) break;
  }
  return collected;
}

export async function resolveJamendoStreamUrl(
  clientId: string,
  trackId: string,
  options: { fetchImpl?: BgmFetch; signal?: AbortSignal } = {}
): Promise<string | null> {
  if (!/^\d{1,16}$/u.test(trackId)) return null;
  const now = Date.now();
  const cached = jamendoStreamUrlCache.get(trackId);
  if (cached && cached.expiresAt > now) return cached.url;

  const fetchImpl = options.fetchImpl ?? fetch;
  const url = new URL('https://api.jamendo.com/v3.0/tracks/');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('format', 'json');
  url.searchParams.set('id', trackId);
  url.searchParams.set('audioformat', 'mp32');

  const response = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: options.signal,
  });
  if (!response.ok) return null;
  const payload = (await response.json()) as { results?: Array<{ audio?: string }> };
  const streamUrl = payload.results?.[0]?.audio?.trim();
  if (!streamUrl || !isSafeJamendoStreamUrl(streamUrl)) return null;
  jamendoStreamUrlCache.set(trackId, { url: streamUrl, expiresAt: now + STREAM_URL_TTL_MS });
  return streamUrl;
}

function normalizeYouTubeQuery(raw: string, vocal: BgmVocalMode): string {
  const trimmed = raw.replace(/\s+/gu, ' ').trim();
  if (!trimmed) return 'cinematic ambient bgm instrumental';
  if (
    vocal === 'instrumental' &&
    !/\b(instrumental|bgm|ost|soundtrack|ambient|piano|orchestral|lofi|lo-fi|score)\b/iu.test(
      trimmed
    )
  ) {
    return `${trimmed} instrumental bgm`;
  }
  return trimmed;
}

async function queryYouTubeOnce(
  apiKey: string,
  query: string,
  vocal: BgmVocalMode,
  fetchImpl: BgmFetch,
  signal?: AbortSignal
): Promise<BgmTrack[]> {
  const searchUrl = new URL('https://www.googleapis.com/youtube/v3/search');
  searchUrl.searchParams.set('part', 'snippet');
  searchUrl.searchParams.set('type', 'video');
  searchUrl.searchParams.set('videoEmbeddable', 'true');
  searchUrl.searchParams.set('videoCategoryId', '10');
  searchUrl.searchParams.set('maxResults', '12');
  searchUrl.searchParams.set('q', query);
  searchUrl.searchParams.set('key', apiKey);

  const searchRes = await fetchImpl(searchUrl.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!searchRes.ok) {
    throw new Error(`YOUTUBE_SEARCH_HTTP_${searchRes.status}`);
  }
  const searchPayload = (await searchRes.json()) as {
    items?: Array<{
      id?: { videoId?: string };
      snippet?: {
        title?: string;
        channelTitle?: string;
        liveBroadcastContent?: string;
        thumbnails?: { medium?: { url?: string }; default?: { url?: string } };
      };
    }>;
  };
  const items = Array.isArray(searchPayload.items) ? searchPayload.items : [];
  const videoIds = items
    .map((item) => item.id?.videoId?.trim() ?? '')
    .filter((id) => /^[A-Za-z0-9_-]{11}$/u.test(id));
  if (videoIds.length === 0) return [];

  const detailsUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
  detailsUrl.searchParams.set('part', 'snippet,contentDetails,status');
  detailsUrl.searchParams.set('id', videoIds.join(','));
  detailsUrl.searchParams.set('key', apiKey);

  const detailsRes = await fetchImpl(detailsUrl.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!detailsRes.ok) {
    throw new Error(`YOUTUBE_VIDEOS_HTTP_${detailsRes.status}`);
  }
  const detailsPayload = (await detailsRes.json()) as {
    items?: Array<{
      id?: string;
      snippet?: {
        title?: string;
        channelTitle?: string;
        liveBroadcastContent?: string;
        tags?: string[];
        thumbnails?: { medium?: { url?: string }; default?: { url?: string } };
      };
      contentDetails?: { duration?: string };
      status?: { embeddable?: boolean; privacyStatus?: string };
    }>;
  };
  const detailById = new Map(
    (detailsPayload.items ?? []).filter((d) => d.id).map((d) => [d.id!, d])
  );

  const tracks: BgmTrack[] = [];
  for (const videoId of videoIds) {
    const detail = detailById.get(videoId);
    if (!detail) continue;
    if (detail.status?.embeddable !== true) continue;
    if (detail.status?.privacyStatus && detail.status.privacyStatus !== 'public') continue;
    if (detail.snippet?.liveBroadcastContent && detail.snippet.liveBroadcastContent !== 'none') {
      continue;
    }
    const durationSec = parseIso8601DurationSec(detail.contentDetails?.duration);
    if (
      durationSec === null ||
      durationSec < MIN_YOUTUBE_DURATION_SEC ||
      durationSec > MAX_BGM_DURATION_SEC
    ) {
      continue;
    }
    const title = unescapeHtmlEntities(detail.snippet?.title ?? '')
      .trim()
      .slice(0, 300);
    const artist = unescapeHtmlEntities(detail.snippet?.channelTitle ?? '')
      .trim()
      .slice(0, 200);
    if (!title || YOUTUBE_NOISE_TITLE_RE.test(title)) continue;
    if (vocal === 'instrumental' && YOUTUBE_VOCAL_NOISE_RE.test(title)) continue;

    const thumbnailUrl =
      detail.snippet?.thumbnails?.medium?.url ??
      detail.snippet?.thumbnails?.default?.url ??
      `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
    const tags = Array.isArray(detail.snippet?.tags)
      ? detail.snippet.tags
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t) => t.trim().slice(0, 64))
          .slice(0, 10)
      : undefined;

    tracks.push({
      key: bgmTrackKey('youtube', videoId),
      provider: 'youtube',
      trackId: videoId,
      title,
      artist: artist || 'YouTube',
      durationSec,
      thumbnailUrl,
      externalUrl: `https://www.youtube.com/watch?v=${videoId}`,
      ...(tags && tags.length > 0 ? { tags } : {}),
    });
    if (tracks.length >= BGM_MAX_CANDIDATES) break;
  }
  return tracks;
}

export async function searchYouTubeTracks(
  apiKey: string,
  brief: BgmMoodBrief,
  vocalMode: BgmVocalMode,
  options: { fetchImpl?: BgmFetch; signal?: AbortSignal } = {}
): Promise<BgmTrack[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const effectiveVocal = vocalMode === 'instrumental' ? 'instrumental' : brief.vocal;
  const queries = brief.youtubeQueries
    .map((q) => normalizeYouTubeQuery(q, effectiveVocal))
    .filter(Boolean)
    .slice(0, 2);
  if (queries.length === 0) {
    queries.push(normalizeYouTubeQuery(`${brief.mood} ${brief.genre}`, effectiveVocal));
  }

  const collected: BgmTrack[] = [];
  const seen = new Set<string>();
  for (const query of queries) {
    const batch = await queryYouTubeOnce(apiKey, query, effectiveVocal, fetchImpl, options.signal);
    for (const track of batch) {
      if (seen.has(track.key)) continue;
      seen.add(track.key);
      collected.push(track);
      if (collected.length >= BGM_MAX_CANDIDATES) return collected;
    }
    if (collected.length >= 3) break;
  }
  return collected;
}

export async function searchBgmProvider(
  input: BgmProviderSearchInput,
  fetchImpl: BgmFetch = fetch
): Promise<BgmTrack[]> {
  if (input.provider === 'jamendo') {
    return searchJamendoTracks(input.credential, input.brief, input.vocalMode, {
      fetchImpl,
      signal: input.signal,
    });
  }
  return searchYouTubeTracks(input.credential, input.brief, input.vocalMode, {
    fetchImpl,
    signal: input.signal,
  });
}
