import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { sha256Hex } from '../core/sha256.js';
import type { ScriptRenderViewPayload } from '../core/work-script-types.js';
import { readSceneCheckpoint } from '../server/chat/scene-tree.js';
import { planUnusedData } from '../server/db/unused-data-scan.js';
import { TaskRuntime } from '../server/execution/task-runtime.js';
import { storeMediaBlob } from '../server/library/package-media.js';
import { Store } from '../server/store.js';
import { getServerWorkScriptEngine } from '../server/work-scripts/work-script-runtime.js';
import { runPostCommitWorkScript } from '../server/work-scripts/work-script-turn-runner.js';
import {
  buildRenderViewCacheKey,
  subscribeWorkViewRender,
} from '../web/features/reader/work-script-client.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';
import { createTestDirectory } from './fixtures/test-directory.js';

const owned: { runtime?: TaskRuntime; store: Store; remove: () => void }[] = [];

afterEach(async () => {
  for (const item of owned.splice(0).reverse()) {
    if (item.runtime) await item.runtime.close();
    item.store.close();
    item.remove();
  }
});

function setupStore(overrides?: Partial<ConstructorParameters<typeof TaskRuntime>[1]>) {
  const dir = createTestDirectory('uimori-v0682-');
  const store = new Store(join(dir.directory, 'app.sqlite'));
  const entry: { runtime?: TaskRuntime; store: Store; remove: () => void } = {
    store,
    remove: dir.remove,
  };
  owned.push(entry);
  if (overrides) {
    const runtime = new TaskRuntime(store, {
      instanceId: 'test-instance',
      runMain: async () => undefined,
      runAuxiliary: async () => ({ status: 'completed' }),
      runIllustration: async () => ({ status: 'completed' }),
      ...overrides,
    });
    entry.runtime = runtime;
    return { store, runtime };
  }
  return { store, runtime: undefined };
}

