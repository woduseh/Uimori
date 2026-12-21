import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import { describe, expect, onTestFinished, test } from 'vitest';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import {
  renderNativeWorkCustomViewsGuide,
  sanitizeCustomViewHtml,
  sanitizeSvgReferenceAttr,
  validateNativeCustomViews,
} from '../core/custom-views.js';
import { NATIVE_TRANSFER_VERSION_V6, NATIVE_TRANSFER_VERSION_V7 } from '../core/native-transfer.js';
import {
  QuickJsNgWorkScriptEngine,
  type WorkScriptBootstrapEnvelope,
} from '../core/quickjs-work-engine.js';
import {
  clampDockCoords,
  computeDockSafeBounds,
  nudgeStageDragAnchor,
  resolveStageDragCoords,
  snapStageDragAnchor,
} from '../web/features/reader/work-dock-layout.js';
import {
  renderWorkViewInWorker,
  resetWorkScriptClient,
} from '../web/features/reader/work-script-client.js';
import type {
  WorkScriptWorkerRenderRequest,
  WorkScriptWorkerResponse,
} from '../web/features/reader/work-script-worker.js';
import {
  createEmptyNativeWork,
  usesNativeWorkV7Fields,
  type NativeWork,
} from '../core/native-work.js';
import { renderNativeOpeningTemplate } from '../core/opening-template.js';
import { sanitizeWorkCss } from '../core/package-media.js';
import { sha256Hex } from '../core/sha256.js';
import {
  type ReaderWorkScriptBundle,
  type ScriptRenderViewPayload,
  UIMORI_WORK_SCRIPT_DTS,
  validateNativeWorkScripts,
} from '../core/work-script-types.js';
import { parseDeclarativeElementActions } from '../core/work-state-actions.js';
import { createChatAsync } from '../server/chat/chat-creation.js';
import { readerDetail } from '../server/chat/reader.js';
import { resolveWorkStateAtRevision } from '../server/chat/scene-tree.js';
import { inspectNextRequest } from '../server/execution/request-preview.js';
import { diagnoseCode, previewCode } from '../server/helper/helper-code-tools.js';
import {
  patchHelperResource,
  readHelperResource,
} from '../server/helper/helper-resource-editing.js';
import { storeImage } from '../server/illustration/image-storage.js';
import {
  exportNativeArchive,
  prepareNativeArchive,
  readPreparedArchive,
} from '../server/library/native-transfer-archive.js';
import { previewNativeWorkOpening } from '../server/library/package-start.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { uploadDirectory } from '../server/library/uploads.js';
import {
  captureResourceBundle,
  importPreparedResourceBundle,
} from '../server/library/resource-bundle.js';
import { nativeRisuStartPreview } from '../server/risu/risu-native-preview.js';
import { compileNativeWorkScripts } from '../server/work-scripts/ts-strip.js';
import {
  compileAndInspectWorkScripts,
  getServerWorkScriptEngine,
  runWorkScriptRenderView,
} from '../server/work-scripts/work-script-runtime.js';
import { runPostCommitWorkScript } from '../server/work-scripts/work-script-turn-runner.js';
import {
  applyChatWorkStateAction,
  executeChatWorkScriptAction,
  readChatWorkState,
} from '../server/story/work-state-action-routes.js';
import {
  applyWriterWritebackInTransaction,
  undoWriterWriteback,
} from '../server/story/writer-writeback.js';
import type { Store } from '../server/store.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
  'base64'
);

function createNativeWorkInStore(
  store: Store,
  title: string,
  mutate?: (work: NativeWork) => void
): NativeWorkContent {
  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '만화경 309호의 오후.';
  work.worldMd = '낡은 별관 3층의 동아리실.';
  work.openings = [
    {
      id: 'op-1',
      title: '첫 번째 문',
      textMd:
        '철문 너머로 {{user}}의 이름이 불렸다. {{#if controls.hardMode}}긴장감이 감돈다.{{else}}평온하다.{{/if}}',
    },
    {
      id: 'op-2',
      title: '두 번째 문',
      textMd: '비 오는 창가에 {{user}}가 서 있다.',
    },
  ];
  work.controls = [
    {
      id: 'hardMode',
      label: '하드 모드',
      type: 'boolean',
      default: false,
      intent: '긴장감과 위기를 높여 전개한다.',
    },
    {
      id: 'route',
      label: '루트',
      type: 'select',
      default: 'club',
      options: [
        { id: 'club', label: '동아리실' },
        { id: 'roof', label: '옥상' },
      ],
    },
  ];
  mutate?.(work);
  return store.product.content({
    kind: 'bot',
    title,
    description: 'Native Work script test',
    format: NATIVE_WORK_FORMAT,
    work,
  }) as NativeWorkContent;
}

function startNativeChat(
  store: Store,
  content: NativeWorkContent,
  title: string,
  startId = 'op-1'
) {
  return createChatAsync(store, {
    title,
    botId: content.id,
    nativeStart: {
      packageRevision: content.revision,
      startId,
      idempotencyKey: randomBytes(8).toString('hex'),
    },
  });
}

async function startMockOpenAiServer(
  handler: (body: Record<string, unknown>) => {
    text: string;
    promptTokens?: number;
    completionTokens?: number;
  }
): Promise<{ baseUrl: string; calls: Record<string, unknown>[]; close: () => Promise<void> }> {
  const calls: Record<string, unknown>[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      calls.push(parsed);
      const reply = handler(parsed);
      if (parsed.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-mock',
            object: 'chat.completion.chunk',
            model: parsed.model ?? 'mock-aux',
            choices: [
              { index: 0, delta: { role: 'assistant', content: reply.text }, finish_reason: null },
            ],
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-mock',
            object: 'chat.completion.chunk',
            model: parsed.model ?? 'mock-aux',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: reply.promptTokens ?? 120,
              completion_tokens: reply.completionTokens ?? 40,
              total_tokens: (reply.promptTokens ?? 120) + (reply.completionTokens ?? 40),
            },
          })}\n\n`
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: parsed.model ?? 'mock-aux',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: reply.text },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: reply.promptTokens ?? 120,
            completion_tokens: reply.completionTokens ?? 40,
            total_tokens: (reply.promptTokens ?? 120) + (reply.completionTokens ?? 40),
          },
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Mock server failed to bind');
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  onTestFinished(close);
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, calls, close };
}

describe('QuickJS-NG sandbox isolation & Erasable TypeScript', () => {
  test('official docs/uimori-work-script.d.ts stays in exact sync with UIMORI_WORK_SCRIPT_DTS', () => {
    const disk = readFileSync(`${ROOT}/docs/uimori-work-script.d.ts`, 'utf8').replace(
      /\r\n/gu,
      '\n'
    );
    expect(disk.trim()).toBe(UIMORI_WORK_SCRIPT_DTS.trim());
  });

  test('interrupts infinite loops, dangling promises, OOM allocations, and blocks host/module escapes', async () => {
    const engine = getServerWorkScriptEngine();

    // 1. Infinite loop
    const loopRes = await engine.evaluateHook({
      entry: 'main.js',
      modules: [{ id: 'main.js', js: 'export function onAction() { while (true) {} }' }],
      hook: 'onAction',
      payload: { action: { name: 'spin' } },
      limits: { timeoutMs: 120 },
    });
    expect(loopRes.ok).toBe(false);
    if (!loopRes.ok) expect(loopRes.code).toBe('SCRIPT_TIMEOUT');

    // 2. Dangling unresolved promise
    const dangleRes = await engine.evaluateHook({
      entry: 'main.js',
      modules: [
        {
          id: 'main.js',
          js: 'export function onAction() { return new Promise(() => {}); }',
        },
      ],
      hook: 'onAction',
      payload: { action: { name: 'hang' } },
      limits: { timeoutMs: 150 },
    });
    expect(dangleRes.ok).toBe(false);
    if (!dangleRes.ok) expect(dangleRes.code).toBe('SCRIPT_TIMEOUT');

    // 3. Memory blowup
    const oomRes = await engine.evaluateHook({
      entry: 'main.js',
      modules: [
        {
          id: 'main.js',
          js: `export function onAction() {
            const arr = [];
            for (let i = 0; i < 200000; i++) arr.push({ a: i, b: 'item_' + i });
            return arr.length;
          }`,
        },
      ],
      hook: 'onAction',
      payload: { action: { name: 'oom' } },
      limits: { memoryLimitBytes: 4 * 1024 * 1024, timeoutMs: 2000 },
    });
    expect(oomRes.ok).toBe(false);
    if (!oomRes.ok) expect(oomRes.code).toBe('SCRIPT_MEMORY_LIMIT');

    // 4. Host module escapes blocked (node:fs, parent traversal, https URL)
    for (const badImport of [
      `import fs from 'node:fs';`,
      `import x from '../secret.js';`,
      `import y from 'https://evil.example/a.js';`,
    ]) {
      const esc = await engine.evaluateHook({
        entry: 'main.js',
        modules: [{ id: 'main.js', js: `${badImport}\nexport function onAction() {}` }],
        hook: 'onAction',
        payload: { action: { name: 'esc' } },
      });
      expect(esc.ok).toBe(false);
      if (!esc.ok) expect(esc.code).toBe('SCRIPT_MODULE_ERROR');
    }

    // 5. No host globals (process, fetch, require, Deno, Bun)
    const globalsRes = await engine.evaluateHook<{ returnValue?: Record<string, string> }>({
      entry: 'main.js',
      modules: [
        {
          id: 'main.js',
          js: `export function renderView() {
            return {
              process: typeof globalThis.process,
              fetch: typeof globalThis.fetch,
              require: typeof globalThis.require,
              Deno: typeof globalThis.Deno,
              Bun: typeof globalThis.Bun,
            };
          }`,
        },
      ],
      hook: 'renderView',
      payload: { tag: 'check' },
    });
    expect(globalsRes.ok).toBe(true);
    if (globalsRes.ok) {
      expect(globalsRes.result?.returnValue).toEqual({
        process: 'undefined',
        fetch: 'undefined',
        require: 'undefined',
        Deno: 'undefined',
        Bun: 'undefined',
      });
    }
  });

  test('strips Erasable TypeScript across multi-module imports and rejects non-erasable enum syntax', async () => {
    const scripts = validateNativeWorkScripts({
      entry: 'main.ts',
      modules: [
        {
          id: 'math.ts',
          language: 'ts',
          source: `export interface Stat { base: number; bonus: number; }
