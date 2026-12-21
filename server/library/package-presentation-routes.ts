import { isAuthoredOpening } from '../chat/authored-opening.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { libraryEndpoints } from '#contracts';
import { libraryOperations } from '#contracts/operations';
import { NOT_MODIFIED, rawJson, registerEndpoint } from '../endpoint.js';
import { HttpError } from '../request-validation.js';
import type { FastifyInstance } from 'fastify';
import type { Store } from '../store.js';
import {
  successfulTranslation,
  validateTranslationArtifact,
} from '../execution/translation-artifacts.js';
import {
  buildPackagePresentation,
  PACKAGE_PRESENTATION_RENDERER_VERSION,
} from './package-presentation.js';
import { nativeSourceIdentity, nativeSourceSnapshot } from '../risu/risu-native-actions.js';
import { nativeRisuSessionKey } from '../risu/risu-native-context.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { readSourceStoredSnapshot } from '../execution/run-projections.js';
import { resolveReaderPresentationNarrative } from '../story/narrative-context.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { readDisplayViewport } from '../display-viewport.js';
import { ByteBoundedCache } from '../byte-bounded-cache.js';
import { trackNativeRisuEntropy } from '../risu/risu-native-entropy.js';
import type { NativeRisuCbsContext } from '../risu/risu-native-cbs.js';
import { withRisuFailureCode } from '../risu/risu-failure-code.js';

type Viewport = NativeRisuCbsContext['viewport'];
type Presentation = { key: string; compute: () => Promise<Record<string, unknown>> };
type Rendered = { body: string; cacheable: boolean };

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

function preparePresentation(
  store: Store,
  chatId: string,
  sourceId: string,
  viewport: Viewport,
  now: () => number
): Presentation {
  const chat = store.chat(chatId);
  const source = store.source(sourceId);
  if (source.chatId !== chatId) throw new HttpError(404, 'Source not found');
  const { phaseSpans: _phaseSpans, ...stored } = readSourceStoredSnapshot(store, source);
  const { settled, ...saved } = stored;
  const baseProfile = settled
    ? store.product.snapshotReadOnly(stored.chatId, 'inspect', stored.parentRevision)
    : stored.profile;
  const snapshot = baseProfile
    ? { ...(settled ? saved : stored), profile: baseProfile }
    : settled
      ? saved
      : stored;
  if (snapshot.chatId !== source.chatId) throw new HttpError(409, 'Source run mismatch');
  const job = successfulTranslation(store, source);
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
  const keyOf = (inputs: Record<string, unknown>) =>
    digest({
      version: PACKAGE_PRESENTATION_RENDERER_VERSION,
      chatId,
      source: { id: source.id, hash: source.hash },
      translation: translationIdentity,
      viewport: viewport ?? null,
      ...inputs,
    });
  if (snapshot.profile?.packages?.some((pkg) => pkg.nativeRisu)) {
    const live = nativeSourceSnapshot(store, source.chatId, source.id, snapshot, 'reader');
    const own = snapshot;
    const head = live.snapshot.parentRevision!;
    const nativeAction = {
      program: nativeRisuSessionKey(live.snapshot),
      sourceIdentity: nativeSourceIdentity(source.id, stored),
      expectedHeadRevision: head,
      expectedHeadHash: store.source(head).hash,
      expectedVariableRevision: live.variables.revision,
    };
    const { history: _history, logicalHistory: _logical, ...rest } = live.snapshot;
    const snapshotDigest = digest([digest(rest), live.historyDigest]);
    const key = keyOf({
      snapshot: snapshotDigest,
      nativeAction,
    });
    return {
      key,
      compute: async () => {
        const first = isAuthoredOpening(own);
        const messages = first
          ? [{ text: source.text, index: -1, role: 'assistant' as const, primary: true }]
          : (live.snapshot.logicalHistory ?? [])
              .filter((entry) => entry.sourceKind !== 'authored-start')
              .map((entry, index) => ({ ...entry, index }))
              .filter(
                (entry) =>
                  entry.sourceRevision === source.id &&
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
          live.snapshot,
          { ...source, ...(translation ? { translation } : {}) },
          {
            viewport,
            now: now(),
            snapshotDigest,
            nativeMessages: messages,
          }
        );
        return {
          ...presentation,
          translationId: translationIdentity?.id ?? null,
          translationRevision: translationIdentity?.revision ?? null,
          nativeAction,
        };
      },
    };
  }
  const currentSettings = resolveRunSettings(store.db, chat.settings);
  const allowBotAssets = botAssetsEnabled(currentSettings);
  const restored = settled
    ? (() => {
        const base = { ...saved, settings: currentSettings, profile: baseProfile };
        const narrative = store.narrativeLedger
          ? resolveReaderPresentationNarrative(store, base, chat)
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
  return {
    key: nonRisuKey,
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
  };
}

function renderPresentation(
  presentation: Presentation,
  diskCache: PresentationDiskCache
): Promise<Rendered> {
  const cached = presentations.get(presentation.key);
  if (cached !== undefined) return Promise.resolve({ body: cached, cacheable: true });
  const running = inFlight.get(presentation.key);
  if (running) return running;
  const work = (async () => {
    const persisted = await diskCache.read(presentation.key);
    if (persisted !== undefined) {
      presentations.set(presentation.key, persisted, persisted.length * 2);
      return { body: persisted, cacheable: true };
    }
    const { value, entropyUsed } = await trackNativeRisuEntropy(presentation.compute);
    const body = JSON.stringify(entropyUsed ? { ...value, volatile: true } : value);
    if (!entropyUsed) {
      presentations.set(presentation.key, body, body.length * 2);
      await diskCache.write(presentation.key, body);
    }
    return { body, cacheable: !entropyUsed };
  })().finally(() => inFlight.delete(presentation.key));
  inFlight.set(presentation.key, work);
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
              const etag = entityTag(presentation.key);
              if (matchesEntityTag(request.headers['if-none-match'], etag)) {
                reply.header('ETag', etag).header('Cache-Control', 'private, no-cache');
                return NOT_MODIFIED;
              }
              const rendered = await renderPresentation(presentation, diskCache);
              if (rendered.cacheable)
                reply.header('ETag', etag).header('Cache-Control', 'private, no-cache');
              else reply.header('Cache-Control', 'no-store');
              return rawJson(rendered.body);
            }, 'presentation');
          } finally {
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
