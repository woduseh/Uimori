import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import {
  extractStandaloneCustomViewTag,
  renderNativeWorkCustomViewsGuide,
  resolveCustomViewProps,
  sanitizeCustomViewHtml,
  scanCustomViewTags,
  type NativeCustomViewDefinition,
} from '../core/custom-views.js';
import {
  extractNativeMediaTokens,
  stripIncompleteStreamingMediaTail,
} from '../core/native-media.js';
import { NATIVE_TRANSFER_VERSION_V6 } from '../core/native-transfer.js';
import { createEmptyNativeWork, renderNativeWorkAudioGuide } from '../core/native-work.js';
import { buildWorkFontFaceCss, sanitizeWorkCss } from '../core/package-media.js';
import { sanitizePartialStoryText } from '../core/partial-run-recovery.js';
import { compileReadingMarkdown } from '../core/reading-markdown.js';
import { parseDeclarativeElementActions } from '../core/work-state-actions.js';
import { prepareStoryUiTranslation } from '../packages/story-ui/src/story-ui-translation.js';
import { createApp } from '../server/app.js';
import { exportChatBackupArchive, importPreparedChatBackup } from '../server/chat/chat-backup.js';
import { createChat } from '../server/chat/chat-creation.js';
import { selectChatBranch } from '../server/chat/scene-tree.js';
import { createEntity } from '../server/library/narrative-graph-store.js';
import {
  applyNativeArchive,
  exportNativeArchive,
  prepareNativeArchive,
  readPreparedArchive,
} from '../server/library/native-transfer-archive.js';
import { readMediaBlob } from '../server/library/package-media.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { appendNativeWorkCanonBlocks } from '../server/library/semantic-ir-assembler.js';
import { storeUpload } from '../server/library/uploads.js';
import { Store } from '../server/store.js';

const tempDirs: string[] = [];
const stores: Store[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-pr3-'));
  tempDirs.push(dir);
  return join(dir, 'app.sqlite');
}

function createStore(): Store {
  const store = new Store(createTempDbPath());
  stores.push(store);
  return store;
}

async function createTestApp(): Promise<FastifyInstance & { store: Store }> {
  const app = await createApp({
    dbPath: createTempDbPath(),
    buildId: 'test-pr3',
    testMode: true,
  });
  apps.push(app);
  return app;
}

function buildMinimalWoff2Bytes(seedByte = 0x42): Buffer {
  // Valid 56-byte wOF2 binary header (header = 48 bytes, total length at offset 8, numTables at 12, reserved=0 at 14, totalSfntSize at 16)
  const buf = Buffer.alloc(56, seedByte);
  buf.write('wOF2', 0, 'ascii');
  buf.writeUInt32BE(0x00010000, 4); // flavor
  buf.writeUInt32BE(56, 8); // length
  buf.writeUInt16BE(1, 12); // numTables
  buf.writeUInt16BE(0, 14); // reserved = 0
  buf.writeUInt32BE(128, 16); // totalSfntSize
  return buf;
}

function buildMinimalMp3Bytes(label = 'track1'): Buffer {
  const payload = Buffer.from(`ID3\x04\x00\x00\x00\x00\x00\x10${label}-audio-stream`, 'binary');
  return payload;
}

function buildMinimalOggBytes(label = 'sfx1'): Buffer {
  return Buffer.from(`OggS\x00\x02\x00\x00\x00\x00${label}`, 'binary');
}

