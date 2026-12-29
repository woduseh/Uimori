import { isAuthoredOpening } from '../chat/authored-opening.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { libraryEndpoints, type ViewportDependency } from '#contracts';
import { libraryOperations } from '#contracts/operations';
import { NOT_MODIFIED, rawJson, registerEndpoint } from '../endpoint.js';
import { AppError } from '../app-errors.js';
import { HttpError } from '../request-validation.js';
import type { FastifyInstance } from 'fastify';
import type { Source, Store } from '../store.js';
import type { Job, RunSnapshot } from '../../core/types.js';
import type { ProfileSnapshot } from '../../core/product.js';
import { validateTranslationArtifact } from '../execution/translation-artifacts.js';
import {
  buildPackagePresentation,
  createNativeRisuRenderSession,
  PACKAGE_PRESENTATION_RENDERER_VERSION,
  viewportCacheBucket,
  type NativeRisuRenderSession,
} from './package-presentation.js';
import { nativeSourceIdentity, sharedReaderHistory } from '../risu/risu-native-actions.js';
import { nativeRisuSessionKey } from '../risu/risu-native-context.js';
import { readChatVariables } from '../chat/chat-variables.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { buildStandaloneSourceSnapshot } from '../execution/run-projections.js';
import {
  createReaderPresentationNarrativeCache,
  resolveReaderPresentationNarrative,
  type ReaderPresentationNarrativeCache,
} from '../story/narrative-context.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { readDisplayViewport } from '../display-viewport.js';
import { ByteBoundedCache } from '../byte-bounded-cache.js';
import { trackNativeRisuEntropy } from '../risu/risu-native-entropy.js';
import { trackNativeRisuViewportDependency } from '../risu/risu-native-viewport.js';
import type { NativeRisuCbsContext } from '../risu/risu-native-cbs.js';
import { withRisuFailureCode } from '../risu/risu-failure-code.js';

type Viewport = NativeRisuCbsContext['viewport'];
type PresentationCacheKeys = { none: string; mobile: string; exact: string };
type Presentation = {
  sourceId: string;
  keys: PresentationCacheKeys;
  compute: () => Promise<Record<string, unknown>>;
};
type Rendered = { body: string; cacheable: boolean; cacheKey: string };
type BatchItemError = { status: number; code?: string; error: string };

function serializeBatchItemError(error: unknown): BatchItemError {
  if (error instanceof AppError) {
    return { status: error.statusCode, code: error.code, error: error.code };
  }
  if (error instanceof HttpError) {
    return { status: error.statusCode, error: error.message };
  }
  return { status: 500, error: 'Presentation failed' };
}

const presentations = new ByteBoundedCache<string>({
  maxBytes: 256 * 1024 * 1024,
  maxEntries: 4000,
});
const DISK_CACHE_MAX_BYTES = 256 * 1024 * 1024;
const DISK_CACHE_MAX_FILES = 2000;
const DISK_CACHE_PRUNE_EVERY = 32;
const CACHE_KEY_SAFE = /^[A-Za-z0-9_-]{20,128}$/u;
const inFlight = new Map<string, Promise<Rendered>>();
const digest = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('base64url');

