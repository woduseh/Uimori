import { get, type IncomingMessage } from 'node:http';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { editableResource } from '../core/resource-editing.js';
import * as transport from '../core/transport.js';
import { createApp, type App } from '../server/app.js';
import { queuedIllustrations } from '../server/illustrations.js';
import { agentPermissions, updateAgentPermissions } from '../server/agent-permissions.js';
import { MCP_APP_OPERATIONS, type McpAppOperation } from '../server/mcp-app-operations.js';
import { MCP_DELETE_SETTING, MCP_SETTINGS_MENU } from '../server/mcp-tools.js';
import {
  modelWorkspace,
  promptWorkspace,
  updateModelWorkspace,
} from '../server/prompt-workspace.js';
import { latestTranslation } from '../server/source-editing.js';
import { Store } from '../server/store.js';
import {
  bindMcpWriteWorld,
  MCP_WRITE_SAMPLES,
  mcpWriteSampleProblems,
  seedMcpWriteWorld,
  type ExpectedLiveFrame,
  type McpWriteSample,
  type McpWriteSeed,
  type McpWriteWorld,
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

let templateDirectory = '';
let templateDbPath = '';
let templateSeed!: McpWriteSeed;

beforeAll(async () => {
  templateDirectory = mkdtempSync(join(tmpdir(), 'uimori-mcp-oracle-seed-'));
  templateDbPath = join(templateDirectory, 'template.sqlite');
  const store = new Store(templateDbPath);
  try {
    templateSeed = await seedMcpWriteWorld(store);
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
  } finally {
    store.close();
  }
});

afterAll(() => {
  if (templateDirectory) rmSync(templateDirectory, { recursive: true, force: true });
});

const owned: { app: App; directory: string; streams: AbortController[] }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const item of owned.splice(0).reverse()) {
    for (const stream of item.streams) stream.abort();
    await item.app.close();
    rmSync(item.directory, { recursive: true, force: true });
  }
});

