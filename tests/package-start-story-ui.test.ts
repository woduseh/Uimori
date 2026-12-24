import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { parseStoryUi } from '#story-ui';
import { createEmptyNativeWork } from '../core/native-work.js';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createChatAsync } from '../server/chat/chat-creation.js';
import { ChatOptionsStore } from '../server/chat/chat-options.js';
import {
  chatGenerationDefaults,
  saveChatGenerationDefaults,
} from '../server/chat/chat-generation-defaults.js';
import { readChatVariables, writeChatVariables } from '../server/chat/chat-variables.js';
import { createHelperChat } from '../server/helper/helper-chat-lifecycle-tools.js';
import { applyRisuImport, prepareRisuImport } from '../server/risu/risu-import.js';
import * as openingCbs from '../server/risu/risu-opening-cbs.js';
import { createApp, type App } from '../server/app.js';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import { isAuthoredOpening } from '../server/chat/authored-opening.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import { canChangePackageStart, createPackageStart } from '../server/library/package-start.js';
import {
  nativeRisuDraftPreview,
  nativeRisuStartPreview,
} from '../server/risu/risu-native-preview.js';
import { resolveStoryUiCbsInBlock } from '../server/story/story-ui.js';
import { nativeContent } from './fixtures/native-content.js';

const apps: App[] = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createTestApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-opening-sui-'));
  dirs.push(dir);
  const created = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'synthetic-opening-sui',
    testMode: true,
  });
  apps.push(created);
  return created;
}