export class PresentationDiskCache {
  private readonly dir: string | null;
  private dirReady = false;
  private sweptLegacy = false;
  private writesSincePrune = 0;
  private pruning: Promise<void> | null = null;
  private readonly currentPrefix = `v${PACKAGE_PRESENTATION_RENDERER_VERSION}-`;
  constructor(dbPath: string) {
    this.dir = dbPath && dbPath !== ':memory:' ? `${dbPath}.presentation-cache` : null;
  }
  private filePath(key: string): string | null {
    if (!this.dir || !CACHE_KEY_SAFE.test(key)) return null;
    return join(this.dir, `${this.currentPrefix}${key}.json`);
  }
  private scheduleLegacySweep(): void {
    if (this.sweptLegacy || !this.dir) return;
    this.sweptLegacy = true;
    void this.prune();
  }
  async read(key: string): Promise<string | undefined> {
    const file = this.filePath(key);
    if (!file) return undefined;
    this.scheduleLegacySweep();
    try {
      const body = await readFile(file, 'utf8');
      if (body.length > 0 && body[0] === '{') return body;
    } catch {}
    return undefined;
  }
  async write(key: string, body: string): Promise<void> {
    const file = this.filePath(key);
    if (!file || !this.dir) return;
    try {
      if (!this.dirReady) {
        await mkdir(this.dir, { recursive: true });
        this.dirReady = true;
      }
      const temp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
      await writeFile(temp, body, 'utf8');
      await rename(temp, file);
      if (!this.sweptLegacy) {
        this.scheduleLegacySweep();
      } else if (++this.writesSincePrune >= DISK_CACHE_PRUNE_EVERY) {
        this.writesSincePrune = 0;
        void this.prune();
      }
    } catch {}
  }
  async prune(): Promise<void> {
    if (!this.dir || this.pruning) return;
    this.pruning = (async () => {
      try {
        const allNames = await readdir(this.dir!);
        const nowMs = Date.now();
        const currentJsonNames: string[] = [];
        for (const name of allNames) {
          if (name.endsWith('.json')) {
            if (!name.startsWith(this.currentPrefix)) {
              await unlink(join(this.dir!, name)).catch(() => {});
            } else {
              currentJsonNames.push(name);
            }
          } else if (name.endsWith('.tmp')) {
            try {
              const info = await stat(join(this.dir!, name));
              if (nowMs - info.mtimeMs > 60 * 60 * 1000) {
                await unlink(join(this.dir!, name)).catch(() => {});
              }
            } catch {}
          }
        }
        if (currentJsonNames.length <= DISK_CACHE_MAX_FILES / 2) return;
        const entries = (
          await Promise.all(
            currentJsonNames.map(async (name) => {
              try {
                const info = await stat(join(this.dir!, name));
                return { name, size: info.size, mtimeMs: info.mtimeMs };
              } catch {
                return null;
              }
            })
          )
        ).filter((item): item is { name: string; size: number; mtimeMs: number } => item !== null);
        entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
        let keptBytes = 0;
        for (let index = 0; index < entries.length; index++) {
          const entry = entries[index];
          if (index < DISK_CACHE_MAX_FILES && keptBytes + entry.size <= DISK_CACHE_MAX_BYTES) {
            keptBytes += entry.size;
            continue;
          }
          await unlink(join(this.dir!, entry.name)).catch(() => {});
        }
      } catch {}
    })().finally(() => {
      this.pruning = null;
    });
    return this.pruning;
  }
}

function batchStoredRunSnapshots(store: Store, runIds: string[]): Map<string, RunSnapshot> {
  const uniqueIds = [...new Set(runIds)];
  const map = new Map<string, RunSnapshot>();
  if (!uniqueIds.length) return map;
  const placeholders = uniqueIds.map(() => '?').join(',');
  const rows = store.db
    .prepare(`SELECT id, snapshot FROM runs WHERE id IN (${placeholders})`)
    .all(...uniqueIds) as { id: string; snapshot: string }[];
  for (const row of rows) {
    map.set(row.id, JSON.parse(row.snapshot) as RunSnapshot);
  }
  return map;
}

