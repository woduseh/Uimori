import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION } from '../core/chat-backup.js';
import {
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
  type NativeWorkContent,
} from '../core/content-model.js';
import {
  NATIVE_ARCHIVE_FORMAT,
  NATIVE_ARCHIVE_VERSION,
  NATIVE_TRANSFER_FORMAT,
  NATIVE_TRANSFER_MAX_VERSION,
  NATIVE_TRANSFER_MIN_VERSION,
} from '../core/native-transfer.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import {
  NATIVE_WORK_SCRIPT_HOOK_NAMES,
  WORK_SCRIPT_HOST_API_VERSION,
} from '../core/work-script-types.js';
import { createApp, type App } from '../server/app.js';
import { createChatAsync } from '../server/chat/chat-creation.js';
import { DATABASE_SCHEMA_VERSION } from '../server/db/database-schema.js';
import { diagnoseCode } from '../server/helper/helper-code-tools.js';
import { DEFAULT_READ_FIT } from '../server/helper/helper-read-fit.js';
import { readHelperResource } from '../server/helper/helper-resource-editing.js';
import {
  listMcpResources,
  MCP_CAPABILITIES_URI,
  readMcpResource,
} from '../server/helper/mcp-skills.js';
import { Store } from '../server/store.js';
import {
  runWorkScriptActionHook,
  runWorkScriptProjectContext,
  runWorkScriptRenderOpening,
  runWorkScriptRenderView,
  runWorkScriptTurnCommittedHook,
} from '../server/work-scripts/work-script-runtime.js';

const directories: string[] = [];
const stores: Store[] = [];
const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-script-mcp-contracts-'));
  directories.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return { dir, store };
}

function saveScriptWork(store: Store, modules: { id: string; source: string }[], entry?: string) {
  const work = createEmptyNativeWork();
  work.openings = [{ id: 'intro', title: '도입', textMd: '첫 장면' }];
  work.views = [{ tag: 'hud', title: 'HUD', placement: 'block' }];
  work.scripts = {
    ...(entry ? { entry } : {}),
    modules,
  };
  return store.product.content({
    kind: 'bot',
    format: NATIVE_WORK_FORMAT,
    title: '스크립트 계약 테스트',
    description: '',
    work,
  }) as NativeWorkContent;
}

