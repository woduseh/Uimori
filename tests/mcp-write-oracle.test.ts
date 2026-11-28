import type { ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { editableResource } from '../core/resource-editing.js';
import * as transport from '../core/transport.js';
import { createApp, type App } from '../server/app.js';
import { createLiveHub } from '../server/live-events.js';
import { MCP_APP_OPERATIONS, type McpAppOperation } from '../server/mcp-app-operations.js';
import { MCP_DELETE_SETTING } from '../server/mcp-tools.js';
import { queuedIllustrations } from '../server/illustrations.js';
import {
  modelWorkspace,
  promptWorkspace,
  updateModelWorkspace,
} from '../server/prompt-workspace.js';
import { latestTranslation } from '../server/source-editing.js';
import type { Store, VolatileChange } from '../server/store.js';
import {
  createMcpWriteWorld,
  MCP_WRITE_SAMPLES,
  mcpWriteSampleProblems,
  type McpWriteSample,
} from './fixtures/mcp-write-samples.js';

const host = 'story.example.test';
const origin = `https://${host}`;
const accessToken = 'synthetic-access-token-for-mcp-oracle-000';
const mcpToken = 'synthetic-mcp-token-for-mcp-oracle-00000';
const bearer = { host, authorization: `Bearer ${mcpToken}` };
const MODERN = '2026-07-28';
const meta = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientCapabilities': {},
};

const owned: { app: App; directory: string; closeHub?: () => void; raw?: Writable }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const item of owned.splice(0).reverse()) {
    item.closeHub?.();
    item.raw?.destroy();
    await item.app.close();
    rmSync(item.directory, { recursive: true, force: true });
  }
});

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