function batchSuccessfulTranslations(
  store: Store,
  sourcesById: Map<string, Source>
): Map<string, Job> {
  const sourceIds = [...sourcesById.keys()];
  const result = new Map<string, Job>();
  if (!sourceIds.length) return result;
  const placeholders = sourceIds.map(() => '?').join(',');
  const rows = store.db
    .prepare(
      `SELECT j.id, j.source_revision AS sourceRevision, j.source_hash AS sourceHash
       FROM jobs j
       JOIN job_results r ON r.job_id=j.id
       WHERE j.source_revision IN (${placeholders})
         AND j.kind='translation'
         AND j.status='completed'
       ORDER BY j.revision DESC, j.created_at DESC, j.id DESC`
    )
    .all(...sourceIds) as { id: string; sourceRevision: string; sourceHash: string }[];
  const jobIdBySource = new Map<string, string>();
  for (const row of rows) {
    if (jobIdBySource.has(row.sourceRevision)) continue;
    const source = sourcesById.get(row.sourceRevision);
    if (source && source.hash === row.sourceHash) {
      jobIdBySource.set(row.sourceRevision, row.id);
    }
  }
  if (!jobIdBySource.size) return result;
  const jobsById = store.jobsBatch([...jobIdBySource.values()], 'execution', sourcesById);
  for (const [sourceId, jobId] of jobIdBySource) {
    const job = jobsById.get(jobId);
    if (job) result.set(sourceId, job);
  }
  return result;
}