async function samplePng(): Promise<Buffer> {
  return sharp({
    create: { width: 32, height: 32, channels: 4, background: { r: 70, g: 130, b: 180, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

async function createStoryUiBot(
  app: App,
  options: {
    firstMes: string;
    altGreeting?: string;
    defaultVariables?: string;
    toggles?: string;
    withQuoteRegex?: boolean;
  }
) {
  const png = await samplePng();
  const blob = putImageBlob(app.store.product, {
    mime: 'image/png',
    base64: png.toString('base64'),
  });
  const pkg = nativeContent(
    {
      name: '미라',
      description: '항구 안내자',
      first_mes: options.firstMes,
      alternate_greetings: options.altGreeting ? [options.altGreeting] : [],
      extensions: {
        risuai: {
          defaultVariables: options.defaultVariables ?? 'gold=120',
          customScripts: options.withQuoteRegex
            ? [
                {
                  comment: 'quote highlight',
                  type: 'editdisplay',
                  in: '"([^"]+)"',
                  out: '<span class="say">"$1"</span>',
                  flag: 'g',
                },
              ]
            : [],
        },
      },
    },
    {
      id: 'opening-sui-bot',
      images: [
        {
          id: 'img-mira',
          title: 'mira_smile',
          description: '미라 초상화',
          blobHash: blob.hash,
          mime: 'image/png',
          allowedUse: 'inline',
        },
      ],
    }
  );
  if (options.toggles) pkg.nativeRisu!.module = { customModuleToggle: options.toggles };
  pkg.nativeRisu!.assets = [
    {
      name: 'mira_smile',
      uri: 'embeded://assets/mira_smile.png',
      imageId: 'img-mira',
    },
  ];
  const bot = app.store.product.content({
    kind: 'bot',
    title: '미라',
    description: 'Story UI authored opening test bot',
    text: '',
    loading: 'pinned',
    relatedIds: [],
    package: pkg,
  });
  return { bot, blobHash: blob.hash };
}

async function waitForRunSettled(app: App, runId: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = app.store.run(runId);
    if (!['queued', 'running'].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Run ${runId} did not settle`);
}

describe('resolveStoryUiCbsInBlock', () => {
  test('substitutes CBS in markup attributes and text while escaping quotes and preserving img tags and raw <style> CSS', () => {
    const block = `<story-ui>
  <style>& { content: "{{user}}"; }</style>
  <!-- {{user}} comment stays untouched -->
  <Frame title="{{char}} 현황" subtitle="동행: {{user}}">
    <Image src="{{img::mira_smile}}" alt="{{char}}" />
    <Text>소지금: {{getvar::gold}}G
인사: {{user}}</Text>
  </Frame>
</story-ui>`;
    const resolved = resolveStoryUiCbsInBlock(block, (text) =>
      text
        .replaceAll('{{char}}', '미라')
        .replaceAll('{{user}}', '서진 "선장"\n2호')
        .replaceAll('{{getvar::gold}}', '120')
    );
    expect(resolved).toContain('<style>& { content: "{{user}}"; }</style>');
    expect(resolved).toContain('<!-- {{user}} comment stays untouched -->');
    expect(resolved).toContain('title="미라 현황"');
    expect(resolved).toContain('subtitle="동행: 서진 &quot;선장&quot; 2호"');
    expect(resolved).toContain('<Image src="{{img::mira_smile}}" alt="미라" />');
    expect(resolved).toContain('소지금: 120G\n인사: 서진 "선장"\n2호');
  });
});

describe('packageStart Story UI compilation and runtime integration', () => {
  const shared = `<story-ui><Frame title="{{setvar::n::4}}count"><Text>{{getvar::n}}</Text></Frame></story-ui>

<story-ui><Text>{{addvar::n::3}}next={{getvar::n}} role={{role}} {{char}}</Text></story-ui>`;

  function openingImport(idempotencyKey: string) {
    const source = {
      name: 'worker.json',
      base64: Buffer.from(
        JSON.stringify({ name: 'Harbor', description: 'Test', first_mes: shared })
      ).toString('base64'),
    };
    return {
      source,
      digest: prepareRisuImport({ source }).digest,
      allowPartial: true,
      idempotencyKey,
    };
  }

  test('import and helper creation evaluate all Story UI blocks in one isolated worker before writing', async () => {
    const { store } = await createTestApp();
    saveChatGenerationDefaults(store, { ...chatGenerationDefaults(store.db), storyUi: true });
    const command = openingImport('import-worker');
    const resolve = openingCbs.resolveOpeningCbs;
    const worker = vi.spyOn(openingCbs, 'resolveOpeningCbs').mockImplementation((...args) => {
      expect(store.db.isTransaction).toBe(false);
      expect(args[0]).toHaveLength(2);
      return resolve(...args);
    });
    const imported = await applyRisuImport(store, command);
    const chat = imported.chat!;
    const helper = await createHelperChat(
      store,
      'helper-worker',
      { botId: chat.botId },
      { mcp: true }
    );
    for (const id of [chat.id, String(helper.result.chatId)]) {
      const stored = store.source(store.chat(id).headRevision!);
      const blocks = parseStoryUi(stored.text).filter((p) => p.kind === 'ui');
      expect(blocks[0]?.markup).toContain('<Text>4</Text>');
      expect(blocks[1]?.markup).toContain('next=7 role=char Harbor');
      expect(readChatVariables(store, id).values).toEqual({});
    }
    expect((await applyRisuImport(store, command)).receipt.created).toBe(false);
    expect(worker).toHaveBeenCalledTimes(2);
  });

  test('a stale opening leaves the one-off toggle available for the next attempt', async () => {
    const app = await createTestApp();
    const { store } = app;
    const { bot } = await createStoryUiBot(app, {
      firstMes:
        '<story-ui><Text>{{getvar::gold}} / {{getglobalvar::toggle_route}}</Text></story-ui>',
      toggles: 'route=Route=select=Off,Route A,Route B',
    });
    const chat = store.createChat('Race', { botId: bot.id, storyUi: true });
    const options = new ChatOptionsStore(store);
    const { binding, revision } = options.get(chat.id);
    options.stage(
      chat.id,
      {
        operationId: 'route',
        expectedRevision: revision,
        binding,
        values: { route: '2' },
      },
      'stage-route'
    );
    const command = {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: 'start-0',
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: store.product.profile(chat.id).revision,
      idempotencyKey: 'race-worker',
    };
    const worker = vi.spyOn(openingCbs, 'resolveOpeningCbs');
    const pending = createPackageStart(store, chat.id, command);
    expect(store.db.isTransaction).toBe(false);
    expect(options.get(chat.id).pending).toHaveLength(1);
    writeChatVariables(store, chat.id, {
      expectedRevision: 0,
      expectedSourceHash: null,
      idempotencyKey: 'variable-race',
      values: { gold: '42' },
    });
    await expect(pending).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(options.get(chat.id).pending).toHaveLength(1);
    expect(store.chat(chat.id).headRevision).toBeNull();
    expect(store.db.prepare('SELECT 1 FROM runs WHERE chat_id=?').get(chat.id)).toBeUndefined();
    const result = await createPackageStart(store, chat.id, command);
    const block = parseStoryUi(store.source(result.run.sourceRevision!).text).find(
      (p) => p.kind === 'ui'
    );
    expect(block?.markup).toContain('42 / 2');
    expect(options.get(chat.id).pending).toHaveLength(0);
    expect((await createPackageStart(store, chat.id, command)).created).toBe(false);
    expect(worker).toHaveBeenCalledTimes(2);
  });

  test('a failed worker leaves imports retryable and preview cancellation reaches the worker', async () => {
    const app = await createTestApp();
    const { store } = app;
    saveChatGenerationDefaults(store, { ...chatGenerationDefaults(store.db), storyUi: true });
    const command = openingImport('worker-timeout');
    const worker = vi
      .spyOn(openingCbs, 'resolveOpeningCbs')
      .mockRejectedValueOnce(new Error('RISU_NATIVE_TIMEOUT'));
    const before = store.chats();
    const contents = () =>
      store.db.prepare("SELECT count(*) AS n FROM versions WHERE kind='content'").get()?.n;
    const count = contents();
    await expect(applyRisuImport(store, command)).rejects.toMatchObject({
      code: 'RISU_NATIVE_TIMEOUT',
    });
    expect(store.chats()).toEqual(before);
    expect(contents()).toBe(count);
    const { chat } = await applyRisuImport(store, command);
    expect(chat?.headRevision).toBeTruthy();

    const controller = new AbortController();
    const pending = nativeRisuStartPreview(
      store,
      chat!.botId!,
      { revision: 1, startId: 'start-0' },
      controller.signal
    );
    controller.abort();
    await expect(pending).rejects.toThrow('CANCELLED');
    expect(worker.mock.calls.at(-1)?.[2]).toBe(controller.signal);
  });

  test('new Native Work openings only use the CBS worker with Risu attachments', async () => {
    const { store } = await createTestApp();
    const bot = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'Harbor',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        openings: [
          {
            id: 'intro',
            title: 'Intro',
            textMd: '<story-ui><Text>{{user}} / {{getvar::n}}</Text></story-ui>',
          },
        ],
      },
    });
    const module = store.product.content({
      kind: 'module',
      title: 'HUD',
      description: '',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent({ name: 'HUD' }, {}, 'module'),
    });
    const worker = vi.spyOn(openingCbs, 'resolveOpeningCbs');
    for (const mixed of [false, true]) {
      const { chat } = await createChatAsync(store, {
        title: 'Start',
        botId: bot.id,
        nativeStart: {
          packageRevision: bot.revision,
          startId: 'intro',
          idempotencyKey: 'start-' + mixed,
          storyUi: true,
          modules: mixed ? [{ id: module.id, revision: module.revision }] : [],
        },
      });
      const block = parseStoryUi(store.source(chat.headRevision!).text).find(
        (p) => p.kind === 'ui'
      );
      expect(block?.markup).toContain(mixed ? 'User / null' : '{{user}} / {{getvar::n}}');
      expect(worker).toHaveBeenCalledTimes(Number(mixed));
    }
  });

  const richOpening = `"어서 와, {{user}}!" {{char}}가 웃었다.

<story-ui pin="status">
  <Frame title="{{char}} 현황" subtitle="동행: {{user}}" kind="system">
    <Image src="{{img::mira_smile}}" alt="{{char}}" />
    <Text>초기 소지금: {{getvar::gold}}G</Text>
    <Field name="callsign" label="호출 부호" placeholder="HARBOR" />
    <Button action="roll" roll="1d20">주사위 굴리기</Button>
  </Frame>
</story-ui>`;

  const altOpening = `두 번째 도입문입니다.

<story-ui pin="status">
  <Frame title="야간 경보" kind="system">
    <Text>등대 불빛이 꺼졌어요, {{user}}.</Text>
    <Button action="go_lighthouse">등대로 이동</Button>
  </Frame>
</story-ui>`;

  test('compiles <story-ui> with card assets and CBS when storyUi is true, keeps prose raw for editDisplay, and supports pin/roll/replace/copy', async () => {
    const app = await createTestApp();
    const { bot, blobHash } = await createStoryUiBot(app, {
      firstMes: richOpening,
      altGreeting: altOpening,
      withQuoteRegex: true,
    });
    const persona = app.store.product.content({
      kind: 'persona',
      title: '서진',
      description: '항해사',
      text: '항해사 페르소나',
      loading: 'pinned',
      relatedIds: [],
    });

    const chat = app.store.createChat('도입문 Story UI 테스트', {
      botId: bot.id,
      persona: { id: persona.id, revision: persona.revision },
    });
    app.store.settings(chat.id, chat.settingsRevision, { ...chat.settings, storyUi: true });
    const updatedChat = app.store.chat(chat.id);
    const profile = app.store.product.profile(chat.id);

    const started = await createPackageStart(app.store, chat.id, {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: 'start-0',
      expectedSettingsRevision: updatedChat.settingsRevision,
      expectedProfileRevision: profile.revision,
      idempotencyKey: 'opening-sui-start-0',
    });
    expect(started.created).toBe(true);
    expect(started.run.status).toBe('completed');
    expect(started.run.sourceRevision).toBeTruthy();
    expect(isAuthoredOpening(started.run.snapshot)).toBe(true);

    const openingSource = app.store.source(started.run.sourceRevision!);
    // Prose outside <story-ui> remains raw for dynamic editDisplay rendering.
    expect(openingSource.text).toContain('"어서 와, {{user}}!" {{char}}가 웃었다.');
    // <story-ui> block with resolved image assets is stored in a uimori-ui v2 fence.
    expect(openingSource.text).toContain('```uimori-ui\n');
    const segments = parseStoryUi(openingSource.text);
    const uiBlock = segments.find((part) => part.kind === 'ui');
    expect(uiBlock?.kind).toBe('ui');
    if (uiBlock?.kind !== 'ui') throw new Error('expected compiled UI segment');
    expect(uiBlock.imageUrls).toEqual({ mira_smile: `/api/package-image-blobs/${blobHash}` });
    expect(uiBlock.markup).toContain('title="미라 현황"');
    expect(uiBlock.markup).toContain('subtitle="동행: 서진"');
    expect(uiBlock.markup).toContain('초기 소지금: 120G');

    // editDisplay masks the compiled Story UI block and still formats prose quotes cleanly.
    const presRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${openingSource.id}/presentation`,
    });
    expect(presRes.statusCode).toBe(200);
    const presentation = presRes.json() as {
      format: string;
      original: { html?: string };
    };
    expect(presentation.format).toBe('risu-html');
    expect(presentation.original.html).toContain(
      '<span class="say">&quot;어서 와, 서진!&quot;</span>'
    );
    expect(presentation.original.html).toContain('<div data-uimori-story-ui="0"></div>');

    // Pinned board endpoint returns the authored opening's pin slot.
    const pinsRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/story-ui/pins`,
    });
    expect(pinsRes.statusCode).toBe(200);
    const pinsBody = pinsRes.json() as { pins: { slot: string; sourceId: string }[] };
    expect(pinsBody.pins).toHaveLength(1);
    expect(pinsBody.pins[0]).toMatchObject({ slot: 'status', sourceId: openingSource.id });

    // Copying the chat preserves compiled Story UI, pinned blobs, and authored opening state.
    const copy = captureChatCopy(app.store, chat.id);
    const copiedChat = restoreChatCopy(app.store, copy, 'copy-opening-sui-1', '복사된 도입문 채팅');
    const copiedSource = app.store.source(copiedChat.headRevision!);
    const copiedUi = parseStoryUi(copiedSource.text).find((part) => part.kind === 'ui');
    expect(copiedUi?.kind).toBe('ui');
    if (copiedUi?.kind === 'ui') {
      expect(copiedUi.imageUrls).toEqual({ mira_smile: `/api/package-image-blobs/${blobHash}` });
    }
    const copiedRun = app.store.run(copiedSource.runId!);
    expect(isAuthoredOpening(copiedRun.snapshot)).toBe(true);
    const copiedPinsRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${copiedChat.id}/story-ui/pins`,
    });
    expect(copiedPinsRes.statusCode).toBe(200);
    expect((copiedPinsRes.json() as { pins: { slot: string }[] }).pins[0]?.slot).toBe('status');
    const copiedPresRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${copiedChat.id}/sources/${copiedSource.id}/presentation`,
    });
    expect(copiedPresRes.statusCode).toBe(200);
    const copiedPres = copiedPresRes.json() as { format: string; original: { html?: string } };
    expect(copiedPres.format).toBe('risu-html');
    expect(copiedPres.original.html).toContain('<div data-uimori-story-ui="0"></div>');

    // Replacing the authored opening via PackageStart still works and compiles the alternate greeting.
    expect(canChangePackageStart(app.store, chat.id)).toBe(true);
    const latestChat = app.store.chat(chat.id);
    const replaced = await createPackageStart(app.store, chat.id, {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: 'start-1',
      expectedRevision: openingSource.id,
      expectedSourceHash: openingSource.hash,
      expectedSettingsRevision: latestChat.settingsRevision,
      expectedProfileRevision: app.store.product.profile(chat.id).revision,
      idempotencyKey: 'opening-sui-start-1',
    });
    expect(replaced.created).toBe(true);
    const altSource = app.store.source(replaced.run.sourceRevision!);
    const altUi = parseStoryUi(altSource.text).find((part) => part.kind === 'ui');
    expect(altUi?.kind).toBe('ui');
    if (altUi?.kind === 'ui') {
      expect(altUi.markup).toContain('등대 불빛이 꺼졌어요, 서진.');
    }

    // Switch back to start-0 and trigger Event("roll", {sides: 20, count: 1}).
    const restoredFirst = await createPackageStart(app.store, chat.id, {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: 'start-0',
      expectedRevision: altSource.id,
      expectedSourceHash: altSource.hash,
      expectedSettingsRevision: app.store.chat(chat.id).settingsRevision,
      expectedProfileRevision: app.store.product.profile(chat.id).revision,
      idempotencyKey: 'opening-sui-back-to-0',
    });
    const firstAgain = app.store.source(restoredFirst.run.sourceRevision!);
    const firstAgainUi = parseStoryUi(firstAgain.text).find((part) => part.kind === 'ui');
    if (firstAgainUi?.kind !== 'ui') throw new Error('expected compiled UI');

    const rollRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/story-ui/actions`,
      payload: {
        sourceRevision: firstAgain.id,
        sourceHash: firstAgain.hash,
        blockId: firstAgainUi.id,
        eventName: 'roll',
        context: { sides: 20, count: 1 },
        mode: 'continue',
        idempotencyKey: 'opening-sui-roll-1',
      },
    });
    expect(rollRes.statusCode).toBe(200);
    const rollRun = rollRes.json() as { id: string; request: string };
    expect(rollRun.request).toMatch(/🎲 1d20 → (?:[1-9]|1\d|20)\b/u);
    const settled = await waitForRunSettled(app, rollRun.id);
    expect(settled.status).toBe('completed');
    expect(canChangePackageStart(app.store, chat.id)).toBe(false);
  });

  test('keeps raw <story-ui> uncompiled when storyUi is false', async () => {
    const app = await createTestApp();
    const { bot } = await createStoryUiBot(app, { firstMes: richOpening });
    const chat = app.store.createChat('Story UI 비활성 테스트', { botId: bot.id });
    expect(chat.settings.storyUi).toBe(false);
    const profile = app.store.product.profile(chat.id);
    const started = await createPackageStart(app.store, chat.id, {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: 'start-0',
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: profile.revision,
      idempotencyKey: 'opening-sui-disabled',
    });
    const source = app.store.source(started.run.sourceRevision!);
    expect(source.text).toBe(richOpening);
    expect(source.text).not.toContain('```uimori-ui');
  });

  test('nativeRisuStartPreview and nativeRisuDraftPreview compile and mask <story-ui> blocks without spurious issues', async () => {
    const app = await createTestApp();
    const { bot, blobHash } = await createStoryUiBot(app, {
      firstMes: richOpening,
      altGreeting: '평범한 일반 인사말입니다.',
      withQuoteRegex: true,
    });

    const startPreview = await nativeRisuStartPreview(app.store, bot.id, {
      revision: bot.revision,
      startId: 'start-0',
      userName: '서진',
    });
    expect('failure' in startPreview).toBe(false);
    if ('failure' in startPreview) throw new Error(startPreview.failure);
    expect(startPreview.issues).toEqual([]);
    expect(startPreview.html).toContain('<span class="say">&quot;어서 와, 서진!&quot;</span>');
    expect(startPreview.html).toContain('<div data-uimori-story-ui="0"></div>');
    expect(startPreview.storyUiText).toBeTruthy();
    const previewUi = parseStoryUi(startPreview.storyUiText!).find((part) => part.kind === 'ui');
    expect(previewUi?.kind).toBe('ui');
    if (previewUi?.kind === 'ui') {
      expect(previewUi.imageUrls).toEqual({ mira_smile: `/api/package-image-blobs/${blobHash}` });
      expect(previewUi.markup).toContain('subtitle="동행: 서진"');
    }

    const plainPreview = await nativeRisuStartPreview(app.store, bot.id, {
      revision: bot.revision,
      startId: 'start-1',
      userName: '서진',
    });
    expect('failure' in plainPreview).toBe(false);
    if (!('failure' in plainPreview)) {
      expect(plainPreview.storyUiText).toBeUndefined();
    }

    const draftPreview = await nativeRisuDraftPreview(app.store, bot.id, {
      revision: bot.revision,
      nativeRisu: (bot as import('../core/product.js').LegacyRisuContent).package!.nativeRisu,
      text: altOpening,
      userName: '서진',
    });
    expect('failure' in draftPreview).toBe(false);
    if ('failure' in draftPreview) throw new Error(draftPreview.failure);
    expect(draftPreview.issues).toEqual([]);
    expect(draftPreview.html).toContain('<div data-uimori-story-ui="0"></div>');
    expect(draftPreview.storyUiText).toContain('<story-ui');
    expect(draftPreview.storyUiText).toContain('등대 불빛이 꺼졌어요, 서진.');
  });
});
