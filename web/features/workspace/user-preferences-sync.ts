import {
  personalWorkspaceEndpoints,
  type UpdateUserPreferences,
  type UserPreferences,
} from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import type { NativeFigureScale } from '../../../core/native-work.js';
import { callEndpoint } from '../../lib/api.js';
import { tryParseJson } from '../../lib/json.js';
import {
  readOptionalJson,
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import {
  emitPresentationSync,
  registerPresentationWriteObserver,
} from '../../lib/presentation-settings.js';
import { queryKeys } from '../../lib/query-client.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { normalizeReadability, READABILITY_STORAGE_KEY } from '../reader/reading-preferences.js';
import {
  type ReaderVisualDensityChoice,
  VISUAL_DENSITY_CHOICES,
  VISUAL_SCALE_CHOICES,
} from '../reader/visuals/visual-state.js';

type PreferencePatch = Omit<UpdateUserPreferences, 'expectedRevision'>;

const SYNC_DEBOUNCE_MS = 250;

let applyingRemote = false;
let latestServerRevision = 0;
let pendingPatch: PreferencePatch = {};
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let flushInFlight = false;
let onSyncedCallback: ((next: UserPreferences) => void) | undefined;

function readLocalExplicitSnapshot(): PreferencePatch {
  const snapshot: PreferencePatch = {};

  const rawReadability = readOptionalStorage('local', READABILITY_STORAGE_KEY);
  if (rawReadability !== null) {
    snapshot.readability = normalizeReadability(tryParseJson(rawReadability, null));
  }

  const rawLanguage = readOptionalStorage('local', storageKeys.readingLanguage);
  if (rawLanguage === 'translation' || rawLanguage === 'original') {
    snapshot.readingLanguage = rawLanguage;
  }

  const rawResponse = readOptionalStorage('local', storageKeys.responseDisplay);
  if (rawResponse === 'stream' || rawResponse === 'complete') {
    snapshot.responseDisplay = rawResponse;
  }

  const rawIllustrations = readOptionalStorage('local', storageKeys.illustrationsCollapsed);
  if (rawIllustrations === 'true' || rawIllustrations === 'false') {
    snapshot.illustrationsCollapsed = rawIllustrations === 'true';
  }

  const rawDensity = readOptionalStorage('local', storageKeys.visualDensity);
  if (rawDensity && (VISUAL_DENSITY_CHOICES as readonly string[]).includes(rawDensity)) {
    snapshot.visualDensity = rawDensity as ReaderVisualDensityChoice;
  }

  const rawScale = readOptionalStorage('local', storageKeys.visualScale);
  if (rawScale && (VISUAL_SCALE_CHOICES as readonly string[]).includes(rawScale)) {
    snapshot.visualScale = rawScale as NativeFigureScale;
  }

  const rawWorkDesign = readOptionalStorage('local', storageKeys.workDesignEnabled);
  if (rawWorkDesign === 'true' || rawWorkDesign === 'false') {
    snapshot.workDesignEnabled = rawWorkDesign === 'true';
  }

  const rawFavorites = readOptionalStorage('local', storageKeys.favoriteThemes);
  if (rawFavorites !== null) {
    const parsed = tryParseJson(rawFavorites, null);
    if (Array.isArray(parsed)) {
      snapshot.favoriteThemes = parsed
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 64);
    }
  }

  const botTree = readOptionalJson('local', storageKeys.botTree, null) as {
    sort?: unknown;
    order?: unknown;
  } | null;
  if (botTree && typeof botTree === 'object') {
    if (botTree.sort === 'manual' || botTree.sort === 'recent') {
      snapshot.botTreeSort = botTree.sort;
    }
    if (Array.isArray(botTree.order) && botTree.order.length > 0) {
      snapshot.botTreeOrder = botTree.order
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 512);
    }
  }

  return snapshot;
}

function patchFromStorageWrite(key: string, value: string): PreferencePatch | null {
  switch (key) {
    case READABILITY_STORAGE_KEY:
      return { readability: normalizeReadability(tryParseJson(value, null)) };
    case storageKeys.readingLanguage:
      return value === 'translation' || value === 'original' ? { readingLanguage: value } : null;
    case storageKeys.responseDisplay:
      return value === 'stream' || value === 'complete' ? { responseDisplay: value } : null;
    case storageKeys.illustrationsCollapsed:
      return value === 'true' || value === 'false'
        ? { illustrationsCollapsed: value === 'true' }
        : null;
    case storageKeys.visualDensity:
      return (VISUAL_DENSITY_CHOICES as readonly string[]).includes(value)
        ? { visualDensity: value as ReaderVisualDensityChoice }
        : null;
    case storageKeys.visualScale:
      return (VISUAL_SCALE_CHOICES as readonly string[]).includes(value)
        ? { visualScale: value as NativeFigureScale }
        : null;
    case storageKeys.workDesignEnabled:
      return value === 'true' || value === 'false' ? { workDesignEnabled: value === 'true' } : null;
    case storageKeys.favoriteThemes: {
      const parsed = tryParseJson(value, null);
      if (!Array.isArray(parsed)) return null;
      return {
        favoriteThemes: parsed
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .slice(0, 64),
      };
    }
    default:
      return null;
  }
}