async function drainStreamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('PR 3 — Native Custom Views, Work Media (CSS/Fonts/Audio) & Zero-LLM State Actions', () => {
  test('1. media_blobs validates font & audio magic bytes, supports staged upload + HTTP 206 Range, and guards NativeWork references', async () => {
    const app = await createTestApp();
    const woff2 = buildMinimalWoff2Bytes();
    const mp3 = buildMinimalMp3Bytes('moonlight-sonata');

    // Spoofed bytes are rejected
    const spoofRes = await app.inject({
      method: 'POST',
      url: '/api/package-media-blobs',
      payload: {
        kind: 'audio',
        mime: 'audio/mpeg',
        base64: Buffer.from('not-an-mp3-file').toString('base64'),
      },
    });
    expect(spoofRes.statusCode).toBe(400);

    // Base64 font upload succeeds
    const fontRes = await app.inject({
      method: 'POST',
      url: '/api/package-media-blobs',
      payload: {
        kind: 'font',
        mime: 'font/woff2',
        base64: woff2.toString('base64'),
      },
    });
    expect(fontRes.statusCode).toBe(200);
    const fontUploaded = fontRes.json() as {
      hash: string;
      kind: 'font';
      mime: string;
      byteLength: number;
      url: string;
    };
    expect(fontUploaded.kind).toBe('font');
    expect(fontUploaded.byteLength).toBe(woff2.length);

    // Staged binary upload (/api/uploads -> uploadId) for audio succeeds
    const staged = await storeUpload(app.store.path, Readable.from(mp3));
    const audioRes = await app.inject({
      method: 'POST',
      url: '/api/package-media-blobs',
      payload: {
        kind: 'audio',
        mime: 'audio/mpeg',
        uploadId: staged.uploadId,
      },
    });
    expect(audioRes.statusCode).toBe(200);
    const audioUploaded = audioRes.json() as {
      hash: string;
      kind: 'audio';
      mime: string;
      byteLength: number;
      url: string;
    };
    expect(audioUploaded.hash).toBe(staged.sha256);

    // Full GET returns 200 with Accept-Ranges: bytes
    const getFull = await app.inject({
      method: 'GET',
      url: audioUploaded.url,
    });
    expect(getFull.statusCode).toBe(200);
    expect(getFull.headers['accept-ranges']).toBe('bytes');
    expect(getFull.headers['content-type']).toContain('audio/mpeg');
    expect(getFull.rawPayload.equals(mp3)).toBe(true);

    // Range GET returns 206 Partial Content with exact slice
    const getRange = await app.inject({
      method: 'GET',
      url: audioUploaded.url,
      headers: { range: 'bytes=3-12' },
    });
    expect(getRange.statusCode).toBe(206);
    expect(getRange.headers['content-range']).toBe(`bytes 3-12/${mp3.length}`);
    expect(getRange.rawPayload.equals(mp3.subarray(3, 13))).toBe(true);

    // Out-of-bounds Range returns 416
    const badRange = await app.inject({
      method: 'GET',
      url: audioUploaded.url,
      headers: { range: 'bytes=99999-100000' },
    });
    expect(badRange.statusCode).toBe(416);

    // Saving a NativeWork with missing media blob fails; with valid hashes succeeds
    const baseWork = createEmptyNativeWork();
    expect(() =>
      app.store.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '누락 미디어 작품',
        description: '',
        work: {
          ...baseWork,
          fonts: [
            {
              id: 'missing-font',
              title: '없는 폰트',
              family: 'MissingFont',
              blobHash: '0'.repeat(64),
              mime: 'font/woff2',
            },
          ],
        },
      })
    ).toThrow(/Missing package media blob/u);

    const savedWork = app.store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '완전 내장 작품',
      description: '폰트+BGM 내장',
      work: {
        ...baseWork,
        fonts: [
          {
            id: 'serif-main',
            title: '만월 명조',
            family: 'ManwolSerif',
            blobHash: fontUploaded.hash,
            mime: 'font/woff2',
          },
        ],
        audio: {
          tracks: [
            {
              id: 'moon-bgm',
              kind: 'bgm',
              title: '달빛 소나타',
              blobHash: audioUploaded.hash,
              mime: 'audio/mpeg',
              loop: true,
            },
          ],
          themes: {
            night: {
              label: '밤 테마',
              trackIds: ['moon-bgm'],
              crossfadeMs: 1200,
            },
          },
        },
      },
    });
    expect(savedWork.id).toBeTruthy();
  });

  test('2. .uimori and .chat.uimori v6 archives losslessly round-trip custom views, CSS, fonts, audio, and workState', async () => {
    const sourceStore = createStore();
    const targetStore = createStore();

    const woff2 = buildMinimalWoff2Bytes(0x77);
    const mp3 = buildMinimalMp3Bytes('archive-bgm');
    const ogg = buildMinimalOggBytes('archive-sfx');

    // Store blobs via storeMediaBlob through product API helper
    const { storeMediaBlob, validatePackageMediaBytes } = await import(
      '../server/library/package-media.js'
    );
    const fontMedia = validatePackageMediaBytes('font', 'font/woff2', woff2);
    const bgmMedia = validatePackageMediaBytes('audio', 'audio/mpeg', mp3);
    const sfxMedia = validatePackageMediaBytes('audio', 'audio/ogg', ogg);
    storeMediaBlob(sourceStore.db, fontMedia);
    storeMediaBlob(sourceStore.db, bgmMedia);
    storeMediaBlob(sourceStore.db, sfxMedia);

    const statusView: NativeCustomViewDefinition = {
      tag: 'status-hud',
      title: '상태 HUD',
      description: '체력과 장소를 표시하는 카드',
      placement: 'block',
      props: [
        { name: 'location', type: 'string', default: '서재', translatable: true },
        { name: 'hp', type: 'number', default: '100' },
      ],
      slots: [{ name: 'default', translatable: true }],
      css: '.hud { border: 1px solid var(--_cv-border); }',
      includeInPrompt: true,
    };

    const bot = sourceStore.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'V6 아카이브 작품',
      description: '뷰·폰트·오디오 번들',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '만월 저택의 밤',
        openings: [
          {
            id: 'op-1',
            title: '프롤로그',
            textMd:
              '{{bgm::night}}\n\n<ui:status-hud location="현관" hp="95">문이 열린다.</ui:status-hud>',
          },
        ],
        defaultOpeningId: 'op-1',
        presentation: {
          css: {
            readerCss: '.prose { font-family: "ArchiveFont", serif; }',
            viewCss: ':host { --hud-accent: #c9a25f; }',
          },
        },
        fonts: [
          {
            id: 'archive-font',
            title: '아카이브 서체',
            family: 'ArchiveFont',
            blobHash: fontMedia.hash,
            mime: 'font/woff2',
          },
        ],
        audio: {
          tracks: [
            {
              id: 'night-track',
              kind: 'bgm',
              title: '밤의 선율',
              blobHash: bgmMedia.hash,
              mime: 'audio/mpeg',
            },
            {
              id: 'door-creak',
              kind: 'sfx',
              title: '문 삐걱임',
              blobHash: sfxMedia.hash,
              mime: 'audio/ogg',
            },
          ],
          themes: {
            night: { label: '밤', trackIds: ['night-track'] },
          },
        },
        views: [statusView],
      },
    });

    const bundle = captureResourceBundle(sourceStore, [{ kind: 'content', id: bot.id }], 'library');
    expect(bundle.version).toBe(NATIVE_TRANSFER_VERSION_V6);
    expect(bundle.media).toHaveLength(3);

    // Export .uimori archive and import into targetStore
    const zipBytes = await drainStreamToBuffer(exportNativeArchive(sourceStore, bundle));
    const uploaded = await storeUpload(targetStore.path, Readable.from(zipBytes));
    const prepared = await prepareNativeArchive(targetStore, uploaded.uploadId, 'resources');
    const applied = applyNativeArchive(targetStore, {
      preparedId: prepared.preparedId,
      digest: prepared.digest,
      idempotencyKey: 'import-v6-resources',
    });
    expect(applied.created).toBe(true);

    const importedId = applied.items[0]!.id;
    const importedBot = targetStore.product.available('content', importedId);
    expect(importedBot.format).toBe(NATIVE_WORK_FORMAT);
    if (importedBot.format === NATIVE_WORK_FORMAT) {
      expect(importedBot.work.views).toHaveLength(1);
      expect(importedBot.work.views?.[0]?.tag).toBe('status-hud');
      expect(importedBot.work.presentation?.css?.readerCss).toContain('ArchiveFont');
      expect(importedBot.work.fonts?.[0]?.blobHash).toBe(fontMedia.hash);
      expect(importedBot.work.audio?.tracks).toHaveLength(2);
    }
    expect(readMediaBlob(targetStore.db, fontMedia.hash).bytes.equals(woff2)).toBe(true);
    expect(readMediaBlob(targetStore.db, bgmMedia.hash).bytes.equals(mp3)).toBe(true);
    expect(readMediaBlob(targetStore.db, sfxMedia.hash).bytes.equals(ogg)).toBe(true);

    // Also verify .chat.uimori backup archive round-trip with workState
    const { chat } = createChat(sourceStore, {
      title: '아카이브 채팅',
      botId: bot.id,
    });
    const { applyChatWorkStateAction, readChatWorkState } = await import(
      '../server/story/work-state-action-routes.js'
    );
    applyChatWorkStateAction(sourceStore, {
      chatId: chat.id,
      operations: [
        { type: 'setState', key: 'tension', value: 7 },
        { type: 'setBgm', bgm: 'night' },
      ],
    });

    const chatStoreTarget = createStore();
    const chatZip = await drainStreamToBuffer(exportChatBackupArchive(sourceStore, chat.id));
    const chatUp = await storeUpload(chatStoreTarget.path, Readable.from(chatZip));
    const chatPrep = await prepareNativeArchive(chatStoreTarget, chatUp.uploadId, 'chat');
    const restored = importPreparedChatBackup(
      chatStoreTarget,
      readPreparedArchive(chatStoreTarget, chatPrep.preparedId, chatPrep.digest, 'chat'),
      'restore-v6-chat'
    );
    const restoredState = readChatWorkState(chatStoreTarget, restored.chat.id);
    expect(restoredState.workState).toEqual({ tension: 7, bgm: 'night' });
    expect(readMediaBlob(chatStoreTarget.db, bgmMedia.hash).bytes.equals(mp3)).toBe(true);
  });

  test('3. Custom views parse props/slots, neutralize XSS in rendered HTML/SVG, and scope work CSS strictly', () => {
    const view: NativeCustomViewDefinition = {
      tag: 'map-card',
      title: '전술 지도',
      placement: 'block',
      props: [
        { name: 'region', type: 'string', default: '북부 성벽', translatable: true },
        { name: 'danger', type: 'number', default: '3' },
      ],
      slots: [
        { name: 'default', translatable: true, markdown: true },
        { name: 'note', translatable: true },
      ],
    };

    const prose = `문장 시작.\n\n<ui:map-card region="동쪽 탑" danger="5">**적군** 출현!<slot:note>야간 정찰 중</slot:note></ui:map-card>\n\n문장 끝.`;
    const occurrences = scanCustomViewTags(prose, new Set(['map-card']));
    expect(occurrences).toHaveLength(1);
    const props = resolveCustomViewProps(view, occurrences[0]!.attrs);
    expect(props).toEqual({ region: '동쪽 탑', danger: '5' });
    expect(occurrences[0]!.slots.note).toBe('야간 정찰 중');

    const html = sanitizeCustomViewHtml(`
      <section class="map">
        <h4>동쪽 탑 (위험도 5)</h4>
        <svg viewBox="0 0 100 40"><circle cx="20" cy="20" r="8" /></svg>
        <script>window.__pwned = true;</script>
        <img src="https://evil.example/track.png" onerror="alert(1)" />
        <a href="javascript:alert(2)" onclick="alert(3)">위험 링크</a>
      </section>
    `);
    expect(html).toContain('동쪽 탑 (위험도 5)');
    expect(html).toContain('<svg viewBox="0 0 100 40">');
    // XSS payloads completely stripped
    expect(html).not.toContain('<script');
    expect(html).not.toContain('__pwned');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('evil.example');

    // Direct HTML sanitizer check for iframe/object/form[action]/inline style external URL
    const dirty = sanitizeCustomViewHtml(
      `<iframe src="https://evil.test"></iframe><form action="https://evil.test" data-ui-form><button style="background:url(https://evil.test/a.png);color:red">전송</button></form>`
    );
    expect(dirty).not.toContain('<iframe');
    expect(dirty).not.toContain('action=');
    expect(dirty).not.toContain('evil.test');
    expect(dirty).toContain('color:red');

    // Scoped reader CSS isolation: @import, comment-smuggled @im/**/port, external url() stripped; body/:root scoped to [data-work-reader-stage]
    const validHash = 'a'.repeat(64);
    const scopedCss = sanitizeWorkCss(
      `
      @im/**/port url("https://evil.test/leak.css");
      body, :root { background: url("https://evil.test/bg.png"); color: #222; }
      @media (min-width: 600px) {
        .prose p { background-image: url("/api/package-image-blobs/${validHash}"); }
      }
      `,
      '[data-work-reader-stage]'
    );
    expect(scopedCss).not.toContain('@import');
    expect(scopedCss).not.toContain('evil.test');
    expect(scopedCss).toContain(`[data-work-reader-stage]`);
    expect(scopedCss).toContain(`/api/package-image-blobs/${validHash}`);

    const fontCss = buildWorkFontFaceCss([
      {
        family: 'ManwolSerif',
        blobHash: validHash,
        mime: 'font/woff2',
      },
    ]);
    expect(fontCss).toContain('font-family: "ManwolSerif"');
    expect(fontCss).toContain('font-display: swap');
  });

  test('4. Token efficiency & safe translation: Zone 2 emits concise tag guide while translation translates ONLY translatable props/slots and preserves BGM/SFX cues', () => {
    const views: NativeCustomViewDefinition[] = [
      {
        tag: 'quest-box',
        title: '퀘스트 알림',
        description: '새 퀘스트 발생 시 출력',
        placement: 'block',
        props: [
          { name: 'questId', type: 'string', translatable: false },
          { name: 'title', type: 'string', translatable: true },
          { name: 'rewardGold', type: 'number', translatable: false },
        ],
        slots: [
          { name: 'default', translatable: true },
          { name: 'code', translatable: false },
        ],
        css: '.huge-css-that-never-enters-prompt { padding: 99px; }',
      },
    ];

    const guide = renderNativeWorkCustomViewsGuide(views);
    expect(guide).toContain('<ui:quest-box');
    expect(guide).not.toContain('huge-css-that-never-enters-prompt');

    const audioGuide = renderNativeWorkAudioGuide({
      tracks: [
        {
          id: 'rain-sfx',
          kind: 'sfx',
          title: '빗소리',
          blobHash: 'b'.repeat(64),
          mime: 'audio/ogg',
        },
      ],
      themes: {
        storm: { label: '폭풍우', trackIds: ['rain-sfx'] },
      },
    });
    expect(audioGuide).toContain('{{bgm::ThemeId}}');
    expect(audioGuide).toContain('`storm`');
    expect(audioGuide).toContain('{{sfx::SfxId}}');
    expect(audioGuide).toContain('`rain-sfx`');

    // Translation protection: non-translatable questId, rewardGold, and slot:code stay untouched; title & default slot translate!
    const englishScene = [
      '{{bgm::storm}}',
      '',
      'The messenger arrived in the rain. {{sfx::rain-sfx}}',
      '',
      '<ui:quest-box questId="q_main_01" title="Defend the North Gate" rewardGold="500">Hold the line until dawn.<slot:code>NORTH_01</slot:code></ui:quest-box>',
    ].join('\n');

    const prepared = prepareStoryUiTranslation(englishScene, {
      protectMedia: true,
      customViews: views,
    });
    expect(prepared.protected).toBe(true);
    expect(prepared.hasStoryUiBlocks).toBe(true);
    expect(prepared.hasMediaTokens).toBe(true);
    // Only translatable strings ("Defend the North Gate" and "Hold the line until dawn.") appear in the marker JSON array!
    expect(prepared.text).toContain('["Defend the North Gate","Hold the line until dawn."]');
    expect(prepared.text).not.toContain('q_main_01');
    expect(prepared.text).not.toContain('NORTH_01');

    // Simulate translator returning Korean prose + translated JSON array
    const simulatedTranslatorOutput = prepared.text
      .replace('The messenger arrived in the rain.', '전령이 빗속을 뚫고 도착했다.')
      .replace(
        '["Defend the North Gate","Hold the line until dawn."]',
        '["북문을 사수하라","새벽까지 전선을 유지하세요."]'
      );

    const restored = prepared.restore(simulatedTranslatorOutput);
    expect(restored).toContain('{{bgm::storm}}');
    expect(restored).toContain('{{sfx::rain-sfx}}');
    expect(restored).toContain('questId="q_main_01"');
    expect(restored).toContain('rewardGold="500"');
    expect(restored).toContain('title="북문을 사수하라"');
    expect(restored).toContain('새벽까지 전선을 유지하세요.');
    expect(restored).toContain('<slot:code>NORTH_01</slot:code>');

    // Streaming incomplete tail & partial recovery safety
    expect(stripIncompleteStreamingMediaTail('빗소리가 들린다 {{bgm::nig')).toBe(
      '빗소리가 들린다 '
    );
    expect(sanitizePartialStoryText('문장이 이어지다가 잘린 뷰 <ui:quest-box title="미완성')).toBe(
      '문장이 이어지다가 잘린 뷰'
    );

    // Reading markdown renders quiet audio cues and custom view slots without raw token leaks
    const tokens = extractNativeMediaTokens(englishScene, { kinds: ['bgm', 'sfx'] });
    expect(tokens.map((t) => `${t.kind}:${t.alias}`)).toEqual(['bgm:storm', 'sfx:rain-sfx']);
    const scannedViews = scanCustomViewTags(englishScene, new Set(['quest-box']));
    const compiled = compileReadingMarkdown(
      englishScene,
      [],
      [],
      scannedViews.map((occ) => ({
        id: `cv:${occ.id}`,
        kind: 'custom-view' as const,
        start: occ.start,
        end: occ.end,
        standalone: occ.standalone,
      })),
      { disableBotAssets: false }
    );
    expect(compiled.html).toContain('data-story-ui-slot="cv:');
    expect(compiled.html).not.toContain('{{bgm::storm}}');
    expect(compiled.html).not.toContain('{{sfx::rain-sfx}}');
  });

  test('5. Zero-LLM (0-token, $0) work-state-actions update controls, state, dice, BGM, and outfits instantaneously with strict DAG branch isolation', async () => {
    const app = await createTestApp();
    const store = app.store;

    const bot = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '0토큰 상태 전이 작품',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        controls: [
          {
            id: 'difficulty',
            label: '난이도',
            type: 'select',
            default: 'normal',
            options: [
              { id: 'normal', label: '보통' },
              { id: 'hard', label: '어려움', intent: '높은 위기와 긴장감을 유지한다.' },
            ],
          },
          {
            id: 'hudVisible',
            label: 'HUD 표시',
            type: 'boolean',
            default: true,
            intent: '상태창 HUD를 장면과 함께 표시한다.',
          },
        ],
      },
    });

    const { entity: cecilia } = createEntity(store, bot.id, {
      kind: 'character',
      name: '세실리아',
      slug: 'cecilia',
      aliases: ['황녀'],
      projection: {
        illustration: {
          appearanceMd: '은발 적안',
          outfits: [
            { id: 'casual', name: '평상복', promptMd: 'white dress' },
            { id: 'armor', name: '은빛 갑주', promptMd: 'silver armor' },
          ],
        },
      },
    });

    const { chat } = createChat(store, {
      title: '분기 격리 테스트',
      botId: bot.id,
    });

    // Append root scene s1 and two sibling child branches s2A and s2B
    const { s2A, s2B } = store.transaction(() => {
      const s1 = store.sources.createStandaloneInTransaction(chat.id, {
        text: '1장: 분기점',
        parentRevision: null,
      });
      const branchA = store.sources.createStandaloneInTransaction(chat.id, {
        text: '2장 A분기: 전투 돌입',
        parentRevision: s1.id,
      });
      const branchB = store.sources.createStandaloneInTransaction(chat.id, {
        text: '2장 B분기: 서재 잠입',
        parentRevision: s1.id,
        advanceHead: false,
      });
      return { s2A: branchA, s2B: branchB };
    });

    // Switch active head to Branch A (s2A)
    selectChatBranch(store, chat.id, { targetHeadRevision: s2A.id });

    // Verify minimal client wiring attribute parser (script + 0ms sfx)
    const parsedActions = parseDeclarativeElementActions({
      'data-ui-script': 'comboUp',
      'data-ui-sfx': 'sword-clash',
    });
    expect(parsedActions).toHaveLength(2);

    // Execute 0-LLM batch mutation on Branch A via HTTP endpoint
    const actionRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/work-state-actions`,
      payload: {
        operations: [
          { type: 'setControl', fieldId: 'difficulty', value: 'hard' },
          { type: 'toggleControl', fieldId: 'hudVisible' },
          { type: 'setState', key: 'stamina', value: 80 },
          { type: 'incrementState', key: 'stamina', delta: -15, min: 0, max: 100 },
          { type: 'toggleState', key: 'shieldUp' },
          { type: 'rollDice', key: 'attackRoll', sides: 20, count: 2, modifier: 3 },
          { type: 'setBgm', bgm: 'battle-theme' },
          { type: 'setOutfit', entity: '세실리아', outfit: '은빛 갑주' },
        ],
      },
    });
    expect(actionRes.statusCode).toBe(200);
    const body = actionRes.json() as {
      changedControls: boolean;
      changedState: boolean;
      workState: Record<string, any>;
      workControls: Record<string, any>;
      diceResults: Record<string, { total: number; rolls: number[]; modifier: number }>;
    };
    expect(body.changedControls).toBe(true);
    expect(body.changedState).toBe(true);
    expect(body.workControls).toEqual({ difficulty: 'hard', hudVisible: false });
    expect(body.workState.stamina).toBe(65);
    expect(body.workState.shieldUp).toBe(true);
    expect(body.workState.bgm).toBe('battle-theme');
    // Canonical entity ID & outfit ID ("armor") resolved automatically so slug renames never orphan outfits!
    expect(body.workState.outfits).toEqual({ [cecilia.id]: 'armor' });
    expect(body.diceResults.attackRoll.rolls).toHaveLength(2);
    expect(body.workState.attackRoll).toEqual(body.diceResults.attackRoll);

    // Confirm ZERO LLM attempts / ZERO tokens / $0 cost!
    const attemptCount = store.db.prepare('SELECT count(*) AS c FROM attempts').get() as {
      c: number;
    };
    expect(Number(attemptCount.c)).toBe(0);

    // Switch to sibling Branch B (s2B) -> Branch B must remain completely unpolluted!
    selectChatBranch(store, chat.id, { targetHeadRevision: s2B.id });
    const branchBRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/work-state`,
    });
    expect(branchBRes.statusCode).toBe(200);
    const branchBState = branchBRes.json() as {
      workState: Record<string, unknown>;
      workControls: Record<string, unknown>;
    };
    expect(branchBState.workState).toEqual({});
    expect(branchBState.workControls).toEqual({ difficulty: 'normal', hudVisible: true });

    // Switch back to Branch A (s2A) -> Branch A's state & controls are intact!
    selectChatBranch(store, chat.id, { targetHeadRevision: s2A.id });
    const branchARes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/work-state`,
    });
    expect(branchARes.statusCode).toBe(200);
    const branchAState = branchARes.json() as {
      workState: Record<string, any>;
      workControls: Record<string, any>;
    };
    expect(branchAState.workState.stamina).toBe(65);
    expect(branchAState.workState.outfits).toEqual({ [cecilia.id]: 'armor' });
    expect(branchAState.workControls).toEqual({ difficulty: 'hard', hudVisible: false });

    // Verify Semantic IR Zone 2 canon block emission for custom views & audio
    const canon: any[] = [];
    appendNativeWorkCanonBlocks({
      snapshot: {
        chatId: chat.id,
        parentRevision: s2A.id,
        settings: { storyUi: true, botAssets: true } as any,
        profile: {
          nativeWork: {
            id: bot.id,
            revision: 1,
            work: {
              ...createEmptyNativeWork(),
              views: [
                {
                  tag: 'hud',
                  title: 'HUD',
                },
              ],
              audio: {
                tracks: [
                  {
                    id: 'bgm-1',
                    kind: 'bgm',
                    title: '테마 1',
                    blobHash: 'c'.repeat(64),
                    mime: 'audio/mpeg',
                  },
                ],
              },
            },
          },
        } as any,
      } as any,
      canon,
      usedSlots: new Set(),
      recordTrace: () => {},
    });
    expect(canon.some((b) => b.id === 'semantic.canon.custom-views')).toBe(true);
    expect(canon.some((b) => b.id === 'semantic.canon.audio-guide')).toBe(true);
  });

  test('6. Adversarial security & correctness regressions: HTML/SVG/CSS bypasses, slot media translation recovery, ancestor sourceId isolation, and prototype safety', async () => {
    const validHash = 'd'.repeat(64);

    // P0-1: Slash-delimited event handlers, unspaced quoted attributes, SVG SMIL <set>, SVG <style>, ping/attributionsrc, and entity-encoded javascript:
    const p0Html = sanitizeCustomViewHtml(
      [
        '<svg/onload=alert(1)><circle cx="5" cy="5" r="4"/></svg>',
        `<img src="/api/package-image-blobs/${validHash}"onerror="alert(1)">`,
        '<svg><a href="#ok"><set attributeName="href" to="javascript:alert(1)"/></a></svg>',
        '<svg><style>.x { a: <scr/**/ipt/x>alert(1)</scr/**/ipt>; }</style></svg>',
        '<a href="#ok" ping="https://evil.test/exfil" attributionsrc="https://evil.test/attr">안전 링크</a>',
        '<a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)">엔티티 우회</a>',
      ].join('\n')
    );
    expect(p0Html).not.toContain('onload');
    expect(p0Html).not.toContain('onerror');
    expect(p0Html).not.toContain('<set');
    expect(p0Html).not.toContain('<style');
    expect(p0Html).not.toContain('<scr');
    expect(p0Html).not.toContain('ping=');
    expect(p0Html).not.toContain('attributionsrc=');
    expect(p0Html).not.toContain('evil.test');
    expect(p0Html).not.toContain('alert(1)');
    expect(p0Html).toContain(`/api/package-image-blobs/${validHash}`);
    expect(p0Html).toContain('<a href="#ok">안전 링크</a>');

    // P0-2: CSS hex escapes (\75 rl, @\69 mport), image-set(), @scope containment, .card-body preservation, and disableAssets
    const p0Css = sanitizeWorkCss(
      [
        '@\\69 mport "https://evil.test/a.css";',
        '.a { background: \\75 rl("https://evil.test/x.png"); }',
        '.b { background-image: image-set("https://evil.test/y.png" 1x); }',
        ':is(header, nav, [data-work-reader-stage]) { display: none; }',
        '.card-body { padding: 8px; }',
        `.asset { background-image: url("/api/package-image-blobs/${validHash}"); }`,
      ].join('\n'),
      '[data-work-reader-stage]'
    );
    expect(p0Css).not.toContain('evil.test');
    expect(p0Css).not.toContain('@import');
    expect(p0Css).toContain('@scope ([data-work-reader-stage])');
    expect(p0Css).toContain('.card-body { padding: 8px; }');
    expect(p0Css).toContain(`/api/package-image-blobs/${validHash}`);

    const disabledAssetCss = sanitizeWorkCss(
      `.asset { background-image: url("/api/package-image-blobs/${validHash}"); }`,
      '[data-work-reader-stage]',
      { disableAssets: true }
    );
    expect(disabledAssetCss).not.toContain(validHash);

    // P0-3: Media tokens inside <ui:tag> slots + prose media paragraph recovery alongside multi-line <ui:tag>
    const letterViews: NativeCustomViewDefinition[] = [
      {
        tag: 'letter',
        title: '편지',
        props: [{ name: 'title', type: 'string', translatable: true }],
        slots: [{ name: 'default', translatable: true }],
      },
    ];
    const sceneWithSlotMedia = [
      '{{bgm::night}}',
      '',
      '<ui:letter title="Message">Hello!\n\n{{img::seal}}\n\nListen. {{sfx::bell}}</ui:letter>',
      '',
      'The rain fell.',
    ].join('\n');
    const prepSlot = prepareStoryUiTranslation(sceneWithSlotMedia, {
      protectMedia: true,
      customViews: letterViews,
    });
    expect(prepSlot.text).not.toContain('{{img::seal}}');
    expect(prepSlot.text).not.toContain('{{sfx::bell}}');
    expect(prepSlot.text).not.toContain('{{bgm::night}}');

    // Simulate translator translating text AND dropping the leading <UIMORI_MEDIA_0/> paragraph marker!
    const droppedLeadingMediaOutput = prepSlot.text
      .replace(/^<UIMORI_MEDIA_0\/>\n+/u, '')
      .replace('Message', '전언')
      .replace('Hello!', '안녕하세요!')
      .replace('Listen.', '귀 기울여 보세요.')
      .replace('The rain fell.', '비가 내렸다.');
    const restoredSlotScene = prepSlot.restore(droppedLeadingMediaOutput);
    expect(restoredSlotScene).toContain('{{bgm::night}}');
    expect(restoredSlotScene).toContain('{{img::seal}}');
    expect(restoredSlotScene).toContain('{{sfx::bell}}');
    expect(restoredSlotScene).toContain('title="전언"');
    expect(restoredSlotScene).toContain('안녕하세요!');
    expect(restoredSlotScene).toContain('귀 기울여 보세요.');
    expect(restoredSlotScene).toContain('비가 내렸다.');

    // P1-1: Explicit ancestor sourceId mutation while on s2A does NOT pollute sibling branch s2B
    const app = await createTestApp();
    const bot = app.store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '조상 분기 격리 검증',
      description: '',
      work: createEmptyNativeWork(),
    });
    const { chat } = createChat(app.store, { title: '조상 격리', botId: bot.id });
    const { s1, s2A, s2B } = app.store.transaction(() => {
      const root = app.store.sources.createStandaloneInTransaction(chat.id, {
        text: '루트 장면',
        parentRevision: null,
      });
      const a = app.store.sources.createStandaloneInTransaction(chat.id, {
        text: 'A 분기',
        parentRevision: root.id,
      });
      const b = app.store.sources.createStandaloneInTransaction(chat.id, {
        text: 'B 분기',
        parentRevision: root.id,
        advanceHead: false,
      });
      return { s1: root, s2A: a, s2B: b };
    });

    selectChatBranch(app.store, chat.id, { targetHeadRevision: s2A.id });
    const mutAncestor = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/work-state-actions`,
      payload: {
        sourceId: s1.id,
        operations: [{ type: 'setState', key: 'routeFlag', value: 'A-only' }],
      },
    });
    expect(mutAncestor.statusCode).toBe(200);
    expect(mutAncestor.json().workState).toEqual({ routeFlag: 'A-only' });

    selectChatBranch(app.store, chat.id, { targetHeadRevision: s2B.id });
    const s2BRead = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/work-state`,
    });
    expect(s2BRead.statusCode).toBe(200);
    expect(s2BRead.json().workState).toEqual({});
  });

  test('7. extractStandaloneCustomViewTag supports explicit frameless opt-in/opt-out and solitary block non-prompt fallback', () => {
    const views: NativeCustomViewDefinition[] = [
      { tag: 'polyptych-launcher', title: '런처', placement: 'block', includeInPrompt: false },
      {
        tag: 'explicit-launcher',
        title: '명시적 런처',
        placement: 'block',
        frameless: true,
        includeInPrompt: true,
      },
      {
        tag: 'framed-only',
        title: '액자 유지 카드',
        placement: 'block',
        frameless: false,
        includeInPrompt: false,
      },
      { tag: 'story-card', title: '본문 카드', placement: 'block', includeInPrompt: true },
      { tag: 'ledger-stage', title: '스테이지', placement: 'stage', includeInPrompt: false },
      { tag: 'badge', title: '배지', placement: 'inline', includeInPrompt: false },
    ];
    expect(extractStandaloneCustomViewTag('<ui:polyptych-launcher />', views)).toBe(
      'polyptych-launcher'
    );
    expect(
      extractStandaloneCustomViewTag(
        '\n  <ui:polyptych-launcher></ui:polyptych-launcher>  \n',
        views
      )
    ).toBe('polyptych-launcher');
    expect(extractStandaloneCustomViewTag('서두 안내\n\n<ui:explicit-launcher />', views)).toBe(
      'explicit-launcher'
    );
    expect(extractStandaloneCustomViewTag('<ui:framed-only />', views)).toBeNull();
    expect(extractStandaloneCustomViewTag('<ui:story-card />', views)).toBeNull();
    expect(extractStandaloneCustomViewTag('<ui:ledger-stage />', views)).toBeNull();
    expect(extractStandaloneCustomViewTag('<ui:badge />', views)).toBeNull();
    expect(extractStandaloneCustomViewTag('<ui:unknown-launcher />', views)).toBeNull();
    expect(
      extractStandaloneCustomViewTag('서두 문장\n\n<ui:polyptych-launcher />', views)
    ).toBeNull();
    expect(
      extractStandaloneCustomViewTag('<ui:polyptych-launcher />\n<ui:polyptych-launcher />', views)
    ).toBeNull();
    expect(extractStandaloneCustomViewTag('```\n<ui:polyptych-launcher />\n```', views)).toBeNull();
  });

  test('8. Fixed-point CSS sanitization blocks nested/interleaved reconstruction, enforces Shadow DOM at-rule allowlist, and sets style-src CSP', async () => {
    const validHash = 'e'.repeat(64);
    const reconstructionInputs = [
      '@im@import ;port "https://example.invalid/marker.css";',
      '@imjavascript:port "https://example.invalid/marker.css";',
      '@imvbscript:port "https://example.invalid/marker.css";',
      '@ch@charset ;arset "utf-8";',
      '@name@namespace ;space url("https://example.invalid/ns");',
      '@im\\6a avascript/**/:"https://example.invalid/marker.css";',
      '@im/*c*/\\6a avascript:/*c*/\\70 ort "https://example.invalid/marker.css";',
      `${'@im'.repeat(15)}@import ;${'port '.repeat(15)}"https://example.invalid/marker.css";`,
    ];

    for (const input of reconstructionInputs) {
      const sanitizedCss = sanitizeWorkCss(input, undefined, { disableAssets: true });
      expect(sanitizedCss).not.toMatch(/@(?:import|charset|namespace)/iu);
      expect(sanitizedCss).not.toMatch(/(?:javascript|vbscript)\s*:/iu);
      expect(sanitizedCss).not.toContain('example.invalid/marker.css');
      expect(sanitizedCss).toBe('');

      const sanitizedHtml = sanitizeCustomViewHtml(`<style>${input}</style>`, {
        disableAssets: true,
      });
      expect(sanitizedHtml).not.toMatch(/@(?:import|charset|namespace)/iu);
      expect(sanitizedHtml).not.toMatch(/(?:javascript|vbscript)\s*:/iu);
      expect(sanitizedHtml).not.toContain('example.invalid/marker.css');
      expect(sanitizedHtml).toBe('');
    }

    // Unscoped (Shadow DOM) allowlist preserves valid CSS rules and safe at-rules while dropping disallowed at-rules and stray statements
    const unscopedCss = sanitizeWorkCss(
      [
        '@layer reset, theme;',
        '@property --leak { syntax: "*"; inherits: false; }',
        '@page { margin: 1cm; }',
        'stray-statement-without-block "https://example.invalid/stray.css";',
        '@container (width < 480px) { .card { gap: 4px; } }',
        '@media (min-width: 600px) { .card { padding: 12px; } }',
        '@supports (display: grid) { .grid { display: grid; } }',
        '@layer theme { .card { color: #eee; } }',
        '@keyframes pulse { from { opacity: 0.5; } to { opacity: 1; } }',
        '@-webkit-keyframes pulse { from { opacity: 0.5; } to { opacity: 1; } }',
        `@font-face { font-family: "WorkSerif"; src: url("/api/package-media-blobs/${validHash}") format("woff2"); }`,
        `.banner { background-image: url("/api/package-image-blobs/${validHash}"); }`,
      ].join('\n')
    );
    expect(unscopedCss).toContain('@layer reset, theme;');
    expect(unscopedCss).toContain('@container (width < 480px)');
    expect(unscopedCss).toContain('@media (min-width: 600px)');
    expect(unscopedCss).toContain('@supports (display: grid)');
    expect(unscopedCss).toContain('@layer theme');
    expect(unscopedCss).toContain('@keyframes pulse');
    expect(unscopedCss).toContain('@-webkit-keyframes pulse');
    expect(unscopedCss).toContain('@font-face');
    expect(unscopedCss).toContain(`/api/package-media-blobs/${validHash}`);
    expect(unscopedCss).toContain(`/api/package-image-blobs/${validHash}`);
    expect(unscopedCss).not.toContain('@property');
    expect(unscopedCss).not.toContain('@page');
    expect(unscopedCss).not.toContain('example.invalid');

    // Document response emits Content-Security-Policy with style-src 'self' 'unsafe-inline'
    const webRoot = mkdtempSync(join(tmpdir(), 'uimori-csp-web-'));
    tempDirs.push(webRoot);
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    const app = await createApp({
      dbPath: createTempDbPath(),
      buildId: 'test-pr3-csp',
      testMode: true,
      webRoot,
    });
    apps.push(app);
    const docRes = await app.inject({ method: 'GET', url: '/' });
    expect(docRes.statusCode).toBe(200);
    const csp = String(docRes.headers['content-security-policy'] ?? '');
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
  });
});