export function total(s: Stat): number { return s.base + s.bonus; }`,
        },
        {
          id: 'main.ts',
          language: 'ts',
          source: `import { total, type Stat } from './math.js';
export function renderView(ctx: { state: Record<string, unknown> }): string {
  const s: Stat = { base: Number(ctx.state.hp ?? 10), bonus: 5 };
  return '<div>' + total(s) + '</div>';
}`,
        },
      ],
    })!;

    const inspected = await compileAndInspectWorkScripts(scripts);
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(inspected.hooks).toEqual(['renderView']);
    }

    const engine = getServerWorkScriptEngine();
    const evalRes = await engine.evaluateHook<{ returnValue?: string }>({
      entry: inspected.ok ? inspected.bundle.entry : 'main.ts',
      modules: inspected.ok ? inspected.bundle.modules : [],
      hook: 'renderView',
      payload: { tag: 'x', state: { hp: 25 } },
    });
    expect(evalRes.ok).toBe(true);
    if (evalRes.ok) {
      expect(evalRes.result?.returnValue).toBe('<div>30</div>');
    }

    // Non-erasable enum should report structured TS error with moduleId
    const badCompile = compileNativeWorkScripts({
      entry: 'bad.ts',
      modules: [{ id: 'bad.ts', language: 'ts', source: 'export enum Role { A = 1 }' }],
    });
    expect(badCompile.ok).toBe(false);
    if (!badCompile.ok) {
      expect(badCompile.code).toBe('SCRIPT_TS_SYNTAX_ERROR');
      expect(badCompile.moduleId).toBe('bad.ts');
    }
  });
});

describe('Declarative platform extensions: CSS range queries, SVG security, stack template parser & opening templates', () => {
  test('preserves CSS range queries (< / <=) while neutralizing </style> and <script tags', () => {
    const css = `@container (width < 480px) { .card { gap: 4px; } }
@media (width <= 640px) { .card { padding: 8px; } }
.x { content: "</style><script>alert(1)</script>"; }`;
    const sanitized = sanitizeWorkCss(css);
    expect(sanitized).toContain('@container (width < 480px)');
    expect(sanitized).toContain('@media (width <= 640px)');
    expect(sanitized).not.toContain('</style>');
    expect(sanitized).not.toContain('<script');
  });

  test('allows safe procedural SVG tags and fragment-only url(#id) while blocking external url() and XSS', () => {
    expect(sanitizeSvgReferenceAttr('url(#grad-1)')).toBe('url(#grad-1)');
    expect(sanitizeSvgReferenceAttr('#336699')).toBe('#336699');
    expect(sanitizeSvgReferenceAttr('url(https://evil.example/a.svg#x)')).toBeNull();
    expect(sanitizeSvgReferenceAttr('url(javascript:alert(1))')).toBeNull();

    const html = `<svg viewBox="0 0 100 40">
      <defs>
        <linearGradient id="g1"><stop offset="0%" stop-color="#f00" /></linearGradient>
        <marker id="arrow" markerWidth="6" markerHeight="6"><path d="M0,0 L6,3 L0,6 Z" /></marker>
      </defs>
      <rect width="100" height="40" fill="url(#g1)" marker-end="url(#arrow)" />
      <rect width="10" height="10" fill="url(https://evil.example/x)" onclick="alert(1)" />
      <foreignObject><div>evil</div></foreignObject>
      <script>alert(1)</script>
    </svg>`;
    const clean = sanitizeCustomViewHtml(html);
    expect(clean).toContain('<marker');
    expect(clean).toContain('fill="url(#g1)"');
    expect(clean).toContain('marker-end="url(#arrow)"');
    expect(clean).not.toContain('evil.example');
    expect(clean).not.toContain('onclick');
    expect(clean).not.toContain('foreignObject');
    expect(clean).not.toContain('<script');
  });

  test('non-scripted renderNativeOpeningTemplate replaces only {{user}} while preserving media tokens, raw mustache/CBS, and code fences', () => {
    const raw = `안녕, {{user}}! {{img::hero_smile}} {{bgm::theme_day}} {{sfx::door_open}}
{{#if controls.hardMode}}literal-directive{{/if}}
\`{{user}}\`
\`\`\`
{{user}} inside fence
\`\`\``;
    const rendered = renderNativeOpeningTemplate(raw, {
      userName: '재연',
    });
    expect(rendered).toContain(
      '안녕, 재연! {{img::hero_smile}} {{bgm::theme_day}} {{sfx::door_open}}'
    );
    expect(rendered).toContain('{{#if controls.hardMode}}literal-directive{{/if}}');
    expect(rendered).toContain('`{{user}}`');
    expect(rendered).toContain('{{user}} inside fence');
  });

  test('parseDeclarativeElementActions keeps ONLY minimal 0ms client UI wiring + data-ui-script and ignores legacy state shorthand attrs', () => {
    const actions = parseDeclarativeElementActions({
      // Legacy band-aid state attrs MUST be ignored
      'data-ui-set-state': 'hp:50',
      'data-ui-inc-state': 'tension:1',
      'data-ui-append-state': 'log:{"text":"hello"}',
      'data-ui-select-opening': 'op-2',
      'data-ui-action': '{"type":"setState","key":"x","value":1}',
      // Minimal 0ms client wiring + data-ui-script MUST work
      'data-ui-sfx': 'click_01',
      'data-ui-tab': 'drawer:items',
      'data-ui-open-modal': 'cg-lightbox',
      'data-ui-open-dock': 'keychain',
      'data-ui-script': 'buy',
      'data-ui-arg-item-id': 'key_309',
      'data-ui-payload': '{"qty":2}',
    });
    expect(actions).toEqual([
      { type: 'playSfx', track: 'click_01' },
      { type: 'openModal', modalId: 'cg-lightbox' },
      { type: 'switchTab', group: 'drawer', tabId: 'items' },
      { type: 'openDock', tag: 'keychain' },
      { type: 'scriptAction', action: 'buy', payload: { itemId: 'key_309', qty: 2 } },
    ]);
  });

  test('validateNativeCustomViews rejects legacy htmlTemplate and renderMode fields', () => {
    expect(() =>
      validateNativeCustomViews([{ tag: 'card', title: '카드', htmlTemplate: '<div>hi</div>' }])
    ).toThrow(/NATIVE_WORK_VIEW_FIELDS/u);
    expect(() =>
      validateNativeCustomViews([{ tag: 'card', title: '카드', renderMode: 'template' }])
    ).toThrow(/NATIVE_WORK_VIEW_FIELDS/u);
    expect(validateNativeCustomViews([{ tag: 'card', title: '카드', placement: 'block' }])).toEqual(
      [{ tag: 'card', title: '카드', placement: 'block' }]
    );
  });
});