async function flushPendingPreferences() {
  if (flushInFlight) return;
  const keys = Object.keys(pendingPatch);
  if (!keys.length) return;
  const payload: PreferencePatch =
    latestServerRevision === 0 ? { ...readLocalExplicitSnapshot(), ...pendingPatch } : pendingPatch;
  pendingPatch = {};
  flushInFlight = true;
  try {
    const saved = await callEndpoint(personalWorkspaceEndpoints.updateUserPreferences, payload);
    latestServerRevision = Math.max(latestServerRevision, saved.revision);
    onSyncedCallback?.(saved);
  } catch {
    // Keep local preference changes even when offline or unauthenticated.
  } finally {
    flushInFlight = false;
    if (Object.keys(pendingPatch).length > 0) {
      scheduleFlush();
    }
  }
}

function scheduleFlush() {
  if (flushTimer !== undefined) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    void flushPendingPreferences();
  }, SYNC_DEBOUNCE_MS);
}

export function queueUserPreferencePatch(patch: PreferencePatch) {
  if (applyingRemote || Object.keys(patch).length === 0) return;
  pendingPatch = { ...pendingPatch, ...patch };
  scheduleFlush();
}

function writeIfDifferent(key: string, serialized: string, changed: string[]) {
  if (readOptionalStorage('local', key) === serialized) return;
  if (writeOptionalStorage('local', key, serialized)) changed.push(key);
}

export function applyRemoteUserPreferences(prefs: UserPreferences) {
  if (prefs.revision <= 0) return;
  latestServerRevision = Math.max(latestServerRevision, prefs.revision);
  const changed: string[] = [];
  applyingRemote = true;
  try {
    if (prefs.readability !== undefined) {
      writeIfDifferent(
        READABILITY_STORAGE_KEY,
        JSON.stringify(normalizeReadability(prefs.readability)),
        changed
      );
    }
    if (prefs.readingLanguage !== undefined) {
      writeIfDifferent(storageKeys.readingLanguage, prefs.readingLanguage, changed);
    }
    if (prefs.responseDisplay !== undefined) {
      writeIfDifferent(storageKeys.responseDisplay, prefs.responseDisplay, changed);
    }
    if (prefs.illustrationsCollapsed !== undefined) {
      writeIfDifferent(
        storageKeys.illustrationsCollapsed,
        String(prefs.illustrationsCollapsed),
        changed
      );
    }
    if (prefs.visualDensity !== undefined) {
      writeIfDifferent(storageKeys.visualDensity, prefs.visualDensity, changed);
    }
    if (prefs.visualScale !== undefined) {
      if (prefs.visualScale === null) {
        if (readOptionalStorage('local', storageKeys.visualScale) !== null) {
          removeOptionalStorage('local', storageKeys.visualScale);
          changed.push(storageKeys.visualScale);
        }
      } else {
        writeIfDifferent(storageKeys.visualScale, prefs.visualScale, changed);
      }
    }
    if (prefs.workDesignEnabled !== undefined) {
      writeIfDifferent(storageKeys.workDesignEnabled, String(prefs.workDesignEnabled), changed);
    }
    if (prefs.favoriteThemes !== undefined) {
      writeIfDifferent(storageKeys.favoriteThemes, JSON.stringify(prefs.favoriteThemes), changed);
    }
    if (prefs.botTreeSort !== undefined || prefs.botTreeOrder !== undefined) {
      const current = readOptionalJson('local', storageKeys.botTree, null) as Record<
        string,
        unknown
      > | null;
      const base = current && typeof current === 'object' ? { ...current } : {};
      const nextSort = prefs.botTreeSort ?? (base.sort === 'manual' ? 'manual' : 'recent');
      const nextOrder =
        prefs.botTreeOrder ??
        (Array.isArray(base.order)
          ? base.order.filter((item): item is string => typeof item === 'string')
          : []);
      const nextRaw = JSON.stringify({
        open: base.open && typeof base.open === 'object' ? base.open : {},
        mode: base.mode === 'activity' ? 'activity' : 'bots',
        sort: nextSort,
        order: nextOrder,
      });
      writeIfDifferent(storageKeys.botTree, nextRaw, changed);
    }
    if (changed.length > 0) emitPresentationSync(changed);
  } finally {
    applyingRemote = false;
  }
}

export function useUserPreferencesSync() {
  const queryClient = useQueryClient();
  const appliedRevisionRef = useRef(0);
  const query = useQuery({
    queryKey: queryKeys.userPreferences,
    queryFn: ({ signal }) =>
      callEndpoint(personalWorkspaceEndpoints.readUserPreferences, {}, signal),
    retry: false,
    staleTime: 60_000,
  });

  useEffect(() => {
    onSyncedCallback = (saved) => {
      appliedRevisionRef.current = Math.max(appliedRevisionRef.current, saved.revision);
      queryClient.setQueryData(queryKeys.userPreferences, saved);
    };
    return () => {
      onSyncedCallback = undefined;
    };
  }, [queryClient]);

  useEffect(() => {
    if (!query.data || query.data.revision <= 0) return;
    if (query.data.revision > appliedRevisionRef.current) {
      appliedRevisionRef.current = query.data.revision;
      applyRemoteUserPreferences(query.data);
    }
  }, [query.data]);

  useEffect(() => {
    return registerPresentationWriteObserver((key, value) => {
      const patch = patchFromStorageWrite(key, value);
      if (patch) queueUserPreferencePatch(patch);
    });
  }, []);
}
