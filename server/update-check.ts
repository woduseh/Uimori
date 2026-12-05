import type { UpdateStatus } from '#contracts';
import { providerFetch } from '../core/provider-fetch.js';
import { APP_VERSION } from './app-version.js';

const DEFAULT_REPO_URL = 'https://github.com/woduseh/Uimori';
const DEFAULT_RELEASES_API_URL = 'https://api.github.com/repos/woduseh/Uimori/releases/latest';
const DEFAULT_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_ERROR_BACKOFF_MS = 15 * 60 * 1000;
const DEFAULT_MANUAL_COOLDOWN_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 5_000;

type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;
const NUMERIC_ID = /^\d+$/u;

export function parseSemver(raw: string): ParsedSemver | null {
  const match = SEMVER_PATTERN.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch))
    return null;
  const prerelease = match[4] ? match[4].split('.') : [];
  if (prerelease.some((part) => !part)) return null;
  return { major, minor, patch, prerelease };
}

export function compareSemver(left: string, right: string): number | null {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    const leftId = a.prerelease[i];
    const rightId = b.prerelease[i];
    if (leftId === undefined) return -1;
    if (rightId === undefined) return 1;
    if (leftId === rightId) continue;
    const leftNum = NUMERIC_ID.test(leftId);
    const rightNum = NUMERIC_ID.test(rightId);
    if (leftNum && rightNum) return Number(leftId) > Number(rightId) ? 1 : -1;
    if (leftNum) return -1;
    if (rightNum) return 1;
    return leftId > rightId ? 1 : -1;
  }
  return 0;
}

function normalizeVersion(raw: string): string | null {
  const parsed = parseSemver(raw);
  if (!parsed) return null;
  const core = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return parsed.prerelease.length ? `${core}-${parsed.prerelease.join('.')}` : core;
}

export type UpdateCheckServiceOptions = {
  enabled: boolean;
  currentVersion?: string;
  apiUrl?: string;
  repoUrl?: string;
  cacheTtlMs?: number;
  errorBackoffMs?: number;
  manualCooldownMs?: number;
  timeoutMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
};

export type UpdateCheckService = {
  read: () => Promise<UpdateStatus>;
  checkNow: () => Promise<UpdateStatus>;
};

type CachedRelease = {
  latestVersion: string;
  releaseUrl: string;
  publishedAt: string | null;
  etag: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function createUpdateCheckService(options: UpdateCheckServiceOptions): UpdateCheckService {
  const currentVersion = options.currentVersion ?? APP_VERSION;
  const apiUrl = options.apiUrl ?? DEFAULT_RELEASES_API_URL;
  const repoUrl = (options.repoUrl ?? DEFAULT_REPO_URL).replace(/\/+$/u, '');
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const errorBackoffMs = options.errorBackoffMs ?? DEFAULT_ERROR_BACKOFF_MS;
  const manualCooldownMs = options.manualCooldownMs ?? DEFAULT_MANUAL_COOLDOWN_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? providerFetch;

  let cachedRelease: CachedRelease | null = null;
  let lastReport: UpdateStatus | null = null;
  let lastAttemptAt = 0;
  let lastSuccessAt = 0;
  let inflight: Promise<UpdateStatus> | null = null;

  const disabledReport = (): UpdateStatus => ({
    enabled: false,
    status: 'disabled',
    currentVersion,
    latestVersion: null,
    releaseUrl: null,
    publishedAt: null,
    checkedAt: null,
  });

  const reportFromRelease = (release: CachedRelease, checkedAt: string): UpdateStatus => {
    const cmp = compareSemver(release.latestVersion, currentVersion);
    return {
      enabled: true,
      status: cmp !== null && cmp > 0 ? 'update-available' : 'up-to-date',
      currentVersion,
      latestVersion: release.latestVersion,
      releaseUrl: release.releaseUrl,
      publishedAt: release.publishedAt,
      checkedAt,
    };
  };

  const errorReport = (checkedAt: string): UpdateStatus => ({
    enabled: true,
    status: 'error',
    currentVersion,
    latestVersion: cachedRelease?.latestVersion ?? null,
    releaseUrl: cachedRelease?.releaseUrl ?? null,
    publishedAt: cachedRelease?.publishedAt ?? null,
    checkedAt,
  });

  const safeReleaseUrl = (candidate: unknown, tagName: string): string => {
    if (typeof candidate === 'string' && candidate.startsWith(`${repoUrl}/`)) return candidate;
    return `${repoUrl}/releases/tag/${encodeURIComponent(tagName)}`;
  };

  const runFetch = async (): Promise<UpdateStatus> => {
    const attemptAt = now();
    const checkedAt = new Date(attemptAt).toISOString();
    lastAttemptAt = attemptAt;
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': `Uimori/${currentVersion}`,
    };
    if (cachedRelease?.etag) headers['If-None-Match'] = cachedRelease.etag;

    try {
      const response = await fetchImpl(apiUrl, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 304 && cachedRelease) {
        lastSuccessAt = attemptAt;
        lastReport = reportFromRelease(cachedRelease, checkedAt);
        return lastReport;
      }
      if (!response.ok) {
        lastReport = errorReport(checkedAt);
        return lastReport;
      }
      const payload: unknown = await response.json();
      if (!isRecord(payload) || payload.draft === true || payload.prerelease === true) {
        lastReport = errorReport(checkedAt);
        return lastReport;
      }
      const tagName = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
      const latestVersion = normalizeVersion(tagName);
      if (!latestVersion || compareSemver(latestVersion, currentVersion) === null) {
        lastReport = errorReport(checkedAt);
        return lastReport;
      }
      const publishedAt =
        typeof payload.published_at === 'string' && payload.published_at.trim()
          ? payload.published_at.trim()
          : null;
      const etag = response.headers.get('etag');
      cachedRelease = {
        latestVersion,
        releaseUrl: safeReleaseUrl(payload.html_url, tagName),
        publishedAt,
        etag: etag && etag.length <= 200 ? etag : null,
      };
      lastSuccessAt = attemptAt;
      lastReport = reportFromRelease(cachedRelease, checkedAt);
      return lastReport;
    } catch {
      lastReport = errorReport(checkedAt);
      return lastReport;
    }
  };

  const triggerFetch = (): Promise<UpdateStatus> => {
    if (!inflight) {
      inflight = runFetch().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  };

  return {
    async read(): Promise<UpdateStatus> {
      if (!options.enabled) return disabledReport();
      const current = now();
      if (lastReport) {
        if (lastReport.status !== 'error' && current - lastSuccessAt < cacheTtlMs)
          return lastReport;
        if (lastReport.status === 'error' && current - lastAttemptAt < errorBackoffMs)
          return lastReport;
      }
      return triggerFetch();
    },
    async checkNow(): Promise<UpdateStatus> {
      if (!options.enabled) return disabledReport();
      const current = now();
      if (lastReport && lastReport.status !== 'error' && current - lastAttemptAt < manualCooldownMs)
        return lastReport;
      return triggerFetch();
    },
  };
}