function preparePresentationBatchItems(
  store: Store,
  chatId: string,
  sourceIds: string[],
  viewport: Viewport,
  now: () => number,
  options: {
    getRenderer?: () => NativeRisuRenderSession;
    isolateErrors?: boolean;
  } = {}
): { items: Presentation[]; errors: Record<string, BatchItemError> } {
  const { getRenderer, isolateErrors = false } = options;
  const uniqueSourceIds = [...new Set(sourceIds)];
  const chat = store.chat(chatId);
  const currentSettings = resolveRunSettings(store.db, chat.settings);
  const allowBotAssets = botAssetsEnabled(currentSettings);
  const sourcesById = new Map<string, Source>();
  const errors: Record<string, BatchItemError> = {};
  try {
    for (const source of store.sourcesBatch(uniqueSourceIds)) {
      if (source.chatId === chatId) sourcesById.set(source.id, source);
    }
  } catch (error) {
    if (!isolateErrors) throw error;
    for (const sourceId of uniqueSourceIds) {
      try {
        const source = store.source(sourceId);
        if (source.chatId === chatId) sourcesById.set(source.id, source);
      } catch (itemError) {
        errors[sourceId] = serializeBatchItemError(itemError);
      }
    }
  }
  const validSourceIds: string[] = [];
  for (const sourceId of uniqueSourceIds) {
    if (!sourcesById.has(sourceId)) {
      const missing = new HttpError(404, 'Source not found');
      if (!isolateErrors) throw missing;
      errors[sourceId] ??= serializeBatchItemError(missing);
      continue;
    }
    validSourceIds.push(sourceId);
  }
  const runIds: string[] = [];
  for (const sourceId of validSourceIds) {
    const source = sourcesById.get(sourceId)!;
    if (source.runId) runIds.push(source.runId);
  }
  const runSnapshotsById = batchStoredRunSnapshots(store, runIds);
  const translationsBySourceId = batchSuccessfulTranslations(store, sourcesById);

  let settledProfileLoaded = false;
  let settledProfile: ProfileSnapshot | undefined;
  const getSettledProfile = () => {
    if (!settledProfileLoaded) {
      settledProfileLoaded = true;
      settledProfile = store.profiles.snapshotReadOnly(chatId, 'inspect', chat.headRevision);
    }
    return settledProfile;
  };

  let narrativeBatchCache: ReaderPresentationNarrativeCache | undefined;
  const getNarrativeBatchCache = () =>
    (narrativeBatchCache ??= createReaderPresentationNarrativeCache(store, chat, {
      batchLedgerEvents: validSourceIds.length > 1,
    }));

  let nativeShared:
    | {
        history: RunSnapshot['history'];
        logicalHistory: NonNullable<RunSnapshot['logicalHistory']>;
        historyDigest: string;
        historyRevisions: Set<string>;
        variables: ReturnType<typeof readChatVariables>;
        authorNote: string | undefined;
        headHash: string;
        indexedLogicalBySource: Map<
          string,
          Array<NonNullable<RunSnapshot['logicalHistory']>[number] & { index: number }>
        >;
      }
    | undefined;
  const getNativeShared = () => {
    if (!nativeShared) {
      const shared = sharedReaderHistory(store, chatId, chat.headRevision);
      const variables = readChatVariables(store, chatId);
      const authorNote = store.profiles.get(chatId).authorNote;
      const head = chat.headRevision;
      const headHash = head ? (sourcesById.get(head)?.hash ?? store.source(head).hash) : '';
      const indexedLogicalBySource = new Map<
        string,
        Array<NonNullable<RunSnapshot['logicalHistory']>[number] & { index: number }>
      >();
      const nonAuthored = (shared.logicalHistory ?? []).filter(
        (entry) => entry.sourceKind !== 'authored-start'
      );
      for (let index = 0; index < nonAuthored.length; index++) {
        const entry = nonAuthored[index]!;
        if (!entry.sourceRevision) continue;
        let bucket = indexedLogicalBySource.get(entry.sourceRevision);
        if (!bucket) {
          bucket = [];
          indexedLogicalBySource.set(entry.sourceRevision, bucket);
        }
        bucket.push({ ...entry, index });
      }
      nativeShared = {
        history: shared.history,
        logicalHistory: shared.logicalHistory,
        historyDigest: shared.digest ?? '',
        historyRevisions: new Set(shared.history.map((entry) => entry.revision)),
        variables,
        authorNote,
        headHash,
        indexedLogicalBySource,
      };
    }
    return nativeShared;
  };

  const results: Presentation[] = [];
  for (const sourceId of validSourceIds) {
    try {
      const source = sourcesById.get(sourceId)!;
      const rawStored = source.runId
        ? (() => {
            const found = runSnapshotsById.get(source.runId);
            if (!found) throw new HttpError(404, 'Run not found');
            return found;
          })()
        : buildStandaloneSourceSnapshot(store, source);
      const { phaseSpans: _phaseSpans, ...stored } = rawStored;
      const { settled, ...saved } = stored;
      const baseProfile = settled ? getSettledProfile() : stored.profile;
      const snapshot = baseProfile
        ? { ...(settled ? saved : stored), profile: baseProfile }
        : settled
          ? saved
          : stored;
      if (snapshot.chatId !== source.chatId) throw new HttpError(409, 'Source run mismatch');

      const job = translationsBySourceId.get(source.id) ?? null;
      let translation: { text: string; sourceRevision: string; sourceHash: string } | undefined;
      if (job?.status === 'completed' && job.sourceHash === source.hash) {
        validateTranslationArtifact(job, source);
        translation = {
          text: job.result!.text ?? '',
          sourceRevision: source.id,
          sourceHash: source.hash,
        };
      }
      const translationIdentity = translation
        ? { id: job!.id, revision: job!.revision ?? 0, text: digest(translation.text) }
        : null;

      if (snapshot.profile?.packages?.some((pkg) => pkg.nativeRisu)) {
        const shared = getNativeShared();
        if (!shared.historyRevisions.has(source.id))
          throw new HttpError(409, 'RISU_NATIVE_SOURCE_OUTSIDE_CHAT');
        const profile: ProfileSnapshot = { ...snapshot.profile };
        if (shared.variables.revision > 0) profile.variableState = shared.variables;
        else delete profile.variableState;
        if (shared.authorNote === undefined) delete profile.authorNote;
        else profile.authorNote = shared.authorNote;
        const liveSnapshot: RunSnapshot = {
          ...snapshot,
          settings: currentSettings,
          profile,
          history: shared.history,
          parentRevision: chat.headRevision,
        };
        delete liveSnapshot.nativeRisuExecution;
        liveSnapshot.logicalHistory = shared.logicalHistory;

        const own = snapshot;
        const head = liveSnapshot.parentRevision!;
        const nativeAction = {
          program: nativeRisuSessionKey(liveSnapshot),
          sourceIdentity: nativeSourceIdentity(source.id, stored),
          expectedHeadRevision: head,
          expectedHeadHash: shared.headHash,
          expectedVariableRevision: shared.variables.revision,
        };
        const { history: _history, logicalHistory: _logical, ...rest } = liveSnapshot;
        const snapshotDigest = digest([digest(rest), shared.historyDigest]);
        const keyFor = (dependency: ViewportDependency) =>
          digest({
            version: PACKAGE_PRESENTATION_RENDERER_VERSION,
            chatId,
            source: { id: source.id, hash: source.hash },
            translation: translationIdentity,
            viewportBucket: viewportCacheBucket(viewport, dependency),
            snapshot: snapshotDigest,
            nativeAction,
          });
        const keys: PresentationCacheKeys = {
          none: keyFor('none'),
          mobile: keyFor('mobile'),
          exact: keyFor('exact'),
        };
        results.push({
          sourceId: source.id,
          keys,
          compute: async () => {
            const first = isAuthoredOpening(own);
            const messages = first
              ? [{ text: source.text, index: -1, role: 'assistant' as const, primary: true }]
              : (shared.indexedLogicalBySource.get(source.id) ?? [])
                  .filter(
                    (entry) =>
                      entry.id !== `request:${source.id}` &&
                      !(own.nativeRisuAuthored && entry.role === 'user')
                  )
                  .map((entry) => ({
                    text: entry.text,
                    index: entry.index,
                    role: entry.role,
                    primary: own.nativeRisuAuthored
                      ? entry.role === 'assistant'
                      : entry.id === `source:${source.id}`,
                  }));
            const presentation = await buildPackagePresentation(
              liveSnapshot,
              { ...source, ...(translation ? { translation } : {}) },
              {
                viewport,
                now: now(),
                snapshotDigest,
                nativeMessages: messages,
                ...(getRenderer ? { renderer: getRenderer() } : {}),
              }
            );
            return {
              ...presentation,
              translationId: translationIdentity?.id ?? null,
              translationRevision: translationIdentity?.revision ?? null,
              nativeAction,
            };
          },
        });
        continue;
      }

      const restored = settled
        ? (() => {
            const base = { ...saved, settings: currentSettings, profile: baseProfile };
            const narrative = store.narrativeLedger
              ? resolveReaderPresentationNarrative(store, base, chat, getNarrativeBatchCache())
              : undefined;
            return narrative ? { ...base, narrative } : base;
          })()
        : { ...stored, settings: currentSettings };
      const otherPackages = (restored.profile?.packages ?? [])
        .filter((pkg) => pkg.id !== restored.profile?.nativeWork?.id)
        .map((pkg) => ({
          id: pkg.id,
          revision: pkg.revision,
          images: (pkg.images ?? []).map((img) => img.blobHash),
        }));
      const nonRisuKey = digest({
        version: PACKAGE_PRESENTATION_RENDERER_VERSION,
        chatId,
        source: { id: source.id, hash: source.hash },
        translation: translationIdentity,
        allowBotAssets,
        request: restored.request,
        workDirectionValues: restored.workDirection?.values ?? null,
        workSession: restored.profile?.workSession ?? null,
        packageStart: restored.packageStart ?? null,
        visualReceipt: restored.visualReceipt ?? null,
        nativeWork: restored.profile?.nativeWork
          ? { id: restored.profile.nativeWork.id, revision: restored.profile.nativeWork.revision }
          : null,
        otherPackages,
        narrative: restored.narrative
          ? {
              workId: restored.narrative.workId,
              workRevision: restored.narrative.workRevision,
              isNativeWork: restored.narrative.isNativeWork,
              graphDigest: restored.narrative.graphDigest,
              ledgerDigest: restored.narrative.ledgerDigest,
              policyKey: restored.narrative.policyKey,
              storyUiAssetUrls: restored.narrative.storyUiAssetUrls,
              allowedVisualImageIds: restored.narrative.allowedVisualImageIds,
              visualScene: restored.narrative.visualScene ?? null,
            }
          : null,
      });
      results.push({
        sourceId: source.id,
        keys: { none: nonRisuKey, mobile: nonRisuKey, exact: nonRisuKey },
        compute: async () => {
          const presentation = await buildPackagePresentation(restored, {
            ...source,
            ...(translation ? { translation } : {}),
          });
          return {
            ...presentation,
            translationId: translationIdentity?.id ?? null,
            translationRevision: translationIdentity?.revision ?? null,
          };
        },
      });
    } catch (error) {
      if (!isolateErrors) throw error;
      errors[sourceId] = serializeBatchItemError(error);
    }
  }
  return { items: results, errors };
}

