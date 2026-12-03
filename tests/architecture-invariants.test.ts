import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { validateRequest } from '../core/provider-request.js';
import { MAIN_READ_TOOLS } from '../core/read-tools.js';
import { STORY_READ_TOOLS } from '../core/story-read-tools.js';
import type { ProviderRequest, ProviderTool } from '../core/transport.js';
import { STORY_SUBMIT_TOOL } from '../server/execution/main-request.js';
import { AGENT_TOOL_SPECS, HELPER_WRITING_READ_TOOLS } from '../server/helper/agent-tools.js';
import { GEMINI_HELPER_SEARCH_TOOL } from '../server/helper/helper-web-search-tool.js';
import { mcpToolDefinitions } from '../server/helper/mcp-tools.js';
import { ILLUSTRATION_RESEARCH_TOOLS } from '../server/illustration/illustration-research.js';
import { TRANSLATION_READ_TOOLS } from '../server/library/product-auxiliary.js';
import { Store } from '../server/store.js';
import { STORY_GUIDE_WEB_SEARCH_TOOL } from '../server/story/story-guide-runtime.js';
import { sourceFiles } from './fixtures/source-imports.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const tempDirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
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
    { source: 'server/helper/helper-web-search-tool.ts', tool: GEMINI_HELPER_SEARCH_TOOL },
    ...HELPER_WRITING_READ_TOOLS.map((tool) => ({ source: 'server/helper/agent-tools.ts', tool })),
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

test('server routes register exclusively through registerEndpoint or registerRawRoute in server/endpoint.ts', () => {
  const serverSources = sourceFiles(root, 'server').filter(
    (file) => file !== 'server/endpoint.ts' && !/\.test\.[jt]sx?$/u.test(file)
  );
  const violations: string[] = [];
  for (const file of serverSources) {
    const lines = readFileSync(join(root, file), 'utf8').split('\n');
    for (let index = 0; index < lines.length; index++) {
      if (/\bapp\.(?:get|post|put|patch|delete|route)\s*\(/u.test(lines[index]!)) {
        violations.push(`${file}:${index + 1} ${lines[index]!.trim().slice(0, 100)}`);
      }
    }
  }
  expect(
    violations,
    'Register JSON endpoints via registerEndpoint and streaming/binary/special routes via registerRawRoute (server/endpoint.ts) so admission, caching, and validation stay uniform.'
  ).toEqual([]);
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
