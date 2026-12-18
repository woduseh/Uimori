import { channel } from 'node:diagnostics_channel';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allEndpoints, type Endpoint } from '#contracts';
import * as contractOperations from '#contracts/operations';
import type { FastifyInstance } from 'fastify';
import { afterEach, expect, test } from 'vitest';
import { validateRequest } from '../core/provider-request.js';
import { MAIN_READ_TOOLS } from '../core/read-tools.js';
import { STORY_READ_TOOLS } from '../core/story-read-tools.js';
import type { ProviderRequest, ProviderTool } from '../core/transport.js';
import { createApp } from '../server/app.js';
import { STORY_SUBMIT_TOOL } from '../server/execution/main-request.js';
import { AGENT_TOOL_SPECS } from '../server/helper/agent-tools.js';
import { mcpToolDefinitions } from '../server/helper/mcp-tools.js';
import { ILLUSTRATION_RESEARCH_TOOLS } from '../server/illustration/illustration-research.js';
import { TRANSLATION_READ_TOOLS } from '../server/library/product-auxiliary.js';
import { Store } from '../server/store.js';
import { STORY_GUIDE_WEB_SEARCH_TOOL } from '../server/story/story-guide-runtime.js';
import { parseSource, sourceFiles, walkAst, type AstNode } from './fixtures/source-imports.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const tempDirs: string[] = [];
const stores: Store[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-arch-invariants-'));
  tempDirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

test('all provider-facing and MCP tool inputSchemas have plain object roots without root combiners', () => {
  const allTools: { source: string; tool: Pick<ProviderTool, 'name' | 'inputSchema'> }[] = [
    ...MAIN_READ_TOOLS.map((tool) => ({ source: 'core/read-tools.ts', tool })),
    ...STORY_READ_TOOLS.map((tool) => ({ source: 'core/story-read-tools.ts', tool })),
    { source: 'server/execution/main-request.ts', tool: STORY_SUBMIT_TOOL },
    ...TRANSLATION_READ_TOOLS.map((tool) => ({
      source: 'server/library/product-auxiliary.ts',
      tool,
    })),
    ...ILLUSTRATION_RESEARCH_TOOLS.map((tool) => ({
      source: 'server/illustration/illustration-research.ts',
      tool,
    })),
    { source: 'server/story/story-guide-runtime.ts', tool: STORY_GUIDE_WEB_SEARCH_TOOL },
    ...AGENT_TOOL_SPECS.map((spec) => ({
      source: 'AGENT_TOOL_SPECS',
      tool: spec.definition,
    })),
    ...mcpToolDefinitions().map((tool) => ({ source: 'MCP_TOOLS', tool })),
  ];

  const violations: string[] = [];
  for (const { source, tool } of allTools) {
    const schema = tool.inputSchema as Record<string, unknown> | null;
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
      violations.push(`${source} (${tool.name}): inputSchema is not an object`);
      continue;
    }
    if (schema.type !== 'object') {
      violations.push(
        `${source} (${tool.name}): root type must be "object", got ${String(schema.type)}`
      );
    }
    for (const forbidden of ['oneOf', 'anyOf', 'allOf'] as const) {
      if (forbidden in schema) {
        violations.push(
          `${source} (${tool.name}): root inputSchema must not contain "${forbidden}"`
        );
      }
    }
  }
  expect(
    violations,
    'Provider tool roots must be plain JSON Schema objects without root oneOf/anyOf/allOf (Anthropic rejects root combiners).'
  ).toEqual([]);
});

test('validateRequest rejects tool schemas with root oneOf/anyOf/allOf or non-object root', () => {
  const baseRequest = (inputSchema: ProviderTool['inputSchema']): ProviderRequest => ({
    role: 'helper',
    modelId: 'test-model',
    generation: { maxOutputTokens: 1024, temperature: null },
    stable: {
      contract: 'test',
      tools: [{ name: 'bad.tool', description: 'bad', inputSchema }],
    },
    input: { task: 'hello', controls: {} },
  });

  for (const invalidSchema of [
    { oneOf: [{ type: 'object' }] },
    { anyOf: [{ type: 'object' }] },
    { allOf: [{ type: 'object' }] },
    { type: 'string' },
  ] as ProviderTool['inputSchema'][]) {
    expect(() => validateRequest(baseRequest(invalidSchema))).toThrow('INVALID_TOOLS');
  }
});