export function preparePresentationBatch(
  store: Store,
  chatId: string,
  sourceIds: string[],
  viewport: Viewport,
  now: () => number,
  getRenderer?: () => NativeRisuRenderSession
): Presentation[] {
  return preparePresentationBatchItems(store, chatId, sourceIds, viewport, now, { getRenderer })
    .items;
}

function preparePresentation(
  store: Store,
  chatId: string,
  sourceId: string,
  viewport: Viewport,
  now: () => number
): Presentation {
  return preparePresentationBatch(store, chatId, [sourceId], viewport, now)[0]!;
}

function lookupMemoryCache(keys: PresentationCacheKeys): { body: string; key: string } | undefined {
  const noneHit = presentations.get(keys.none);
  if (noneHit !== undefined) return { body: noneHit, key: keys.none };
  if (keys.mobile !== keys.none) {
    const mobileHit = presentations.get(keys.mobile);
    if (mobileHit !== undefined) return { body: mobileHit, key: keys.mobile };
  }
  if (keys.exact !== keys.mobile && keys.exact !== keys.none) {
    const exactHit = presentations.get(keys.exact);
    if (exactHit !== undefined) return { body: exactHit, key: keys.exact };
  }
  return undefined;
}

async function lookupDiskCache(
  keys: PresentationCacheKeys,
  diskCache: PresentationDiskCache
): Promise<{ body: string; key: string } | undefined> {
  const noneHit = await diskCache.read(keys.none);
  if (noneHit !== undefined) return { body: noneHit, key: keys.none };
  if (keys.mobile !== keys.none) {
    const mobileHit = await diskCache.read(keys.mobile);
    if (mobileHit !== undefined) return { body: mobileHit, key: keys.mobile };
  }
  if (keys.exact !== keys.mobile && keys.exact !== keys.none) {
    const exactHit = await diskCache.read(keys.exact);
    if (exactHit !== undefined) return { body: exactHit, key: keys.exact };
  }
  return undefined;
}

