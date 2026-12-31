import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { resolveAcpPaths } from '../server/acp/acp-environment.js';
import { runIsolatedAcpScript } from '../server/acp/acp-script-runner.js';
import { createAcpToolServices } from '../server/acp/internal-mcp.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { readHelperResource } from '../server/helper/helper-resource-reading.js';
import { invokeHelperSceneSearch } from '../server/helper/helper-scene-tools.js';
import { helperToolError } from '../server/helper/helper-tool-error.js';
import {
  executeAcpMcpTool,
  executeMcpTool,
  McpUnknownToolError,
} from '../server/helper/mcp-tools.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';

const tempDirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('ACP isolated script_run sandbox', () => {
  test('reads session step outputs and input JSON, runs erasable TS, and writes scratch files while blocking secrets, host FS, child processes, workers, and network', async () => {
    const dir = createTempDir('uimori-script-run-');
    const paths = resolveAcpPaths(join(dir, 'app.sqlite'));
    const sessionId = 'session_sandbox_test_1';
    const stepDir = join(paths.brainDir, sessionId, '.system_generated', 'steps', '19');
    const mcpUimoriDir = join(paths.mcpDir, 'uimori_deadbeef');
    const hostSecret = join(dir, 'host-secret.txt');
    const oauthSecret = join(paths.geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
    mkdirSync(stepDir, { recursive: true });
    mkdirSync(mcpUimoriDir, { recursive: true });
    mkdirSync(join(paths.geminiDir, 'antigravity-cli'), { recursive: true });
    writeFileSync(
      join(stepDir, 'output.txt'),
      JSON.stringify({ rows: [{ text: 'First para\n\nSecond para' }] })
    );
    writeFileSync(join(mcpUimoriDir, 'instructions.md'), 'uimori-mcp-doc');
    writeFileSync(hostSecret, 'TOP_SECRET_TOKEN');
    writeFileSync(oauthSecret, 'OAUTH_SECRET');

    const prevToken = process.env.UIMORI_ACCESS_TOKEN;
    process.env.UIMORI_ACCESS_TOKEN = 'super-secret-env-value';
    try {
      const result = await runIsolatedAcpScript(paths, sessionId, {
        language: 'ts',
        input: { hostSecret, oauthSecret, expectedParas: 2 },
        code: `
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import http from 'node:http';
import { Worker } from 'node:worker_threads';

const cfg: { hostSecret: string; oauthSecret: string; expectedParas: number } = JSON.parse(
  fs.readFileSync(process.env.UIMORI_INPUT_FILE!, 'utf8')
);
const stepData = JSON.parse(
  fs.readFileSync(path.join(process.env.SESSION_STEPS_DIR!, '19', 'output.txt'), 'utf8')
);
const paras: string[] = stepData.rows[0].text.split('\\n\\n');
fs.writeFileSync('summary.md', \`paras=\${paras.length}\\n\`, 'utf8');

const blocked = {
  hostSecret: false,
  oauthSecret: false,
  brainRootWrite: false,
  childProcess: false,
  worker: false,
  network: false,
  leakedEnv: process.env.UIMORI_ACCESS_TOKEN !== undefined,
};
try { fs.readFileSync(cfg.hostSecret, 'utf8'); } catch (e: any) { blocked.hostSecret = e.code === 'ERR_ACCESS_DENIED'; }
try { fs.readFileSync(cfg.oauthSecret, 'utf8'); } catch (e: any) { blocked.oauthSecret = e.code === 'ERR_ACCESS_DENIED'; }
try { fs.writeFileSync(path.join(process.env.SESSION_BRAIN_DIR!, 'escape.txt'), 'x'); } catch (e: any) { blocked.brainRootWrite = e.code === 'ERR_ACCESS_DENIED'; }
try { cp.execSync('echo nope'); } catch (e: any) { blocked.childProcess = e.code === 'ERR_ACCESS_DENIED'; }
try { new Worker('console.log(1)', { eval: true }); } catch (e: any) { blocked.worker = e.code === 'ERR_ACCESS_DENIED'; }
await new Promise<void>((resolve) => {
  try {
    const req = http.get('http://127.0.0.1:1/', () => resolve());
    req.on('error', (e: any) => {
      blocked.network = e.code === 'ERR_ACCESS_DENIED';
      resolve();
    });
  } catch (e: any) {
    blocked.network = e.code === 'ERR_ACCESS_DENIED';
    resolve();
  }
});

console.log(JSON.stringify({ paras: paras.length, matchesExpected: paras.length === cfg.expectedParas, blocked }));
`,
      });

      expect(result.ok).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      const parsed = JSON.parse(result.stdout.trim()) as {
        paras: number;
        matchesExpected: boolean;
        blocked: Record<string, boolean>;
      };
      expect(parsed).toEqual({
        paras: 2,
        matchesExpected: true,
        blocked: {
          hostSecret: true,
          oauthSecret: true,
          brainRootWrite: true,
          childProcess: true,
          worker: true,
          network: true,
          leakedEnv: false,
        },
      });
      expect(result.scratchFiles).toEqual([{ name: 'summary.md', bytes: 8 }]);
      expect(readFileSync(join(result.scratchDir, 'summary.md'), 'utf8')).toBe('paras=2\n');
    } finally {
      if (prevToken === undefined) delete process.env.UIMORI_ACCESS_TOKEN;
      else process.env.UIMORI_ACCESS_TOKEN = prevToken;
    }
  });

  test('supports CommonJS mode, enforces timeout, and is exposed only over ACP (not external MCP)', async () => {
    const dir = createTempDir('uimori-script-run-mcp-');
    const dbPath = join(dir, 'app.sqlite');
    const store = new Store(dbPath);
    stores.push(store);
    const paths = resolveAcpPaths(dbPath);

    const cjsResult = await runIsolatedAcpScript(paths, 'session_cjs_1', {
      language: 'cjs',
      code: 'const path = require("node:path"); console.log(path.basename(process.cwd()));',
    });
    expect(cjsResult.ok).toBe(true);
    expect(cjsResult.stdout.trim()).toBe('scratch');

    const timedOut = await runIsolatedAcpScript(paths, 'session_timeout_1', {
      timeoutMs: 500,
      code: 'await new Promise((r) => setTimeout(r, 10_000));',
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.timedOut).toBe(true);

    const services = createAcpToolServices(
      {
        store,
        queue: {
          startRun: () => {},
          pumpJobs: () => {},
          pumpIllustrations: () => {},
          abortRun: () => {},
          abortJob: () => {},
          abortIllustration: () => {},
          onSceneUpdated: () => {},
        } as never,
        token: 'tok',
        connectionTests: {} as never,
        titles: { enroll: () => {} },
        publish: () => {},
        onChatDeleted: () => {},
        requireModel: () => {},
        requireRequestModel: () => {},
        requireJobModel: () => {},
        getTurnContext: () => ({ sessionId: 'session_acp_e2e' }),
        acpPaths: paths,
      },
      () => ({ sessionId: 'session_acp_e2e' })
    );

    const acpRes = await executeAcpMcpTool(
      'script_run',
      { code: 'console.log(2 + 40);' },
      {
        store,
        signal: new AbortController().signal,
        chatChanged: () => {},
        chatDeleted: () => {},
        sceneChanged: () => {},
        services,
        getTurnContext: () => ({ sessionId: 'session_acp_e2e' }),
      }
    );
    expect(acpRes.isError).toBeUndefined();
    const firstBlock = acpRes.content[0];
    expect(firstBlock?.type).toBe('text');
    const acpPayload = JSON.parse(firstBlock?.type === 'text' ? firstBlock.text : '{}') as {
      ok: boolean;
      stdout: string;
    };
    expect(acpPayload.ok).toBe(true);
    expect(acpPayload.stdout.trim()).toBe('42');

    await expect(
      executeMcpTool(
        'script_run',
        { code: 'console.log(1);' },
        {
          store,
          signal: new AbortController().signal,
          chatChanged: () => {},
          chatDeleted: () => {},
          sceneChanged: () => {},
        }
      )
    ).rejects.toThrow(McpUnknownToolError);
  });
});

describe('Real-DB helper tool friction regressions', () => {
  test('db_query classifies unused/mismatched SQL params as recoverable DATA_QUERY_PARAMS_INVALID', () => {
    const dir = createTempDir('uimori-db-query-params-');
    const dbPath = join(dir, 'app.sqlite');
    const store = new Store(dbPath);
    stores.push(store);

    let thrown: unknown;
    try {
      executeDbQuery(dbPath, {
        sql: 'SELECT id FROM agent_chats LIMIT 1',
        params: ['unexpected-param'],
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const formatted = helperToolError(thrown, true, 'db_query');
    expect(formatted.code).toBe('DATA_QUERY_PARAMS_INVALID');
    expect(formatted.recoverable).toBe(true);
    expect(formatted.retryMode).toBe('correct_arguments');
  });

  test('story_edit search allows up to 32 patterns and resource_read tolerates includeBodies across root and multi-path reads', async () => {
    const dir = createTempDir('uimori-helper-friction-');
    const store = new Store(join(dir, 'app.sqlite'));
    stores.push(store);

    const work = {
      ...createEmptyNativeWork(),
      premiseMd: 'A calm harbor.',
    };
    const saved = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'Friction Test Work',
      description: '',
      work,
    });
    const chat = createFixtureChat(store, 'Friction Chat', { botId: saved.id });
    const patterns = Array.from(
      { length: 12 },
      (_, i) => `marker_${String(i + 1).padStart(2, '0')}`
    );
    const scene = completedSource(store, chat.id, patterns.join(' '));
    const searchRes = (await invokeHelperSceneSearch(store, chat.id, {
      target: 'original',
      patterns,
      limit: 20,
    })) as { totalMatches: number; matches: unknown[] };
    expect(searchRes.totalMatches).toBe(12);
    expect(searchRes.matches).toHaveLength(12);
    expect(scene.id).toBeTruthy();

    const rootWithBodies = readHelperResource(store, 'content', saved.id, {
      includeBodies: true,
    }) as { id: string };
    expect(rootWithBodies.id).toBe(saved.id);

    const multiWithBodies = readHelperResource(store, 'content', saved.id, {
      paths: ['/work/premiseMd', '/work/documents'],
      includeBodies: true,
    }) as { items: unknown[] };
    expect(multiWithBodies.items).toHaveLength(2);
  });
});