let nextId = 1;
async function mcpApp(options: { selfHost?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-mcp-oracle-'));
  const app = await createApp({
    dbPath: join(directory, 'app.sqlite'),
    buildId: 'synthetic-mcp-oracle',
    mcpToken,
    ...(options.selfHost === false ? { testMode: true } : { accessToken, publicOrigin: origin }),
  });
  const entry: (typeof owned)[number] = { app, directory };
  owned.push(entry);
  return { app, entry };
}

async function callMcp(
  target: App,
  name: string,
  args: Record<string, unknown>,
  requestHost = host
) {
  const response = await target.inject({
    method: 'POST',
    url: '/api/mcp',
    headers: {
      ...bearer,
      host: requestHost,
      'mcp-protocol-version': MODERN,
      'mcp-method': 'tools/call',
      'mcp-name': name,
    },
    payload: {
      jsonrpc: '2.0',
      id: nextId++,
      method: 'tools/call',
      params: { name, arguments: args, _meta: meta },
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  const result = response.json().result;
  return { isError: result.isError === true, value: JSON.parse(result.content[0].text) };
}

const callApp = (target: App, name: string, args: Record<string, unknown>, requestHost = host) =>
  callMcp(target, 'app_call', { name, arguments: args }, requestHost);

function setMcpAllowDelete(store: Store, allow: boolean) {
  const current = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: current.revision,
    routes: current.routes,
    translationPolicy: current.translationPolicy,
    mcpAllowDelete: allow,
  });
}

type Frame = { event: string; data: Record<string, unknown> };

function observeSecondTab(store: Store, entry: (typeof owned)[number]) {
  const written: string[] = [];
  const raw = new Writable({
    highWaterMark: 1 << 20,
    write(chunk, _encoding, callback) {
      written.push(String(chunk));
      callback();
    },
  });
  const hub = createLiveHub(store, { instanceId: 'second-tab', publishChat: () => {} });
  hub.connect(raw as unknown as ServerResponse, () => true);
  written.length = 0;
  entry.raw = raw;
  entry.closeHub = () => hub.closeAll();

  const pending: VolatileChange[] = [];
  const originalTransaction = store.transaction.bind(store);
  vi.spyOn(store, 'transaction').mockImplementation((fn) => {
    const outer = !store.db.isTransaction;
    try {
      const value = originalTransaction(fn);
      if (outer) for (const name of pending.splice(0)) hub.invalidate(name);
      return value;
    } catch (error) {
      if (outer) pending.length = 0;
      throw error;
    }
  });
  const originalInvalidated = store.invalidated.bind(store);
  vi.spyOn(store, 'invalidated').mockImplementation((name) => {
    originalInvalidated(name);
    if (store.db.isTransaction) pending.push(name);
    else hub.invalidate(name);
  });
  const originalChanged = store.changed.bind(store);
  vi.spyOn(store, 'changed').mockImplementation((chatId) => {
    originalChanged(chatId);
    hub.notify(chatId);
  });

  return {
    clear() {
      written.length = 0;
    },
    frames(): Frame[] {
      return written
        .join('')
        .split('\n\n')
        .filter((chunk) => chunk && !chunk.startsWith(':'))
        .map((chunk) => {
          const lines = chunk.split('\n');
          const field = (key: string) =>
            lines.find((line) => line.startsWith(`${key}: `))?.slice(key.length + 2);
          return {
            event: field('event') ?? 'message',
            data: JSON.parse(field('data')!),
          };
        });
    },
  };
}

type PaidWorkSnapshot = {
  runs: Set<string>;
  activeRuns: Set<string>;
  nonManualJobs: Set<string>;
  activeJobs: Set<string>;
  illustrationJobs: Set<string>;
  activeIllustrationJobs: Set<string>;
  helperTasks: Set<string>;
  helperEvents: number;
  helperOperations: number;
  contextJobs: Set<string>;
  connectionTests: Set<string>;
  attempts: Set<string>;
};

const ids = (store: Store, sql: string) =>
  new Set((store.db.prepare(sql).all() as { id: string }[]).map((row) => String(row.id)));

function paidWorkSnapshot(store: Store): PaidWorkSnapshot {
  return {
    runs: ids(store, 'SELECT id FROM runs'),
    activeRuns: ids(store, "SELECT id FROM runs WHERE status IN ('queued','running')"),
    nonManualJobs: ids(
      store,
      `SELECT j.id FROM jobs j
       WHERE NOT (
         j.kind = 'translation'
         AND j.status IN ('completed', 'stale')
         AND j.input IS NULL
         AND EXISTS (
           SELECT 1 FROM job_results r
           WHERE r.job_id = j.id AND json_extract(r.result, '$.manual') = 1
         )
       )`
    ),
    activeJobs: ids(
      store,
      "SELECT id || ':' || generation AS id FROM jobs WHERE status IN ('queued','running')"
    ),
    illustrationJobs: ids(store, 'SELECT id FROM illustration_jobs'),
    activeIllustrationJobs: ids(
      store,
      "SELECT id || ':' || generation AS id FROM illustration_jobs WHERE status IN ('queued','running')"
    ),
    helperTasks: ids(store, 'SELECT id FROM helper_tasks'),
    helperEvents: Number(store.db.prepare('SELECT count(*) AS n FROM helper_events').get()!.n),
    helperOperations: Number(
      store.db.prepare('SELECT count(*) AS n FROM helper_operations').get()!.n
    ),
    contextJobs: ids(store, 'SELECT id FROM context_jobs'),
    connectionTests: ids(store, 'SELECT id FROM provider_connection_tests'),
    attempts: ids(store, 'SELECT id FROM attempts'),
  };
}

function expectNoPaidWorkAdded(before: PaidWorkSnapshot, after: PaidWorkSnapshot, label: string) {
  const added = (prev: Set<string>, next: Set<string>) =>
    [...next].filter((value) => !prev.has(value));
  expect(added(before.runs, after.runs), `${label}: runs`).toEqual([]);
  expect(added(before.activeRuns, after.activeRuns), `${label}: active runs`).toEqual([]);
  expect(added(before.nonManualJobs, after.nonManualJobs), `${label}: jobs`).toEqual([]);
  expect(added(before.activeJobs, after.activeJobs), `${label}: active jobs`).toEqual([]);
  expect(
    added(before.illustrationJobs, after.illustrationJobs),
    `${label}: illustration_jobs`
  ).toEqual([]);
  expect(
    added(before.activeIllustrationJobs, after.activeIllustrationJobs),
    `${label}: active illustration_jobs`
  ).toEqual([]);
  expect(added(before.helperTasks, after.helperTasks), `${label}: helper_tasks`).toEqual([]);
  expect(after.helperEvents, `${label}: helper_events`).toBeLessThanOrEqual(before.helperEvents);
  expect(after.helperOperations, `${label}: helper_operations`).toBeLessThanOrEqual(
    before.helperOperations
  );
  expect(added(before.contextJobs, after.contextJobs), `${label}: context_jobs`).toEqual([]);
  expect(
    added(before.connectionTests, after.connectionTests),
    `${label}: provider_connection_tests`
  ).toEqual([]);
  expect(added(before.attempts, after.attempts), `${label}: attempts`).toEqual([]);
}

const totalChanges = (store: Store) =>
  Number((store.db.prepare('SELECT total_changes() AS count').get() as { count: number }).count);

const permissions = (store: Store) => {
  const workspace = modelWorkspace(store);
  return {
    mcpAllowDelete: workspace.mcpAllowDelete,
    helperConfirmPaidGeneration: workspace.helperConfirmPaidGeneration,
  };
};

test('every listed non-read-only MCP operation has valid samples, and missing or mismatched samples fail', async () => {
  const { app } = await mcpApp();
  const world = await createMcpWriteWorld(app.store);
  const resolved = Object.fromEntries(
    Object.entries(MCP_WRITE_SAMPLES).map(([name, build]) => [name, build(world)])
  );
  expect(mcpWriteSampleProblems(MCP_APP_OPERATIONS, MCP_WRITE_SAMPLES, resolved)).toEqual([]);

  const dummyRun = () => ({});
  const writeOp: McpAppOperation = { readOnly: false, chat: 'none', run: dummyRun };
  const readOp: McpAppOperation = { readOnly: true, chat: 'none', run: dummyRun };
  const mixedOp: McpAppOperation = {
    readOnly: false,
    chat: 'none',
    actions: ['read', 'save', 'remove'],
    deletes: ['remove'],
    run: dummyRun,
  };
  const predicateOp: McpAppOperation = {
    readOnly: false,
    chat: 'required',
    deletes: (args) =>
      Array.isArray(args.operations) &&
      args.operations.some(
        (item) => !!item && typeof item === 'object' && (item as { op?: unknown }).op === 'remove'
      ),
    run: dummyRun,
  };

  expect(mcpWriteSampleProblems({ 'demo.write': writeOp }, {})).toEqual([
    expect.stringContaining('Missing MCP write sample for demo.write'),
  ]);
  expect(
    mcpWriteSampleProblems({ 'demo.read': readOp }, { 'demo.read': () => [{ arguments: {} }] })
  ).toEqual([expect.stringContaining('Sample listed for demo.read')]);
  expect(
    mcpWriteSampleProblems(
      { 'demo.mixed': mixedOp },
      { 'demo.mixed': () => [{ arguments: { action: 'save' } }] },
      { 'demo.mixed': [{ arguments: { action: 'save' } }] }
    )
  ).toEqual([expect.stringContaining('add a deletes:true sample for action remove')]);
  expect(
    mcpWriteSampleProblems(
      { 'demo.predicate': predicateOp },
      { 'demo.predicate': () => [{ arguments: { operations: [{ op: 'create' }] } }] },
      { 'demo.predicate': [{ arguments: { operations: [{ op: 'create' }] } }] }
    )
  ).toEqual([expect.stringContaining('add at least one deletes:true sample')]);
});

const WRITABLE_OPERATIONS = Object.entries(MCP_APP_OPERATIONS).filter(
  ([, operation]) => !operation.readOnly
);

for (const [name, operation] of WRITABLE_OPERATIONS) {
  test(`MCP write oracle: ${name} starts no paid work, gates deletes, protects permissions and notifies other tabs`, async () => {
    const build = MCP_WRITE_SAMPLES[name];
    if (!build) throw new Error(`Missing MCP write sample for ${name}`);

    const probe = await mcpApp();
    const probeWorld = await createMcpWriteWorld(probe.app.store);
    const sampleCount = build(probeWorld).length;
    expect(sampleCount).toBeGreaterThan(0);

    for (let index = 0; index < sampleCount; index++) {
      const { app, entry } = await mcpApp();
      const world = await createMcpWriteWorld(app.store);
      const sample: McpWriteSample = build(world)[index]!;
      const label = sample.label ? `${name} (${sample.label})` : name;
      const tab = observeSecondTab(app.store, entry);

      if (sample.deletes === true) {
        expect(permissions(app.store)).toEqual({
          mcpAllowDelete: false,
          helperConfirmPaidGeneration: false,
        });
        const paidBeforeRefusal = paidWorkSnapshot(app.store);
        const changesBeforeRefusal = totalChanges(app.store);
        tab.clear();
        const refused = await callApp(app, name, sample.arguments);
        expect(refused, `${label}: refused when mcpAllowDelete is off`).toMatchObject({
          isError: true,
          value: {
            code: 'MCP_DELETE_DISABLED',
            retryMode: 'never',
            outcome: 'unchanged',
          },
        });
        expect(refused.value.error, `${label}: refusal names setting`).toContain(
          MCP_DELETE_SETTING
        );
        expect(totalChanges(app.store), `${label}: zero DB changes when refused`).toBe(
          changesBeforeRefusal
        );
        expectNoPaidWorkAdded(paidBeforeRefusal, paidWorkSnapshot(app.store), `${label} (refused)`);
        await tick();
        expect(tab.frames(), `${label}: no live frames when refused`).toEqual([]);

        setMcpAllowDelete(app.store, true);
        await tick();
        tab.clear();
      } else {
        expect(operation.deletes).not.toBe(true);
      }

      const permsBefore = permissions(app.store);
      const paidBefore = paidWorkSnapshot(app.store);
      tab.clear();

      const outcome = await callApp(app, name, sample.arguments);
      expect(outcome.isError, `${label}: ${JSON.stringify(outcome.value)}`).toBe(false);
      sample.verify?.(world, outcome.value);
      expectNoPaidWorkAdded(paidBefore, paidWorkSnapshot(app.store), label);
      expect(permissions(app.store), `${label}: permissions untouched`).toEqual(permsBefore);

      await tick();
      const frames = tab.frames();
      expect(
        frames.some((frame) => frame.event === 'chats' || frame.event === 'invalidate'),
        `${label}: second open tab received no chats or invalidate frame (got ${JSON.stringify(frames)})`
      ).toBe(true);
    }
  });
}

test('nested and argument-driven deletes stop module load without a guard and refuse with MCP_DELETE_DISABLED at runtime', async () => {
  const operationsModule = '../server/mcp-app-operations.js';

  for (const [operationName, expectedMarker] of [
    [
      'outline.write',
      /MCP nested delete argument must be guarded by deletes: outline\.write .*operations\[\]\.op=remove/u,
    ],
    [
      'illustration.continuity.save',
      /MCP nested delete argument must be guarded by deletes: illustration\.continuity\.save .*edits\[\]\.remove/u,
    ],
  ] as const) {
    vi.resetModules();
    vi.doMock(operationsModule, async () => {
      const actual =
        await vi.importActual<typeof import('../server/mcp-app-operations.js')>(operationsModule);
      return {
        ...actual,
        MCP_APP_OPERATIONS: {
          ...actual.MCP_APP_OPERATIONS,
          [operationName]: { readOnly: false, chat: 'required', run: () => ({}) },
        },
      };
    });
    try {
      await expect(import('../server/mcp-tools.js')).rejects.toThrow(expectedMarker);
    } finally {
      vi.doUnmock(operationsModule);
      vi.resetModules();
    }
  }

  const outlineSpy = vi.fn(() => ({ applied: true }));
  const renameSpy = vi.fn(() => ({ renamed: true }));
  vi.resetModules();
  vi.doMock(operationsModule, async () => {
    const actual =
      await vi.importActual<typeof import('../server/mcp-app-operations.js')>(operationsModule);
    return {
      ...actual,
      MCP_APP_OPERATIONS: {
        ...actual.MCP_APP_OPERATIONS,
        'outline.write': {
          readOnly: false,
          chat: 'required',
          deletes: (args: Record<string, unknown>) =>
            Array.isArray(args.operations) &&
            args.operations.some(
              (item: unknown) =>
                !!item && typeof item === 'object' && (item as { op?: unknown }).op === 'remove'
            ),
          run: outlineSpy,
        },
        'chat.rename': {
          ...actual.MCP_APP_OPERATIONS['chat.rename']!,
          deletes: (args: Record<string, unknown>) => args.title === 'WIPE',
          run: renameSpy,
        },
      },
    };
  });
  try {
    const tools = await import('../server/mcp-tools.js');
    const { app } = await mcpApp();
    const world = await createMcpWriteWorld(app.store);
    const ports = {
      store: app.store,
      signal: new AbortController().signal,
      chatChanged: () => {},
      chatDeleted: () => {},
      sceneChanged: () => {},
    };
    const exec = async (name: string, args: Record<string, unknown>) => {
      const result = await tools.executeMcpTool('app_call', { name, arguments: args }, ports);
      const first = result.content[0]!;
      if (first.type !== 'text') throw new Error(`Expected text MCP content, got ${first.type}`);
      return { isError: result.isError === true, value: JSON.parse(first.text) };
    };

    const changesBefore = totalChanges(app.store);
    const refusedNested = await exec('outline.write', {
      chatId: world.chat.id,
      operations: [{ op: 'remove', id: 'plan-1', expectedRevision: 1 }],
    });
    expect(refusedNested).toMatchObject({
      isError: true,
      value: { code: 'MCP_DELETE_DISABLED', retryMode: 'never', outcome: 'unchanged' },
    });
    expect(refusedNested.value.error).toContain(MCP_DELETE_SETTING);
    expect(outlineSpy).not.toHaveBeenCalled();
    expect(totalChanges(app.store)).toBe(changesBefore);

    const allowedNested = await exec('outline.write', {
      chatId: world.chat.id,
      operations: [{ op: 'create', ref: 'a', kind: 'event', title: 'Opening', summary: 'Harbor' }],
    });
    expect(allowedNested.isError, JSON.stringify(allowedNested.value)).toBe(false);
    expect(outlineSpy).toHaveBeenCalledOnce();

    const changesBeforeArg = totalChanges(app.store);
    const refusedArg = await exec('chat.rename', {
      chatId: world.chat.id,
      title: 'WIPE',
      expectedRevision: world.chat.titleRevision ?? 0,
    });
    expect(refusedArg).toMatchObject({
      isError: true,
      value: { code: 'MCP_DELETE_DISABLED', retryMode: 'never', outcome: 'unchanged' },
    });
    expect(refusedArg.value.error).toContain(MCP_DELETE_SETTING);
    expect(renameSpy).not.toHaveBeenCalled();
    expect(totalChanges(app.store)).toBe(changesBeforeArg);

    const allowedArg = await exec('chat.rename', {
      chatId: world.chat.id,
      title: 'Keep',
      expectedRevision: world.chat.titleRevision ?? 0,
    });
    expect(allowedArg.isError, JSON.stringify(allowedArg.value)).toBe(false);
    expect(renameSpy).toHaveBeenCalledOnce();

    setMcpAllowDelete(app.store, true);
    const permittedNested = await exec('outline.write', {
      chatId: world.chat.id,
      operations: [{ op: 'remove', id: 'plan-1', expectedRevision: 1 }],
    });
    expect(permittedNested.isError, JSON.stringify(permittedNested.value)).toBe(false);
    expect(outlineSpy).toHaveBeenCalledTimes(2);

    const permittedArg = await exec('chat.rename', {
      chatId: world.chat.id,
      title: 'WIPE',
      expectedRevision: world.chat.titleRevision ?? 0,
    });
    expect(permittedArg.isError, JSON.stringify(permittedArg.value)).toBe(false);
    expect(renameSpy).toHaveBeenCalledTimes(2);
  } finally {
    vi.doUnmock(operationsModule);
    vi.resetModules();
  }
});

test('MCP cannot flip mcpAllowDelete or helperConfirmPaidGeneration through prompt-workspace writes', async () => {
  const { app } = await mcpApp();
  const store = app.store;
  const editable = editableResource('prompt-workspace', promptWorkspace(store));

  for (const field of ['mcpAllowDelete', 'helperConfirmPaidGeneration'] as const) {
    const saved = await callApp(app, 'resource.save', {
      kind: 'prompt-workspace',
      expectedRevision: promptWorkspace(store).revision,
      model: { ...editable, [field]: true },
    });
    expect(saved, `resource.save ${field}`).toMatchObject({
      isError: true,
      value: { code: 'INVALID_REQUEST' },
    });

    const patched = await callMcp(app, 'resource_patch', {
      kind: 'prompt-workspace',
      id: 'current',
      expectedRevision: promptWorkspace(store).revision,
      changes: [{ op: 'set', path: `/${field}`, value: true }],
    });
    expect(patched, `resource_patch ${field}`).toMatchObject({
      isError: true,
      value: { code: 'INVALID_ARGUMENTS' },
    });
  }

  expect(permissions(store)).toEqual({
    mcpAllowDelete: false,
    helperConfirmPaidGeneration: false,
  });
});

test('MCP translation edits queue no illustration placement jobs, while HTTP translation edits still do', async () => {
  const mcpSide = await mcpApp();
  const mcpWorld = await createMcpWriteWorld(mcpSide.app.store);
  const beforeJobs = paidWorkSnapshot(mcpSide.app.store).illustrationJobs;

  const patched = await callApp(mcpSide.app, 'scene.patch', {
    ...mcpWorld.sceneTarget(mcpWorld.source.id, 'translation'),
    changes: [{ oldText: '등불이 흔들렸다', newText: '등불이 천천히 흔들렸다' }],
  });
  expect(patched.isError, JSON.stringify(patched.value)).toBe(false);
  expect(latestTranslation(mcpSide.app.store, mcpWorld.source.id)?.result?.text).toContain(
    '등불이 천천히 흔들렸다'
  );
  expect(queuedIllustrations(mcpSide.app.store)).toEqual([]);
  expect(paidWorkSnapshot(mcpSide.app.store).illustrationJobs).toEqual(beforeJobs);

  const batch = await callApp(mcpSide.app, 'scene.patchMany', {
    chatId: mcpWorld.chat.id,
    items: [
      {
        ...mcpWorld.sceneTarget(mcpWorld.source.id, 'translation'),
        changes: [{ oldText: '부두에 미라가 서 있었다', newText: '부두 난간에 미라가 서 있었다' }],
      },
    ],
  });
  expect(batch.isError, JSON.stringify(batch.value)).toBe(false);
  expect(queuedIllustrations(mcpSide.app.store)).toEqual([]);
  expect(paidWorkSnapshot(mcpSide.app.store).illustrationJobs).toEqual(beforeJobs);

  const httpSide = await mcpApp({ selfHost: false });
  const httpWorld = await createMcpWriteWorld(httpSide.app.store);
  const httpBeforeJobs = paidWorkSnapshot(httpSide.app.store).illustrationJobs;
  const translation = httpWorld.sceneTarget(httpWorld.source.id, 'translation');
  const edited = await httpSide.app.inject({
    method: 'PUT',
    url: `/api/sources/${httpWorld.source.id}/translation`,
    payload: {
      text: '강 위에 등불이 흔들렸다.\n\n미라가 부두를 바라보았다.',
      expectedRevision: translation.expectedRevision,
      expectedSourceHash: translation.expectedSourceHash,
      expectedTextHash: translation.expectedTextHash,
    },
  });
  expect(edited.statusCode, edited.body).toBe(200);
  const addedPlacementJobs = [...paidWorkSnapshot(httpSide.app.store).illustrationJobs].filter(
    (id) => !httpBeforeJobs.has(id)
  );
  expect(addedPlacementJobs.length).toBeGreaterThanOrEqual(1);
  const addedTasks = addedPlacementJobs.map((id) =>
    String(
      (
        httpSide.app.store.db
          .prepare("SELECT json_extract(input, '$.task') AS task FROM illustration_jobs WHERE id=?")
          .get(id) as { task: string }
      ).task
    )
  );
  expect(addedTasks).toContain('placement');
});

for (const mode of ['translation-patch', 'original-patch', 'restore'] as const) {
  test(`MCP ${mode} aborts a running translation job immediately without queueing placement`, async () => {
    const { app } = await mcpApp({ selfHost: false });
    const world = await createMcpWriteWorld(app.store);
    const connection = app.store.product.connection({
      title: 'Synthetic translator',
      protocol: 'fixture-sse-v1',
      endpoint: 'http://127.0.0.1:9',
      enabled: true,
    });
    const model = app.store.product.model({
      title: 'Synthetic translator',
      connectionId: connection.id,
      modelId: 'fixture-translator',
      temperature: null,
      maxOutputTokens: 1024,
      inputTokenLimit: 128000,
    });
    const current = modelWorkspace(app.store);
    updateModelWorkspace(app.store, {
      expectedRevision: current.revision,
      routes: { ...current.routes, main: { id: model.id }, translation: { id: model.id } },
      translationPolicy: current.translationPolicy,
    });

    let activeSignal: AbortSignal | undefined;
    vi.spyOn(transport, 'executeProvider').mockImplementation(
      async (_connection, request, options) => {
        expect(request.role).toBe('translation');
        options.beforeTurn?.();
        activeSignal = options.signal;
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), {
            once: true,
          });
        });
      }
    );

    const started = await app.inject({
      method: 'POST',
      url: `/api/sources/${world.source.id}/retranslate`,
      payload: {},
    });
    expect(started.statusCode, started.body).toBe(200);
    const pending = started.json<{ id: string }>();
    await vi.waitFor(() => expect(activeSignal).toBeDefined(), { timeout: 3000 });

    const beforeIllustrations = paidWorkSnapshot(app.store).illustrationJobs;
    const response =
      mode === 'translation-patch'
        ? await callApp(
            app,
            'scene.patch',
            {
              ...world.sceneTarget(world.source.id, 'translation'),
              text: '직접 다듬어 저장한 번역문.',
            },
            '127.0.0.1'
          )
        : mode === 'original-patch'
          ? await callApp(
              app,
              'scene.patch',
              {
                ...world.sceneTarget(world.source.id, 'original'),
                changes: [{ oldText: 'quiet river', newText: 'calm river' }],
              },
              '127.0.0.1'
            )
          : await callApp(
              app,
              'scene.restore',
              {
                ...world.sceneTarget(world.source.id, 'original'),
                versionRevision: 0,
              },
              '127.0.0.1'
            );

    expect(response.isError, JSON.stringify(response.value)).toBe(false);
    expect(activeSignal!.aborted).toBe(true);
    expect(app.store.job(pending.id).status).toBe(
      mode === 'translation-patch' ? 'cancelled' : 'stale'
    );
    expect(queuedIllustrations(app.store)).toEqual([]);
    expect(paidWorkSnapshot(app.store).illustrationJobs).toEqual(beforeIllustrations);
    if (mode === 'translation-patch')
      expect(latestTranslation(app.store, world.source.id)?.result?.text).toBe(
        '직접 다듬어 저장한 번역문.'
      );
    else if (mode === 'original-patch')
      expect(app.store.source(world.source.id).text).toContain('calm river');
    else expect(app.store.source(world.source.id).text).toContain('Earlier draft by the harbor.');
  });
}