const FASTIFY_ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'route']);
const FASTIFY_APP_NAMES = new Set(['app', 'fastify', 'server']);

function findDirectFastifyRoutes(source: string, file: string): string[] {
  const hits: string[] = [];
  walkAst(parseSource(source, file).program, (node) => {
    if (node.type !== 'CallExpression') return;
    const callee = node.callee as AstNode | undefined;
    if (!callee || callee.type !== 'MemberExpression') return;
    const obj = callee.object as AstNode | undefined;
    if (!obj || obj.type !== 'Identifier' || !FASTIFY_APP_NAMES.has(String(obj.name))) return;
    const prop = callee.property as AstNode | undefined;
    const method =
      !callee.computed && prop?.type === 'Identifier'
        ? String(prop.name)
        : callee.computed && prop?.type === 'StringLiteral'
          ? String(prop.value)
          : null;
    if (!method || !FASTIFY_ROUTE_METHODS.has(method)) return;
    const args = (node.arguments as AstNode[] | undefined) ?? [];
    const first = args[0];
    const looksLikePath =
      (first?.type === 'StringLiteral' && String(first.value).startsWith('/')) ||
      (first?.type === 'TemplateLiteral' &&
        String(
          ((first.quasis as AstNode[] | undefined)?.[0]?.value as { raw?: string })?.raw ?? ''
        ).startsWith('/'));
    if (method === 'route' || looksLikePath) {
      hits.push(`${file}:${node.loc?.start?.line ?? 0} ${String(obj.name)}.${method}(...)`);
    }
  });
  return hits;
}

function findCreateTableDdl(source: string, file: string): string[] {
  const hits: string[] = [];
  const pattern = /\bCREATE\s+(?:VIRTUAL\s+)?TABLE\b/iu;
  walkAst(parseSource(source, file).program, (node) => {
    if (node.type === 'StringLiteral' && pattern.test(String(node.value))) {
      hits.push(`${file}:${node.loc?.start?.line ?? 0} CREATE TABLE`);
    } else if (
      node.type === 'TemplateElement' &&
      pattern.test(String((node.value as { raw?: string } | undefined)?.raw ?? ''))
    ) {
      hits.push(`${file}:${node.loc?.start?.line ?? 0} CREATE TABLE`);
    }
  });
  return hits;
}

function findBeforeUnloadListeners(source: string, file: string): string[] {
  const hits: string[] = [];
  walkAst(parseSource(source, file).program, (node) => {
    if (node.type === 'CallExpression') {
      const callee = node.callee as AstNode | undefined;
      const method =
        callee?.type === 'MemberExpression'
          ? propertyName(callee.property as AstNode | undefined)
          : callee?.type === 'Identifier'
            ? String(callee.name)
            : null;
      if (method !== 'addEventListener') return;
      const first = ((node.arguments as AstNode[] | undefined) ?? [])[0];
      if (first?.type === 'StringLiteral' && String(first.value) === 'beforeunload') {
        hits.push(`${file}:${node.loc?.start?.line ?? 0} addEventListener('beforeunload', ...)`);
      }
      return;
    }
    if (node.type === 'AssignmentExpression') {
      const left = node.left as AstNode | undefined;
      if (
        left?.type === 'MemberExpression' &&
        propertyName(left.property as AstNode | undefined) === 'onbeforeunload'
      ) {
        hits.push(`${file}:${node.loc?.start?.line ?? 0} onbeforeunload = ...`);
      }
    }
  });
  return hits;
}

function propertyName(node: AstNode | undefined): string | null {
  if (!node) return null;
  if (node.type === 'Identifier') return String(node.name);
  if (node.type === 'StringLiteral') return String(node.value);
  return null;
}