describe('Work Script host-v1 behavioral contract', () => {
  test('state merge honors undefined and null deletions, omitted preservation, and return precedence over setState', async () => {
    const { store } = createStore();
    const content = saveScriptWork(store, [
      {
        id: 'main.js',
        source: `
          export function onAction(ctx) {
            ctx.setState('updated', 1);
            ctx.setState('fromHelper', 'kept');
            ctx.deleteState('deletedByHelper');
            return {
              state: {
                removedByUndefined: undefined,
                removedByNull: null,
                updated: 42,
                seenHostApi: ctx.meta.hostApi,
              },
            };
          }
        `,
      },
    ]);

    const initialState = {
      removedByUndefined: true,
      removedByNull: 'old',
      deletedByHelper: 'gone',
      untouched: 'stays',
      updated: 0,
    };

    const outcome = await runWorkScriptActionHook(store, {
      content,
      chatId: 'chat-1',
      sourceId: null,
      canChangeOpening: true,
      workState: initialState,
      workControls: null,
      actionName: 'test',
      openingId: 'intro',
      openingTitle: '도입',
      userName: 'Reader',
      sceneCount: 1,
      turnNumber: 0,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.nextState).toEqual({
      fromHelper: 'kept',
      untouched: 'stays',
      updated: 42,
      seenHostApi: WORK_SCRIPT_HOST_API_VERSION,
    });
    expect('removedByUndefined' in outcome.nextState).toBe(false);
    expect('removedByNull' in outcome.nextState).toBe(false);
    expect('deletedByHelper' in outcome.nextState).toBe(false);
    // Original state object is never mutated
    expect(initialState.removedByUndefined).toBe(true);
  });

  test('onTurnCommitted also honors return { state: { flag: undefined } } deletion and ctx.meta.hostApi', async () => {
    const { store } = createStore();
    const content = saveScriptWork(store, [
      {
        id: 'main.js',
        source: `
          export function onTurnCommitted(ctx) {
            return {
              state: {
                transientFlag: undefined,
                lastHostApi: ctx.meta.hostApi,
              },
            };
          }
        `,
      },
    ]);

    const { chat } = await createChatAsync(store, { title: '턴 훅 채팅', botId: content.id });
    const sourceId = chat.headRevision!;
    const outcome = await runWorkScriptTurnCommittedHook(store, {
      content,
      chatId: chat.id,
      trigger: 'commit',
      turn: {
        sourceId,
        parentRevision: null,
        requestText: '안녕',
        text: '반가워',
        turnNumber: 1,
        isOpening: false,
      },
      recentTurns: [],
      writebackApplied: false,
      workState: { transientFlag: true, keep: 'yes' },
      workControls: null,
      openingId: 'intro',
      openingTitle: '도입',
      userName: 'Reader',
      sceneCount: 1,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.nextState).toEqual({
      keep: 'yes',
      lastHostApi: WORK_SCRIPT_HOST_API_VERSION,
    });
    expect('transientFlag' in outcome.nextState).toBe(false);
  });

  test('ctx.meta.hostApi is exposed consistently across renderView, projectContext, and renderOpening (preview vs apply isolation)', async () => {
    const { store } = createStore();
    const content = saveScriptWork(store, [
      {
        id: 'main.js',
        source: `
          export function renderView(ctx) {
            return '<span>' + ctx.meta.hostApi + '</span>';
          }
          export function projectContext(ctx) {
            return { briefingMd: 'api=' + ctx.meta.hostApi };
          }
          export function renderOpening(ctx) {
            return {
              textMd: 'opening:' + ctx.mode + ':' + ctx.meta.hostApi,
              statePatch: { initialized: true },
              bgm: 'theme-1',
            };
          }
        `,
      },
    ]);

    const view = await runWorkScriptRenderView(store, {
      content,
      tag: 'hud',
      placement: 'block',
      props: {},
      slots: {},
      workState: {},
      workControls: {},
      openingId: 'intro',
      openingTitle: '도입',
      userName: 'Reader',
      sceneCount: 1,
      turnNumber: 0,
      allowBotAssets: true,
    });
    expect(view.ok).toBe(true);
    if (view.ok) expect(view.html).toContain(WORK_SCRIPT_HOST_API_VERSION);

    const ctxRes = await runWorkScriptProjectContext(store, {
      content,
      chatId: 'chat-1',
      sourceId: null,
      workState: {},
      workControls: null,
      requestText: '다음 장면',
      turnNumber: 1,
      sceneCount: 1,
      userName: 'Reader',
      openingId: 'intro',
      openingTitle: '도입',
      recentTurns: [],
      allowBotAssets: true,
    });
    expect(ctxRes.ok).toBe(true);
    expect(ctxRes.briefingMd).toBe(`api=${WORK_SCRIPT_HOST_API_VERSION}`);

    const previewOpening = await runWorkScriptRenderOpening(store, {
      content,
      opening: content.work.openings[0]!,
      mode: 'preview',
      workState: { untouched: true },
    });
    expect(previewOpening.usedScript).toBe(true);
    expect(previewOpening.textMd).toBe(`opening:preview:${WORK_SCRIPT_HOST_API_VERSION}`);
    expect(previewOpening.statePatch).toBeUndefined();
    expect(previewOpening.bgm).toBeUndefined();

    const applyOpening = await runWorkScriptRenderOpening(store, {
      content,
      opening: content.work.openings[0]!,
      mode: 'apply',
      workState: { untouched: true },
    });
    expect(applyOpening.usedScript).toBe(true);
    expect(applyOpening.textMd).toBe(`opening:apply:${WORK_SCRIPT_HOST_API_VERSION}`);
    expect(applyOpening.statePatch).toEqual({ initialized: true });
    expect(applyOpening.bgm).toBe('theme-1');
  });

  test('runtime exception in onAction is isolated and returns ok:false cleanly', async () => {
    const { store } = createStore();
    const content = saveScriptWork(store, [
      {
        id: 'main.js',
        source: `
          export function onAction(ctx) {
            ctx.setState('partial', true);
            throw new Error('intentional failure');
          }
        `,
      },
    ]);

    const baseState = { safe: 1 };
    const outcome = await runWorkScriptActionHook(store, {
      content,
      chatId: 'chat-1',
      sourceId: null,
      canChangeOpening: false,
      workState: baseState,
      workControls: null,
      actionName: 'boom',
      openingId: 'intro',
      openingTitle: '도입',
      userName: 'Reader',
      sceneCount: 1,
      turnNumber: 1,
    });
    expect(outcome.ok).toBe(false);
    expect(baseState).toEqual({ safe: 1 });
  });
});

describe('MCP JSON Pointer encoding & capabilities resource', () => {
  test('code_check emits RFC 6901 escaped paths for subdirectory script modules that round-trip into resource_read', async () => {
    const { store } = createStore();
    // 1. Entry module with no hooks -> SCRIPT_NO_HOOKS_EXPORTED warning with escaped path
    const warnWork = saveScriptWork(
      store,
      [{ id: 'lib/main.js', source: 'export const helper = 1;' }],
      'lib/main.js'
    );
    const warnCheck = await diagnoseCode(
      store,
      { kind: 'content', id: warnWork.id },
      DEFAULT_READ_FIT
    );
    const noHookFinding = warnCheck.findings.find(
      (f: { code: string }) => f.code === 'SCRIPT_NO_HOOKS_EXPORTED'
    );
    expect(noHookFinding?.path).toBe('/work/scripts/modules/lib~1main.js');

    const readWarn = readHelperResource(
      store,
      'content',
      warnWork.id,
      { path: noHookFinding!.path },
      DEFAULT_READ_FIT
    ) as Record<string, unknown>;
    expect(readWarn.path).toBe('/work/scripts/modules/lib~1main.js');
    const readWarnSource = readHelperResource(
      store,
      'content',
      warnWork.id,
      { path: `${noHookFinding!.path}/source` },
      DEFAULT_READ_FIT
    ) as Record<string, unknown>;
    expect(readWarnSource.text).toBe('export const helper = 1;');

    // 2. Compile error in subdirectory module -> escaped error path also round-trips cleanly
    const errWork = saveScriptWork(
      store,
      [{ id: 'lib/broken.ts', source: 'const x: = ;' }],
      'lib/broken.ts'
    );
    const errCheck = await diagnoseCode(
      store,
      { kind: 'content', id: errWork.id },
      DEFAULT_READ_FIT
    );
    const compileFinding = errCheck.findings.find(
      (f: { severity: string }) => f.severity === 'error'
    );
    expect(compileFinding?.path).toBe('/work/scripts/modules/lib~1broken.ts');

    const readErr = readHelperResource(
      store,
      'content',
      errWork.id,
      { path: `${compileFinding!.path}/source` },
      DEFAULT_READ_FIT
    ) as Record<string, unknown>;
    expect(readErr.text).toBe('const x: = ;');
  });

  test('uimori://capabilities resource is listed and readable over MCP with canonical format metadata', async () => {
    const listed = listMcpResources();
    const capEntry = listed.find((r) => r.uri === MCP_CAPABILITIES_URI);
    expect(capEntry).toBeDefined();
    expect(capEntry?.mimeType).toBe('application/json');

    const raw = readMcpResource(MCP_CAPABILITIES_URI);
    expect(raw).toBeDefined();
    const parsed = JSON.parse(raw!.text);
    expect(parsed).toMatchObject({
      database: { schemaVersion: DATABASE_SCHEMA_VERSION },
      formats: {
        nativeWork: NATIVE_WORK_FORMAT,
        nativePersona: NATIVE_PERSONA_FORMAT,
        nativeModule: NATIVE_MODULE_FORMAT,
        nativeTransfer: {
          format: NATIVE_TRANSFER_FORMAT,
          minVersion: NATIVE_TRANSFER_MIN_VERSION,
          maxVersion: NATIVE_TRANSFER_MAX_VERSION,
        },
        nativeArchive: {
          format: NATIVE_ARCHIVE_FORMAT,
          version: NATIVE_ARCHIVE_VERSION,
        },
        chatBackup: {
          format: CHAT_BACKUP_FORMAT,
          version: CHAT_BACKUP_VERSION,
        },
      },
      workScript: {
        hostApi: WORK_SCRIPT_HOST_API_VERSION,
        hooks: [...NATIVE_WORK_SCRIPT_HOOK_NAMES],
      },
    });

    // Also verify end-to-end via HTTP /api/mcp JSON-RPC
    const dir = mkdtempSync(join(tmpdir(), 'uimori-mcp-cap-'));
    directories.push(dir);
    const host = 'story.example.test';
    const mcpToken = 'synthetic-mcp-token-for-cap-tests-000000';
    const created = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      acp: { executable: join(dir, 'missing-agy') },
      buildId: 'synthetic-cap',
      accessToken: 'synthetic-access-token-for-cap-tests-000',
      publicOrigin: `https://${host}`,
      mcpToken,
    });
    apps.push(created);

    const listRes = await created.inject({
      method: 'POST',
      url: '/api/mcp',
      headers: { host, authorization: `Bearer ${mcpToken}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'resources/list', params: {} },
    });
    expect(listRes.statusCode).toBe(200);
    expect(
      (listRes.json().result.resources as { uri: string }[]).some(
        (r) => r.uri === MCP_CAPABILITIES_URI
      )
    ).toBe(true);

    const readRes = await created.inject({
      method: 'POST',
      url: '/api/mcp',
      headers: { host, authorization: `Bearer ${mcpToken}` },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri: MCP_CAPABILITIES_URI },
      },
    });
    expect(readRes.statusCode).toBe(200);
    const capBody = JSON.parse(readRes.json().result.contents[0].text);
    expect(capBody.workScript.hostApi).toBe(WORK_SCRIPT_HOST_API_VERSION);
  });
});