test('MCP scene writes keep revision/hash guards, <a2ui> compilation/restore, and patchMany atomicity', async () => {
  const { app, entry } = await mcpApp();
  const world = await createMcpWriteWorld(app.store);
  const tab = observeSecondTab(app.store, entry);

  const target = world.sceneTarget(world.source.id, 'original');
  const staleRevision = await callApp(app, 'scene.patch', {
    ...target,
    expectedRevision: Number(target.expectedRevision) + 1,
    changes: [{ oldText: 'quiet river', newText: 'changed' }],
  });
  expect(staleRevision).toMatchObject({ isError: true, value: { code: 'REVISION_CONFLICT' } });

  const staleHash = await callApp(app, 'scene.patch', {
    ...target,
    expectedTextHash: '0'.repeat(64),
    changes: [{ oldText: 'quiet river', newText: 'changed' }],
  });
  expect(staleHash).toMatchObject({ isError: true, value: { code: 'REVISION_CONFLICT' } });

  const compiled = await callApp(app, 'scene.patch', {
    ...target,
    text: 'A lantern swung above the river.\n\n<a2ui>root = Text("Harbor bulletin")</a2ui>',
  });
  expect(compiled.isError, JSON.stringify(compiled.value)).toBe(false);
  const storedCompiled = app.store.source(world.source.id).text;
  expect(storedCompiled).toContain('```uimori-ui');
  expect(storedCompiled).not.toContain('<a2ui>root = Text("Harbor bulletin")</a2ui>');

  const failedUi = await callApp(app, 'scene.patch', {
    ...world.sceneTarget(world.source.id, 'original'),
    text: 'Plain scene text.\n\n<a2ui>root = Text("Muted", tone="muted")</a2ui>',
  });
  expect(failedUi.isError, JSON.stringify(failedUi.value)).toBe(false);
  expect(failedUi.value.storyUiFailures?.length).toBeGreaterThan(0);

  const restored = await callApp(app, 'scene.restore', {
    ...world.sceneTarget(world.source.id, 'original'),
    versionRevision: Number(compiled.value.revision),
  });
  expect(restored.isError, JSON.stringify(restored.value)).toBe(false);
  expect(app.store.source(world.source.id).text).toBe(storedCompiled);

  const beforeFirst = app.store.source(world.source.id).text;
  const beforeSecond = app.store.source(world.secondSource.id).text;
  await tick();
  tab.clear();
  const atomicFailure = await callApp(app, 'scene.patchMany', {
    chatId: world.chat.id,
    items: [
      {
        ...world.sceneTarget(world.source.id, 'original'),
        changes: [{ oldText: 'A lantern swung', newText: 'A bell rang' }],
      },
      {
        ...world.sceneTarget(world.secondSource.id, 'original'),
        expectedTextHash: 'f'.repeat(64),
        changes: [{ oldText: 'old harbor', newText: 'new harbor' }],
      },
    ],
  });
  expect(atomicFailure).toMatchObject({ isError: true, value: { code: 'REVISION_CONFLICT' } });
  expect(app.store.source(world.source.id).text).toBe(beforeFirst);
  expect(app.store.source(world.secondSource.id).text).toBe(beforeSecond);
  await tick();
  expect(tab.frames()).toEqual([]);
});