function describeRawRouteUrl(node: AstNode | undefined): string {
  if (!node) return '<dynamic>';
  if (node.type === 'StringLiteral') return String(node.value);
  if (node.type === 'Identifier') return String(node.name);
  if (node.type === 'TemplateLiteral') {
    const quasis = (node.quasis as AstNode[] | undefined) ?? [];
    const expressions = (node.expressions as AstNode[] | undefined) ?? [];
    let out = '';
    for (let i = 0; i < quasis.length; i++) {
      out += String((quasis[i]?.value as { raw?: string } | undefined)?.raw ?? '');
      if (i < expressions.length) {
        const expr = expressions[i];
        out += `<${expr?.type === 'Identifier' ? String(expr.name) : 'expr'}>`;
      }
    }
    return out;
  }
  return '<dynamic>';
}

function describeRawRouteMethod(node: AstNode | undefined): string {
  if (!node) return '<dynamic>';
  if (node.type === 'StringLiteral') return String(node.value);
  if (node.type === 'ArrayExpression') {
    const parts = ((node.elements as (AstNode | null)[] | undefined) ?? []).map((el) =>
      el?.type === 'StringLiteral' ? String(el.value) : '<dynamic>'
    );
    return parts.join(',');
  }
  return '<dynamic>';
}

function findRawRouteRegistrations(
  source: string,
  file: string
): { key: string; location: string }[] {
  const ast = parseSource(source, file);
  const rawRouteAliases = new Set(['registerRawRoute']);
  for (const stmt of ast.program.body) {
    if (stmt.type !== 'ImportDeclaration') continue;
    for (const specifier of stmt.specifiers) {
      if (
        specifier.type === 'ImportSpecifier' &&
        propertyName(specifier.imported as unknown as AstNode) === 'registerRawRoute'
      ) {
        rawRouteAliases.add(specifier.local.name);
      }
    }
  }
  const hits: { key: string; location: string }[] = [];
  walkAst(ast.program, (node) => {
    if (node.type !== 'CallExpression') return;
    const callee = node.callee as AstNode | undefined;
    const isRawRoute =
      (callee?.type === 'Identifier' && rawRouteAliases.has(String(callee.name))) ||
      (callee?.type === 'MemberExpression' &&
        propertyName(callee.property as AstNode | undefined) === 'registerRawRoute');
    if (!isRawRoute) return;
    const args = (node.arguments as AstNode[] | undefined) ?? [];
    const routeArg = args[1];
    let method = '<dynamic>';
    let url = '<dynamic>';
    if (routeArg?.type === 'ObjectExpression') {
      for (const prop of (routeArg.properties as AstNode[] | undefined) ?? []) {
        if (prop.type !== 'ObjectProperty') continue;
        const name = propertyName(prop.key as AstNode | undefined);
        const value = prop.value as AstNode | undefined;
        if (name === 'method') method = describeRawRouteMethod(value);
        else if (name === 'url') url = describeRawRouteUrl(value);
      }
    }
    hits.push({
      key: `${file} ${method} ${url}`,
      location: `${file}:${node.loc?.start?.line ?? 0} ${method} ${url}`,
    });
  });
  return hits;
}

const ALLOWED_RAW_ROUTES = new Set([
  'server/acp/acp-routes.ts GET ACP_SESSION_IMAGE_ROUTE',
  'server/acp/acp-routes.ts GET ACP_SESSION_STREAM_ROUTE',
  'server/acp/internal-mcp.ts GET,DELETE ACP_INTERNAL_MCP_ROUTE',
  'server/acp/internal-mcp.ts POST ACP_INTERNAL_MCP_ROUTE',
  'server/app.ts GET /api/events',
  'server/app.ts GET /api/test/control',
  'server/app.ts POST /api/test/control',
  'server/app.ts POST /api/test/live-frame',
  'server/chat/chat-asset-routes.ts GET /api/assets/:id',
  'server/db/backup-service.ts GET /api/backups/:id/download',
  'server/execution/request-files.ts GET /api/request-files/:hash',
  'server/helper/mcp-routes.ts GET,DELETE MCP_ROUTE',
  'server/helper/mcp-routes.ts POST MCP_ROUTE',
  'server/illustration/illustration-routes.ts GET /api/illustration-images/:id',
  'server/illustration/package-images.ts GET /api/package-image-blobs/:hash',
  'server/library/fonts.ts GET /api/fonts/:id/file',
  'server/library/package-media.ts GET /api/package-media-blobs/:hash',
  'server/library/theme-assets.ts GET /api/theme-assets/:hash',
  'server/library/transfer-routes.ts GET /api/backup',
  'server/library/transfer-routes.ts GET /api/chats/:id/backup-archive',
  'server/library/transfer-routes.ts POST /api/chats/:id/manuscript-export/download',
  'server/library/transfer-routes.ts POST /api/native-transfers/export-archive',
  'server/library/uploads.ts POST /api/uploads',
  'server/providers/usage-report.ts GET /api/usage/export',
  'server/risu/risu-export.ts GET /api/<path>/:id/risu-export',
]);

