import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { libraryOperations } from '#contracts/operations';
import { createApp, type App } from '../server/app.js';
import { createPackageStart } from '../server/library/package-start.js';
import { PACKAGE_PRESENTATION_RENDERER_VERSION } from '../server/library/package-presentation.js';
import { renderNativeRisuMessage } from '../server/risu/risu-native-render.js';
import { trackNativeRisuViewportDependency } from '../server/risu/risu-native-viewport.js';
import { presentationViewportKeySuffix } from '../web/features/library/PackagePresentation.js';
import {
  deriveSceneRepresentation,
  resolveDisplayTranslationJob,
} from '../web/features/reader/scene-representation.js';
import { nativeContent } from './fixtures/native-content.js';

const apps: App[] = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createTestApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-presentation-batch-'));
  dirs.push(dir);
  const created = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'synthetic-presentation-batch',
    testMode: true,
  });
  apps.push(created);
  return { app: created, dir };
}

function countDiskCacheFiles(dbPath: string): number {
  const cacheDir = `${dbPath}.presentation-cache`;
  try {
    return readdirSync(cacheDir).filter((name) =>
      name.startsWith(`v${PACKAGE_PRESENTATION_RENDERER_VERSION}-`)
    ).length;
  } catch {
    return 0;
  }
}

async function createRisuBotChat(
  app: App,
  options: {
    id: string;
    firstMes: string;
    backgroundHTML?: string;
    luaCode?: string;
    sceneCount?: number;
  }
) {
  const pkg = nativeContent(
    {
      name: `Bot ${options.id}`,
      description: 'Batch & viewport test bot',
      first_mes: options.firstMes,
      extensions: {
        risuai: {
          ...(options.backgroundHTML ? { backgroundHTML: options.backgroundHTML } : {}),
          ...(options.luaCode
            ? {
                triggerscript: [
                  {
                    comment: 'Viewport/Clock Lua',
                    type: 'start',
                    conditions: [],
                    effect: [{ type: 'triggerlua', code: options.luaCode }],
                  },
                ],
              }
            : {}),
        },
      },
    },
    { id: options.id }
  );
  const bot = app.store.product.content({
    kind: 'bot',
    title: `Bot ${options.id}`,
    description: 'Batch & viewport test bot',
    text: '',
    loading: 'pinned',
    relatedIds: [],
    package: pkg,
  });
  const chat = app.store.createChat(`Chat ${options.id}`, { botId: bot.id });
  const started = await createPackageStart(app.store, chat.id, {
    packageId: bot.id,
    packageRevision: bot.revision,
    startId: (bot as import('../core/product.js').LegacyRisuContent).package!.starts![0]!.id,
    expectedSettingsRevision: chat.settingsRevision,
    expectedProfileRevision: app.store.product.profile(chat.id).revision,
    idempotencyKey: `start-${options.id}`,
  });
  const sourceIds: string[] = [started.run.sourceRevision!];
  const openingRun = app.store.run(started.run.id);
  const profileSnapshot = app.store.product.snapshot(chat.id, 'inspect', sourceIds[0]!);
  const totalScenes = options.sceneCount ?? 1;
  let parentRevision = sourceIds[0]!;
  for (let i = 1; i < totalScenes; i++) {
    const runResult = app.store.createRun(
      chat.id,
      {
        request: `Turn ${i} request`,
        expectedRevision: parentRevision,
        expectedSettingsRevision: chat.settingsRevision,
        idempotencyKey: `turn-${options.id}-${i}`,
      },
      (currentChat) => ({
        chatId: chat.id,
        parentRevision,
        settingsRevision: currentChat.settingsRevision,
        settings: currentChat.settings,
        request: `Turn ${i} request`,
        history: [],
        resources: openingRun.snapshot.resources,
        profile: profileSnapshot,
      })
    );
    app.store.startRun(runResult.run.id);
    const createdSource = app.store.completeRun(
      runResult.run.id,
      `Scene ${i}: ${options.firstMes}`,
      { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }
    );
    parentRevision = createdSource.id;
    sourceIds.push(parentRevision);
  }
  return { bot, chat, sourceIds };
}

