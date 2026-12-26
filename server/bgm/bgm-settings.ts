import type { DatabaseSync } from 'node:sqlite';
import {
  BGM_MAX_BLOCKED_TRACKS,
  BGM_MAX_CANDIDATES,
  BGM_MAX_MIN_TURNS,
  bgmTrackKey,
  defaultBgmSettings,
  emptyChatBgmState,
  isBgmProvider,
  isBgmProviderMode,
  isBgmVocalMode,
  type BgmBlockedTrack,
  type BgmProvider,
  type BgmSettings,
  type BgmSettingsView,
  type BgmTrack,
  type ChatBgmState,
} from '../../core/bgm.js';
import type { BlockBgmTrack, SaveBgmCredential, UpdateBgmSettings } from '#contracts';
import { AppError } from '../app-errors.js';
import { apiKey, type CredentialStore } from '../providers/credentials.js';
import type { Store } from '../store.js';

export const BGM_SETTINGS_KEY = 'bgm-settings';
export const BGM_CACHE_KEY = 'bgm-search-cache';
export const BGM_CHAT_STATE_PREFIX = 'chat-bgm-state:';

export const BGM_CREDENTIAL_IDS: Record<BgmProvider, string> = {
  jamendo: 'bgm:jamendo',
  youtube: 'bgm:youtube',
};

function sanitizeTrack(raw: unknown): BgmTrack | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!isBgmProvider(obj.provider)) return null;
  const trackId = typeof obj.trackId === 'string' ? obj.trackId.trim() : '';
  if (!trackId) return null;
  const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 300) : '';
  const artist = typeof obj.artist === 'string' ? obj.artist.trim().slice(0, 200) : '';
  const durationSec =
    typeof obj.durationSec === 'number' && Number.isInteger(obj.durationSec) && obj.durationSec >= 0
      ? obj.durationSec
      : null;
  const externalUrl =
    typeof obj.externalUrl === 'string' ? obj.externalUrl.trim().slice(0, 1000) : '';
  if (!externalUrl) return null;
  const thumbnailUrl =
    typeof obj.thumbnailUrl === 'string' && obj.thumbnailUrl.trim()
      ? obj.thumbnailUrl.trim().slice(0, 1000)
      : null;
  const licenseUrl =
    typeof obj.licenseUrl === 'string' && obj.licenseUrl.trim()
      ? obj.licenseUrl.trim().slice(0, 1000)
      : null;
  const tags = Array.isArray(obj.tags)
    ? obj.tags
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .map((t) => t.trim().slice(0, 64))
        .slice(0, 20)
    : undefined;
  return {
    key: bgmTrackKey(obj.provider, trackId),
    provider: obj.provider,
    trackId,
    title: title || trackId,
    artist: artist || (obj.provider === 'youtube' ? 'YouTube' : 'Jamendo'),
    durationSec,
    thumbnailUrl,
    externalUrl,
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(licenseUrl ? { licenseUrl } : {}),
  };
}

function sanitizeBlockedTrack(raw: unknown): BgmBlockedTrack | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!isBgmProvider(obj.provider)) return null;
  const trackId = typeof obj.trackId === 'string' ? obj.trackId.trim() : '';
  if (!trackId) return null;
  return {
    key: bgmTrackKey(obj.provider, trackId),
    provider: obj.provider,
    trackId,
    title: (typeof obj.title === 'string' ? obj.title.trim() : '').slice(0, 300) || trackId,
    artist: (typeof obj.artist === 'string' ? obj.artist.trim() : '').slice(0, 200),
    blockedAt:
      typeof obj.blockedAt === 'string' && obj.blockedAt.trim()
        ? obj.blockedAt
        : new Date(0).toISOString(),
  };
}