test('server routes register exclusively through registerEndpoint or registerRawRoute in server/endpoint.ts', () => {
  const serverSources = sourceFiles(root, 'server').filter(
    (file) => file !== 'server/endpoint.ts' && !/\.test\.[jt]sx?$/u.test(file)
  );
  const violations = serverSources.flatMap((file) =>
    findDirectFastifyRoutes(readFileSync(join(root, file), 'utf8'), file)
  );
  expect(
    violations,
    'Register JSON endpoints via registerEndpoint and streaming/binary/special routes via registerRawRoute (server/endpoint.ts) so admission, caching, and validation stay uniform.'
  ).toEqual([]);
});

test('registerRawRoute is restricted strictly to allowlisted SSE, binary, upload, download, MCP, and test-only routes', () => {
  const serverSources = sourceFiles(root, 'server').filter(
    (file) => file !== 'server/endpoint.ts' && !/\.test\.[jt]sx?$/u.test(file)
  );
  const actual = serverSources.flatMap((file) =>
    findRawRouteRegistrations(readFileSync(join(root, file), 'utf8'), file)
  );
  const unauthorized = actual
    .filter((entry) => !ALLOWED_RAW_ROUTES.has(entry.key))
    .map((entry) => entry.location);
  expect(
    unauthorized,
    'Define JSON endpoints in packages/contracts/src/domains/ and register them with registerEndpoint instead of adding new registerRawRoute calls.'
  ).toEqual([]);

  const counts = new Map<string, number>();
  for (const entry of actual) counts.set(entry.key, (counts.get(entry.key) ?? 0) + 1);
  const duplicates = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([key, count]) => `${key} (${count}x)`);
  expect(duplicates, 'Duplicate registerRawRoute registrations found.').toEqual([]);

  const stale = [...ALLOWED_RAW_ROUTES].filter((key) => !counts.has(key)).sort();
  expect(
    stale,
    'Remove stale entries from ALLOWED_RAW_ROUTES once a raw route is migrated or deleted.'
  ).toEqual([]);
});

const EXPECTED_RUNTIME_RAW_ROUTES = new Set([
  'DELETE /api/acp/mcp',
  'DELETE /api/mcp',
  'GET /api/acp/mcp',
  'GET /api/acp/sessions/:id/images/:name',
  'GET /api/acp/sessions/:id/stream',
  'GET /api/assets/:id',
  'GET /api/backup',
  'GET /api/backups/:id/download',
  'GET /api/chats/:id/backup-archive',
  'GET /api/content/:id/risu-export',
  'GET /api/events',
  'GET /api/fonts/:id/file',
  'GET /api/illustration-images/:id',
  'GET /api/mcp',
  'GET /api/package-image-blobs/:hash',
  'GET /api/package-media-blobs/:hash',
  'GET /api/prompt-presets/:id/risu-export',
  'GET /api/request-files/:hash',
  'GET /api/test/control',
  'GET /api/theme-assets/:hash',
  'GET /api/usage/export',
  'POST /api/acp/mcp',
  'POST /api/chats/:id/manuscript-export/download',
  'POST /api/mcp',
  'POST /api/native-transfers/export-archive',
  'POST /api/test/control',
  'POST /api/test/live-frame',
  'POST /api/uploads',
]);