describe('Batch presentation endpoint and viewport dependency tracking', () => {
  test('validates readPackagePresentations contract bounds and viewportDependency schema', () => {
    expect(
      libraryOperations.readPackagePresentations.input.safeParse({
        id: 'chat-1',
        sourceIds: ['src-1', 'src-2'],
        viewportWidth: 1280,
        viewportHeight: 800,
      }).success
    ).toBe(true);

    expect(
      libraryOperations.readPackagePresentations.input.safeParse({
        id: 'chat-1',
        sourceIds: [],
      }).success
    ).toBe(false);

    expect(
      libraryOperations.readPackagePresentations.input.safeParse({
        id: 'chat-1',
        sourceIds: Array.from({ length: 51 }, (_, i) => `src-${i}`),
      }).success
    ).toBe(false);

    expect(
      libraryOperations.readPackagePresentations.input.safeParse({
        id: 'chat-1',
        sourceIds: ['src-1'],
        unexpectedField: true,
      }).success
    ).toBe(false);
  });

  test('propagates viewport dependency across worker threads for none, mobile, and exact CBS macros', async () => {
    const baseNative = nativeContent({ name: 'Viewport Probe' }, { id: 'viewport-probe' })
      .nativeRisu!;

    const none = await trackNativeRisuViewportDependency(() =>
      renderNativeRisuMessage({
        native: baseNative,
        text: 'Hello {{char}}',
        context: { variables: {}, viewport: { width: 1280, height: 800 }, displaying: true },
      })
    );
    expect(none.viewportDependency).toBe('none');

    const mobileDesktop = await trackNativeRisuViewportDependency(() =>
      renderNativeRisuMessage({
        native: baseNative,
        text: 'Mobile={{metadata::mobile}}',
        context: { variables: {}, viewport: { width: 1280, height: 800 }, displaying: true },
      })
    );
    expect(mobileDesktop.viewportDependency).toBe('mobile');
    expect(mobileDesktop.value.html).toContain('Mobile=0');

    const mobilePhone = await trackNativeRisuViewportDependency(() =>
      renderNativeRisuMessage({
        native: baseNative,
        text: 'Mobile={{metadata::mobile}}',
        context: { variables: {}, viewport: { width: 412, height: 915 }, displaying: true },
      })
    );
    expect(mobilePhone.viewportDependency).toBe('mobile');
    expect(mobilePhone.value.html).toContain('Mobile=1');

    const exactWidth = await trackNativeRisuViewportDependency(() =>
      renderNativeRisuMessage({
        native: baseNative,
        text: 'W={{screen_width}}',
        context: { variables: {}, viewport: { width: 1280, height: 800 }, displaying: true },
      })
    );
    expect(exactWidth.viewportDependency).toBe('exact');
    expect(exactWidth.value.html).toContain('W=1280');

    const exactHeight = await trackNativeRisuViewportDependency(() =>
      renderNativeRisuMessage({
        native: baseNative,
        text: 'H={{screenheight}}',
        context: { variables: {}, viewport: { width: 1280, height: 800 }, displaying: true },
      })
    );
    expect(exactHeight.viewportDependency).toBe('exact');
    expect(exactHeight.value.html).toContain('H=800');

    const both = await trackNativeRisuViewportDependency(() =>
      renderNativeRisuMessage({
        native: baseNative,
        text: 'M={{metadata::mobile}} W={{screenwidth}}',
        context: { variables: {}, viewport: { width: 1280, height: 800 }, displaying: true },
      })
    );
    expect(both.viewportDependency).toBe('exact');
  });

  test('normalizes server memory and disk caches by actual viewport dependency', async () => {
    const { app } = await createTestApp();

    // 1. Viewport-independent card ('none'): 1280 -> 1279 produces 0 new disk cache files and matches ETag.
    const staticChat = await createRisuBotChat(app, {
      id: 'static-card',
      firstMes: 'Plain story prose for {{char}}.',
    });
    const staticSourceId = staticChat.sourceIds[0]!;
    const staticUrl = (w: number, h: number) =>
      `/api/chats/${staticChat.chat.id}/sources/${staticSourceId}/presentation?viewportWidth=${w}&viewportHeight=${h}`;

    const r1 = await app.inject({ method: 'GET', url: staticUrl(1280, 800) });
    expect(r1.statusCode).toBe(200);
    const body1 = libraryOperations.readPackagePresentation.output.parse(r1.json());
    expect(body1.viewportDependency).toBe('none');
    const filesAfterStatic1 = countDiskCacheFiles(app.store.path);
    expect(filesAfterStatic1).toBe(1);

    const r2 = await app.inject({ method: 'GET', url: staticUrl(1279, 800) });
    expect(r2.statusCode).toBe(200);
    expect(r2.headers.etag).toBe(r1.headers.etag);
    expect(countDiskCacheFiles(app.store.path)).toBe(filesAfterStatic1);

    const r304 = await app.inject({
      method: 'GET',
      url: staticUrl(1279, 800),
      headers: { 'if-none-match': String(r1.headers.etag) },
    });
    expect(r304.statusCode).toBe(304);

    // 2. Mobile-only card ('mobile'): reuses cache within desktop (>760), re-renders when crossing <=760.
    const mobileChat = await createRisuBotChat(app, {
      id: 'mobile-card',
      firstMes: 'Layout={{metadata::mobile}}',
    });
    const mobileSourceId = mobileChat.sourceIds[0]!;
    const mobileUrl = (w: number, h: number) =>
      `/api/chats/${mobileChat.chat.id}/sources/${mobileSourceId}/presentation?viewportWidth=${w}&viewportHeight=${h}`;

    const m1 = await app.inject({ method: 'GET', url: mobileUrl(1280, 800) });
    expect(m1.statusCode).toBe(200);
    const mBody1 = libraryOperations.readPackagePresentation.output.parse(m1.json());
    expect(mBody1.viewportDependency).toBe('mobile');
    expect(mBody1.original.html).toContain('Layout=0');
    const filesAfterMobileDesktop = countDiskCacheFiles(app.store.path);
    expect(filesAfterMobileDesktop).toBe(filesAfterStatic1 + 1);

    const m2 = await app.inject({ method: 'GET', url: mobileUrl(1000, 800) });
    expect(m2.statusCode).toBe(200);
    expect(m2.headers.etag).toBe(m1.headers.etag);
    expect(countDiskCacheFiles(app.store.path)).toBe(filesAfterMobileDesktop);

    const m3 = await app.inject({ method: 'GET', url: mobileUrl(700, 800) });
    expect(m3.statusCode).toBe(200);
    const mBody3 = libraryOperations.readPackagePresentation.output.parse(m3.json());
    expect(mBody3.viewportDependency).toBe('mobile');
    expect(mBody3.original.html).toContain('Layout=1');
    expect(m3.headers.etag).not.toBe(m1.headers.etag);
    const filesAfterMobilePhone = countDiskCacheFiles(app.store.path);
    expect(filesAfterMobilePhone).toBe(filesAfterMobileDesktop + 1);

    const m4 = await app.inject({ method: 'GET', url: mobileUrl(600, 800) });
    expect(m4.statusCode).toBe(200);
    expect(m4.headers.etag).toBe(m3.headers.etag);
    expect(countDiskCacheFiles(app.store.path)).toBe(filesAfterMobilePhone);

    // 3. Exact viewport card ('exact'): 1280 -> 1279 re-renders with exact width.
    const exactChat = await createRisuBotChat(app, {
      id: 'exact-card',
      firstMes: 'Width={{screenwidth}}',
    });
    const exactSourceId = exactChat.sourceIds[0]!;
    const exactUrl = (w: number, h: number) =>
      `/api/chats/${exactChat.chat.id}/sources/${exactSourceId}/presentation?viewportWidth=${w}&viewportHeight=${h}`;

    const e1 = await app.inject({ method: 'GET', url: exactUrl(1280, 800) });
    expect(e1.statusCode).toBe(200);
    const eBody1 = libraryOperations.readPackagePresentation.output.parse(e1.json());
    expect(eBody1.viewportDependency).toBe('exact');
    expect(eBody1.original.html).toContain('Width=1280');
    const filesAfterExact1 = countDiskCacheFiles(app.store.path);
    expect(filesAfterExact1).toBe(filesAfterMobilePhone + 1);

    const e2 = await app.inject({ method: 'GET', url: exactUrl(1279, 800) });
    expect(e2.statusCode).toBe(200);
    const eBody2 = libraryOperations.readPackagePresentation.output.parse(e2.json());
    expect(eBody2.viewportDependency).toBe('exact');
    expect(eBody2.original.html).toContain('Width=1279');
    expect(countDiskCacheFiles(app.store.path)).toBe(filesAfterExact1 + 1);
  });

  test('batches 30 scenes in one POST with minimal SQLite statements, reuses cache on 1px resize, and matches single-scene GET', async () => {
    const { app } = await createTestApp();
    const { chat, sourceIds } = await createRisuBotChat(app, {
      id: 'thirty-scene-bot',
      firstMes: 'Rendered prose for {{char}}.',
      sceneCount: 30,
    });
    expect(sourceIds).toHaveLength(30);

    let sqlCount = 0;
    const originalPrepare = app.store.db.prepare.bind(app.store.db);
    vi.spyOn(app.store.db, 'prepare').mockImplementation(((sql: string) => {
      sqlCount++;
      return originalPrepare(sql);
    }) as typeof app.store.db.prepare);

    // Cold batch load for 30 scenes
    sqlCount = 0;
    const coldRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/presentations/batch`,
      payload: {
        sourceIds,
        viewportWidth: 1280,
        viewportHeight: 800,
      },
    });
    expect(coldRes.statusCode, coldRes.body).toBe(200);
    expect(coldRes.headers['cache-control']).toBe('private, no-cache');
    const coldSqlCount = sqlCount;
    const coldParsed = libraryOperations.readPackagePresentations.output.parse(coldRes.json());
    expect(Object.keys(coldParsed.presentations)).toHaveLength(30);
    for (const sourceId of sourceIds) {
      expect(coldParsed.presentations[sourceId]?.viewportDependency).toBe('none');
      expect(coldParsed.presentations[sourceId]?.original.html).toContain(
        'Rendered prose for Bot thirty-scene-bot.'
      );
    }
    const filesAfterCold = countDiskCacheFiles(app.store.path);
    expect(filesAfterCold).toBe(30);
    // Batch load must run a small constant number of SQLite statements, far below the old 1,051.
    expect(coldSqlCount).toBeLessThan(60);

    // Warm 1px resize (1280 -> 1279): 0 new disk cache files, identical output, low SQL count.
    sqlCount = 0;
    const warmRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/presentations/batch`,
      payload: {
        sourceIds,
        viewportWidth: 1279,
        viewportHeight: 800,
      },
    });
    expect(warmRes.statusCode).toBe(200);
    expect(countDiskCacheFiles(app.store.path)).toBe(filesAfterCold);
    expect(sqlCount).toBeLessThan(40);
    expect(warmRes.json()).toEqual(coldRes.json());

    // Single-scene GET remains operational and returns the exact same presentation.
    const singleRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${sourceIds[15]}/presentation?viewportWidth=1279&viewportHeight=800`,
    });
    expect(singleRes.statusCode).toBe(200);
    expect(singleRes.json()).toEqual(coldParsed.presentations[sourceIds[15]!]);
  });

  test('marks volatile presentations in batch as Cache-Control: no-store without writing disk cache', async () => {
    const { app } = await createTestApp();
    const { chat, sourceIds } = await createRisuBotChat(app, {
      id: 'volatile-batch-bot',
      firstMes: 'Clock={{unixtime}}',
      sceneCount: 3,
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/presentations/batch`,
      payload: { sourceIds, viewportWidth: 1280, viewportHeight: 800 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const parsed = libraryOperations.readPackagePresentations.output.parse(res.json());
    for (const sourceId of sourceIds) {
      expect(parsed.presentations[sourceId]?.volatile).toBe(true);
    }
    expect(countDiskCacheFiles(app.store.path)).toBe(0);
  });

  test('propagates viewport dependency from Lua editDisplay calling cbs()', async () => {
    const { app } = await createTestApp();
    const { chat, sourceIds } = await createRisuBotChat(app, {
      id: 'lua-viewport-bot',
      firstMes: 'Base text',
      luaCode: `
        listenEdit("editDisplay", function(id, data)
          return data .. " [mobile=" .. cbs("{{metadata::mobile}}") .. "]"
        end)
      `,
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${sourceIds[0]}/presentation?viewportWidth=1280&viewportHeight=800`,
    });
    expect(res.statusCode).toBe(200);
    const body = libraryOperations.readPackagePresentation.output.parse(res.json());
    expect(body.viewportDependency).toBe('mobile');
    expect(body.original.html).toContain('[mobile=0]');
  });

  test('computes scoped client viewport key suffixes for none, mobile, and exact modes', () => {
    expect(presentationViewportKeySuffix('none', { width: 1280, height: 800 })).toBe('');
    expect(presentationViewportKeySuffix('none', { width: 1279, height: 800 })).toBe('');

    expect(presentationViewportKeySuffix('mobile', { width: 1280, height: 800 })).toBe(':m:0');
    expect(presentationViewportKeySuffix('mobile', { width: 761, height: 800 })).toBe(':m:0');
    expect(presentationViewportKeySuffix('mobile', { width: 760, height: 800 })).toBe(':m:1');
    expect(presentationViewportKeySuffix('mobile', { width: 412, height: 915 })).toBe(':m:1');

    expect(presentationViewportKeySuffix('exact', { width: 1280, height: 800 })).toBe(
      ':e:1280x800'
    );
    expect(presentationViewportKeySuffix('exact', { width: 1279, height: 800 })).toBe(
      ':e:1279x800'
    );
  });

  test('isolates missing sources and per-scene Lua render failures without breaking other scenes in a batch', async () => {
    const { app } = await createTestApp();
    const { chat, sourceIds } = await createRisuBotChat(app, {
      id: 'partial-failure-bot',
      firstMes: 'Base text',
      luaCode: `
        listenEdit("editDisplay", function(id, data)
          if string.find(data, "Scene 1:") then
            error("intentional scene failure")
          end
          return data .. " [ok]"
        end)
      `,
      sceneCount: 3,
    });

    const missingId = 'missing-source-id';
    const res = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/presentations/batch`,
      payload: {
        sourceIds: [sourceIds[0]!, missingId, sourceIds[1]!, sourceIds[2]!],
        viewportWidth: 1280,
        viewportHeight: 800,
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const parsed = libraryOperations.readPackagePresentations.output.parse(res.json());
    expect(parsed.presentations[sourceIds[0]!]?.original.html).toContain('[ok]');
    // Scene 2 renders cleanly even after Scene 1 threw inside the shared worker session.
    expect(parsed.presentations[sourceIds[2]!]?.original.html).toContain('[ok]');
    expect(parsed.presentations[missingId]).toBeUndefined();
    expect(parsed.presentations[sourceIds[1]!]).toBeUndefined();
    expect(parsed.errors?.[missingId]).toMatchObject({ status: 404, error: 'Source not found' });
    expect(parsed.errors?.[sourceIds[1]!]).toMatchObject({
      status: 500,
      code: 'RISU_NATIVE_LUA_FAILED',
    });
  });

  test('resolveDisplayTranslationJob matches deriveSceneRepresentation for stale translations', () => {
    const source = { id: 'src-1', hash: 'hash-edited' };
    const staleJob = {
      id: 'job-1',
      chatId: 'chat-1',
      sourceRevision: 'src-1',
      sourceHash: 'hash-original',
      kind: 'translation' as const,
      status: 'completed' as const,
      revision: 1,
      generation: 1,
      attempt: 1,
      error: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      result: {
        sourceRevision: 'src-1',
        sourceHash: 'hash-original',
        text: '이전 번역',
        mock: false,
      },
    };
    const derived = deriveSceneRepresentation({
      source,
      jobs: [staleJob],
      mode: 'translation',
      translationRequestPending: false,
    });
    expect(resolveDisplayTranslationJob(source, [staleJob])).toEqual(derived.displayTranslation);
    expect(derived.displayTranslation?.id).toBe('job-1');
  });
});