function renderPresentation(
  presentation: Presentation,
  diskCache: PresentationDiskCache
): Promise<Rendered> {
  const { keys } = presentation;
  const cached = lookupMemoryCache(keys);
  if (cached !== undefined)
    return Promise.resolve({ body: cached.body, cacheable: true, cacheKey: cached.key });
  const running = inFlight.get(keys.exact);
  if (running) return running;
  const work = (async () => {
    const persisted = await lookupDiskCache(keys, diskCache);
    if (persisted !== undefined) {
      presentations.set(persisted.key, persisted.body, persisted.body.length * 2);
      return { body: persisted.body, cacheable: true, cacheKey: persisted.key };
    }
    const {
      value: { value, viewportDependency },
      entropyUsed,
    } = await trackNativeRisuEntropy(() => trackNativeRisuViewportDependency(presentation.compute));
    const storeKey =
      viewportDependency === 'none'
        ? keys.none
        : viewportDependency === 'mobile'
          ? keys.mobile
          : keys.exact;
    const body = JSON.stringify({
      ...value,
      viewportDependency,
      ...(entropyUsed ? { volatile: true } : {}),
    });
    if (!entropyUsed) {
      presentations.set(storeKey, body, body.length * 2);
      await diskCache.write(storeKey, body);
    }
    return { body, cacheable: !entropyUsed, cacheKey: storeKey };
  })().finally(() => inFlight.delete(keys.exact));
  inFlight.set(keys.exact, work);
  return work;
}