test('allEndpoints, #contracts/operations, and live Fastify API routes stay in exact bijection across all HTTP methods', async () => {
  const contractRoutes = new Map<string, { label: string; endpoint: Endpoint }>();
  const duplicateContracts: string[] = [];
  const referencedOperations = new Set<string>();
  for (const [domain, group] of Object.entries(allEndpoints)) {
    for (const [name, endpoint] of Object.entries(group as Record<string, Endpoint>)) {
      const routeKey = `${endpoint.method} /api${endpoint.path}`;
      referencedOperations.add(endpoint.operation);
      if (contractRoutes.has(routeKey)) {
        duplicateContracts.push(
          `${routeKey} (${contractRoutes.get(routeKey)!.label} vs ${domain}.${name})`
        );
      } else {
        contractRoutes.set(routeKey, { label: `${domain}.${name}`, endpoint });
      }
    }
  }
  expect(duplicateContracts, 'Duplicate (method, path) entries in allEndpoints.').toEqual([]);

  const exportedOperations = new Set<string>();
  for (const value of Object.values(contractOperations)) {
    if (!value || typeof value !== 'object' || 'parse' in value) continue;
    for (const candidate of Object.values(value as Record<string, unknown>)) {
      if (
        candidate &&
        typeof candidate === 'object' &&
        'name' in candidate &&
        typeof candidate.name === 'string' &&
        'input' in candidate &&
        'output' in candidate
      ) {
        exportedOperations.add(candidate.name);
      }
    }
  }
  expect(
    [...referencedOperations].filter((name) => !exportedOperations.has(name)).sort(),
    'Endpoints in allEndpoints must reference an operation exported by #contracts/operations.'
  ).toEqual([]);
  expect(
    [...exportedOperations].filter((name) => !referencedOperations.has(name)).sort(),
    'Operations exported by #contracts/operations must be referenced by at least one endpoint in allEndpoints.'
  ).toEqual([]);

  const dir = mkdtempSync(join(tmpdir(), 'uimori-route-bijection-'));
  tempDirs.push(dir);
  type RegisteredRoute = {
    cache?: unknown;
    admission?: unknown;
    bodyLimit?: number;
  };
  const registered = new Map<string, RegisteredRoute>();
  const fastifyInit = channel('fastify.initialization');
  const onInit = (message: unknown) => {
    const fastify = (message as { fastify?: FastifyInstance }).fastify;
    fastify?.addHook('onRoute', (route) => {
      for (const method of [route.method].flat()) {
        if (method === 'HEAD' || !route.url.startsWith('/api/')) continue;
        registered.set(`${method} ${route.url}`, {
          cache: route.config?.cache,
          admission: route.config?.admission,
          bodyLimit: route.bodyLimit,
        });
      }
    });
  };
  fastifyInit.subscribe(onInit);
  try {
    const app = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'invariant-check',
      testMode: true,
      mcpToken: 'invariant-check-token-0123456789abcd',
    });
    apps.push(app);
    await app.ready();
  } finally {
    fastifyInit.unsubscribe(onInit);
  }

  const missingRoutes: string[] = [];
  const optionDrift: string[] = [];
  for (const [routeKey, { label, endpoint }] of contractRoutes) {
    const live = registered.get(routeKey);
    if (!live) {
      missingRoutes.push(`${label}: ${routeKey}`);
      continue;
    }
    if (live.cache !== endpoint.cache) {
      optionDrift.push(
        `${label} (${routeKey}): cache mismatch (contract=${String(endpoint.cache)}, server=${String(live.cache)})`
      );
    }
    if (live.admission !== endpoint.admission) {
      optionDrift.push(
        `${label} (${routeKey}): admission mismatch (contract=${String(endpoint.admission)}, server=${String(live.admission)})`
      );
    }
    if (endpoint.bodyLimit !== undefined && live.bodyLimit !== endpoint.bodyLimit) {
      optionDrift.push(
        `${label} (${routeKey}): bodyLimit mismatch (contract=${endpoint.bodyLimit}, server=${String(live.bodyLimit)})`
      );
    }
  }
  expect(
    missingRoutes.sort(),
    'Every endpoint in allEndpoints (GET/POST/PUT/PATCH/DELETE) must be registered on Fastify.'
  ).toEqual([]);
  expect(
    optionDrift.sort(),
    'Fastify route config must match its contract endpoint metadata.'
  ).toEqual([]);

  const liveRawRoutes = [...registered.keys()].filter((key) => !contractRoutes.has(key)).sort();
  expect(
    liveRawRoutes,
    'Every live /api/* route outside allEndpoints must match EXPECTED_RUNTIME_RAW_ROUTES.'
  ).toEqual([...EXPECTED_RUNTIME_RAW_ROUTES].sort());
});

