import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { sanitizeCustomViewHtml } from '../core/custom-views.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { renderWorkDirection, validateWorkFields } from '../core/work-fields.js';
import { NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS } from '../core/work-script-types.js';
import { reduceWorkStateMutations } from '../core/work-state-actions.js';
import { parseWriterWritebackArg, WRITER_WRITEBACK_LIMITS } from '../core/writer-writeback.js';
import { createApp } from '../server/app.js';
import { resolveWorkControlsAtRevision } from '../server/chat/scene-tree.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import { executeAcpMcpTool, executeMcpTool } from '../server/helper/mcp-tools.js';
import {
  applyWorkspacePromptPreset,
  modelWorkspace,
  promptWorkspace,
  updateModelWorkspace,
} from '../server/library/prompt-workspace.js';
import { readNarrativeGraph } from '../server/library/narrative-graph-store.js';
import { Store } from '../server/store.js';
import { applyWriterWritebackInTransaction } from '../server/story/writer-writeback.js';
import {
  createWorkScriptAuxBridge,
  runWorkScriptRenderView,
} from '../server/work-scripts/work-script-runtime.js';
import { completedSource } from './fixtures/story.js';

const TINY_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const TINY_PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

function buildMinimalMp3Bytes(tag: string): Buffer {
  const header = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const frame = Buffer.from([0xff, 0xfb, 0x90, 0x64, ...Buffer.from(tag.padEnd(32, '\0'))]);
  return Buffer.concat([header, frame]);
}

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('PR 3 — Creative Agent Empowerment & Expressiveness', () => {
  test('1. local filePath ingestion, single-revision asset_upload_batch, and relaxed resource_patch reordering & /audio editing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-pr3-assets-'));
    cleanupDirs.push(dir);
    const store = new Store(join(dir, 'test.sqlite'));

    try {
      const sessionId = 'pr3-session-1';
      const acpPaths = {
        stagedImagesDir: join(dir, 'acp-work', 'staged-images'),
        brainDir: join(dir, 'acp-home', 'brain'),
      };
      const sessionAirlockDir = join(acpPaths.stagedImagesDir, sessionId);
      mkdirSync(sessionAirlockDir, { recursive: true });
      const acpPorts = {
        store,
        signal: new AbortController().signal,
        chatChanged: () => {},
        chatDeleted: () => {},
        sceneChanged: () => {},
        acpPaths,
        getTurnContext: () => ({ sessionId }),
      };

      const imgPathA = join(sessionAirlockDir, 'aria_smile.png');
      const imgPathB = join(sessionAirlockDir, 'aria_serious.png');
      const mp3Path = join(sessionAirlockDir, 'night_theme.mp3');
      const forbiddenPath = join(sessionAirlockDir, 'secrets.sqlite');
      writeFileSync(imgPathA, TINY_PNG_A);
      writeFileSync(imgPathB, TINY_PNG_B);
      writeFileSync(mp3Path, buildMinimalMp3Bytes('night'));
      writeFileSync(forbiddenPath, 'not-an-image');

      const created = await executeMcpTool(
        'resource_save',
        {
          action: 'save',
          kind: 'content',
          model: {
            format: NATIVE_WORK_FORMAT,
            title: '에이전트 표현력 테스트 작품',
            description: 'PR 3 검증',
            work: {
              ...createEmptyNativeWork(),
              premiseMd: '밤의 도서관',
              openings: [{ id: 'op-1', title: '1장', textMd: '문을 열었다.' }],
            },
          },
        },
        {
          store,
          signal: new AbortController().signal,
          chatChanged: () => {},
          chatDeleted: () => {},
          sceneChanged: () => {},
        }
      );
      expect(created.isError).not.toBe(true);
      expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
      const workId = JSON.parse(
        created.content[0]!.type === 'text' ? created.content[0]!.text : '{}'
      ).id as string;
      const beforeRev = store.product.stored('content', workId).revision;

      // External /api/mcp rejects local filePath ingestion by default
      const mcpFilePathDenied = await executeMcpTool(
        'resource_save',
        {
          action: 'asset_upload',
          contentId: workId,
          assetKind: 'work-image',
          filePath: imgPathA,
        },
        {
          store,
          signal: new AbortController().signal,
          chatChanged: () => {},
          chatDeleted: () => {},
          sceneChanged: () => {},
        }
      );
      expect(mcpFilePathDenied.isError).toBe(true);
      expect(
        JSON.parse(
          mcpFilePathDenied.content[0]!.type === 'text' ? mcpFilePathDenied.content[0]!.text : '{}'
        ).code
      ).toBe('ASSET_FILE_PATH_DENIED');

      // Disallowed file extension is rejected before reading file contents (inside ACP session airlock)
      const badExt = await executeAcpMcpTool(
        'resource_save',
        {
          action: 'asset_upload',
          contentId: workId,
          assetKind: 'work-image',
          filePath: forbiddenPath,
        },
        acpPorts
      );
      expect(badExt.isError).toBe(true);
      expect(
        JSON.parse(badExt.content[0]!.type === 'text' ? badExt.content[0]!.text : '{}').code
      ).toBe('ASSET_FILE_EXTENSION_UNSUPPORTED');

      // Symlink rejection (when OS permits creating symlinks without elevation)
      const symPath = join(sessionAirlockDir, 'symlink.png');
      let symlinkCreated = false;
      try {
        symlinkSync(imgPathA, symPath);
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      if (symlinkCreated) {
        const badSym = await executeAcpMcpTool(
          'resource_save',
          {
            action: 'asset_upload',
            contentId: workId,
            assetKind: 'work-image',
            filePath: symPath,
          },
          acpPorts
        );
        expect(badSym.isError).toBe(true);
        expect(
          JSON.parse(badSym.content[0]!.type === 'text' ? badSym.content[0]!.text : '{}').code
        ).toBe('ASSET_FILE_INVALID');
      }

      // Single-call asset_upload_batch ingests 2 images + 1 audio track from filePath in ONE revision (+1)
      const batchRes = await executeAcpMcpTool(
        'resource_save',
        {
          action: 'asset_upload_batch',
          contentId: workId,
          items: [
            { filePath: imgPathA, setAsPortrait: true },
            { filePath: imgPathB, assetId: 'aria_serious', title: '아리아 진지' },
            {
              filePath: mp3Path,
              assetKind: 'work-audio',
              assetId: 'night_bgm',
              themeId: 'night',
              themeLabel: '심야 서고',
            },
          ],
        },
        acpPorts
      );
      expect(batchRes.isError).not.toBe(true);
      const batchParsed = JSON.parse(
        batchRes.content[0]!.type === 'text' ? batchRes.content[0]!.text : '{}'
      );
      expect(batchParsed.count).toBe(3);
      expect(batchParsed.revision).toBe(beforeRev + 1);

      const afterBatch = store.product.stored('content', workId) as NativeWorkContent;
      expect(afterBatch.revision).toBe(beforeRev + 1);
      expect(afterBatch.work.images.map((i) => i.id)).toEqual(['aria_smile', 'aria_serious']);
      expect(afterBatch.work.portraitImageId).toBe('aria_smile');
      expect(afterBatch.work.audio?.tracks?.map((t) => t.id)).toEqual(['night_bgm']);

      // resource_patch can reorder /images by slug via op='move' AND patch /audio while preserving tracks
      const moveAndAudio = await executeMcpTool(
        'resource_patch',
        {
          kind: 'content',
          id: workId,
          changes: [
            { op: 'move', from: '/images/aria_serious', path: '/images/0' },
            {
              op: 'set',
              path: '/audio',
              value: {
                guideMd: '심야 장면에서는 night 테마를 재생한다.',
                tracks: afterBatch.work.audio?.tracks ?? [],
                themes: afterBatch.work.audio?.themes ?? {},
              },
            },
          ],
        },
        {
          store,
          signal: new AbortController().signal,
          chatChanged: () => {},
          chatDeleted: () => {},
          sceneChanged: () => {},
        }
      );
      expect(moveAndAudio.isError).not.toBe(true);
      const reordered = store.product.stored('content', workId) as NativeWorkContent;
      expect(reordered.work.images.map((i) => i.id)).toEqual(['aria_serious', 'aria_smile']);
      expect(reordered.work.audio?.guideMd).toContain('night 테마');

      // Whole-array op='set' preserving (id, blobHash, mime) succeeds, while wiping to [] stays blocked
      const wholeSet = await executeMcpTool(
        'resource_patch',
        {
          kind: 'content',
          id: workId,
          changes: [
            {
              op: 'set',
              path: '/images',
              value: [...reordered.work.images].reverse().map((img, idx) => ({
                ...img,
                description: `순서 ${idx + 1}`,
              })),
            },
          ],
        },
        {
          store,
          signal: new AbortController().signal,
          chatChanged: () => {},
          chatDeleted: () => {},
          sceneChanged: () => {},
        }
      );
      expect(wholeSet.isError).not.toBe(true);
      const afterWholeSet = store.product.stored('content', workId) as NativeWorkContent;
      expect(afterWholeSet.work.images.map((i) => i.id)).toEqual(['aria_smile', 'aria_serious']);
      expect(afterWholeSet.work.images[0]?.description).toBe('순서 1');

      const blockedWipe = await executeMcpTool(
        'resource_patch',
        {
          kind: 'content',
          id: workId,
          changes: [{ op: 'set', path: '/images', value: [] }],
        },
        {
          store,
          signal: new AbortController().signal,
          chatChanged: () => {},
          chatDeleted: () => {},
          sceneChanged: () => {},
        }
      );
      expect(blockedWipe.isError).toBe(true);
    } finally {
      store.close();
    }
  });

  test('2. open custom entity kind & voice channel slugs, WorkNumberField (type="number"), and widened writer writeback limits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-pr3-schema-'));
    cleanupDirs.push(dir);
    const store = new Store(join(dir, 'test.sqlite'));

    try {
      const fields = validateWorkFields([
        {
          id: 'tension',
          type: 'number',
          label: '서사 긴장도',
          min: 0,
          max: 100,
          step: 5,
          default: 40,
          unit: '%',
          intent: '긴장 수위를 {{value}}%에 맞춰 묘사한다.',
        },
      ]);
      expect(renderWorkDirection(fields, { tension: 75 })).toContain('75%');

      const reduced = reduceWorkStateMutations({
        ops: [{ type: 'setControl', fieldId: 'tension', value: 140 }],
        fields,
        baseControls: { tension: 40 },
        baseState: {},
        rollDie: () => 1,
      });
      expect(reduced.nextControls?.tension).toBe(100);

      // Widened writeback limits allow >24 facts in one turn
      expect(WRITER_WRITEBACK_LIMITS.maxFacts).toBeGreaterThanOrEqual(64);
      const manyFacts = Array.from({ length: 40 }, (_, i) => ({
        factType: 'event' as const,
        textMd: `사건 기록 #${i + 1}`,
      }));
      const parsedWb = parseWriterWritebackArg({
        facts: manyFacts,
        sceneState: { workControls: { tension: 85 } },
      });
      expect(parsedWb.submission?.facts).toHaveLength(40);

      // Create Native Work with custom entity kind ('spell'), custom voice channel ('telepathy'), and number control
      const saved = await executeMcpTool(
        'resource_save',
        {
          action: 'save',
          kind: 'content',
          model: {
            format: NATIVE_WORK_FORMAT,
            title: '마도서 연대기',
            description: '커스텀 엔티티 종류와 숫자 컨트롤',
            work: {
              ...createEmptyNativeWork(),
              controls: fields,
              openings: [{ id: 'op-1', title: '서장', textMd: '봉인이 흔들린다.' }],
            },
            entities: [
              {
                slug: 'starfall-rite',
                kind: 'spell',
                name: '성운 낙하 의식',
                summaryMd: '고대 천문 마법',
              },
            ],
            voiceSeeds: [
              {
                id: 'vs-telepathy',
                entityId: 'starfall-rite',
                title: '사념 공명',
                channel: 'telepathy',
                textMd: '『별의 궤적이 일치한다.』',
              },
            ],
          },
        },
        {
          store,
          signal: new AbortController().signal,
          chatChanged: () => {},
          chatDeleted: () => {},
          sceneChanged: () => {},
        }
      );
      expect(saved.isError).not.toBe(true);
      const workId = JSON.parse(saved.content[0]!.type === 'text' ? saved.content[0]!.text : '{}')
        .id as string;
      const graph = readNarrativeGraph(store.db, workId);
      expect(graph.entities[0]?.kind).toBe('spell');
      expect(graph.voiceSeeds[0]?.channel).toBe('telepathy');

      // Writer writeback updates numeric control and 40 facts in one transaction
      const chat = store.createChat('마도서 세션', { botId: workId });
      const source = completedSource(store, chat.id, '제1장 본문.');
      const receipt = store.transaction(() =>
        applyWriterWritebackInTransaction(store, chat.id, source.id, parsedWb.submission!, {
          parentRevision: null,
        })
      );
      expect(receipt?.ledgerEventIds).toHaveLength(40);
      const resolvedControls = resolveWorkControlsAtRevision(store, chat.id, source.id);
      expect(resolvedControls?.tension).toBe(85);
    } finally {
      store.close();
    }
  });

  test('3. Shadow DOM sanitizer (SMIL, MathML, video), renderView ctx.sceneText/recentScenes, askAux >4096 ceiling, and MCP paid gate', async () => {
    // 3a) Sanitizer allows safe SVG SMIL, presentation MathML, and muted autoplay video while stripping dangerous targets
    const html = sanitizeCustomViewHtml(`
      <svg viewBox="0 0 100 100">
        <circle cx="50" cy="50" r="20">
          <animate attributeName="r" values="20;30;20" dur="2s" repeatCount="indefinite" />
          <animate attributeName="href" to="javascript:alert(1)" />
          <set attributeName="href" to="javascript:alert(1)" />
        </circle>
      </svg>
      <math display="block">
        <mfrac><mi>E</mi><mi>m</mi></mfrac>
        <annotation-xml encoding="text/html"><img src=x onerror=alert(1)></annotation-xml>
      </math>
      <video src="/api/package-media-blobs/${'a'.repeat(64)}" autoplay muted loop playsinline></video>
      <video src="/api/package-media-blobs/${'b'.repeat(64)}" autoplay controls></video>
    `);
    expect(html).toContain('<animate attributeName="r"');
    expect(html).not.toContain('attributeName="href"');
    expect(html).not.toContain('<set');
    expect(html).toContain('<math display="block">');
    expect(html).toContain('<mfrac><mi>E</mi><mi>m</mi></mfrac>');
    expect(html).not.toContain('annotation-xml');
    expect(html).toContain('autoplay muted loop playsinline></video>');
    expect(html).toContain('controls></video>');

    // 3b) renderView receives ctx.sceneText and ctx.recentScenes, and askAux honors >4096 maxOutputTokens
    const mcpToken = 'synthetic-pr3-mcp-token-for-paid-gate-0000';
    const target = await createApp({
      dbPath: join(mkdtempSync(join(tmpdir(), 'uimori-pr3-mcp-')), 'mcp.sqlite'),
      buildId: 'pr3-test',
      testMode: true,
      mcpToken,
    });
    cleanupDirs.push(join(target.store.path, '..'));

    try {
      const store = target.store;
      const created = await executeMcpTool(
        'resource_save',
        {
          action: 'save',
          kind: 'content',
          model: {
            format: NATIVE_WORK_FORMAT,
            title: '렌더뷰 장면 텍스트 작품',
            description: 'sceneText + askAux 검증',
            work: {
              ...createEmptyNativeWork(),
              views: [{ tag: 'scene-echo', title: '장면 에코' }],
              scripts: {
                entry: 'main.ts',
                aux: { enabled: true, maxCallsPerHook: 2, maxOutputTokens: 16_384 },
                modules: [
                  {
                    id: 'main.ts',
                    source: `
                      export function renderView(ctx) {
                        return '<div class="echo">' + ctx.sceneText + '|' + ctx.recentScenes.length + '</div>';
                      }
                    `,
                  },
                ],
              },
              openings: [{ id: 'op-1', title: '개막', textMd: '<ui:scene-echo />' }],
            },
          },
        },
        {
          store,
          signal: new AbortController().signal,
          chatChanged: () => {},
          chatDeleted: () => {},
          sceneChanged: () => {},
        }
      );
      expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
      const workId = JSON.parse(
        created.content[0]!.type === 'text' ? created.content[0]!.text : '{}'
      ).id as string;
      const work = store.product.stored('content', workId) as NativeWorkContent;
      const chat = store.createChat('뷰 테스트 채팅', { botId: workId });
      completedSource(store, chat.id, '첫 번째 장면 본문');
      const s2 = completedSource(store, chat.id, '두 번째 장면 본문');

      const rendered = await runWorkScriptRenderView(store, {
        content: work,
        tag: 'scene-echo',
        placement: 'block',
        chatId: chat.id,
        sourceId: s2.id,
      });
      expect(rendered.ok).toBe(true);
      if (rendered.ok) {
        expect(rendered.html).toContain('두 번째 장면 본문|2');
      }

      expect(NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS).toBe(65_536);

      // Set up a mock connection + script model with 32,768 maxOutputTokens to verify askAux ceiling is lifted
      const conn = store.product.connection({
        title: 'Aux Conn',
        protocol: 'openai-responses-v1',
        endpoint: 'http://127.0.0.1:9/v1/responses',
        apiKey: 'sk-test-synthetic-key',
      });
      const auxModel = store.product.model({
        title: 'Aux Big Model',
        connectionId: conn.id,
        modelId: 'gpt-5.4-mini',
        maxOutputTokens: 32_768,
        temperature: null,
      });
      const mainPreset = store.product.all('prompt-preset').find((p) => p.role === 'main');
      if (mainPreset) {
        applyWorkspacePromptPreset(store, {
          role: 'main',
          presetId: mainPreset.id,
          expectedRevision: promptWorkspace(store).revision,
        });
      }
      const curModels = modelWorkspace(store);
      updateModelWorkspace(store, {
        expectedRevision: curModels.revision,
        routes: {
          ...curModels.routes,
          main: { id: auxModel.id },
        },
        scriptModel: { id: auxModel.id },
        translationPolicy: curModels.translationPolicy,
      });

      // Bridge compiles cleanly with 16,384 configured tokens (previously rejected > 4,096!)
      const bridge = createWorkScriptAuxBridge(store, {
        chatId: chat.id,
        hookName: 'onAction',
        scripts: work.work.scripts!,
      });
      expect(typeof bridge).toBe('function');

      const callHttpMcp = async (name: string, args: Record<string, unknown>) => {
        const res = await target.inject({
          method: 'POST',
          url: '/api/mcp',
          headers: { authorization: `Bearer ${mcpToken}` },
          payload: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        return {
          isError: Boolean(body.result?.isError),
          value: JSON.parse(body.result?.content?.[0]?.text ?? '{}'),
        };
      };

      const denied = await callHttpMcp('task_control', {
        action: 'scene_request',
        chatId: chat.id,
        request: '외부 MCP 집필 요청',
      });
      expect(denied.isError).toBe(true);
      expect(denied.value.code).toBe('MCP_PAID_GENERATION_DISABLED');

      updateAgentPermissions(store, { mcpAllowPaidGeneration: true });
      const admitted = await callHttpMcp('task_control', {
        action: 'scene_request',
        chatId: chat.id,
        request: '외부 MCP 집필 승인 후 요청',
      });
      expect(admitted.isError, JSON.stringify(admitted.value)).toBe(false);
      expect(admitted.value.runId).toBeTruthy();
    } finally {
      await target.close();
    }
  });
});
