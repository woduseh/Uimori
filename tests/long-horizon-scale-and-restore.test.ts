import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { sha256Hex } from '../core/sha256.js';
import { createApp, type App } from '../server/app.js';
import { createChatAsync } from '../server/chat/chat-creation.js';
import { forkChat } from '../server/chat/chat-fork.js';
import { ManuscriptSearch } from '../server/chat/manuscript-search.js';
import { readerDetail } from '../server/chat/reader.js';
import { addBookmark, listBookmarks } from '../server/chat/reading-state.js';
import { collectAncestrySourceIds, selectChatBranch } from '../server/chat/scene-tree.js';
import { BackupService } from '../server/db/backup-service.js';
import { restoreBackup } from '../server/db/restore-backup.js';
import { readImage, storeImage } from '../server/illustration/image-storage.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { Store } from '../server/store.js';

const directories: string[] = [];
const stores: Store[] = [];
const services: BackupService[] = [];
const searches: ManuscriptSearch[] = [];
const apps: App[] = [];

afterEach(async () => {
  for (const search of searches.splice(0)) await search.close();
  for (const app of apps.splice(0)) await app.close();
  for (const service of services.splice(0)) await service.close();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function createFileStoreFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-long-horizon-'));
  directories.push(directory);
  const dbPath = join(directory, 'live', 'uimori.sqlite');
  const store = new Store(dbPath);
  stores.push(store);
  return { directory, dbPath, store };
}

function seedLinearScenes(
  store: Store,
  chatId: string,
  count: number,
  parentId: string | null = null,
  prefix = '장면'
): string[] {
  const createdIds: string[] = [];
  const insertSource = store.db.prepare(
    `INSERT INTO sources(
       id, chat_id, run_id, parent_revision, text, hash, created_at, request_text, is_opening
     ) VALUES(?, ?, NULL, ?, ?, ?, ?, ?, 0)`
  );
  const updateHead = store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?');
  const baseMs = Date.parse('2026-12-01T00:00:00.000Z');

  store.transaction(() => {
    let parent = parentId;
    for (let i = 1; i <= count; i++) {
      const id = `scene-${prefix}-${String(i).padStart(4, '0')}-${randomUUID().slice(0, 8)}`;
      const marker =
        i === 500
          ? '브릭스턴 가의 비밀 지하실 열쇠'
          : i === 999
            ? '로리스턴 가든의 마지막 증언'
            : `평온한 런던의 안개 ${i}`;
      const text = `${prefix} ${i}번째 기록.\n\n${marker}가 조용히 수첩에 적혔다.`;
      const hash = sha256Hex(text);
      const ts = new Date(baseMs + i * 1000).toISOString();
      insertSource.run(id, chatId, parent, text, hash, ts, `${prefix} ${i} 요청`);
      createdIds.push(id);
      parent = id;
    }
    if (parent) {
      updateHead.run(parent, chatId);
    }
  });
  return createdIds;
}

describe('long-horizon creative workspace scale, branch isolation, and offline backup restore', () => {
  test('handles a 1,000-scene manuscript with search, branching, narrative ledger isolation, and full backup/restore integrity', async () => {
    const { directory, store } = createFileStoreFixture();

    const imageBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
      'base64'
    );
    const imageHash = createHash('sha256').update(imageBytes).digest('hex');
    storeImage(store.db, { hash: imageHash, mime: 'image/png', bytes: imageBytes });

    const work = createEmptyNativeWork();
    work.premiseMd = '1,000장면 장기 연재 검증용 네이티브 작품';
    work.worldMd = '안개 낀 베이커가와 런던';
    work.images = [
      {
        id: 'cover-1',
        title: '베이커가 표지',
        description: '',
        blobHash: imageHash,
        mime: 'image/png',
        allowedUse: 'both',
      },
    ];
    work.portraitImageId = 'cover-1';

    const bot = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '장기 연재 셜록 홈즈',
      description: '1,000장면 스케일 및 백업 복원 검증 작품',
      work,
    });
    const { entity: holmes } = createEntity(store, bot.id, {
      slug: 'holmes',
      kind: 'character',
      name: '셜록 홈즈',
      summaryMd: '자문 탐정',
    });
    const { entity: watson } = createEntity(store, bot.id, {
      slug: 'watson',
      kind: 'character',
      name: '존 왓슨',
      summaryMd: '군의관이자 기록자',
    });
    createRelation(store, bot.id, {
      fromEntityId: holmes.id,
      toEntityId: watson.id,
      relationKind: '파트너',
      direction: 'mutual',
      summaryMd: '수사 동료',
      visibility: 'public',
    });
    const { epistemic: secret } = createEpistemic(store, bot.id, {
      slug: 'rache-meaning',
      subjectEntityId: holmes.id,
      title: 'RACHE의 진짜 의미',
      truthMd: '독일어 복수(Rache)를 이용한 연막',
      disclosurePolicy: 'dramatic_irony',
      defaultRevealed: false,
    });
    upsertEpistemicHolder(store, bot.id, secret.id, watson.id, { state: 'unaware' });

    const { chat } = await createChatAsync(store, {
      title: '1,000장면 장편 테스트',
      botId: bot.id,
    });
    const mainScenes = seedLinearScenes(store, chat.id, 1000, null, '본선');
    expect(mainScenes).toHaveLength(1000);

    const scene500 = mainScenes[499]!;
    const scene999 = mainScenes[998]!;
    const scene1000 = mainScenes[999]!;

    // Ledger events along main trunk (scene 500 & scene 1000)
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: scene500,
      kind: 'fact',
      op: 'assert',
      origin: 'author',
      payload: {
        kind: 'fact',
        factType: 'event',
        textMd: '500장면에서 지하실 열쇠를 확보했다.',
        visibility: { kind: 'public' },
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: scene1000,
      kind: 'thread',
      op: 'assert',
      origin: 'writer',
      payload: {
        kind: 'thread',
        title: '1000장면 본선 떡밥',
        summaryMd: '본선 갈래에만 존재하는 미해결 떡밥',
        visibility: { kind: 'public' },
      },
    });

    // Branch off scene 500 and add branch-exclusive scene + epistemic shift
    const branchScenes = seedLinearScenes(store, chat.id, 3, scene500, '분기');
    const branchHead = branchScenes[branchScenes.length - 1]!;
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: branchHead,
      kind: 'epistemic',
      op: 'assert',
      origin: 'author',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: watson.id,
        state: 'knows',
        perceivedMd: '분기 갈래에서만 왓슨이 진실을 먼저 알아챘다.',
      },
    });

    // Return head to scene 1000 on main trunk
    selectChatBranch(store, chat.id, { targetHeadRevision: scene1000 });

    // 1. Reader pagination and ancestry on 1,000-scene trunk
    const ancestry = collectAncestrySourceIds(store, chat.id, scene1000);
    expect(ancestry).toHaveLength(1000);
    const firstPage = readerDetail(store, chat.id, { limit: '15' });
    expect(firstPage.reader.total).toBe(1000);
    expect(firstPage.sources).toHaveLength(15);
    expect(firstPage.sources[0]!.id).toBe(mainScenes[0]);
    const tailPage = readerDetail(store, chat.id, { source: scene1000, limit: '15' });
    expect(tailPage.reader.total).toBe(1000);
    expect(tailPage.sources[tailPage.sources.length - 1]!.id).toBe(scene1000);
    const midPage = readerDetail(store, chat.id, { source: scene500, limit: '15' });
    expect(midPage.sources.some((s) => s.id === scene500)).toBe(true);

    // 2. Full-text manuscript search across 1,000 scenes
    const search = new ManuscriptSearch(store);
    searches.push(search);
    const hit500 = await search.search({
      scope: 'chat',
      chatId: chat.id,
      query: '비밀 지하실 열쇠',
      kinds: ['original'],
      limit: 10,
    });
    expect(hit500.items.some((item) => item.target.sourceId === scene500)).toBe(true);
    const hit999 = await search.search({
      scope: 'chat',
      chatId: chat.id,
      query: '마지막 증언',
      kinds: ['original'],
      limit: 10,
    });
    expect(hit999.items.some((item) => item.target.sourceId === scene999)).toBe(true);

    // 3. Branch-safe narrative ledger isolation (main trunk vs side branch)
    const mainLedger = store.narrativeLedger.readReplayedState(chat.id, scene1000).state;
    expect(mainLedger.facts.map((f) => f.textMd)).toContain('500장면에서 지하실 열쇠를 확보했다.');
    expect(mainLedger.openThreads.map((t) => t.title)).toContain('1000장면 본선 떡밥');
    expect(mainLedger.epistemicStates[secret.id]?.[watson.id]?.state).toBe('unaware');

    const branchLedger = store.narrativeLedger.readReplayedState(chat.id, branchHead).state;
    expect(branchLedger.facts.map((f) => f.textMd)).toContain(
      '500장면에서 지하실 열쇠를 확보했다.'
    );
    expect(branchLedger.openThreads.map((t) => t.title)).not.toContain('1000장면 본선 떡밥');
    expect(branchLedger.epistemicStates[secret.id]?.[watson.id]?.state).toBe('knows');

    // 4. Independent fork from scene 500 preserves trunk up to 500 scenes without bleeding 1000-scene events
    const forked = forkChat(store, chat.id, {
      fromRevision: scene500,
      title: '500장면 독립 분기',
      idempotencyKey: randomUUID(),
    });
    const forkedPage = readerDetail(store, forked.id, { limit: '15' });
    expect(forkedPage.reader.total).toBe(500);
    const forkedLedger = store.narrativeLedger.readReplayedState(
      forked.id,
      forked.headRevision ?? undefined
    ).state;
    expect(forkedLedger.facts.map((f) => f.textMd)).toContain(
      '500장면에서 지하실 열쇠를 확보했다.'
    );
    expect(forkedLedger.openThreads).toHaveLength(0);

    // 5. Add a bookmark and create a full verified BackupService snapshot -> offline restoreBackup
    addBookmark(store, chat.id, {
      id: randomUUID(),
      target: { sourceId: scene500, representation: 'original' },
      title: '500장면 분기점 책갈피',
      note: '지하실 열쇠 확보 직후',
      quote: '브릭스턴 가의 비밀 지하실 열쇠',
    });

    const backupDir = join(directory, 'backups');
    const backupService = new BackupService(store, 'v1-scale-build', backupDir);
    services.push(backupService);
    backupService.start();
    await backupService.settle();
    const status = await backupService.status();
    expect(status.error).toBeNull();
    expect(status.backups).toHaveLength(1);

    const snapshotDir = join(backupDir, status.backups[0]!.id);
    const restoredDir = join(directory, 'recovered');
    const restoredResult = await restoreBackup(snapshotDir, restoredDir);

    // Reopen restored DB via full createApp (recovery boundary check + read parity)
    const restoredApp = await createApp({
      dbPath: restoredResult.file,
      backupDirectory: join(directory, 'recovered-backups'),
      buildId: 'v1-scale-build',
      testMode: true,
    });
    apps.push(restoredApp);

    const restoredStore = restoredApp.store;
    expect(restoredStore.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(readerDetail(restoredStore, chat.id, { limit: '15' }).reader.total).toBe(1000);
    expect(readNarrativeGraph(restoredStore.db, bot.id).entities).toHaveLength(2);
    expect(readNarrativeGraph(restoredStore.db, bot.id).epistemics).toHaveLength(1);
    expect(listBookmarks(restoredStore, chat.id).map((b) => b.title)).toContain(
      '500장면 분기점 책갈피'
    );
    expect(Buffer.from(readImage(restoredStore.db, imageHash).bytes)).toEqual(imageBytes);

    const restoredMainLedger = restoredStore.narrativeLedger.readReplayedState(
      chat.id,
      scene1000
    ).state;
    expect(restoredMainLedger.openThreads.map((t) => t.title)).toContain('1000장면 본선 떡밥');
    const restoredBranchLedger = restoredStore.narrativeLedger.readReplayedState(
      chat.id,
      branchHead
    ).state;
    expect(restoredBranchLedger.epistemicStates[secret.id]?.[watson.id]?.state).toBe('knows');
  });
});