test('Store opens SQLite with durable WAL, synchronous=FULL, and foreign_keys=ON pragmas', () => {
  const store = createStore();
  const journalMode = (store.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string })
    .journal_mode;
  const synchronous = (store.db.prepare('PRAGMA synchronous').get() as { synchronous: number })
    .synchronous;
  const foreignKeys = (store.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number })
    .foreign_keys;

  expect(journalMode.toLowerCase()).toBe('wal');
  expect(synchronous).toBe(2);
  expect(foreignKeys).toBe(1);
});

test('Store.changed and Store.invalidated publish strictly post-commit and drop on rollback', () => {
  const store = createStore();
  const observedChanges: (string | null)[] = [];
  const observedInvalidations: string[] = [];
  let firedInsideTransaction = false;

  store.observeChanges((chatId) => {
    if (store.db.isTransaction) firedInsideTransaction = true;
    observedChanges.push(chatId);
  });
  store.observeInvalidations((name) => {
    if (store.db.isTransaction) firedInsideTransaction = true;
    observedInvalidations.push(name);
  });

  expect(() =>
    store.transaction(() => {
      store.changed('rolled-back-chat');
      store.invalidated('chats');
      throw new Error('force rollback');
    })
  ).toThrow('force rollback');
  expect(observedChanges).toEqual([]);
  expect(observedInvalidations).toEqual([]);

  store.transaction(() => {
    store.changed('committed-chat');
    store.invalidated('resources');
    expect(observedChanges).toEqual([]);
    expect(observedInvalidations).toEqual([]);
  });
  expect(firedInsideTransaction).toBe(false);
  expect(observedChanges).toEqual(['committed-chat']);
  expect(observedInvalidations).toEqual(['resources']);
});

test('public theme data-uimori-part hooks remain present in web sources', () => {
  const webContent = sourceFiles(root, 'web')
    .filter((file) => !/\.test\.[jt]sx?$/u.test(file))
    .map((file) => readFileSync(join(root, file), 'utf8'))
    .join('\n');

  const literalParts = [
    'scene',
    'scene-frame',
    'request',
    'heading',
    'body',
    'actions',
    'composer-input',
    'scene-portraits',
    'request-persona',
  ];
  const missing = literalParts.filter((part) => !webContent.includes(`data-uimori-part="${part}"`));
  if (!/data-uimori-part=\{\s*`\$\{[^}]+\}-portrait`\s*\}/u.test(webContent)) {
    missing.push('bot-portrait / persona-portrait');
  }
  expect(
    missing,
    `Public theme data-uimori-part hooks missing from web/: ${missing.join(', ')}`
  ).toEqual([]);
});

test('SQLite CREATE TABLE DDL lives only in canonical schema modules, not bolted onto domain services', () => {
  const allowed = new Set([
    'server/db/schema-ddl.ts',
    'server/db/database-schema.ts',
    'server/chat/search-schema.ts',
  ]);
  const violations = sourceFiles(root, 'server')
    .filter((item) => !allowed.has(item) && !/\.test\.[jt]sx?$/u.test(item))
    .flatMap((file) => findCreateTableDdl(readFileSync(join(root, file), 'utf8'), file));
  expect(
    violations,
    'Place canonical table DDL in server/db/schema-ddl.ts and versioned upgrades in server/db/database-schema.ts instead of bolting CREATE TABLE onto domain modules.'
  ).toEqual([]);
});

test('web beforeunload listeners are owned exclusively by web/lib/dirty-registry.ts', () => {
  const webSources = sourceFiles(root, 'web').filter(
    (file) => file !== 'web/lib/dirty-registry.ts' && !/\.test\.[jt]sx?$/u.test(file)
  );
  const violations = webSources.flatMap((file) =>
    findBeforeUnloadListeners(readFileSync(join(root, file), 'utf8'), file)
  );
  expect(
    violations,
    'Register dirty-state guards through web/lib/dirty-registry.ts (useDirtyGuard / setDirtyState) instead of attaching ad-hoc beforeunload listeners.'
  ).toEqual([]);
});