describe('v0.68.2 targeted hardening', () => {
  test('storeMediaBlob does not enqueue freshly uploaded unattached media for GC', () => {
    const { store } = setupStore();
    const bytes = Buffer.from('OggS\x00fake-audio-payload');
    const hash = sha256Hex(bytes);

    storeMediaBlob(store.db, {
      hash,
      kind: 'audio',
      mime: 'audio/ogg',
      bytes,
    });

    const queued = store.db
      .prepare('SELECT 1 FROM image_cleanup_candidates WHERE hash=?')
      .get(hash);
    expect(queued).toBeUndefined();
    expect(planUnusedData(store.db).images).not.toContain(hash);
    expect(store.db.prepare('SELECT 1 FROM media_blobs WHERE hash=?').get(hash)).toBeTruthy();
  });

  test('QuickJS evaluateHook aborts in-flight askAux signal when hook times out', async () => {
    const engine = getServerWorkScriptEngine();
    let seenSignal: AbortSignal | undefined;
    let aborted = false;

    const outcome = await engine.evaluateHook({
      modules: [
        {
          id: 'main.js',
          js: `
            export async function onAction(ctx) {
              const inflight = ctx.askAux({ prompt: 'never finishes' });
              const end = Date.now() + 5000;
              while (Date.now() < end) {}
              await inflight;
              return { ok: true };
            }
          `,
        },
      ],
      entry: 'main.js',
      hook: 'onAction',
      payload: {},
      limits: { timeoutMs: 400 },
      host: {
        askAux: async (_req, signal) => {
          seenSignal = signal;
          return new Promise((resolve) => {
            signal?.addEventListener(
              'abort',
              () => {
                aborted = true;
                resolve({ ok: false, error: 'ABORTED' });
              },
              { once: true }
            );
          });
        },
      },
    });

    expect(outcome.ok).toBe(false);
    expect(seenSignal).toBeDefined();
    expect(aborted).toBe(true);
    expect(seenSignal?.aborted).toBe(true);
  });

  test('runPostCommitWorkScript catches persistence exceptions and records error receipt', async () => {
    const { store } = setupStore();
    const work = createEmptyNativeWork();
    work.scripts = {
      entry: 'main.ts',
      modules: [
        {
          id: 'main.ts',
          source: `
            export function onTurnCommitted() {
              const state: Record<string, number> = {};
              for (let i = 0; i < 1100; i++) state['k' + i] = i;
              return { state };
            }
          `,
        },
      ],
    };
    const contentBody: Omit<NativeWorkContent, 'id' | 'revision'> = {
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: 'Overflow Script Work',
      description: 'overflow test',
      work,
    };
    const saved = store.product.save('content', contentBody);
    const chat = createFixtureChat(store, 'Overflow Script Chat', { botId: saved.id });
    const source = completedSource(store, chat.id, '첫 장면 본문');

    const result = await runPostCommitWorkScript(store, {
      chatId: chat.id,
      sourceId: source.id,
      trigger: 'commit',
    });

    expect(result.ran).toBe(true);
    expect(result.changed).toBe(false);
    expect(result.error).toContain('WORK_STATE_TOO_MANY_KEYS');
    const cp = readSceneCheckpoint(store, chat.id, source.id);
    expect(cp?.scriptReceipt?.error).toContain('WORK_STATE_TOO_MANY_KEYS');
  });

  const renderPayload: ScriptRenderViewPayload = {
    tag: 'Panel',
    placement: 'inline',
    props: {},
    slots: {},
    state: {},
    controls: {},
    meta: {
      canChangeOpening: false,
      openingId: null,
      openingTitle: null,
      userName: 'Reader',
      sceneCount: 1,
      turnNumber: 1,
      bgm: null,
      openings: [],
    },
    work: { id: 'w1', title: 'Work', openingIds: [], openings: [] },
    imageAliases: { hero: '/api/package-image-blobs/aaa' },
    images: [{ id: 'hero', url: '/api/package-image-blobs/aaa', title: 'A' }],
    audio: { tracks: [], themes: {} },
    entities: [{ id: 'e1', slug: 'e1', name: 'Alice', kind: 'character', aliases: [] }],
    sceneText: 'hello',
    recentScenes: [{ sourceId: 's1', text: 'hello' }],
  };

  test('renderView drops abandoned queued views but shares pending and completed work', () => {
    const messages: { id: number; payload: ScriptRenderViewPayload }[] = [];
    let worker!: MockWorker;
    class MockWorker {
      onmessage?: (event: MessageEvent) => void;
      onerror?: (event: { message: string }) => void;
      terminate = vi.fn();
      constructor() {
        worker = this;
      }
      postMessage(message: (typeof messages)[number]) {
        messages.push(message);
      }
    }
    vi.stubGlobal('Worker', MockWorker);
    const observe = (tag: string, receive: () => void) =>
      subscribeWorkViewRender(
        {
          bundle: {
            digest: 'render-test',
            entry: 'main',
            modules: [],
            hooks: ['renderView'],
            auxEnabled: false,
          },
          payload: { ...renderPayload, tag },
          disableBotAssets: false,
        },
        receive
      );
    const finish = (index: number) =>
      worker.onmessage?.(
        new MessageEvent('message', {
          data: {
            id: messages[index].id,
            result: { ok: true, html: 'ok', logs: [], elapsedMs: 1, hasHook: true },
          },
        })
      );
    const dropped = vi.fn();
    const received = vi.fn();
    try {
      observe('active', dropped)?.();
      observe('abandoned', dropped)?.();
      const unsubscribe = observe('shared', dropped);
      observe('shared', received);
      unsubscribe?.();
      observe('current', received);
      observe('active', received);
      expect(messages).toHaveLength(1);
      finish(0);
      finish(1);
      finish(2);
      observe('shared', received);
      expect(messages.map(({ payload }) => payload.tag)).toEqual(['active', 'shared', 'current']);
      expect(dropped).not.toHaveBeenCalled();
      expect(received).toHaveBeenCalledTimes(4);
    } finally {
      worker?.onerror?.({ message: 'test complete' });
      vi.unstubAllGlobals();
    }
  });

  test('renderView cache keys include work and audio metadata as well as image and entity contents', () => {
    const base = renderPayload;
    const keyBase = buildRenderViewCacheKey('digest-1', base, false);
    const keyAliasChanged = buildRenderViewCacheKey(
      'digest-1',
      { ...base, imageAliases: { hero: '/api/package-image-blobs/bbb' } },
      false
    );
    const keyImageChanged = buildRenderViewCacheKey(
      'digest-1',
      { ...base, images: [{ id: 'hero', url: '/api/package-image-blobs/bbb', title: 'B' }] },
      false
    );
    const keyEntityChanged = buildRenderViewCacheKey(
      'digest-1',
      {
        ...base,
        entities: [{ id: 'e1', slug: 'e1', name: 'Bob', kind: 'character', aliases: [] }],
      },
      false
    );

    expect(keyBase).not.toBe(keyAliasChanged);
    expect(keyBase).not.toBe(keyImageChanged);
    expect(keyBase).not.toBe(keyEntityChanged);
    expect(keyBase).not.toBe(
      buildRenderViewCacheKey('digest-1', { ...base, work: { ...base.work, title: 'Book' } }, false)
    );
    expect(keyBase).not.toBe(
      buildRenderViewCacheKey(
        'digest-1',
        {
          ...base,
          audio: { tracks: [{ id: 'intro', kind: 'bgm', title: 'Intro' }], themes: {} },
        },
        false
      )
    );
  });

  test('AttemptStore.list parses request and response fields accurately', () => {
    const { store } = setupStore();
    const chat = createFixtureChat(store, 'Attempts Parse Chat');
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,response,input_tokens,output_tokens,cost_usd,raw_usage,started_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        'att-1',
        chat.id,
        null,
        null,
        'main',
        'conn-1',
        'model-1',
        'completed',
        JSON.stringify({
          pricingSnapshot: { inputPerMillion: 1 },
          pricingStartedAt: now,
          messages: [{ role: 'user', text: 'hi' }],
        }),
        JSON.stringify({
          estimatedCost: 0.0123,
          text: 'hello',
        }),
        10,
        20,
        0.0123,
        JSON.stringify({ total_tokens: 30 }),
        now
      );

    const [attempt] = store.attempts.list(chat.id);
    expect(attempt?.estimatedCost).toBe(0.0123);
    expect(attempt?.pricingSnapshot).toEqual({ inputPerMillion: 1 });
    expect(attempt?.pricingStartedAt).toBe(now);
    expect(attempt?.request).toEqual({
      pricingSnapshot: { inputPerMillion: 1 },
      pricingStartedAt: now,
      messages: [{ role: 'user', text: 'hi' }],
    });
    expect(attempt?.response).toEqual({ estimatedCost: 0.0123, text: 'hello' });
  });

  test('TaskRuntime.pumpIllustrations fails queued row when runIllustration throws before claiming', async () => {
    const runIllustration = vi.fn(async () => {
      throw new Error('corrupt input before claim');
    });
    const { store, runtime } = setupStore({ runIllustration });
    const chat = createFixtureChat(store, 'Queued Illustration Chat');
    const source = completedSource(store, chat.id, '삽화 테스트 장면');
    const now = new Date().toISOString();

    store.db
      .prepare(
        `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,owner,attempt,input,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        'ill-queued-1',
        chat.id,
        source.id,
        source.hash,
        'manual',
        'queued',
        0,
        null,
        1,
        '{}',
        now,
        now
      );

    runtime!.pumpIllustrations();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const row = store.db
      .prepare('SELECT status, error FROM illustration_jobs WHERE id=?')
      .get('ill-queued-1') as { status: string; error: string | null } | undefined;
    expect(row?.status).toBe('failed');
    expect(row?.error).toBe('ILLUSTRATION_FAILED');
    expect(runIllustration).toHaveBeenCalledTimes(1);
  });
});