export function bgmSettings(db: DatabaseSync): BgmSettings {
  const defaults = defaultBgmSettings();
  const row = db.prepare('SELECT value FROM app_metadata WHERE key=?').get(BGM_SETTINGS_KEY);
  if (!row) return defaults;
  let stored: Partial<BgmSettings>;
  try {
    stored = JSON.parse(String(row.value)) as Partial<BgmSettings>;
  } catch {
    return defaults;
  }
  const blockedRaw = Array.isArray(stored.blockedTracks) ? stored.blockedTracks : [];
  const seenBlocked = new Set<string>();
  const blockedTracks: BgmBlockedTrack[] = [];
  for (const item of blockedRaw) {
    const clean = sanitizeBlockedTrack(item);
    if (!clean || seenBlocked.has(clean.key)) continue;
    seenBlocked.add(clean.key);
    blockedTracks.push(clean);
    if (blockedTracks.length >= BGM_MAX_BLOCKED_TRACKS) break;
  }
  const minTurns =
    typeof stored.minTurnsBetweenAutoChanges === 'number' &&
    Number.isInteger(stored.minTurnsBetweenAutoChanges) &&
    stored.minTurnsBetweenAutoChanges >= 0 &&
    stored.minTurnsBetweenAutoChanges <= BGM_MAX_MIN_TURNS
      ? stored.minTurnsBetweenAutoChanges
      : defaults.minTurnsBetweenAutoChanges;

  return {
    revision:
      typeof stored.revision === 'number' &&
      Number.isInteger(stored.revision) &&
      stored.revision >= 0
        ? stored.revision
        : 0,
    enabled: stored.enabled === true,
    providerMode: isBgmProviderMode(stored.providerMode)
      ? stored.providerMode
      : defaults.providerMode,
    preferWorkBgm: stored.preferWorkBgm !== false,
    vocalMode: isBgmVocalMode(stored.vocalMode) ? stored.vocalMode : defaults.vocalMode,
    minTurnsBetweenAutoChanges: minTurns,
    blockedTracks,
  };
}

export function bgmSettingsView(store: Store, credentials: CredentialStore): BgmSettingsView {
  return {
    ...bgmSettings(store.db),
    credentials: {
      jamendo: credentials.status(BGM_CREDENTIAL_IDS.jamendo),
      youtube: credentials.status(BGM_CREDENTIAL_IDS.youtube),
    },
  };
}

function writeBgmSettings(store: Store, next: BgmSettings): void {
  store.db
    .prepare(
      'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
    )
    .run(BGM_SETTINGS_KEY, JSON.stringify(next));
}

export function saveBgmSettings(
  store: Store,
  credentials: CredentialStore,
  input: UpdateBgmSettings
): BgmSettingsView {
  store.transaction(() => {
    const previous = bgmSettings(store.db);
    if (input.expectedRevision !== undefined && previous.revision !== input.expectedRevision) {
      throw new AppError(409, 'REVISION_CONFLICT');
    }
    const next: BgmSettings = {
      revision: previous.revision + 1,
      enabled: input.enabled ?? previous.enabled,
      providerMode: input.providerMode ?? previous.providerMode,
      preferWorkBgm: input.preferWorkBgm ?? previous.preferWorkBgm,
      vocalMode: input.vocalMode ?? previous.vocalMode,
      minTurnsBetweenAutoChanges:
        input.minTurnsBetweenAutoChanges ?? previous.minTurnsBetweenAutoChanges,
      blockedTracks: previous.blockedTracks,
    };
    writeBgmSettings(store, next);
  });
  store.invalidated('settings');
  return bgmSettingsView(store, credentials);
}

export function saveBgmCredential(
  store: Store,
  credentials: CredentialStore,
  input: SaveBgmCredential
): { provider: BgmProvider; configured: boolean; revision: number } {
  const credentialId = BGM_CREDENTIAL_IDS[input.provider];
  const value = apiKey(input.apiKey);
  store.transaction(() => {
    credentials.set(credentialId, value, input.expectedRevision);
  });
  store.invalidated('settings');
  const status = credentials.status(credentialId);
  return { provider: input.provider, ...status };
}

export function blockBgmTrack(
  store: Store,
  credentials: CredentialStore,
  input: BlockBgmTrack
): BgmSettingsView {
  store.transaction(() => {
    const previous = bgmSettings(store.db);
    const key = bgmTrackKey(input.provider, input.trackId);
    const entry: BgmBlockedTrack = {
      key,
      provider: input.provider,
      trackId: input.trackId.trim(),
      title: input.title?.trim().slice(0, 300) || input.trackId.trim(),
      artist: input.artist?.trim().slice(0, 200) || '',
      blockedAt: new Date().toISOString(),
    };
    const filtered = previous.blockedTracks.filter((item) => item.key !== key);
    const blockedTracks = [entry, ...filtered].slice(0, BGM_MAX_BLOCKED_TRACKS);
    writeBgmSettings(store, {
      ...previous,
      revision: previous.revision + 1,
      blockedTracks,
    });
  });
  store.invalidated('settings');
  return bgmSettingsView(store, credentials);
}