test('server and web AST guards catch direct routes, unauthorized raw routes, inline DDL, and ad-hoc beforeunload while ignoring comments', () => {
  const safe = `
    // app.get('/api/ignored', () => {})
    // registerRawRoute(app, { method: 'GET', url: '/api/ignored' }, () => {})
    // window.addEventListener('beforeunload', () => {})
    /* CREATE TABLE ignored(id TEXT) */
    const map = new Map<string, string>();
    map.get('/api/not-a-route');
    window.addEventListener('pagehide', () => {});
  `;
  expect(findDirectFastifyRoutes(safe, 'safe.ts')).toEqual([]);
  expect(findRawRouteRegistrations(safe, 'safe.ts')).toEqual([]);
  expect(findCreateTableDdl(safe, 'safe.ts')).toEqual([]);
  expect(findBeforeUnloadListeners(safe, 'safe.ts')).toEqual([]);

  const bad = `
    import { registerRawRoute as sneakRaw } from '../endpoint.js';
    fastify.post('/api/direct', () => ({ ok: true }));
    app.route({ method: 'GET', url: '/api/raw', handler: () => 'ok' });
    registerRawRoute(app, { method: 'POST', url: '/api/json-sneak', cache: 'no-store' }, () => ({}));
    sneakRaw(app, { method: 'GET', url: '/api/alias-sneak', cache: 'no-store' }, () => ({}));
    endpoint.registerRawRoute(app, dynamicOpts, () => ({}));
    db.exec(\`CREATE TABLE leaked(id TEXT PRIMARY KEY)\`);
    window.addEventListener('beforeunload', () => {});
    window.onbeforeunload = () => '';
  `;
  expect(findDirectFastifyRoutes(bad, 'bad.ts')).toHaveLength(2);
  expect(findRawRouteRegistrations(bad, 'bad.ts').map((entry) => entry.key)).toEqual([
    'bad.ts POST /api/json-sneak',
    'bad.ts GET /api/alias-sneak',
    'bad.ts <dynamic> <dynamic>',
  ]);
  expect(findCreateTableDdl(bad, 'bad.ts')).toHaveLength(1);
  expect(findBeforeUnloadListeners(bad, 'bad.ts')).toHaveLength(2);
});

test('tests/feature-map.json registers every browser spec on disk and references no missing spec', () => {
  const map = JSON.parse(readFileSync(join(root, 'tests', 'feature-map.json'), 'utf8')) as {
    domains: Record<string, { specs?: { file: string }[] }>;
  };
  const listed = new Set(
    Object.values(map.domains).flatMap((domain) => (domain.specs ?? []).map((spec) => spec.file))
  );
  const disk = readdirSync(join(root, 'tests'))
    .filter((name) => name.endsWith('.spec.ts'))
    .map((name) => `tests/${name}`);

  const missingOnDisk = [...listed].filter((file) => !existsSync(join(root, file))).sort();
  const unlistedOnDisk = disk.filter((file) => !listed.has(file)).sort();

  expect(
    missingOnDisk,
    `Missing browser spec files referenced by tests/feature-map.json: ${missingOnDisk.join(', ')}`
  ).toEqual([]);
  expect(
    unlistedOnDisk,
    `Register every tests/*.spec.ts file in tests/feature-map.json so npm run verify discovers it: ${unlistedOnDisk.join(', ')}`
  ).toEqual([]);
});

test('keeps every local script imported by scripts/build.mjs whitelisted in .dockerignore', () => {
  const dockerignore = readFileSync(join(root, '.dockerignore'), 'utf8')
    .split(/\r?\n/u)
    .map((line) => line.trim());
  const visited = new Set<string>();
  const queue = ['build.mjs'];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (visited.has(name)) continue;
    visited.add(name);
    const source = readFileSync(join(root, 'scripts', name), 'utf8');
    for (const match of source.matchAll(/from\s+['"]\.\/([^'"]+\.mjs)['"]/gu)) {
      queue.push(match[1]!);
    }
  }
  for (const script of visited) {
    expect(dockerignore).toContain(`!scripts/${script}`);
  }
});
