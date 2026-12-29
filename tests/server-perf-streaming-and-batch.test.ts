import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import type { RunSnapshot } from '../core/types.js';
import { createApp, type App } from '../server/app.js';
import { exportManuscriptFile } from '../server/chat/manuscript-export.js';
import { writeExternalBlob } from '../server/db/blob-store.js';
import { measureSql, type SqlUsage } from '../server/db/sql-metrics.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { registerFont } from '../server/library/fonts.js';
import { createEntity, createEpistemic } from '../server/library/narrative-graph-store.js';
import { preparePresentationBatch } from '../server/library/package-presentation-routes.js';
import { storePreparedThemeAsset } from '../server/library/theme-assets.js';
import { PushService } from '../server/push-service.js';
import { Store } from '../server/store.js';

const apps: App[] = [];
const stores: Store[] = [];
const services: PushService[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function createTempApp() {
  const dir = tempDir('uimori-server-perf-');
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'test-server-perf',
    testMode: true,
  });
  apps.push(app);
  return { app, dir };
}

function createTempStore() {
  const dir = tempDir('uimori-server-perf-store-');
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

function makeFakeWoff2(length = 96): Buffer {
  const buf = Buffer.alloc(length, 0x41);
  buf.write('wOF2', 0, 'ascii');
  buf.writeUInt32BE(length, 8);
  buf.writeUInt16BE(1, 12);
  buf.writeUInt16BE(0, 14);
  buf.writeUInt32BE(length, 16);
  return buf;
}

const TINY_WEBP = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');

function seedNativeWorkWithScenes(store: Store, sceneCount: number) {
  const work = createEmptyNativeWork();
  const bot = store.product.content({
    kind: 'bot',
    title: '성능 검증 작품',
    description: '배치 프리젠테이션과 원고 내보내기 테스트',
    format: NATIVE_WORK_FORMAT,
    work,
  });
  const { entity } = createEntity(store, bot.id, {
    slug: 'sera',
    name: '세라',
    kind: 'character',
    summaryMd: '주인공',
  });
  const { epistemic: secret } = createEpistemic(store, bot.id, {
    slug: 'hidden-key',
    title: '숨겨진 열쇠',
    truthMd: '열쇠는 지하실에 있다',
    defaultRevealed: false,
    disclosurePolicy: 'strict',
  });
  const chat = store.createChat('장편 성능 채팅', { botId: bot.id });
  const profile = store.profiles.snapshot(chat.id, 'inspect', null);
  const sourceIds: string[] = [];
  let parentRevision: string | null = null;
  store.transaction(() => {
    for (let i = 0; i < sceneCount; i++) {
      const { run } = store.createRunInTransaction(
        chat.id,
        {
          request: `장면 ${i + 1} 진행`,
          expectedRevision: parentRevision,
          expectedSettingsRevision: chat.settingsRevision,
          idempotencyKey: `perf-scene-${i}`,
        },
        (state) =>
          ({
            chatId: chat.id,
            parentRevision,
            settingsRevision: state.settingsRevision,
            settings: state.settings,
            request: `장면 ${i + 1} 진행`,
            history: [],
            resources: [],
            profile,
            settled: true,
          }) satisfies RunSnapshot
      );
      store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
      const src = store.completeRunInTransaction(
        run.id,
        `장면 ${i + 1} 첫째 문단입니다.\n\n장면 ${i + 1} 둘째 문단입니다.`,
        {
          modelCalls: 1,
          inputTokens: 10,
          outputTokens: 20,
          costUsd: 0.001,
        }
      );
      parentRevision = src.id;
      sourceIds.push(src.id);
    }
  });
  return { bot, entity, secret, chat: store.chat(chat.id), sourceIds };
}

describe('Track 2 server performance, streaming, and batch invariants', () => {
  test('streams externalized media, image, illustration, asset, font, and theme blobs with Range support', async () => {
    const { app } = await createTempApp();
    const store = app.store;

    // 1. Package media blob (audio) with 200, 206, open-ended 206, and 416 Range responses
    const audioBytes = Buffer.from(
      '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
    );
    const audioHash = createHash('sha256').update(audioBytes).digest('hex');
    expect(writeExternalBlob(store.db, audioHash, audioBytes)).toBe(true);
    store.db
      .prepare(
        'INSERT INTO media_blobs(hash,kind,mime,bytes,byte_length,created_at) VALUES(?,?,?,?,?,?)'
      )
      .run(audioHash, 'audio', 'audio/mpeg', null, audioBytes.length, new Date().toISOString());

    const fullMedia = await app.inject({
      method: 'GET',
      url: `/api/package-media-blobs/${audioHash}`,
    });
    expect(fullMedia.statusCode).toBe(200);
    expect(fullMedia.headers['content-type']).toBe('audio/mpeg');
    expect(fullMedia.headers['accept-ranges']).toBe('bytes');
    expect(fullMedia.rawPayload).toEqual(audioBytes);

    const partialMedia = await app.inject({
      method: 'GET',
      url: `/api/package-media-blobs/${audioHash}`,
      headers: { range: 'bytes=10-19' },
    });
    expect(partialMedia.statusCode).toBe(206);
    expect(partialMedia.headers['content-range']).toBe(`bytes 10-19/${audioBytes.length}`);
    expect(partialMedia.rawPayload).toEqual(audioBytes.subarray(10, 20));

    const openEndMedia = await app.inject({
      method: 'GET',
      url: `/api/package-media-blobs/${audioHash}`,
      headers: { range: 'bytes=50-' },
    });
    expect(openEndMedia.statusCode).toBe(206);
    expect(openEndMedia.rawPayload).toEqual(audioBytes.subarray(50));

    const invalidRange = await app.inject({
      method: 'GET',
      url: `/api/package-media-blobs/${audioHash}`,
      headers: { range: 'bytes=999-1200' },
    });
    expect(invalidRange.statusCode).toBe(416);

    // 2. Package image blob
    const imgHash = createHash('sha256').update(TINY_WEBP).digest('hex');
    storeImage(store.db, { hash: imgHash, mime: 'image/webp', bytes: TINY_WEBP });
    const pkgImg = await app.inject({
      method: 'GET',
      url: `/api/package-image-blobs/${imgHash}`,
    });
    expect(pkgImg.statusCode).toBe(200);
    expect(pkgImg.rawPayload).toEqual(TINY_WEBP);

    // 3. Illustration image route
    const { chat, sourceIds } = seedNativeWorkWithScenes(store, 1);
    const jobId = randomUUID();
    const imageId = randomUUID();
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at)
         VALUES(?,?,?,?,'manual','completed','{}',?,?)`
      )
      .run(jobId, chat.id, sourceIds[0]!, store.source(sourceIds[0]!).hash, now, now);
    store.db
      .prepare(
        `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
         VALUES(?,?,?,0,'image/webp',?,'{"caption":"테스트"}',?)`
      )
      .run(imageId, jobId, chat.id, imgHash, now);
    const illRes = await app.inject({
      method: 'GET',
      url: `/api/illustration-images/${imageId}`,
    });
    expect(illRes.statusCode).toBe(200);
    expect(illRes.rawPayload).toEqual(TINY_WEBP);

    // 4. Chat asset route
    const asset = store.assets.reuseIllustration(chat.id, {
      hash: imgHash,
      mime: 'image/webp',
      caption: '테스트 에셋',
    });
    const assetRes = await app.inject({
      method: 'GET',
      url: `/api/assets/${asset.id}`,
    });
    expect(assetRes.statusCode).toBe(200);
    expect(assetRes.rawPayload).toEqual(TINY_WEBP);

    // 5. Registered font route (real registerFont externalizes to blob pool)
    const woff2 = makeFakeWoff2(128);
    const fontAsset = registerFont(store, { title: 'Stream Font', bytes: woff2 });
    const fontRes = await app.inject({
      method: 'GET',
      url: `/api/fonts/${fontAsset.id}/file`,
    });
    expect(fontRes.statusCode).toBe(200);
    expect(fontRes.headers['content-type']).toBe('font/woff2');
    expect(fontRes.rawPayload).toEqual(woff2);

    // 6. Theme asset route
    const themeAsset = storePreparedThemeAsset(store.db, {
      kind: 'font',
      mime: 'font/woff2',
      bytes: woff2,
      hash: createHash('sha256').update(woff2).digest('hex'),
    });
    const themeRes = await app.inject({
      method: 'GET',
      url: `/api/theme-assets/${themeAsset.hash}`,
    });
    expect(themeRes.statusCode).toBe(200);
    expect(themeRes.headers['content-type']).toBe('font/woff2');
    expect(themeRes.rawPayload).toEqual(woff2);
  });

  test('09-03: preparePresentationBatch matches single-scene output with narrative ledger/edits/flashback and stays within bounded SQL budget', async () => {
    const store = createTempStore();
    const { entity, secret, chat, sourceIds } = seedNativeWorkWithScenes(store, 60);

    // Add baseline + scene ledger events (fact + secret knowledge + edit + sceneOverride + flashback)
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'fact',
      op: 'assert',
      origin: 'author',
      payload: {
        kind: 'fact',
        factType: 'status',
        subjectEntityId: entity.id,
        textMd: '세라는 여행 중이다.',
        visibility: { kind: 'public' },
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sourceIds[10]!,
      kind: 'fact',
      op: 'assert',
      origin: 'author',
      payload: {
        kind: 'fact',
        factType: 'event',
        subjectEntityId: entity.id,
        textMd: '비밀 장치가 작동했다.',
        visibility: { kind: 'requires-secret', secretId: secret.id },
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sourceIds[25]!,
      kind: 'epistemic',
      op: 'assert',
      origin: 'author',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: entity.id,
        state: 'knows',
      },
    });
    store.editSource(sourceIds[15]!, {
      text: '수정된 16번째 장면 본문입니다.\n\n두 번째 문단.',
      expectedRevision: 0,
    });
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        sceneOverrides: {
          [sourceIds[20]!]: { kind: 'omitted' },
        },
      },
    });

    // Attach a flashback readScope to one settled scene snapshot to verify flashback parity
    const flashbackSource = store.source(sourceIds[55]!);
    const fbRunRow = store.db
      .prepare('SELECT snapshot FROM runs WHERE id=?')
      .get(flashbackSource.runId!) as { snapshot: string };
    const fbSnapshot = JSON.parse(fbRunRow.snapshot) as RunSnapshot;
    fbSnapshot.readScope = {
      mode: 'flashback',
      readThroughRevision: sourceIds[12]!,
      writeParentRevision: sourceIds[54]!,
    };
    store.db
      .prepare('UPDATE runs SET snapshot=? WHERE id=?')
      .run(JSON.stringify(fbSnapshot), flashbackSource.runId!);

    const targetIds = sourceIds.slice(35, 60); // 25 scenes including flashback at index 55
    const viewport = { width: 1280, height: 800, coarse: false };
    const fixedNow = () => 1_700_000_000_000;

    // Warm the profile snapshot cache so we directly compare batch vs per-scene narrative work
    store.profiles.snapshotReadOnly(chat.id, 'inspect', chat.headRevision);

    // Measure batched preparePresentationBatch SQL statements
    const batchUsage: SqlUsage = { statements: 0, elapsedMs: 0 };
    const batched = measureSql(batchUsage, () =>
      preparePresentationBatch(store, chat.id, targetIds, viewport, fixedNow)
    );
    expect(batched).toHaveLength(25);

    // Verify 100% parity against individual single-scene preparePresentationBatch calls
    const singleSumUsage: SqlUsage = { statements: 0, elapsedMs: 0 };
    for (let i = 0; i < targetIds.length; i++) {
      const id = targetIds[i]!;
      const [single] = measureSql(singleSumUsage, () =>
        preparePresentationBatch(store, chat.id, [id], viewport, fixedNow)
      );
      expect(batched[i]!.keys).toEqual(single!.keys);
      const batchRendered = await batched[i]!.compute();
      const singleRendered = await single!.compute();
      expect(batchRendered).toEqual(singleRendered);
    }
    // Batched 25-scene resolution stays compact (< 25 SQL total) and beats unbatched by >5x.
    expect(batchUsage.statements).toBeLessThan(25);
    expect(batchUsage.statements * 5).toBeLessThan(singleSumUsage.statements);
  });

  test('10-04: manuscript export stays within bounded SQL budget and writes raw EPUB illustration buffers accurately', () => {
    const store = createTempStore();
    const { chat, sourceIds } = seedNativeWorkWithScenes(store, 60);

    // Add translations for scenes 40..48 (leaving scene 49 untranslated to test missingTranslation policies)
    const now = new Date().toISOString();
    for (let i = 39; i < 48; i++) {
      const src = store.source(sourceIds[i]!);
      const jobId = randomUUID();
      store.db
        .prepare(
          `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,generation,revision,created_at,updated_at)
           VALUES(?,?,?,?,'translation','completed',1,1,?,?)`
        )
        .run(jobId, chat.id, src.id, src.hash, now, now);
      store.db
        .prepare('INSERT INTO job_results(job_id,generation,result,created_at) VALUES(?,1,?,?)')
        .run(
          jobId,
          JSON.stringify({
            mock: true,
            text: `번역 장면 ${i + 1} 첫 문단.\n\n번역 장면 ${i + 1} 둘째 문단.`,
            sourceRevision: src.id,
            sourceHash: src.hash,
          }),
          now
        );
    }

    // Attach an externalized illustration to scene 42
    const imgHash = createHash('sha256').update(TINY_WEBP).digest('hex');
    storeImage(store.db, { hash: imgHash, mime: 'image/webp', bytes: TINY_WEBP });
    const illustratedSource = store.source(sourceIds[41]!);
    const illJobId = randomUUID();
    store.db
      .prepare(
        `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at)
         VALUES(?,?,?,?,'manual','completed','{}',?,?)`
      )
      .run(illJobId, chat.id, illustratedSource.id, illustratedSource.hash, now, now);
    store.db
      .prepare(
        `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
         VALUES(?,?,?,0,'image/webp',?,'{"caption":"EPUB 삽화"}',?)`
      )
      .run(randomUUID(), illJobId, chat.id, imgHash, now);

    // 1. Source EPUB export of 10 scenes out of 60 stays well under 20 queries
    const epubUsage: SqlUsage = { statements: 0, elapsedMs: 0 };
    const epub = measureSql(epubUsage, () =>
      exportManuscriptFile(store, chat.id, {
        format: 'epub',
        mode: 'source',
        fromScene: 40,
        toScene: 49,
        includeIllustrations: true,
      })
    );
    expect(epubUsage.statements).toBeLessThan(20);
    expect(epub.contentType).toBe('application/epub+zip');
    expect(epub.body.subarray(0, 4).toString('ascii')).toBe('PK\x03\x04');
    // Stored image bytes appear directly inside the EPUB ZIP (store: true)
    expect(epub.body.includes(TINY_WEBP)).toBe(true);

    // 2. HTML export still embeds valid base64 data URI
    const html = exportManuscriptFile(store, chat.id, {
      format: 'html',
      mode: 'source',
      fromScene: 40,
      toScene: 42,
      includeIllustrations: true,
    });
    expect(html.body.toString('utf8')).toContain(
      `data:image/webp;base64,${TINY_WEBP.toString('base64')}`
    );

    // 3. Translation export with batched query: error / fallback-source / skip policies
    expect(() =>
      exportManuscriptFile(store, chat.id, {
        format: 'markdown',
        mode: 'translation',
        fromScene: 40,
        toScene: 49,
        missingTranslation: 'error',
      })
    ).toThrow(/MANUSCRIPT_TRANSLATION_MISSING/);

    const txUsage: SqlUsage = { statements: 0, elapsedMs: 0 };
    const skipped = measureSql(txUsage, () =>
      exportManuscriptFile(store, chat.id, {
        format: 'markdown',
        mode: 'translation',
        fromScene: 40,
        toScene: 49,
        missingTranslation: 'skip',
      })
    );
    expect(txUsage.statements).toBeLessThan(15);
    const md = skipped.body.toString('utf8');
    expect(md).toContain('번역 장면 40');
    expect(md).toContain('번역 장면 48');
    expect(md).not.toContain('장면 49');
  });

  test('read indexes, JobStore.batch index seek, epoch trigger scoping, and PushService prune throttle hold', async () => {
    const store = createTempStore();

    // 1. All 6 added read indexes exist
    const indexNames = new Set(
      (
        store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as {
          name: string;
        }[]
      ).map((r) => r.name)
    );
    for (const expectedIndex of [
      'assets_chat',
      'events_chat_entity',
      'events_at',
      'attempts_active',
      'push_outbox_prunable',
      'response_stream_tasks_running',
    ]) {
      expect(indexNames.has(expectedIndex)).toBe(true);
    }

    // 2. JobStore.batch seeks jobs_source_kind instead of scanning jobs_status_created
    const plan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         WITH pairs(source_revision, source_hash) AS (
           SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]') FROM json_each(?)
         )
         SELECT j.id
         FROM pairs p
         CROSS JOIN jobs j
         JOIN job_results r ON r.job_id=j.id
         WHERE j.source_revision=p.source_revision
           AND j.kind='translation'
           AND j.source_hash=p.source_hash
           AND j.status='completed'
         ORDER BY j.revision DESC`
      )
      .all(JSON.stringify([['s1', 'h1']])) as { detail: string }[];
    const planText = plan.map((row) => row.detail).join('\n');
    expect(planText).toContain('USING INDEX jobs_source_kind');
    expect(planText).not.toContain('jobs_status_created');

    // Verify JobStore.batch actually returns previousResult accurately
    const { chat, sourceIds } = seedNativeWorkWithScenes(store, 2);
    const src = store.source(sourceIds[0]!);
    const now = new Date().toISOString();
    const prevJobId = randomUUID();
    const activeJobId = randomUUID();
    store.db
      .prepare(
        `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,generation,revision,created_at,updated_at)
         VALUES(?,?,?,?,'translation','completed',1,1,?,?)`
      )
      .run(prevJobId, chat.id, src.id, src.hash, now, now);
    store.db
      .prepare('INSERT INTO job_results(job_id,generation,result,created_at) VALUES(?,1,?,?)')
      .run(
        prevJobId,
        JSON.stringify({
          mock: true,
          text: '이전 완료 번역',
          sourceRevision: src.id,
          sourceHash: src.hash,
        }),
        now
      );
    store.db
      .prepare(
        `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,generation,revision,created_at,updated_at)
         VALUES(?,?,?,?,'translation','running',1,2,?,?)`
      )
      .run(activeJobId, chat.id, src.id, src.hash, now, now);
    const batchJobs = store.jobs.batch([activeJobId], 'reader');
    expect(batchJobs.get(activeJobId)?.previousResult?.result.text).toBe('이전 완료 번역');

    // 3. _snapshot_epoch stays stable on normal turn append & title update, bumps on source_edits / chat settings
    const snapBefore = store.snapshotEpoch();
    store.db.prepare('UPDATE chats SET title=? WHERE id=?').run('새 제목', chat.id);
    store.transaction(() => {
      store.sources.createStandaloneInTransaction(chat.id, {
        text: '추가된 새 장면',
        parentRevision: sourceIds[1]!,
      });
    });
    expect(store.snapshotEpoch()).toBe(snapBefore);

    store.editSource(sourceIds[1]!, { text: '수정된 장면', expectedRevision: 0 });
    const snapAfterEdit = store.snapshotEpoch();
    expect(snapAfterEdit).toBeGreaterThan(snapBefore);

    store.db
      .prepare('UPDATE chats SET settings_revision=settings_revision+1 WHERE id=?')
      .run(chat.id);
    expect(store.snapshotEpoch()).toBeGreaterThan(snapAfterEdit);

    // 4. _gallery_epoch ignores non-content version writes and bumps on kind='content' writes
    const galBefore = store.galleryEpoch();
    store.db
      .prepare(
        "INSERT INTO versions(kind,id,revision,body,title) VALUES('theme','test-theme-epoch',1,'{}','Theme')"
      )
      .run();
    expect(store.galleryEpoch()).toBe(galBefore);
    store.db
      .prepare(
        "INSERT INTO versions(kind,id,revision,body,title) VALUES('content','test-content-epoch',1,'{}','Content')"
      )
      .run();
    expect(store.galleryEpoch()).toBeGreaterThan(galBefore);

    // 5. PushService throttles 7-day push_outbox DELETE to 10-minute intervals
    let clock = Date.parse('2026-06-01T00:00:00.000Z');
    const sessionHash = createHash('sha256').update('sess').digest('hex');
    const pushService = new PushService(store, {
      origin: 'http://localhost',
      canSend: () => true,
      sessionHash: () => sessionHash,
      now: () => clock,
      sender: async () => ({ status: 201 }),
    });
    services.push(pushService);

    store.db
      .prepare('INSERT INTO access_sessions(token_hash,authority_hash,last_seen_at) VALUES(?,?,?)')
      .run(sessionHash, 'auth', clock);
    const subId = randomUUID();
    store.db
      .prepare(
        `INSERT INTO push_subscriptions(id,client_id,session_hash,endpoint,keys,preferences,origin,revision,created_at,updated_at)
         VALUES(?,'c1',?,'https://push.example/1','{}','{}','http://localhost',1,?,?)`
      )
      .run(subId, sessionHash, new Date(clock).toISOString(), new Date(clock).toISOString());

    // First tick runs initial prune
    await pushService.tick();
    // Insert an 8-day-old sent row; ticking 1 minute later should NOT prune it yet
    const oldIso = new Date(clock - 8 * 86400_000).toISOString();
    store.db
      .prepare(
        `INSERT INTO push_outbox(subscription_id,event_key,kind,status,next_at,expires_at,created_at)
         VALUES(?,'old-1','main-completed','sent',?,?,?)`
      )
      .run(subId, oldIso, oldIso, oldIso);
    clock += 60_000;
    await pushService.tick();
    expect(
      (store.db.prepare('SELECT count(*) AS n FROM push_outbox').get() as { n: number }).n
    ).toBe(1);

    // Advancing past 10 minutes triggers the throttled prune
    clock += 10 * 60_000;
    await pushService.tick();
    expect(
      (store.db.prepare('SELECT count(*) AS n FROM push_outbox').get() as { n: number }).n
    ).toBe(0);
  });
});
