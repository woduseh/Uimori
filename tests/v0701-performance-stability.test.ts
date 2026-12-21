import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { matchEntityMentions, selectActiveCast } from '../core/cast-selection.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import type { VisibleEntity, VisibleNarrativeContext } from '../core/narrative-visibility.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { sha256Hex } from '../core/sha256.js';
import { createApp } from '../server/app.js';
import { readerDetail } from '../server/chat/reader.js';
import { measureSql } from '../server/db/sql-metrics.js';
import { storeImage } from '../server/illustration/image-storage.js';
import {
  createEntity,
  createEpistemic,
  readNarrativeGraph,
  readNarrativeGraphDigest,
  updateEntity,
} from '../server/library/narrative-graph-store.js';
import { Store } from '../server/store.js';
import { storyUiRoutes } from '../server/story/story-ui-routes.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';
import { createTestDirectory } from './fixtures/test-directory.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

function createTempStore(): Store {
  const dir = createTestDirectory('uimori-v0701-');
  const store = new Store(join(dir.directory, 'app.sqlite'));
  cleanup.push(() => {
    store.close();
    dir.remove();
  });
  return store;
}

describe('v0.70.1 performance & micro-loading regressions', () => {
  test('store.stmt() caches prepared statements during measureSql while still counting executions and respecting spies', () => {
    const store = createTempStore();
    const sql = 'SELECT COUNT(*) AS n FROM chats';
    const usage = { statements: 0, elapsedMs: 0 };

    measureSql(usage, () => {
      const first = store.stmt(sql);
      const second = store.stmt(sql);
      expect(second).toBe(first);
      first.get();
      second.get();
    });
    expect(usage.statements).toBe(2);

    const spy = vi.spyOn(store.db, 'prepare');
    try {
      store.stmt(sql).get();
      expect(spy).toHaveBeenCalledWith(sql);
    } finally {
      spy.mockRestore();
    }
  });

  test('readNarrativeGraph and digest cache per DB epoch and invalidate immediately on graph mutations', () => {
    const store = createTempStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '캐시 작품',
      description: '',
      work: createEmptyNativeWork('novel'),
    }) as NativeWorkContent;

    const first = readNarrativeGraph(store.db, work.id);
    const second = readNarrativeGraph(store.db, work.id);
    expect(second).toBe(first);
    const firstDigest = readNarrativeGraphDigest(store.db, work.id, first);
    expect(readNarrativeGraphDigest(store.db, work.id)).toBe(firstDigest);

    const { entity } = createEntity(store, work.id, {
      slug: 'seoha',
      kind: 'character',
      name: '한서하',
      aliases: ['서하'],
    });
    const afterCreate = readNarrativeGraph(store.db, work.id);
    expect(afterCreate).not.toBe(first);
    expect(afterCreate.entities.map((e) => e.id)).toEqual([entity.id]);
    const digestAfterCreate = readNarrativeGraphDigest(store.db, work.id, afterCreate);
    expect(digestAfterCreate).not.toBe(firstDigest);

    updateEntity(store, work.id, entity.id, { name: '한서하(수정)' });
    const afterUpdate = readNarrativeGraph(store.db, work.id);
    expect(afterUpdate.entities[0]?.name).toBe('한서하(수정)');
    expect(readNarrativeGraphDigest(store.db, work.id, afterUpdate)).not.toBe(digestAfterCreate);
  });

  test('presentationRevisions stays stable across next-turn direction and new-turn writeback, but advances on ancestor ledger and defaults changes', () => {
    const store = createTempStore();
    const created = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '안정 리비전 작품',
      description: '',
      work: createEmptyNativeWork('novel'),
    }) as NativeWorkContent;
    const { entity: hero } = createEntity(store, created.id, {
      slug: 'hero',
      kind: 'character',
      name: '주인공',
      aliases: [],
    });
    const { entity: cafe } = createEntity(store, created.id, {
      slug: 'cafe',
      kind: 'location',
      name: '카페',
      aliases: [],
    });
    const { epistemic: secret } = createEpistemic(store, created.id, {
      slug: 'secret-1',
      title: '비밀',
      truthMd: '숨겨진 진실',
    });

    const chat = store.createChat('리비전 격리 채팅', { botId: created.id });
    const s1 = completedSource(store, chat.id, '첫 장면 본문');
    const s2 = completedSource(store, chat.id, '둘째 장면 본문');

    const rev0 = readerDetail(store, chat.id, {}).reader.presentationRevisions;

    // 1. Updating next-turn direction MUST NOT invalidate already-committed scenes.
    store.narrativeLedger.updateFrame(chat.id, {
      direction: { locationId: cafe.id, includeIds: [hero.id] },
    });
    const revAfterDirection = readerDetail(store, chat.id, {}).reader.presentationRevisions;
    expect(revAfterDirection[s1.id]).toBe(rev0[s1.id]);
    expect(revAfterDirection[s2.id]).toBe(rev0[s2.id]);

    // 2. Committing a new turn s3 with auto-writeback anchored at s3 MUST NOT invalidate s1 or s2.
    const s3 = completedSource(store, chat.id, '셋째 장면 본문');
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s3.id,
      kind: 'fact',
      op: 'assert',
      origin: 'writer',
      payload: {
        kind: 'fact',
        factType: 'location',
        locationId: cafe.id,
        textMd: '카페로 이동했다.',
      },
    });
    const revAfterNewTurn = readerDetail(store, chat.id, {}).reader.presentationRevisions;
    expect(revAfterNewTurn[s1.id]).toBe(rev0[s1.id]);
    expect(revAfterNewTurn[s2.id]).toBe(rev0[s2.id]);

    // 3. Adding and deleting a reveal anchored at s1 MUST advance descendant revisions (s2, s3)
    //    without touching s1 itself.
    const reveal = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: hero.id,
        state: 'knows',
      },
    });
    const revAfterReveal = readerDetail(store, chat.id, {}).reader.presentationRevisions;
    expect(revAfterReveal[s1.id]).toBe(rev0[s1.id]);
    expect(revAfterReveal[s2.id]).not.toBe(rev0[s2.id]);
    expect(revAfterReveal[s3.id]).not.toBe(revAfterNewTurn[s3.id]);

    store.narrativeLedger.deleteEvent(chat.id, reveal.id);
    const revAfterDelete = readerDetail(store, chat.id, {}).reader.presentationRevisions;
    expect(revAfterDelete[s2.id]).not.toBe(revAfterReveal[s2.id]);
    expect(revAfterDelete[s3.id]).not.toBe(revAfterReveal[s3.id]);

    // 4. Updating durable chat defaults (sceneOverrides) MUST advance presentationRevisions.
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: { sceneOverrides: { [s1.id]: { kind: 'omitted' } } },
    });
    const revAfterDefaults = readerDetail(store, chat.id, {}).reader.presentationRevisions;
    expect(revAfterDefaults[s1.id]).not.toBe(revAfterDelete[s1.id]);
    expect(revAfterDefaults[s2.id]).not.toBe(revAfterDelete[s2.id]);
  });

  test('hasPackages is false when a chat has only non-package attachments and true for Native Work', () => {
    const store = createTempStore();
    const persona = store.product.content({
      format: 'native-persona-v1',
      kind: 'persona',
      title: '평범한 페르소나',
      description: '',
      persona: { version: 1, profileMd: '단순 페르소나', images: [] },
    });
    const chat = createFixtureChat(store, '순수 채팅');
    const source = completedSource(store, chat.id, '안녕하세요.');
    // Simulate a chat whose profile & run only attach a plain native persona (no bot package/work/graph)
    const profile = store.product.profile(chat.id);
    store.db.prepare('UPDATE profiles SET body=? WHERE chat_id=?').run(
      JSON.stringify({
        ...profile,
        packageAttachments: [{ id: persona.id, revision: persona.revision, role: 'persona' }],
      }),
      chat.id
    );
    store.db
      .prepare(
        `UPDATE runs
         SET snapshot = json_set(snapshot, '$.profile.packageAttachments', json(?))
         WHERE id = ?`
      )
      .run(
        JSON.stringify([{ id: persona.id, revision: persona.revision, role: 'persona' }]),
        source.runId
      );
    const plainDetail = readerDetail(store, chat.id, {});
    expect(plainDetail.runs).toHaveLength(1);
    expect(plainDetail.runs[0]?.hasPackages).toBe(false);

    const nativeBot = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '네이티브 작품',
      description: '',
      work: createEmptyNativeWork('novel'),
    }) as NativeWorkContent;
    const nativeChat = store.createChat('네이티브 채팅', { botId: nativeBot.id });
    completedSource(store, nativeChat.id, '장면 시작');
    const nativeDetail = readerDetail(store, nativeChat.id, {});
    expect(nativeDetail.runs).toHaveLength(1);
    expect(nativeDetail.runs[0]?.hasPackages).toBe(true);
  });

  test('presentation fast path enforces secret image gating and returns 304 on matching ETag', async () => {
    const dir = createTestDirectory('uimori-v0701-app-');
    const app = await createApp({
      dbPath: join(dir.directory, 'app.sqlite'),
      buildId: 'test-v0701',
      testMode: true,
      updateCheck: false,
    });
    cleanup.push(async () => {
      await app.close();
      dir.remove();
    });

    const blobBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const blobHash = sha256Hex(blobBytes);
    storeImage(app.store.db, { hash: blobHash, mime: 'image/png', bytes: blobBytes });
    const secretUrl = `/api/package-image-blobs/${blobHash}`;

    const baseWork = app.store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '비밀 이미지 작품',
      description: '',
      work: {
        ...createEmptyNativeWork('novel'),
        images: [
          {
            id: 'secret_cg',
            title: '비밀 CG',
            description: '',
            blobHash,
            mime: 'image/png',
            allowedUse: 'inline',
          },
        ],
      },
    }) as NativeWorkContent;
    const { entity: hero } = createEntity(app.store, baseWork.id, {
      slug: 'hero',
      kind: 'character',
      name: '주인공',
      aliases: [],
    });
    const { epistemic: secret } = createEpistemic(app.store, baseWork.id, {
      slug: 'hidden',
      title: '비밀',
      truthMd: '비밀 진실',
    });
    const work = app.store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: baseWork.title,
        description: '',
        expectedRevision: app.store.product.stored('content', baseWork.id).revision,
        work: {
          ...baseWork.work,
          defaultPolicy: {
            ...baseWork.work.defaultPolicy,
            perspective: {
              ...baseWork.work.defaultPolicy.perspective,
              focalEntityId: hero.id,
            },
          },
          visuals: {
            assets: {
              secret_cg: {
                role: 'cg',
                aliases: ['secret_cg'],
                visibility: { kind: 'requires-secret', secretId: secret.id },
              },
            },
          },
        },
      },
      baseWork.id
    ) as NativeWorkContent;

    const chat = app.store.createChat('비밀 CG 테스트', { botId: work.id });
    const s1 = completedSource(app.store, chat.id, '첫 장면');
    const s2 = completedSource(app.store, chat.id, '둘째 장면 {{img::secret_cg}}');

    const withheldRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${s2.id}/presentation`,
    });
    expect(withheldRes.statusCode).toBe(200);
    expect(withheldRes.json().imageAliases).toEqual({});
    const etag1 = withheldRes.headers.etag;
    expect(etag1).toBeTruthy();

    const notModifiedRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${s2.id}/presentation`,
      headers: { 'if-none-match': String(etag1) },
    });
    expect(notModifiedRes.statusCode).toBe(304);

    // Reveal at s1 -> s2 presentation MUST change ETag and expose secretUrl
    const reveal = app.store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: hero.id,
        state: 'knows',
      },
    });
    const revealedRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${s2.id}/presentation`,
      headers: { 'if-none-match': String(etag1) },
    });
    expect(revealedRes.statusCode).toBe(200);
    expect(revealedRes.json().imageAliases?.secret_cg).toBe(secretUrl);

    // Delete reveal -> revoked immediately
    app.store.narrativeLedger.deleteEvent(chat.id, reveal.id);
    const revokedRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${s2.id}/presentation`,
    });
    expect(revokedRes.statusCode).toBe(200);
    expect(revokedRes.json().imageAliases).toEqual({});
  });

  test('readStoryUiPins short-circuits without querying narrative graph when no pins exist', async () => {
    const store = createTempStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '핀 없는 작품',
      description: '',
      work: createEmptyNativeWork('novel'),
    }) as NativeWorkContent;
    const chat = store.createChat('핀 없음', { botId: work.id });
    completedSource(store, chat.id, '일반 서술 장면입니다.');

    const app = Fastify();
    storyUiRoutes(app, store, {
      publish: () => {},
      execute: () => {},
      requireRequestModel: () => {},
    });
    cleanup.push(() => app.close());

    const prepareSpy = vi.spyOn(store.db, 'prepare');
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/chats/${chat.id}/story-ui/pins`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ pins: [] });
      const touchedGraph = prepareSpy.mock.calls.some(([sql]) =>
        String(sql).includes('narrative_entities')
      );
      expect(touchedGraph).toBe(false);
    } finally {
      prepareSpy.mockRestore();
    }
  });

  test('precompiled cast-selection mention matcher handles Korean particles, shadowing, homonyms, and stays fast', () => {
    const entities: VisibleEntity[] = [
      {
        id: 'e-seoha',
        slug: 'seoha',
        kind: 'character',
        name: '한서하',
        aliases: ['서하', '공통별명'],
        summaryMd: '',
        sceneBriefMd: '',
        canonDetailMd: '',
        voiceProfile: {},
        projection: {},
        sortOrder: 0,
      },
      {
        id: 'e-minsu',
        slug: 'minsu',
        kind: 'character',
        name: '김민수',
        aliases: ['민수', '공통별명'],
        summaryMd: '',
        sceneBriefMd: '',
        canonDetailMd: '',
        voiceProfile: {},
        projection: {},
        sortOrder: 1,
      },
      ...Array.from({ length: 48 }, (_, i) => ({
        id: `e-extra-${i}`,
        slug: `extra-${i}`,
        kind: 'character' as const,
        name: `등장인물${i + 1}`,
        aliases: [`별칭${i + 1}`, `Actor${i + 1}`],
        summaryMd: '',
        sceneBriefMd: '',
        canonDetailMd: '',
        voiceProfile: {},
        projection: {},
        sortOrder: i + 2,
      })),
    ];

    const matches = matchEntityMentions('한서하 선배님이 공통별명과 김민수에게 말했다.', entities);
    expect(matches.map((m) => [m.entityId, m.term, m.suffix])).toEqual([
      ['e-seoha', '한서하', '선배님이'],
      ['e-minsu', '김민수', '에게'],
    ]);

    const visible: VisibleNarrativeContext = {
      visibilityKey: 'v',
      policyKey: 'p',
      scope: {
        audience: 'reader',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      entities,
      relations: [],
      voiceSeeds: [],
      disclosures: [],
      facts: [],
      openThreads: [],
      entityLocations: {},
      history: [
        {
          kind: 'verbatim',
          sourceId: 's1',
          sourceHash: 'h1',
          text: Array.from(
            { length: 40 },
            (_, i) => `한서하가 조용히 고개를 끄덕이며 창밖을 바라보았다, 문장 ${i}.`
          ).join(' '),
        },
      ],
      withheldSecretCount: 0,
      truthVisibleEpistemicIds: [],
    };

    const started = performance.now();
    const cast = selectActiveCast(visible, {
      request: '김민수가 문을 열고 들어왔다.',
      history: [
        {
          revision: 's1',
          text: visible.history[0]!.kind === 'verbatim' ? visible.history[0]!.text : '',
        },
      ],
    });
    const elapsedMs = performance.now() - started;

    expect(cast.cast.find((c) => c.entityId === 'e-minsu')?.role).toBe('present');
    expect(cast.cast.find((c) => c.entityId === 'e-seoha')?.role).toBe('present');
    expect(elapsedMs).toBeLessThan(150);
  });
});