describe('Native Work Script Hooks, Turn-0 preservation, Cache immutability, Branching, Aux LLM, v7 Archive & MCP', () => {
  test('onAction, Turn-0 opening switch preserving workControls/workState, and Turn-1 409 guard', async () => {
    const store = createTestStore();
    const content = createNativeWorkInStore(store, '만화경 런처 테스트', (work) => {
      work.scripts = {
        entry: 'main.ts',
        modules: [
          {
            id: 'main.ts',
            language: 'ts',
            source: `export function onAction(ctx: ActionContext) {
              if (ctx.action.name === 'enterRoom') {
                ctx.setControl('hardMode', true);
                ctx.setControl('route', 'roof');
                ctx.setState('roomKey', '309');
                ctx.appendState('visited', 'door', { dedupeBy: '$value' });
                ctx.appendState('visited', 'door', { dedupeBy: '$value' });
                ctx.openDock('keychain');
                ctx.playSfx('door_click');
                ctx.selectOpening('op-2');
                ctx.notify('309호 철문을 열었어요.');
              }
            }
            export function renderOpening(ctx: RenderOpeningContext) {
              const mode = ctx.controls.hardMode ? '[하드]' : '[일반]';
              const key = ctx.state.roomKey ? '열쇠:' + ctx.state.roomKey : '';
              return {
                textMd: mode + ' ' + ctx.opening.textMd.replaceAll('{{user}}', ctx.meta.userName) + ' ' + key,
                statePatch: { openingRendered: ctx.opening.id },
                bgm: 'rain_theme',
              };
            }`,
          },
        ],
      };
    });

    const created = await startNativeChat(store, content, '런처 테스트');

    // Initial Turn-0 opening used renderOpening + applied statePatch & bgm
    const initialSource = store.source(created.chat.headRevision!);
    expect(initialSource.text).toContain('[일반]');
    expect(readChatWorkState(store, created.chat.id).workState).toMatchObject({
      openingRendered: 'op-1',
      bgm: 'rain_theme',
    });

    // Execute 0-LLM script onAction that updates controls/state AND switches opening at Turn 0
    const actionRes = await executeChatWorkScriptAction(store, {
      chatId: created.chat.id,
      action: 'enterRoom',
    });
    expect('error' in actionRes ? actionRes.error : undefined).toBeUndefined();
    expect('openingChanged' in actionRes ? actionRes.openingChanged?.startId : undefined).toBe(
      'op-2'
    );
    expect(actionRes.uiEffects).toEqual(
      expect.arrayContaining([
        { type: 'openDock', tag: 'keychain' },
        { type: 'playSfx', track: 'door_click' },
      ])
    );
    expect('notice' in actionRes ? actionRes.notice : undefined).toBe('309호 철문을 열었어요.');

    // Verify Turn-0 state & controls were PRESERVED across the opening switch AND reflected in op-2 prose!
    const afterChat = store.chat(created.chat.id);
    const newOpeningSource = store.source(afterChat.headRevision!);
    expect(newOpeningSource.text).toContain('[하드]');
    expect(newOpeningSource.text).toContain('열쇠:309');

    const afterState = readChatWorkState(store, created.chat.id);
    expect(afterState.workControls).toMatchObject({ hardMode: true, route: 'roof' });
    expect(afterState.workState).toMatchObject({
      roomKey: '309',
      visited: ['door'],
      openingRendered: 'op-2',
      bgm: 'rain_theme',
    });

    // Turn 1 starts: opening switch must now be blocked with 409 PACKAGE_START_CONVERSATION_STARTED
    completedSource(store, created.chat.id, '첫 턴 본문이 시작되었다.');
    await expect(
      executeChatWorkScriptAction(store, {
        chatId: created.chat.id,
        action: 'enterRoom',
      })
    ).rejects.toThrow(/PACKAGE_START_CONVERSATION_STARTED/);
  });

  test('onTurnCommitted is branch-isolated and replays idempotently on scene edit without double-counting', async () => {
    const store = createTestStore();
    const content = createNativeWorkInStore(store, 'RPG 턴 후처리', (work) => {
      work.scripts = {
        entry: 'main.ts',
        modules: [
          {
            id: 'main.ts',
            language: 'ts',
            source: `export function onTurnCommitted(ctx: TurnCommittedContext) {
              const bonus = ctx.turn.text.includes('크리티컬') ? 50 : 10;
              ctx.incState('xp', bonus);
              ctx.incState('day', 1);
              ctx.appendState('history', { turn: ctx.turn.turnNumber, trigger: ctx.trigger, bonus });
            }`,
          },
        ],
      };
    });

    const created = await startNativeChat(store, content, 'RPG');

    // Turn 1 commit
    const turn1 = completedSource(store, created.chat.id, '평범한 공격이 적중했다.');
    const r1 = await runPostCommitWorkScript(store, {
      chatId: created.chat.id,
      sourceId: turn1.id,
      trigger: 'commit',
    });
    expect(r1).toEqual({ ran: true, changed: true });
    expect(resolveWorkStateAtRevision(store, created.chat.id, turn1.id).values).toEqual({
      xp: 10,
      day: 1,
      history: [{ turn: 1, trigger: 'commit', bonus: 10 }],
    });

    // Create a sibling branch at Turn 1's parent (opening) to verify branch isolation
    const openingSourceId = created.chat.headRevision!;
    store.db
      .prepare('UPDATE chats SET head_revision=? WHERE id=?')
      .run(openingSourceId, created.chat.id);
    const turn1BranchB = completedSource(store, created.chat.id, '다른 분기의 장면이다.');
    expect(resolveWorkStateAtRevision(store, created.chat.id, turn1BranchB.id).values).toEqual({});

    // Edit Turn 1 text to include '크리티컬' and re-run onTurnCommitted with trigger='edit'
    store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(turn1.id, created.chat.id);
    store.editSource(turn1.id, { text: '크리티컬 공격이 적중했다!' });
    const r1Edit = await runPostCommitWorkScript(store, {
      chatId: created.chat.id,
      sourceId: turn1.id,
      trigger: 'edit',
    });
    expect(r1Edit).toEqual({ ran: true, changed: true });
    // MUST be xp=50, day=1, history.length=1 (NOT xp=60, day=2, history.length=2!)
    expect(resolveWorkStateAtRevision(store, created.chat.id, turn1.id).values).toEqual({
      xp: 50,
      day: 1,
      history: [{ turn: 1, trigger: 'edit', bonus: 50 }],
    });
    // Sibling branch still isolated!
    expect(resolveWorkStateAtRevision(store, created.chat.id, turn1BranchB.id).values).toEqual({});
  });

  test('renderView enforces visibility filtering (blocks hidden/profile images) and sanitizes XSS', async () => {
    const store = createTestStore();
    const putImg = (tag: string) => {
      const bytes = Buffer.concat([TINY_PNG, Buffer.from(tag)]);
      const hash = sha256Hex(bytes);
      storeImage(store.db, { hash, mime: 'image/png', bytes });
      return { hash };
    };
    const pubImg = putImg('pub');
    const hiddenImg = putImg('hidden');
    const profileImg = putImg('profile');

    const content = createNativeWorkInStore(store, '가시성 검증 작품', (work) => {
      work.images = [
        {
          id: 'pub_cg',
          title: '공개 CG',
          description: '',
          blobHash: pubImg.hash,
          mime: 'image/png',
          allowedUse: 'inline',
        },
        {
          id: 'secret_cg',
          title: '비밀 CG',
          description: '',
          blobHash: hiddenImg.hash,
          mime: 'image/png',
          allowedUse: 'inline',
        },
        {
          id: 'prof_only',
          title: '프로필 전용',
          description: '',
          blobHash: profileImg.hash,
          mime: 'image/png',
          allowedUse: 'profile',
        },
      ];
      work.visuals = {
        assets: {
          pub_cg: { role: 'cg', aliases: ['공개이미지'] },
          secret_cg: {
            role: 'cg',
            aliases: ['비밀이미지'],
            visibility: { kind: 'author-only' },
          },
        },
      };
      work.scripts = {
        entry: 'main.js',
        modules: [
          {
            id: 'main.js',
            source: `export function renderView(ctx) {
              return {
                html: JSON.stringify({
                  pub: ctx.img('공개이미지'),
                  secret: ctx.img('비밀이미지'),
                  profile: ctx.img('prof_only'),
                  ids: ctx.images.map((i) => i.id),
                }) + '<script>alert(1)</script><img src="javascript:evil()" onerror="pwn()" />',
              };
            }`,
          },
        ],
      };
    });

    const rendered = await runWorkScriptRenderView(store, {
      content,
      tag: 'album',
      placement: 'stage',
      props: {},
      slots: {},
      workState: {},
      workControls: null,
      allowBotAssets: true,
    });
    expect(rendered.ok).toBe(true);
    if (rendered.ok && rendered.html) {
      expect(rendered.html).toContain(`/api/package-image-blobs/${pubImg.hash}`);
      expect(rendered.html).not.toContain(hiddenImg.hash);
      expect(rendered.html).not.toContain(profileImg.hash);
      expect(rendered.html).not.toContain('secret_cg');
      expect(rendered.html).not.toContain('prof_only');
      expect(rendered.html).not.toContain('<script');
      expect(rendered.html).not.toContain('javascript:');
      expect(rendered.html).not.toContain('onerror');
    }
  });

  test('projectContext injects ONLY into Zone 5 (Zones 1-3 prefix cache stays 100% byte-identical) and non-scripted workState reaches Zone 5', async () => {
    const store = createTestStore();
    const mainConn = store.product.connection({
      title: 'Fixture Main Conn',
      protocol: 'fixture-sse-v1',
      endpoint: 'http://127.0.0.1:1/fixture',
      apiKey: 'fixture-key',
    });
    const mainModel = store.product.model({
      title: 'Fixture Main Model',
      connectionId: mainConn.id,
      modelId: 'fixture-model',
      maxOutputTokens: 2048,
      temperature: null,
    });
    const ws = modelWorkspace(store);
    updateModelWorkspace(store, {
      expectedRevision: ws.revision,
      routes: { ...ws.routes, main: { id: mainModel.id } },
      translationPolicy: ws.translationPolicy,
    });

    const content = createNativeWorkInStore(store, '캐시 불변성 작품', (work) => {
      work.scripts = {
        entry: 'main.ts',
        modules: [
          {
            id: 'main.ts',
            language: 'ts',
            source: `export function projectContext(ctx: ProjectContextContext) {
              return {
                briefingMd: '현재 일차: ' + String(ctx.state.day ?? 1) + '일차 / 금화: ' + String(ctx.state.gold ?? 0),
                hintsMd: '이번 턴에는 상점 가격을 반영하세요.',
                suppressDefaultWorkState: true,
              };
            }`,
          },
        ],
      };
    });

    const created = await startNativeChat(store, content, '캐시 검증');

    applyChatWorkStateAction(store, {
      chatId: created.chat.id,
      operations: [{ type: 'patchState', patch: { day: 1, gold: 100 } }],
    });
    const messageText = (content: unknown): string =>
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((part) =>
                part && typeof part === 'object' && 'text' in part ? String(part.text) : ''
              )
              .join('\n')
          : JSON.stringify(content ?? '');

    const preview1 = await inspectNextRequest(store, created.chat.id, '상점에 들어간다.');
    expect(preview1.compilation).toBeTruthy();
    const allText1 = preview1.compilation!.messages.map((m) => messageText(m.content)).join('\n');
    expect(allText1).toContain('현재 일차: 1일차 / 금화: 100');
    expect(allText1).toContain('이번 턴에는 상점 가격을 반영하세요.');
    expect(
      preview1.compilation!.trace.some(
        (t) => t.blockId === 'semantic.turn.script-context' && t.included
      )
    ).toBe(true);

    // Mutate workState dramatically
    applyChatWorkStateAction(store, {
      chatId: created.chat.id,
      operations: [{ type: 'patchState', patch: { day: 99, gold: 99999 } }],
    });
    const preview2 = await inspectNextRequest(store, created.chat.id, '상점에 들어간다.');

    // Zones 1-3 static prefix AND Zone 4 immutableTranscript MUST remain 100% byte-identical!
    const staticMsgs1 = preview1
      .compilation!.messages.filter((m) => !m.id.startsWith('semantic.turn.'))
      .map((m) => ({ id: m.id, role: m.role, content: messageText(m.content) }));
    const staticMsgs2 = preview2
      .compilation!.messages.filter((m) => !m.id.startsWith('semantic.turn.'))
      .map((m) => ({ id: m.id, role: m.role, content: messageText(m.content) }));
    expect(staticMsgs2).toEqual(staticMsgs1);
    expect(staticMsgs1.length).toBeGreaterThanOrEqual(2);

    const turnMsgs1 = preview1
      .compilation!.messages.filter((m) => m.id.startsWith('semantic.turn.'))
      .map((m) => ({ id: m.id, content: messageText(m.content) }));
    const turnMsgs2 = preview2
      .compilation!.messages.filter((m) => m.id.startsWith('semantic.turn.'))
      .map((m) => ({ id: m.id, content: messageText(m.content) }));
    expect(turnMsgs2).not.toEqual(turnMsgs1);

    const allText2 = preview2.compilation!.messages.map((m) => messageText(m.content)).join('\n');
    expect(allText2).toContain('현재 일차: 99일차 / 금화: 99999');

    // Non-scripted work must also expose non-empty workState in Zone 5 automatically
    const plainContent = createNativeWorkInStore(store, '비스크립트 상태 작품');
    const plainChat = await startNativeChat(store, plainContent, '비스크립트');
    applyChatWorkStateAction(store, {
      chatId: plainChat.chat.id,
      operations: [{ type: 'patchState', patch: { mood: 'tense', _internal: 'skip' } }],
    });
    const plainPreview = await inspectNextRequest(store, plainChat.chat.id, '주변을 살핀다.');
    const plainAll = plainPreview
      .compilation!.messages.map((m) => messageText(m.content))
      .join('\n');
    expect(plainAll).toContain('mood=tense');
    expect(plainAll).not.toContain('_internal');
  });

  test('askAux calls ONLY dedicated aux model, logs to attempts/agent_usage, and enforces work+chat toggles & call caps', async () => {
    const store = createTestStore();
    const mock = await startMockOpenAiServer(() => ({
      text: '{"affection": 77, "summary": "따뜻한 분위기"}',
      promptTokens: 80,
      completionTokens: 25,
    }));

    const conn = store.product.connection({
      title: 'Mock OpenAI',
      protocol: 'openai-chat-v1',
      endpoint: mock.baseUrl,
      apiKey: 'test-key',
    });
    const auxModel = store.product.model({
      title: 'Aux Mini',
      connectionId: conn.id,
      modelId: 'mock-aux-mini',
      maxOutputTokens: 1024,
      temperature: null,
    });

    const content = createNativeWorkInStore(store, '보조 LLM 작품', (work) => {
      work.scripts = {
        entry: 'main.ts',
        aux: { enabled: true, maxCallsPerHook: 1, maxOutputTokens: 256 },
        modules: [
          {
            id: 'main.ts',
            language: 'ts',
            source: `export async function onAction(ctx: ActionContext) {
              const r1 = await ctx.askAux({ prompt: '상태 JSON을 반환해줘', format: 'json' });
              const r2 = await ctx.askAux({ prompt: '두 번째 호출 (상한 초과)', format: 'text' });
              ctx.setState('aux1Ok', r1.ok);
              ctx.setState('aux1Err', r1.ok ? null : r1.error);
              if (r1.ok && r1.json && typeof r1.json === 'object') {
                ctx.setState('affection', (r1.json as Record<string, unknown>).affection as number);
              }
              ctx.setState('aux2Error', r2.ok ? null : r2.error);
            }`,
          },
        ],
      };
    });

    const created = await startNativeChat(store, content, '보조 모델 테스트');

    // Before configuring context/script model: MUST NOT fall back to main model!
    const noModelRes = await executeChatWorkScriptAction(store, {
      chatId: created.chat.id,
      action: 'analyze',
    });
    expect(noModelRes.workState.aux1Ok).toBe(false);
    expect(mock.calls.length).toBe(0);

    // Assign aux model to 'contextModel'
    const ws = modelWorkspace(store);
    updateModelWorkspace(store, {
      expectedRevision: ws.revision,
      routes: ws.routes,
      contextModel: { id: auxModel.id },
      translationPolicy: ws.translationPolicy,
    });

    // Chat-level disable override blocks askAux even when work.scripts.aux.enabled = true
    const chatBefore = store.chat(created.chat.id);
    store.settings(created.chat.id, chatBefore.settingsRevision, {
      ...chatBefore.settings,
      workScriptAuxEnabled: false,
    });
    const blockedRes = await executeChatWorkScriptAction(store, {
      chatId: created.chat.id,
      action: 'analyze',
    });
    expect(blockedRes.workState.aux1Ok).toBe(false);
    expect(mock.calls.length).toBe(0);

    // Re-enable chat setting -> 1st call succeeds, 2nd call hits maxCallsPerHook cap
    const chatDisabled = store.chat(created.chat.id);
    store.settings(created.chat.id, chatDisabled.settingsRevision, {
      ...chatDisabled.settings,
      workScriptAuxEnabled: true,
    });
    const okRes = await executeChatWorkScriptAction(
      store,
      {
        chatId: created.chat.id,
        action: 'analyze',
      },
      {
        providerHooks: {
          resolveCredential: () => 'test-key',
        },
      }
    );
    expect(okRes.workState.aux1Err).toBeUndefined();
    expect(mock.calls.length).toBe(1);
    expect(okRes.workState.aux1Ok).toBe(true);
    expect(okRes.workState.affection).toBe(77);
    expect(String(okRes.workState.aux2Error ?? '')).toMatch(/limit|cap|max/iu);

    // Transparently logged in attempts with role='script' and usage_kind='script'
    const attemptRows = store.db
      .prepare(
        `SELECT role, usage_kind AS usageKind, input_tokens AS inputTokens, output_tokens AS outputTokens FROM attempts WHERE chat_id=? AND role='script'`
      )
      .all(created.chat.id) as {
      role: string;
      usageKind: string;
      inputTokens: number;
      outputTokens: number;
    }[];
    expect(attemptRows).toHaveLength(1);
    expect(attemptRows[0]).toMatchObject({
      role: 'script',
      usageKind: 'script',
      inputTokens: 80,
      outputTokens: 25,
    });
  });

  test('writer writeback appendState applies and reverts cleanly via undoWriterWriteback', async () => {
    const store = createTestStore();
    const content = createNativeWorkInStore(store, 'Writeback 누적 테스트');
    const created = await startNativeChat(store, content, '누적 테스트');
    const turn1 = completedSource(store, created.chat.id, '업적을 달성했다.');

    store.transaction(() => {
      applyWriterWritebackInTransaction(
        store,
        created.chat.id,
        turn1.id,
        {
          sceneState: {
            appendState: [
              {
                key: 'achievements',
                item: { id: 'first_blood', title: '첫 승리' },
                dedupeBy: 'id',
              },
            ],
          },
        },
        { parentRevision: turn1.parentRevision }
      );
    });

    expect(
      resolveWorkStateAtRevision(store, created.chat.id, turn1.id).values.achievements
    ).toEqual([{ id: 'first_blood', title: '첫 승리' }]);

    const undone = undoWriterWriteback(store, created.chat.id, { sourceId: turn1.id });
    expect(undone.undone).toBe(true);
    expect(undone.stateRestored).toBe(true);
    expect(
      resolveWorkStateAtRevision(store, created.chat.id, turn1.id).values.achievements
    ).toBeUndefined();
  });

  test('.uimori v7 archive round-trips scripts & stage/frameless views while non-scripted v6 works stay at v6', async () => {
    const store = createTestStore();
    const v7Work = createNativeWorkInStore(store, 'V7 스크립트 작품', (work) => {
      work.views = [
        {
          tag: 'keychain',
          title: '열쇠고리 스테이지',
          placement: 'stage',
          includeInPrompt: false,
        },
        {
          tag: 'launcher',
          title: '0턴 런처',
          placement: 'block',
          frameless: true,
          includeInPrompt: false,
        },
      ];
      work.scripts = {
        entry: 'main.ts',
        modules: [
          {
            id: 'main.ts',
            language: 'ts',
            source: 'export function renderView() { return "<p>ok</p>"; }',
          },
        ],
      };
    });
    expect(usesNativeWorkV7Fields(v7Work.work)).toBe(true);

    const bundle7 = captureResourceBundle(store, [{ kind: 'content', id: v7Work.id }], 'library');
    expect(bundle7.version).toBe(NATIVE_TRANSFER_VERSION_V7);

    // Export to .uimori archive bytes and re-import into a fresh store
    const archiveStream = exportNativeArchive(store, bundle7);
    const chunks: Buffer[] = [];
    for await (const chunk of archiveStream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const archiveBuf = Buffer.concat(chunks);

    const store2 = createTestStore();
    const uploadDir = uploadDirectory(store2.path);
    mkdirSync(uploadDir, { recursive: true });
    const uploadId = randomBytes(16).toString('hex');
    writeFileSync(join(uploadDir, `${uploadId}.bin`), archiveBuf);

    const prepared = await prepareNativeArchive(store2, uploadId, 'resources');
    const loaded = readPreparedArchive(store2, prepared.preparedId, prepared.digest, 'resources');
    expect(loaded.manifest.resources.version).toBe(NATIVE_TRANSFER_VERSION_V7);

    const receipt = importPreparedResourceBundle(
      store2,
      loaded.manifest.resources,
      loaded.images,
      { idempotencyKey: randomBytes(8).toString('hex') },
      undefined,
      loaded.media
    );
    const importedId = receipt.items.find((item) => item.kind === 'content')?.id;
    expect(importedId).toBeTruthy();
    const imported = store2.product.stored('content', importedId!) as NativeWorkContent;
    expect(imported.work.scripts?.modules[0]?.source).toContain('renderView');
    expect(imported.work.views?.[0]).toMatchObject({
      tag: 'keychain',
      placement: 'stage',
      includeInPrompt: false,
    });
    expect(imported.work.views?.[1]).toMatchObject({
      tag: 'launcher',
      placement: 'block',
      frameless: true,
    });

    // Non-v7 work stays at <= v6
    const v6Work = createNativeWorkInStore(store, 'V6 선언형 작품', (work) => {
      work.views = [
        {
          tag: 'card',
          title: '일반 카드',
          placement: 'block',
        },
      ];
    });
    expect(usesNativeWorkV7Fields(v6Work.work)).toBe(false);
    const bundle6 = captureResourceBundle(store, [{ kind: 'content', id: v6Work.id }], 'library');
    expect(bundle6.version).toBe(NATIVE_TRANSFER_VERSION_V6);
  });

  test('MCP resource_read/resource_patch (/scripts), code_check (diagnose & preview), and opening preview endpoints work end-to-end', async () => {
    const store = createTestStore();
    const content = createNativeWorkInStore(store, 'MCP 스크립트 검증', (work) => {
      work.views = [
        {
          tag: 'board',
          title: '현황판',
          placement: 'stage',
        },
      ];
      work.scripts = {
        entry: 'main.ts',
        modules: [
          {
            id: 'main.ts',
            language: 'ts',
            source: `export function renderView(ctx: RenderViewContext) {
              return '<div>tag=' + ctx.tag + ',user=' + ctx.meta.userName + '</div>';
            }
            export function renderOpening(ctx: RenderOpeningContext) {
              return 'SCRIPTED:' + ctx.opening.textMd.replaceAll('{{user}}', ctx.meta.userName);
            }`,
          },
        ],
      };
    });

    // Read & patch script module via JSON pointer
    const readRes = readHelperResource(store, 'content', content.id, {
      path: '/scripts/modules/main.ts/source',
    }) as { text?: string };
    expect(String(readRes.text ?? '')).toContain('SCRIPTED:');

    const patchRes = patchHelperResource(store, 'content', content.id, content.revision, [
      {
        op: 'set',
        path: '/scripts/modules/main.ts/source',
        value: `export function renderView(ctx: RenderViewContext) {
            return '<div>PATCHED:' + ctx.tag + '</div>';
          }
          export function renderOpening(ctx: RenderOpeningContext) {
            return 'PATCHED_OPENING:' + ctx.meta.userName;
          }`,
      },
    ]);
    expect(patchRes.revision).toBeGreaterThan(content.revision);

    // MCP code_check diagnose + preview (opening & view)
    const diag = (await diagnoseCode(store, { kind: 'content', id: content.id }, () => true)) as {
      findings: { severity: string }[];
    };
    expect(diag.findings.filter((i) => i.severity === 'error')).toEqual([]);

    const openPrev = (await previewCode(store, {
      id: content.id,
      openingId: 'op-1',
      userName: '재연',
    })) as { textMd?: string; html?: string };
    expect(openPrev.textMd ?? openPrev.html ?? '').toContain('PATCHED_OPENING:재연');

    const viewPrev = (await previewCode(store, {
      id: content.id,
      viewTag: 'board',
      userName: '재연',
    })) as { html?: string };
    expect(viewPrev.html ?? '').toContain('PATCHED:board');

    // Direct opening preview & nativeRisuStartPreview both run renderOpening
    const apiPrev = await previewNativeWorkOpening(store, {
      id: content.id,
      openingId: 'op-1',
      userName: '재연',
    });
    expect(apiPrev.usedScript).toBe(true);
    expect(apiPrev.textMd).toBe('PATCHED_OPENING:재연');

    const risuPrev = await nativeRisuStartPreview(store, content.id, {
      startId: 'op-1',
      userName: '재연',
    });
    expect('html' in risuPrev && risuPrev.html).toContain('PATCHED_OPENING:재연');

    // Reader detail sync projection includes TS-stripped scripts, openings, scriptImages/Entities
    const refreshedContent = store.product.stored('content', content.id) as NativeWorkContent;
    const chat = await startNativeChat(store, refreshedContent, '리더 동기화');
    const detail = readerDetail(store, chat.chat.id, {});
    expect(detail.reader.workPresentation?.scripts?.modules[0]?.js).not.toContain(
      'RenderViewContext'
    );
    expect(detail.reader.workPresentation?.scripts?.modules[0]?.js).toContain('PATCHED:');
    expect(detail.reader.workPresentation?.openings?.map((o) => o.id)).toEqual(['op-1', 'op-2']);
  });

  test('hidden openings remain visible in ctx.meta.openings/work.openings and work with selectOpening and randomOpening hidden filter', async () => {
    const store = createTestStore();
    const bgHash = sha256Hex(TINY_PNG);
    storeImage(store.db, { hash: bgHash, mime: 'image/png', bytes: TINY_PNG });
    const content = createNativeWorkInStore(store, '런처 숨김 오프닝 스크립트', (work) => {
      work.images = [
        {
          id: 'bg_club',
          title: '동아리방',
          description: '',
          blobHash: bgHash,
          mime: 'image/png',
          allowedUse: 'inline',
        },
      ];
      work.visuals = {
        presets: {
          ep1_preset: { mode: 'stage', backdropImageId: 'bg_club' },
        },
      };
      work.openings = [
        {
          id: '00_launcher',
          title: '309호 런처',
          textMd: '런처 문 앞.',
          card: { language: 'ko', group: '런처' },
        },
        {
          id: 'ep01_kr',
          title: '입부 신청서 (KR)',
          textMd: '입부 면접이 시작됐다.',
          hidden: true,
          card: { routeId: 'ep01', language: 'ko', group: '에피소드' },
          staging: { situationTags: ['clubroom'] },
          visualPresetId: 'ep1_preset',
        },
        {
          id: 'ep02_kr',
          title: '정전 사건 (KR)',
          textMd: '동아리방 불이 나갔다.',
          hidden: true,
          card: { routeId: 'ep02', language: 'ko', group: '에피소드' },
        },
        {
          id: 'ep01_en',
          title: 'Application Desk (EN)',
          textMd: 'Welcome to Room 309.',
          hidden: true,
          card: { routeId: 'ep01', language: 'en', group: 'Episodes' },
        },
      ];
      work.defaultOpeningId = '00_launcher';
      work.scripts = {
        entry: 'main.js',
        modules: [
          {
            id: 'main.js',
            language: 'js',
            source: `
              export function onAction(ctx) {
                if (ctx.action.name === 'inspect') {
                  ctx.setState('hiddenIds', ctx.meta.openings.filter((o) => o.hidden).map((o) => o.id));
                  ctx.setState('workHiddenIds', ctx.work.openings.filter((o) => o.hidden).map((o) => o.id));
                  return;
                }
                if (ctx.action.name === 'pickEp1') {
                  ctx.setState('pickedFromLauncher', true);
                  ctx.selectOpening('ep01_kr');
                  return;
                }
                if (ctx.action.name === 'randomHiddenKo') {
                  ctx.randomOpening({ language: 'ko', hidden: 'only' });
                  return;
                }
                if (ctx.action.name === 'randomVisibleOnly') {
                  ctx.randomOpening({ hidden: 'exclude' });
                  return;
                }
              }
            `,
          },
        ],
      };
    });

    const created = await startNativeChat(store, content, '런처 테스트', '00_launcher');
    // 1. Reader projection & script context expose hidden: true on hidden openings
    const detail = readerDetail(store, created.chat.id, {});
    expect(detail.reader.workPresentation?.openings).toEqual([
      expect.objectContaining({ id: '00_launcher' }),
      expect.objectContaining({ id: 'ep01_kr', hidden: true }),
      expect.objectContaining({ id: 'ep02_kr', hidden: true }),
      expect.objectContaining({ id: 'ep01_en', hidden: true }),
    ]);
    expect(detail.reader.workPresentation?.openings?.[0]?.hidden).toBeUndefined();

    const inspected = await executeChatWorkScriptAction(store, {
      chatId: created.chat.id,
      action: 'inspect',
    });
    expect(inspected.workState.hiddenIds).toEqual(['ep01_kr', 'ep02_kr', 'ep01_en']);
    expect(inspected.workState.workHiddenIds).toEqual(['ep01_kr', 'ep02_kr', 'ep01_en']);

    // 2. ctx.selectOpening switches to a hidden opening, preserving state + staging + visualPresetId
    const picked = await executeChatWorkScriptAction(store, {
      chatId: created.chat.id,
      action: 'pickEp1',
    });
    expect('openingChanged' in picked ? picked.openingChanged?.startId : undefined).toBe('ep01_kr');
    expect(picked.workState.pickedFromLauncher).toBe(true);
    const headSrc = store.source(store.chat(created.chat.id).headRevision!);
    expect(headSrc.text).toBe('입부 면접이 시작됐다.');
    const runRow = store.db.prepare(`SELECT snapshot FROM runs WHERE id=?`).get(headSrc.runId) as {
      snapshot: string;
    };
    const snap = JSON.parse(runRow.snapshot) as {
      packageStart?: {
        startId?: string;
        visualPresetId?: string;
        staging?: { situationTags?: string[] };
      };
    };
    expect(snap.packageStart?.startId).toBe('ep01_kr');
    expect(snap.packageStart?.visualPresetId).toBe('ep1_preset');
    expect(snap.packageStart?.staging?.situationTags).toEqual(['clubroom']);

    // 3. ctx.randomOpening({ language: 'ko', hidden: 'only' }) from ep01_kr MUST pick ep02_kr (never 00_launcher)
    const randHidden = await executeChatWorkScriptAction(store, {
      chatId: created.chat.id,
      action: 'randomHiddenKo',
    });
    expect('openingChanged' in randHidden ? randHidden.openingChanged?.startId : undefined).toBe(
      'ep02_kr'
    );

    // 4. ctx.randomOpening({ hidden: 'exclude' }) picks only the non-hidden launcher
    const randVisible = await executeChatWorkScriptAction(store, {
      chatId: created.chat.id,
      action: 'randomVisibleOnly',
    });
    expect('openingChanged' in randVisible ? randVisible.openingChanged?.startId : undefined).toBe(
      '00_launcher'
    );
  });

  test('validates placement="stage" and frameless views, rejects retired placements, triggers v7 transfer, excludes stage from prompt guide, and passes ctx.placement="stage"', async () => {
    const validated = validateNativeCustomViews([
      {
        tag: 'barrier-stage',
        title: '결계 인장 스테이지',
        placement: 'stage',
      },
      {
        tag: 'launcher-board',
        title: '런처 보드',
        placement: 'block',
        frameless: true,
        includeInPrompt: false,
      },
    ]);
    expect(validated[0]?.placement).toBe('stage');
    expect(validated[1]?.frameless).toBe(true);

    // placement="stage" and frameless trigger v7 archive format and stage stays out of writer prompt guide by default
    const stageOnlyWork = createEmptyNativeWork('roleplay');
    stageOnlyWork.views = [validated[0]!];
    expect(usesNativeWorkV7Fields(stageOnlyWork)).toBe(true);
    expect(renderNativeWorkCustomViewsGuide(stageOnlyWork.views)).toBe('');

    const framelessOnlyWork = createEmptyNativeWork('roleplay');
    framelessOnlyWork.views = [validated[1]!];
    expect(usesNativeWorkV7Fields(framelessOnlyWork)).toBe(true);

    for (const retiredPlacement of ['dock', 'pin', 'overlay']) {
      expect(() =>
        validateNativeCustomViews([
          {
            tag: 'retired-view',
            title: '퇴역 배치',
            placement: retiredPlacement,
          },
        ])
      ).toThrow('NATIVE_WORK_VIEW_PLACEMENT');
    }

    const store = createTestStore();
    const content = createNativeWorkInStore(store, '스테이지 레이어 테스트', (work) => {
      work.views = validated;
      work.scripts = {
        entry: 'main.ts',
        modules: [
          {
            id: 'main.ts',
            language: 'ts',
            source: `export function renderView(ctx: RenderViewContext) {
              if (ctx.tag !== 'barrier-stage') return null;
              return {
                html: '<button data-ui-draggable data-ui-open-modal="seal">STAGE:' + ctx.placement + ':' + String(ctx.state.unread ?? 0) + '</button><dialog data-ui-modal="seal">OK</dialog>',
                css: 'button { position: fixed; right: 14px; bottom: 14px; }',
              };
            }`,
          },
        ],
      };
    });

    const stageRes = await runWorkScriptRenderView(store, {
      content,
      tag: 'barrier-stage',
      placement: 'stage',
      workState: { unread: 3 },
    });
    expect(stageRes.ok && stageRes.html).toContain('STAGE:stage:3');
  });

  test('work-dock-layout clamps safe stage bounds, snaps edge/free stage drag anchors, and nudges by keyboard', () => {
    const bounds = computeDockSafeBounds({
      stageWidth: 390,
      stageHeight: 520,
      fabWidth: 44,
      fabHeight: 44,
      insetX: 12,
      insetY: 12,
      leftClearance: 0,
      topClearance: 60,
    });
    expect(bounds).toEqual({ minLeft: 12, maxLeft: 334, minTop: 72, maxTop: 464 });

    expect(clampDockCoords(-50, 999, bounds)).toEqual({ left: 12, top: 464 });

    // Stage drag anchors (edge & free modes + flush bounds)
    const flushBounds = computeDockSafeBounds({
      stageWidth: 390,
      stageHeight: 520,
      fabWidth: 44,
      fabHeight: 58,
      insetX: 0,
      insetY: 12,
      leftClearance: 0,
      topClearance: 0,
    });
    expect(flushBounds).toEqual({ minLeft: 0, maxLeft: 346, minTop: 12, maxTop: 450 });
    const stageEdge = snapStageDragAnchor(30, 231, flushBounds, 'edge');
    expect(stageEdge).toEqual({ mode: 'edge', edge: 'left', xRatio: 0, yRatio: 0.5 });
    expect(resolveStageDragCoords(stageEdge, flushBounds)).toEqual({ left: 0, top: 231 });

    const stageFree = snapStageDragAnchor(173, 231, flushBounds, 'free');
    expect(stageFree).toEqual({ mode: 'free', edge: 'right', xRatio: 0.5, yRatio: 0.5 });
    expect(resolveStageDragCoords(stageFree, flushBounds)).toEqual({ left: 173, top: 231 });
    expect(nudgeStageDragAnchor(stageFree, 'left')).toEqual({
      mode: 'free',
      edge: 'left',
      xRatio: 0.4,
      yRatio: 0.5,
    });
  });

  test('QuickJsWarmRenderViewSession reuses runtime per digest/entry, matches cold output, isolates digests, enforces timeouts, and recovers cleanly', async () => {
    const engine = new QuickJsNgWorkScriptEngine(() =>
      newQuickJSWASMModuleFromVariant(import('@jitl/quickjs-ng-wasmfile-release-sync'))
    );
    const session = engine.createWarmRenderViewSession({ maxInvocations: 4 });
    onTestFinished(() => session.dispose());

    const modulesA = [
      {
        id: 'fmt.js',
        js: 'export function fmt(label, value) { return label + ":" + value; }',
      },
      {
        id: 'main.js',
        js: `import { fmt } from './fmt.js';
let moduleCounter = 0;
export function renderView(ctx) {
  moduleCounter += 1;
  console.log('render:' + ctx.tag + ':' + String(ctx.state.hp ?? 0));
  if (ctx.props.mode === 'spin') {
    while (true) {}
  }
  if (ctx.props.mode === 'throw') {
    throw new Error('boom-render');
  }
  if (ctx.props.mode === 'dangle') {
    return new Promise(() => {});
  }
  return {
    html: '<div class="card" onclick="alert(1)">' + ctx.escapeHtml(fmt(ctx.tag, ctx.state.hp ?? 0)) + '</div>',
    css: '.card { color: #fff; background: url("javascript:alert(1)"); }',
    counter: moduleCounter,
  };
}`,
      },
    ];

    const makePayload = (tag: string, hp: number, mode?: string) => ({
      tag,
      placement: 'block',
      props: mode ? { mode } : {},
      slots: {},
      state: { hp },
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
      imageAliases: {},
      images: [],
      audio: { tracks: [], themes: {} },
      entities: [],
      sceneText: '',
      recentScenes: [],
    });

    // 1. Identical sanitized output vs cold evaluateHook
    const coldRes = await engine.evaluateHook<WorkScriptBootstrapEnvelope>({
      modules: modulesA,
      entry: 'main.js',
      hook: 'renderView',
      payload: makePayload('hud', 90),
    });
    const warmRes1 = await session.renderView<WorkScriptBootstrapEnvelope>({
      digest: 'digest-a',
      modules: modulesA,
      entry: 'main.js',
      payload: makePayload('hud', 90),
    });
    expect(coldRes.ok).toBe(true);
    expect(warmRes1.ok).toBe(true);
    if (coldRes.ok && warmRes1.ok) {
      const coldVal = coldRes.result?.returnValue as { html: string; css: string };
      const warmVal = warmRes1.result?.returnValue as { html: string; css: string };
      expect(sanitizeCustomViewHtml(warmVal.html)).toBe(sanitizeCustomViewHtml(coldVal.html));
      expect(sanitizeWorkCss(warmVal.css)).toBe(sanitizeWorkCss(coldVal.css));
      expect(warmRes1.logs).toEqual(['render:hud:90']);
    }
    expect(session.runtimeGeneration).toBe(1);
    expect(session.activeDigest).toBe('digest-a');

    // 2. Reuses warm runtime for matching digest/entry and resets per-call logs
    const warmRes2 = await session.renderView<WorkScriptBootstrapEnvelope>({
      digest: 'digest-a',
      modules: modulesA,
      entry: 'main.js',
      payload: makePayload('hud', 75),
    });
    expect(warmRes2.ok).toBe(true);
    if (warmRes2.ok) {
      expect(warmRes2.logs).toEqual(['render:hud:75']);
    }
    expect(session.runtimeGeneration).toBe(1);
    expect(session.invocationCount).toBe(2);

    // 3. Per-call timeout interrupts infinite loop and disposes session so next call recovers
    const timeoutRes = await session.renderView<WorkScriptBootstrapEnvelope>({
      digest: 'digest-a',
      modules: modulesA,
      entry: 'main.js',
      payload: makePayload('hud', 75, 'spin'),
      limits: { timeoutMs: 100 },
    });
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) expect(timeoutRes.code).toBe('SCRIPT_TIMEOUT');
    expect(session.activeDigest).toBeNull();

    const recoveredAfterTimeout = await session.renderView<WorkScriptBootstrapEnvelope>({
      digest: 'digest-a',
      modules: modulesA,
      entry: 'main.js',
      payload: makePayload('hud', 60),
    });
    expect(recoveredAfterTimeout.ok).toBe(true);
    expect(session.runtimeGeneration).toBe(2);

    // 4. Runtime error disposes session and recovers cleanly
    const errRes = await session.renderView<WorkScriptBootstrapEnvelope>({
      digest: 'digest-a',
      modules: modulesA,
      entry: 'main.js',
      payload: makePayload('hud', 60, 'throw'),
    });
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) expect(errRes.code).toBe('SCRIPT_RUNTIME_ERROR');
    expect(session.activeDigest).toBeNull();

    // 5. Unresolved promise times out and recovers cleanly
    const dangleRes = await session.renderView<WorkScriptBootstrapEnvelope>({
      digest: 'digest-a',
      modules: modulesA,
      entry: 'main.js',
      payload: makePayload('hud', 60, 'dangle'),
      limits: { timeoutMs: 100 },
    });
    expect(dangleRes.ok).toBe(false);
    if (!dangleRes.ok) expect(dangleRes.code).toBe('SCRIPT_TIMEOUT');
    expect(session.activeDigest).toBeNull();

    // 6. Different bundle.digest creates a fresh isolated runtime
    const modulesB = [
      {
        id: 'main.js',
        js: `let isolated = 0;
export function renderView(ctx) {
  isolated += 1;
  return '<span>B:' + isolated + ':' + ctx.tag + '</span>';
}`,
      },
    ];
    const resB = await session.renderView<WorkScriptBootstrapEnvelope>({
      digest: 'digest-b',
      modules: modulesB,
      entry: 'main.js',
      payload: makePayload('badge', 10),
    });
    expect(resB.ok).toBe(true);
    if (resB.ok) {
      expect(resB.result?.returnValue).toBe('<span>B:1:badge</span>');
    }
    const genBeforeCap = session.runtimeGeneration;

    // 7. Bounded invocation cap (maxInvocations = 4) disposes after 4th call and recreates on 5th
    for (let i = 2; i <= 4; i++) {
      const r = await session.renderView<WorkScriptBootstrapEnvelope>({
        digest: 'digest-b',
        modules: modulesB,
        entry: 'main.js',
        payload: makePayload('badge', i),
      });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.result?.returnValue).toBe(`<span>B:${i}:badge</span>`);
    }
    expect(session.activeDigest).toBeNull();
    const afterCap = await session.renderView<WorkScriptBootstrapEnvelope>({
      digest: 'digest-b',
      modules: modulesB,
      entry: 'main.js',
      payload: makePayload('badge', 5),
    });
    expect(afterCap.ok).toBe(true);
    if (afterCap.ok) expect(afterCap.result?.returnValue).toBe('<span>B:1:badge</span>');
    expect(session.runtimeGeneration).toBe(genBeforeCap + 1);
  });

  test('work-script-client prioritizes stage requests over queued scene requests and supersedes stale requests per surface', async () => {
    const originalWorker = globalThis.Worker;
    const dispatched: WorkScriptWorkerRenderRequest[] = [];
    let workerInstance: {
      onmessage: ((event: MessageEvent<WorkScriptWorkerResponse>) => void) | null;
      onerror: ((event: ErrorEvent) => void) | null;
      postMessage: (msg: WorkScriptWorkerRenderRequest) => void;
      terminate: () => void;
    } | null = null;

    class MockWorker {
      onmessage: ((event: MessageEvent<WorkScriptWorkerResponse>) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      constructor() {
        workerInstance = this;
      }
      postMessage(msg: WorkScriptWorkerRenderRequest) {
        dispatched.push(msg);
      }
      terminate() {}
    }

    globalThis.Worker = MockWorker as unknown as typeof Worker;
    resetWorkScriptClient();
    onTestFinished(() => {
      resetWorkScriptClient();
      globalThis.Worker = originalWorker;
    });

    const bundle: ReaderWorkScriptBundle = {
      digest: 'queue-digest-1',
      entry: 'main.js',
      modules: [{ id: 'main.js', js: 'export function renderView() { return "<div/>"; }' }],
      hooks: ['renderView'],
      auxEnabled: false,
    };

    const makePayload = (
      tag: string,
      placement: 'block' | 'stage',
      turnNumber: number
    ): ScriptRenderViewPayload => ({
      tag,
      placement,
      props: {},
      slots: {},
      state: { turnNumber },
      controls: {},
      meta: {
        canChangeOpening: false,
        openingId: null,
        openingTitle: null,
        userName: 'Reader',
        sceneCount: 1,
        turnNumber,
        bgm: null,
        openings: [],
      },
      work: { id: 'w1', title: 'Work', openingIds: [], openings: [] },
      imageAliases: {},
      images: [],
      audio: { tracks: [], themes: {} },
      entities: [],
      sceneText: '',
      recentScenes: [],
    });

    // 1. First request starts immediately as the active worker request
    const pActive = renderWorkViewInWorker({
      bundle,
      payload: makePayload('scene-0', 'block', 1),
      disableBotAssets: false,
      priority: 'visible',
      surfaceKey: 'surface-0',
    });
    expect(dispatched.map((d) => d.payload.tag)).toEqual(['scene-0']);

    // 2. Enqueue a background scene request, a visible scene request, a superseded update, and a stage HUD request
    const pBackground = renderWorkViewInWorker({
      bundle,
      payload: makePayload('scene-bg', 'block', 1),
      disableBotAssets: false,
      priority: 'background',
      surfaceKey: 'surface-bg',
    });
    const pSceneOld = renderWorkViewInWorker({
      bundle,
      payload: makePayload('scene-1', 'block', 1),
      disableBotAssets: false,
      priority: 'visible',
      surfaceKey: 'surface-1',
    });
    const pSceneNew = renderWorkViewInWorker({
      bundle,
      payload: makePayload('scene-1', 'block', 2),
      disableBotAssets: false,
      priority: 'visible',
      surfaceKey: 'surface-1',
    });
    const pStage = renderWorkViewInWorker({
      bundle,
      payload: makePayload('hud-stage', 'stage', 2),
      disableBotAssets: false,
      priority: 'stage',
      surfaceKey: 'surface-stage',
    });

    // Superseded request resolves immediately without ever being dispatched
    const oldResult = await pSceneOld;
    expect(oldResult.ok).toBe(false);
    if (!oldResult.ok) expect(oldResult.code).toBe('REQUEST_SUPERSEDED');

    // Drain active -> expect stage HUD to overtake visible scene-1 and background scene-bg
    const respondNext = () => {
      const latest = dispatched.at(-1)!;
      workerInstance?.onmessage?.({
        data: {
          id: latest.id,
          result: {
            ok: true,
            hasHook: true,
            html: `<div>${latest.payload.tag}:${latest.payload.meta.turnNumber}</div>`,
            logs: [],
            elapsedMs: 1,
          },
        },
      } as unknown as MessageEvent<WorkScriptWorkerResponse>);
    };

    respondNext(); // finishes scene-0 -> dispatches hud-stage
    expect(dispatched.map((d) => d.payload.tag)).toEqual(['scene-0', 'hud-stage']);

    respondNext(); // finishes hud-stage -> dispatches scene-1 (turn 2, not turn 1)
    expect(dispatched.map((d) => `${d.payload.tag}@${d.payload.meta.turnNumber}`)).toEqual([
      'scene-0@1',
      'hud-stage@2',
      'scene-1@2',
    ]);

    respondNext(); // finishes scene-1@2 -> dispatches scene-bg@1
    expect(dispatched.map((d) => `${d.payload.tag}@${d.payload.meta.turnNumber}`)).toEqual([
      'scene-0@1',
      'hud-stage@2',
      'scene-1@2',
      'scene-bg@1',
    ]);

    respondNext(); // finishes scene-bg@1

    const [rActive, rStage, rSceneNew, rBackground] = await Promise.all([
      pActive,
      pStage,
      pSceneNew,
      pBackground,
    ]);
    expect(rActive.ok && rActive.html).toBe('<div>scene-0:1</div>');
    expect(rStage.ok && rStage.html).toBe('<div>hud-stage:2</div>');
    expect(rSceneNew.ok && rSceneNew.html).toBe('<div>scene-1:2</div>');
    expect(rBackground.ok && rBackground.html).toBe('<div>scene-bg:1</div>');
  });
});