let nextId = 1;
async function openSeededApp(options: { selfHost?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-mcp-oracle-'));
  const dbPath = join(directory, 'app.sqlite');
  copyFileSync(templateDbPath, dbPath);
  const app = await createApp({
    dbPath,
    buildId: 'synthetic-mcp-oracle',
    mcpToken,
    ...(options.selfHost === false ? { testMode: true } : { accessToken, publicOrigin: origin }),
  });
  const entry = { app, directory, streams: [] as AbortController[] };
  owned.push(entry);
  return { app, entry, world: bindMcpWriteWorld(app.store, templateSeed) };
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

type StreamFrame = { event: string; data: Record<string, unknown> };

function parseSseFrames(buffer: string): StreamFrame[] {
  const parts = buffer.split('\n\n');
  parts.pop();
  const frames: StreamFrame[] = [];
  for (const part of parts) {
    if (!part || part.startsWith(':')) continue;
    const lines = part.split('\n');
    const field = (key: string) =>
      lines.find((line) => line.startsWith(`${key}: `))?.slice(key.length + 2);
    const event = field('event') ?? 'message';
    if (event === 'keepalive') continue;
    const raw = field('data');
    if (!raw) continue;
    frames.push({ event, data: JSON.parse(raw) as Record<string, unknown> });
  }
  return frames;
}

function matchesExpectedFrame(actual: StreamFrame, expected: ExpectedLiveFrame): boolean {
  if (actual.event !== expected.event) return false;
  if (expected.event === 'invalidate') return actual.data.name === expected.name;
  if (expected.event === 'chats')
    return (
      actual.data.kind === expected.kind &&
      (expected.chatId === undefined || actual.data.chatId === expected.chatId)
    );
  return (
    actual.data.kind === expected.kind &&
    (expected.entityId === undefined || actual.data.entityId === expected.entityId)
  );
}

async function openEventStream(app: App, entry: (typeof owned)[number], chatId?: string) {
  const session = await app.inject({
    method: 'POST',
    url: '/api/session',
    headers: { host, origin },
    payload: { token: accessToken },
  });
  expect(session.statusCode, session.body).toBe(200);
  const headers = { host, origin, cookie: String(session.headers['set-cookie']) };
  const address = new URL(await app.listen({ host: '127.0.0.1', port: 0 }));
  const controller = new AbortController();
  entry.streams.push(controller);
  const path = chatId ? `/api/events?chat=${encodeURIComponent(chatId)}` : '/api/events';
  const response = await new Promise<IncomingMessage>((resolve, reject) =>
    get(
      { host: address.hostname, port: address.port, path, headers, signal: controller.signal },
      resolve
    ).on('error', reject)
  );
  expect(response.statusCode).toBe(200);
  response.setEncoding('utf8');
  let received = '';
  const listeners = new Set<() => void>();
  const wake = () => {
    for (const listener of [...listeners]) listener();
  };
  response.on('data', (chunk: string) => {
    received += chunk;
    wake();
  });
  response.on('end', wake);
  const frames = () => parseSseFrames(received);
  const waitUntil = (predicate: () => boolean, timeoutMs: number, description: string) =>
    new Promise<void>((resolve, reject) => {
      if (predicate()) return resolve();
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error(`${description} (received: ${JSON.stringify(frames())})`));
      }, timeoutMs);
      const check = () => {
        if (!predicate()) return;
        clearTimeout(timer);
        listeners.delete(check);
        resolve();
      };
      listeners.add(check);
    });
  await waitUntil(
    () =>
      frames().some((frame) => frame.event === 'live') &&
      (!chatId ||
        frames().some((frame) => frame.event === 'message' && frame.data.kind === 'snapshot')),
    2000,
    'initial /api/events handshake did not arrive'
  );
  return {
    count: () => frames().length,
    since: (start: number) => frames().slice(start),
    waitForFrames: (expected: ExpectedLiveFrame[], start: number, timeoutMs = 2000) =>
      waitUntil(
        () => {
          const seen = frames().slice(start);
          return expected.every((want) => seen.some((frame) => matchesExpectedFrame(frame, want)));
        },
        timeoutMs,
        `expected frames ${JSON.stringify(expected)} did not arrive on ${path}`
      ),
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

const permissions = (store: Store) => agentPermissions(store.db);
const setPermissions = updateAgentPermissions;
const PERMISSIONS_CHANGED: ExpectedLiveFrame[] = [
  { event: 'invalidate', name: 'agent-permissions' },
];

const ALL_PERMISSION_STATES = [
  { mcpAllowDelete: false, helperConfirmPaidGeneration: false },
  { mcpAllowDelete: false, helperConfirmPaidGeneration: true },
  { mcpAllowDelete: true, helperConfirmPaidGeneration: false },
  { mcpAllowDelete: true, helperConfirmPaidGeneration: true },
] as const;

const LIVE_EXCEPTIONS: Readonly<
  Record<string, { reason: string; stillEmits: (world: McpWriteWorld) => ExpectedLiveFrame[] }>
> = {
  'chat.rename': {
    reason:
      'Pre-existing backlog: renameChat emits chat.title.manual for the open chat and helper list, not invalidate:chats for the chat list sidebar.',
    stillEmits: (world) => [
      { event: 'message', kind: 'chat.title.manual', entityId: world.chat.id },
    ],
  },
};
const LIVE_EXCEPTION_NAMES = new Set(Object.keys(LIVE_EXCEPTIONS));

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

test('every listed non-read-only MCP operation has valid samples, and missing or unexempted samples fail', async () => {
  const { world } = await openSeededApp();
  const resolved = Object.fromEntries(
    Object.entries(MCP_WRITE_SAMPLES).map(([name, build]) => [name, build(world)])
  );
  expect(
    mcpWriteSampleProblems(MCP_APP_OPERATIONS, MCP_WRITE_SAMPLES, resolved, LIVE_EXCEPTION_NAMES)
  ).toEqual([]);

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
  const baseSample = (overrides: Partial<McpWriteSample> = {}): McpWriteSample => ({
    state: 'demo state',
    arguments: {},
    expectFrames: [{ event: 'invalidate', name: 'resources' }],
    verify: () => {},
    ...overrides,
  });

  expect(mcpWriteSampleProblems({ 'demo.write': writeOp }, {})).toEqual([
    expect.stringContaining('Missing MCP write sample for demo.write'),
  ]);
  expect(
    mcpWriteSampleProblems({ 'demo.read': readOp }, { 'demo.read': () => [baseSample()] })
  ).toEqual([expect.stringContaining('Sample listed for demo.read')]);
  expect(
    mcpWriteSampleProblems(
      { 'demo.mixed': mixedOp },
      { 'demo.mixed': () => [baseSample({ arguments: { action: 'save' } })] },
      { 'demo.mixed': [baseSample({ arguments: { action: 'save' } })] }
    )
  ).toEqual([expect.stringContaining('add a deletes:true sample for action remove')]);
  expect(
    mcpWriteSampleProblems(
      { 'demo.predicate': predicateOp },
      { 'demo.predicate': () => [baseSample({ arguments: { operations: [{ op: 'create' }] } })] },
      { 'demo.predicate': [baseSample({ arguments: { operations: [{ op: 'create' }] } })] }
    )
  ).toEqual([expect.stringContaining('add at least one deletes:true sample')]);
  expect(
    mcpWriteSampleProblems(
      { 'font.delete': { ...writeOp, deletes: true }, 'chat.rename': writeOp },
      {
        'font.delete': () => [baseSample({ deletes: true, expectFrames: undefined })],
        'chat.rename': () => [baseSample({ expectFrames: undefined })],
      },
      {
        'font.delete': [baseSample({ deletes: true, expectFrames: undefined })],
        'chat.rename': [baseSample({ expectFrames: undefined })],
      },
      LIVE_EXCEPTION_NAMES
    )
  ).toEqual([
    expect.stringContaining(
      'font.delete: declare expectFrames naming the frame the screen subscribes to'
    ),
  ]);
  expect(
    mcpWriteSampleProblems(
      { 'demo.write': writeOp },
      { 'demo.write': () => [baseSample()] },
      { 'demo.write': [baseSample()] },
      new Set(['demo.write', 'ghost.op'])
    )
  ).toEqual([
    expect.stringContaining('Live exception listed for ghost.op'),
    expect.stringContaining('remove demo.write from LIVE_EXCEPTIONS'),
  ]);
});

test('the real /api/events live check fails on a wrong invalidation frame or a wrong entityId', async () => {
  const { app, entry, world } = await openSeededApp();
  const stream = await openEventStream(app, entry, world.chat.id);
  const start = stream.count();
  app.store.invalidated('activity');
  await expect(
    stream.waitForFrames([{ event: 'invalidate', name: 'resources' }], start, 80)
  ).rejects.toThrow(/expected frames.*resources.*did not arrive/u);

  const beforeEvent = stream.count();
  app.store.event(world.chat.id, 'job.completed', world.source.id);
  const storedTranslationId = latestTranslation(app.store, world.source.id)!.id;
  await expect(
    stream.waitForFrames(
      [{ event: 'message', kind: 'job.completed', entityId: storedTranslationId }],
      beforeEvent,
      80
    )
  ).rejects.toThrow(/expected frames.*job\.completed.*did not arrive/u);
});

const WRITABLE_OPERATIONS = Object.entries(MCP_APP_OPERATIONS).filter(
  ([, operation]) => !operation.readOnly
);

for (const [name, operation] of WRITABLE_OPERATIONS) {
  test(`MCP write oracle: ${name} starts no paid work, gates deletes, preserves permissions and emits subscribed frames`, async () => {
    const build = MCP_WRITE_SAMPLES[name];
    if (!build) throw new Error(`Missing MCP write sample for ${name}`);

    const first = await openSeededApp();
    const initialSamples = build(first.world);
    expect(initialSamples.length).toBeGreaterThan(0);

    for (let index = 0; index < initialSamples.length; index++) {
      const { app, entry, world } = index === 0 ? first : await openSeededApp();
      const sample = index === 0 ? initialSamples[0]! : build(world)[index]!;
      const label = sample.label ? `${name} (${sample.label})` : name;
      const stream = await openEventStream(app, entry, sample.chatStream);

      if (sample.deletes === true) {
        for (const refusedState of ALL_PERMISSION_STATES.filter((state) => !state.mcpAllowDelete)) {
          const beforeOwnerChange = stream.count();
          setPermissions(app.store, refusedState);
          await stream.waitForFrames(PERMISSIONS_CHANGED, beforeOwnerChange);
          const paidBeforeRefusal = paidWorkSnapshot(app.store);
          const changesBeforeRefusal = totalChanges(app.store);
          const beforeRefusal = stream.count();
          const refused = await callApp(app, name, sample.arguments);
          expect(
            refused,
            `${label} (${JSON.stringify(refusedState)}): refused when mcpAllowDelete is off`
          ).toMatchObject({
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
          expect(refused.value.error, `${label}: refusal names settings menu`).toContain(
            MCP_SETTINGS_MENU
          );
          expect(totalChanges(app.store), `${label}: zero DB changes when refused`).toBe(
            changesBeforeRefusal
          );
          expect(permissions(app.store), `${label}: permissions untouched on refusal`).toEqual(
            refusedState
          );
          expectNoPaidWorkAdded(
            paidBeforeRefusal,
            paidWorkSnapshot(app.store),
            `${label} (refused)`
          );
          await settle();
          expect(stream.since(beforeRefusal), `${label}: no live frames when refused`).toEqual([]);
        }

        const beforeOwnerChange = stream.count();
        setPermissions(app.store, { mcpAllowDelete: true, helperConfirmPaidGeneration: true });
        await stream.waitForFrames(PERMISSIONS_CHANGED, beforeOwnerChange);
      } else {
        expect(operation.deletes).not.toBe(true);
      }

      const permsBefore = permissions(app.store);
      const paidBefore = paidWorkSnapshot(app.store);
      const beforeWrite = stream.count();

      const outcome = await callApp(app, name, sample.arguments);
      expect(outcome.isError, `${label}: ${JSON.stringify(outcome.value)}`).toBe(false);
      sample.verify(world, outcome.value);
      expectNoPaidWorkAdded(paidBefore, paidWorkSnapshot(app.store), label);
      expect(permissions(app.store), `${label}: permissions untouched`).toEqual(permsBefore);
      const expectedFrames =
        typeof sample.expectFrames === 'function'
          ? sample.expectFrames(world, outcome.value)
          : (sample.expectFrames ?? LIVE_EXCEPTIONS[name]!.stillEmits(world));
      expect(expectedFrames.length, `${label}: expected live frames`).toBeGreaterThan(0);
      await stream.waitForFrames(expectedFrames, beforeWrite);

      const remainingPermissionStates =
        sample.deletes === true
          ? ALL_PERMISSION_STATES.filter(
              (state) => state.mcpAllowDelete && !state.helperConfirmPaidGeneration
            )
          : ALL_PERMISSION_STATES.slice(-1);
      for (const state of remainingPermissionStates) {
        const repeatApp = await openSeededApp();
        setPermissions(repeatApp.app.store, state);
        const repeatSample = build(repeatApp.world)[index]!;
        const repeat = await callApp(repeatApp.app, name, repeatSample.arguments);
        expect(
          repeat.isError,
          `${label} (${JSON.stringify(state)}): ${JSON.stringify(repeat.value)}`
        ).toBe(false);
        repeatSample.verify(repeatApp.world, repeat.value);
        expect(
          permissions(repeatApp.app.store),
          `${label}: permissions preserved for ${JSON.stringify(state)}`
        ).toEqual(state);
      }
    }
  });
}

test('action.const, nested, and argument-driven deletes stop module load without a guard and refuse with MCP_DELETE_DISABLED at runtime', async () => {
  const operationsModule = '../server/mcp-app-operations.js';
  const helperAppToolsModule = '../server/helper-app-tools.js';

  vi.resetModules();
  vi.doMock(helperAppToolsModule, async () => {
    const actual =
      await vi.importActual<typeof import('../server/helper-app-tools.js')>(helperAppToolsModule);
    return {
      ...actual,
      HELPER_APP_TOOLS: actual.HELPER_APP_TOOLS.map((tool) => {
        if (tool.name !== 'library.organize') return tool;
        const schema = structuredClone(tool.inputSchema) as {
          properties: Record<string, unknown>;
        };
        schema.properties.action = { type: 'string', const: 'delete-folder' };
        return { ...tool, inputSchema: schema };
      }),
    };
  });
  vi.doMock(operationsModule, async () => {
    const actual =
      await vi.importActual<typeof import('../server/mcp-app-operations.js')>(operationsModule);
    const {
      actions: _actions,
      deletes: _deletes,
      ...organize
    } = actual.MCP_APP_OPERATIONS['library.organize']!;
    return {
      ...actual,
      MCP_APP_OPERATIONS: {
        ...actual.MCP_APP_OPERATIONS,
        'library.organize': organize,
      },
    };
  });
  try {
    await expect(import('../server/mcp-tools.js')).rejects.toThrow(
      /MCP delete action must be listed under deletes: library\.organize delete-folder/u
    );
  } finally {
    vi.doUnmock(operationsModule);
    vi.resetModules();
  }
  vi.doMock(operationsModule, async () => {
    const actual =
      await vi.importActual<typeof import('../server/mcp-app-operations.js')>(operationsModule);
    const { actions: _actions, ...organize } = actual.MCP_APP_OPERATIONS['library.organize']!;
    return {
      ...actual,
      MCP_APP_OPERATIONS: {
        ...actual.MCP_APP_OPERATIONS,
        'library.organize': { ...organize, deletes: ['delete-folder'] },
      },
    };
  });
  try {
    const tools = await import('../server/mcp-tools.js');
    const { app, world } = await openSeededApp();
    const result = await tools.executeMcpTool(
      'app_call',
      {
        name: 'library.organize',
        arguments: {
          action: 'delete-folder',
          body: {
            expectedRevision: app.store.libraryOrganization.snapshot().revision,
            category: 'bot',
            folderId: world.folder.id,
          },
        },
      },
      {
        store: app.store,
        signal: new AbortController().signal,
        chatChanged: () => {},
        chatDeleted: () => {},
        sceneChanged: () => {},
      }
    );
    const first = result.content[0]!;
    if (first.type !== 'text') throw new Error(`Expected text MCP content, got ${first.type}`);
    expect(result.isError).toBe(true);
    expect(JSON.parse(first.text)).toMatchObject({
      code: 'MCP_DELETE_DISABLED',
      retryMode: 'never',
      outcome: 'unchanged',
    });
    expect(
      app.store.libraryOrganization.snapshot().folders.some((item) => item.id === world.folder.id)
    ).toBe(true);
  } finally {
    vi.doUnmock(operationsModule);
    vi.doUnmock(helperAppToolsModule);
    vi.resetModules();
  }

  for (const [label, mutatedSchema, expectedError] of [
    [
      'action.allOf',
      (schema: Record<string, unknown>) => {
        (schema.properties as Record<string, unknown>).action = {
          allOf: [{ type: 'string', const: 'delete-folder' }],
        };
      },
      /MCP action schema is unsupported: library\.organize \(allOf\)/u,
    ],
    [
      'action.$ref',
      (schema: Record<string, unknown>) => {
        schema.$defs = { action: { type: 'string', const: 'delete-folder' } };
        (schema.properties as Record<string, unknown>).action = { $ref: '#/$defs/action' };
      },
      /MCP action schema is unsupported: library\.organize \(\$ref\)/u,
    ],
    [
      'action.anyOf',
      (schema: Record<string, unknown>) => {
        (schema.properties as Record<string, unknown>).action = {
          anyOf: [{ const: 'read' }, { const: 'delete-folder' }],
        };
      },
      /MCP action schema is unsupported: library\.organize \(anyOf\)/u,
    ],
    [
      'nested.$ref',
      (schema: Record<string, unknown>) => {
        schema.$defs = { body: { type: 'object', properties: { remove: { type: 'boolean' } } } };
        (schema.properties as Record<string, unknown>).action = { type: 'string', const: 'read' };
        (schema.properties as Record<string, unknown>).body = { $ref: '#/$defs/body' };
      },
      /MCP schema form is unsupported by delete guard: library\.organize body \(\$ref\)/u,
    ],
    [
      'nested.allOf',
      (schema: Record<string, unknown>) => {
        (schema.properties as Record<string, unknown>).action = { type: 'string', const: 'read' };
        (schema.properties as Record<string, unknown>).body = {
          allOf: [{ type: 'object', properties: { remove: { type: 'boolean' } } }],
        };
      },
      /MCP schema form is unsupported by delete guard: library\.organize body \(allOf\)/u,
    ],
  ] as const) {
    vi.resetModules();
    vi.doMock(helperAppToolsModule, async () => {
      const actual =
        await vi.importActual<typeof import('../server/helper-app-tools.js')>(helperAppToolsModule);
      return {
        ...actual,
        HELPER_APP_TOOLS: actual.HELPER_APP_TOOLS.map((tool) => {
          if (tool.name !== 'library.organize') return tool;
          const schema = structuredClone(tool.inputSchema) as Record<string, unknown>;
          mutatedSchema(schema);
          return { ...tool, inputSchema: schema };
        }),
      };
    });
    vi.doMock(operationsModule, async () => {
      const actual =
        await vi.importActual<typeof import('../server/mcp-app-operations.js')>(operationsModule);
      const {
        actions: _actions,
        deletes: _deletes,
        ...organize
      } = actual.MCP_APP_OPERATIONS['library.organize']!;
      return {
        ...actual,
        MCP_APP_OPERATIONS: {
          ...actual.MCP_APP_OPERATIONS,
          'library.organize': organize,
        },
      };
    });
    try {
      await expect(import('../server/mcp-tools.js'), label).rejects.toThrow(expectedError);
    } finally {
      vi.doUnmock(operationsModule);
      vi.doUnmock(helperAppToolsModule);
      vi.resetModules();
    }
  }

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
    const { app, world } = await openSeededApp();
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

    setPermissions(app.store, { mcpAllowDelete: true });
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

test('MCP cannot flip mcpAllowDelete or helperConfirmPaidGeneration from any permission combination', async () => {
  const { app } = await openSeededApp();
  const store = app.store;

  for (const initial of ALL_PERMISSION_STATES) {
    setPermissions(store, initial);
    const editable = editableResource('prompt-workspace', promptWorkspace(store));
    for (const field of ['mcpAllowDelete', 'helperConfirmPaidGeneration'] as const) {
      const saved = await callApp(app, 'resource.save', {
        kind: 'prompt-workspace',
        expectedRevision: promptWorkspace(store).revision,
        model: { ...editable, [field]: !initial[field] },
      });
      expect(saved, `resource.save ${field} (${JSON.stringify(initial)})`).toMatchObject({
        isError: true,
        value: { code: 'INVALID_REQUEST' },
      });

      const patched = await callMcp(app, 'resource_patch', {
        kind: 'prompt-workspace',
        id: 'current',
        expectedRevision: promptWorkspace(store).revision,
        changes: [{ op: 'set', path: `/${field}`, value: !initial[field] }],
      });
      expect(patched, `resource_patch ${field} (${JSON.stringify(initial)})`).toMatchObject({
        isError: true,
        value: { code: 'INVALID_ARGUMENTS' },
      });
    }
    const overHttp = await app.inject({
      method: 'PUT',
      url: '/api/agent-permissions',
      headers: { ...bearer, origin },
      payload: { mcpAllowDelete: !initial.mcpAllowDelete },
    });
    expect(overHttp.statusCode, `MCP token on the settings endpoint`).toBe(401);
    expect(permissions(store)).toEqual(initial);
  }
});

test('MCP translation edits queue no placement at save time, while HTTP translation edits still do', async () => {
  const mcpSide = await openSeededApp();
  const beforeJobs = paidWorkSnapshot(mcpSide.app.store).illustrationJobs;

  const patched = await callApp(mcpSide.app, 'scene.patch', {
    ...mcpSide.world.sceneTarget(mcpSide.world.source.id, 'translation'),
    changes: [{ oldText: '등불이 흔들렸다', newText: '등불이 천천히 흔들렸다' }],
  });
  expect(patched.isError, JSON.stringify(patched.value)).toBe(false);
  expect(latestTranslation(mcpSide.app.store, mcpSide.world.source.id)?.result?.text).toContain(
    '등불이 천천히 흔들렸다'
  );
  expect(queuedIllustrations(mcpSide.app.store)).toEqual([]);
  expect(paidWorkSnapshot(mcpSide.app.store).illustrationJobs).toEqual(beforeJobs);

  const batch = await callApp(mcpSide.app, 'scene.patchMany', {
    chatId: mcpSide.world.chat.id,
    items: [
      {
        ...mcpSide.world.sceneTarget(mcpSide.world.source.id, 'translation'),
        changes: [{ oldText: '부두에 미라가 서 있었다', newText: '부두 난간에 미라가 서 있었다' }],
      },
    ],
  });
  expect(batch.isError, JSON.stringify(batch.value)).toBe(false);
  expect(queuedIllustrations(mcpSide.app.store)).toEqual([]);
  expect(paidWorkSnapshot(mcpSide.app.store).illustrationJobs).toEqual(beforeJobs);

  const httpSide = await openSeededApp({ selfHost: false });
  const httpBeforeJobs = paidWorkSnapshot(httpSide.app.store).illustrationJobs;
  const translation = httpSide.world.sceneTarget(httpSide.world.source.id, 'translation');
  const edited = await httpSide.app.inject({
    method: 'PUT',
    url: `/api/sources/${httpSide.world.source.id}/translation`,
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
  test(`MCP ${mode} aborts a running translation job immediately without queueing placement at save time`, async () => {
    const { app, world } = await openSeededApp({ selfHost: false });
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
  const { app, entry, world } = await openSeededApp();
  const stream = await openEventStream(app, entry, world.chat.id);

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

  const beforeRestore = stream.count();
  const restored = await callApp(app, 'scene.restore', {
    ...world.sceneTarget(world.source.id, 'original'),
    versionRevision: Number(compiled.value.revision),
  });
  expect(restored.isError, JSON.stringify(restored.value)).toBe(false);
  expect(app.store.source(world.source.id).text).toBe(storedCompiled);
  await stream.waitForFrames(
    [{ event: 'message', kind: 'source.edited', entityId: world.source.id }],
    beforeRestore
  );

  const beforeFirst = app.store.source(world.source.id).text;
  const beforeSecond = app.store.source(world.secondSource.id).text;
  const beforeEventSeq = app.store.latestEventSequence(world.chat.id);
  await settle();
  const beforeBatch = stream.count();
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
  expect(app.store.latestEventSequence(world.chat.id)).toBe(beforeEventSeq);
  await settle();
  expect(stream.since(beforeBatch)).toEqual([]);
});