export function unblockBgmTrack(
  store: Store,
  credentials: CredentialStore,
  provider: BgmProvider,
  trackId: string
): BgmSettingsView {
  store.transaction(() => {
    const previous = bgmSettings(store.db);
    const key = bgmTrackKey(provider, trackId);
    const blockedTracks = previous.blockedTracks.filter((item) => item.key !== key);
    if (blockedTracks.length === previous.blockedTracks.length) return;
    writeBgmSettings(store, {
      ...previous,
      revision: previous.revision + 1,
      blockedTracks,
    });
  });
  store.invalidated('settings');
  return bgmSettingsView(store, credentials);
}

export function blockedTrackKeySet(settings: BgmSettings): Set<string> {
  return new Set(settings.blockedTracks.map((item) => item.key));
}

export function chatBgmStateKey(chatId: string): string {
  return `${BGM_CHAT_STATE_PREFIX}${chatId}`;
}

export function readChatBgmState(db: DatabaseSync, chatId: string): ChatBgmState {
  const row = db.prepare('SELECT value FROM app_metadata WHERE key=?').get(chatBgmStateKey(chatId));
  if (!row) return emptyChatBgmState(chatId);
  let stored: Partial<ChatBgmState>;
  try {
    stored = JSON.parse(String(row.value)) as Partial<ChatBgmState>;
  } catch {
    return emptyChatBgmState(chatId);
  }
  const currentTrack = sanitizeTrack(stored.currentTrack);
  const candidatesRaw = Array.isArray(stored.candidates) ? stored.candidates : [];
  const seen = new Set<string>();
  const candidates: BgmTrack[] = [];
  for (const item of candidatesRaw) {
    const clean = sanitizeTrack(item);
    if (!clean || seen.has(clean.key)) continue;
    seen.add(clean.key);
    candidates.push(clean);
    if (candidates.length >= BGM_MAX_CANDIDATES) break;
  }
  if (currentTrack && !seen.has(currentTrack.key)) {
    candidates.unshift(currentTrack);
    if (candidates.length > BGM_MAX_CANDIDATES) candidates.pop();
  }
  const status =
    stored.status === 'selecting' ||
    stored.status === 'playing' ||
    stored.status === 'silent' ||
    stored.status === 'error'
      ? stored.status
      : 'idle';
  return {
    chatId,
    revision:
      typeof stored.revision === 'number' &&
      Number.isInteger(stored.revision) &&
      stored.revision >= 0
        ? stored.revision
        : 0,
    status,
    enabled: typeof stored.enabled === 'boolean' ? stored.enabled : null,
    providerOverride: isBgmProviderMode(stored.providerOverride) ? stored.providerOverride : null,
    locked: stored.locked === true,
    sourceId: typeof stored.sourceId === 'string' && stored.sourceId ? stored.sourceId : null,
    turnsSinceChange:
      typeof stored.turnsSinceChange === 'number' &&
      Number.isInteger(stored.turnsSinceChange) &&
      stored.turnsSinceChange >= 0
        ? stored.turnsSinceChange
        : 0,
    currentTrack,
    candidates,
    mood: typeof stored.mood === 'string' && stored.mood.trim() ? stored.mood.trim() : null,
    reason: typeof stored.reason === 'string' && stored.reason.trim() ? stored.reason.trim() : null,
    error: typeof stored.error === 'string' && stored.error.trim() ? stored.error.trim() : null,
    updatedAt:
      typeof stored.updatedAt === 'string' && stored.updatedAt
        ? stored.updatedAt
        : new Date(0).toISOString(),
  };
}

export function writeChatBgmState(db: DatabaseSync, state: ChatBgmState): ChatBgmState {
  db.prepare(
    'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).run(chatBgmStateKey(state.chatId), JSON.stringify(state));
  return state;
}

export function deleteChatBgmState(db: DatabaseSync, chatId: string): void {
  db.prepare('DELETE FROM app_metadata WHERE key=?').run(chatBgmStateKey(chatId));
}