const entityTag = (key: string) => `W/"v${PACKAGE_PRESENTATION_RENDERER_VERSION}.${key}"`;

function matchesEntityTag(header: string | string[] | undefined, etag: string) {
  if (header === undefined) return false;
  const opaque = etag.slice(2);
  return String(header)
    .split(',')
    .some((candidate) => candidate.trim().replace(/^W\//u, '') === opaque);
}

const PRECOMPUTE_QUEUE_MAX = 32;
const RECENT_SOURCES_PER_CHAT = 6;
const REMEMBERED_CHATS = 32;

function remember<Value>(map: Map<string, Value>, key: string, value: Value) {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= REMEMBERED_CHATS) break;
    map.delete(oldest);
  }
}

export type PackagePresentationRuntime = {
  precompute(sourceId: string): void;
  clear(): void;
  registerRoutes(app: FastifyInstance): void;
};

export function createPackagePresentationRuntime(
  store: Store,
  options: {
    canStart?: () => boolean;
    track?: (work: Promise<void>) => void;
    now?: () => number;
  } = {}
): PackagePresentationRuntime {
  let interactive = 0;
  let precomputing = false;
  const diskCache = new PresentationDiskCache(store.path);
  const lastViewports = new Map<string, NonNullable<Viewport>>();
  const recentSources = new Map<string, string[]>();
  const precomputeQueue = new Map<string, string>();
  const canStart = options.canStart ?? (() => false);
  const track = options.track ?? (() => {});
  const now = options.now ?? (() => Date.now());

  const pumpPrecompute = () => {
    if (precomputing || interactive > 0) return;
    const next = precomputeQueue.entries().next().value;
    if (!next) return;
    const [queued, sourceId] = next;
    precomputeQueue.delete(queued);
    if (!canStart()) {
      precomputeQueue.clear();
      return;
    }
    precomputing = true;
    track(
      (async () => {
        try {
          const chatId = store.source(sourceId).chatId;
          const viewport = lastViewports.get(chatId);
          if (viewport)
            await renderPresentation(
              preparePresentation(store, chatId, sourceId, viewport, now),
              diskCache
            );
        } catch {
          return;
        } finally {
          precomputing = false;
          pumpPrecompute();
        }
      })()
    );
  };

  const runtime: PackagePresentationRuntime = {
    precompute(sourceId: string) {
      let chatId: string;
      try {
        chatId = store.source(sourceId).chatId;
      } catch {
        return;
      }
      if (!lastViewports.has(chatId)) return;
      for (const id of [sourceId, ...(recentSources.get(chatId) ?? [])]) {
        const key = `${chatId}\0${id}`;
        precomputeQueue.delete(key);
        precomputeQueue.set(key, id);
      }
      for (const oldest of precomputeQueue.keys()) {
        if (precomputeQueue.size <= PRECOMPUTE_QUEUE_MAX) break;
        precomputeQueue.delete(oldest);
      }
      pumpPrecompute();
    },
    clear() {
      lastViewports.clear();
      recentSources.clear();
      precomputeQueue.clear();
    },
    registerRoutes(app: FastifyInstance) {
      app.addHook('onClose', async () => {
        runtime.clear();
      });
      registerEndpoint(
        app,
        libraryEndpoints.readPackagePresentation,
        libraryOperations.readPackagePresentation,
        async ({ id: chatId, sourceId, viewportWidth, viewportHeight }, request, reply) => {
          interactive++;
          try {
            return await withRisuFailureCode(async () => {
              const viewport = readDisplayViewport({ viewportWidth, viewportHeight });
              const presentation = preparePresentation(store, chatId, sourceId, viewport, now);
              if (viewport) remember(lastViewports, chatId, viewport);
              remember(recentSources, chatId, [
                sourceId,
                ...(recentSources.get(chatId) ?? [])
                  .filter((id) => id !== sourceId)
                  .slice(0, RECENT_SOURCES_PER_CHAT - 1),
              ]);
              const candidateKeys = [
                ...new Set([
                  presentation.keys.none,
                  presentation.keys.mobile,
                  presentation.keys.exact,
                ]),
              ];
              for (const candidateKey of candidateKeys) {
                const candidateEtag = entityTag(candidateKey);
                if (matchesEntityTag(request.headers['if-none-match'], candidateEtag)) {
                  reply.header('ETag', candidateEtag).header('Cache-Control', 'private, no-cache');
                  return NOT_MODIFIED;
                }
              }
              const rendered = await renderPresentation(presentation, diskCache);
              if (rendered.cacheable)
                reply
                  .header('ETag', entityTag(rendered.cacheKey))
                  .header('Cache-Control', 'private, no-cache');
              else reply.header('Cache-Control', 'no-store');
              return rawJson(rendered.body);
            }, 'presentation');
          } finally {
            interactive--;
            pumpPrecompute();
          }
        }
      );
      registerEndpoint(
        app,
        libraryEndpoints.readPackagePresentations,
        libraryOperations.readPackagePresentations,
        async ({ id: chatId, sourceIds, viewportWidth, viewportHeight }, _request, reply) => {
          interactive++;
          let sharedRenderer: NativeRisuRenderSession | undefined;
          try {
            return await withRisuFailureCode(async () => {
              const viewport = readDisplayViewport({ viewportWidth, viewportHeight });
              const { items: batch, errors } = preparePresentationBatchItems(
                store,
                chatId,
                sourceIds,
                viewport,
                now,
                {
                  getRenderer: () => (sharedRenderer ??= createNativeRisuRenderSession()),
                  isolateErrors: true,
                }
              );
              if (viewport) remember(lastViewports, chatId, viewport);
              const existingRecent = recentSources.get(chatId) ?? [];
              const mergedRecent = [
                ...batch.map((item) => item.sourceId).reverse(),
                ...existingRecent,
              ];
              remember(
                recentSources,
                chatId,
                [...new Set(mergedRecent)].slice(0, RECENT_SOURCES_PER_CHAT)
              );
              let allCacheable = true;
              const entries: string[] = [];
              for (const item of batch) {
                try {
                  const rendered = await withRisuFailureCode(
                    () => renderPresentation(item, diskCache),
                    'presentation'
                  );
                  if (!rendered.cacheable) allCacheable = false;
                  entries.push(`${JSON.stringify(item.sourceId)}:${rendered.body}`);
                } catch (error) {
                  // Reset the shared worker session so a single scene failure or timeout
                  // cannot poison subsequent scenes in the same batch.
                  const failedRenderer = sharedRenderer;
                  sharedRenderer = undefined;
                  await failedRenderer?.close().catch(() => {});
                  allCacheable = false;
                  errors[item.sourceId] = serializeBatchItemError(error);
                }
              }
              const hasErrors = Object.keys(errors).length > 0;
              if (hasErrors) allCacheable = false;
              reply.header('Cache-Control', allCacheable ? 'private, no-cache' : 'no-store');
              return rawJson(
                hasErrors
                  ? `{"presentations":{${entries.join(',')}},"errors":${JSON.stringify(errors)}}`
                  : `{"presentations":{${entries.join(',')}}}`
              );
            }, 'presentation');
          } finally {
            await sharedRenderer?.close().catch(() => {});
            interactive--;
            pumpPrecompute();
          }
        }
      );
    },
  };
  return runtime;
}

export function packagePresentationRoutes(
  app: FastifyInstance,
  store: Store,
  runtime = createPackagePresentationRuntime(store)
) {
  runtime.registerRoutes(app);
}
