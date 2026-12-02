import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { ProviderResult, WireRecord } from '../core/transport.js';
import { restoreSceneCheckpointInTransaction } from '../server/chat/scene-tree.js';
import { ResponseStreamStore } from '../server/execution/response-stream.js';
import { usageReport } from '../server/providers/usage-report.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';

const SECRET = 'PROMPT_TEXT sk-live-secret-value';
const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function createStore() {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-unexpected-failure-'));
  directories.push(directory);
  const store = new Store(join(directory, 'story.sqlite'));
  stores.push(store);
  return store;
}

function captureStderr() {
  return vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
}

function writeAuthorNotes(store: Store, chatId: string, notes: string) {
  store.db
    .prepare(
      'INSERT OR REPLACE INTO chat_author_notes(chat_id,revision,notes,updated_at) VALUES(?,1,?,?)'
    )
    .run(chatId, notes, new Date().toISOString());
}

function readAuthorNotes(store: Store, chatId: string) {
  return String(
    store.db.prepare('SELECT notes FROM chat_author_notes WHERE chat_id=?').get(chatId)?.notes
  );
}

test('restore-to-root keeps authored notes when a later step throws', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'notes');
  const notes = JSON.stringify([
    { id: 'root', text: 'Root note', atRevision: null },
    { id: 'scene', text: 'Scene note', atRevision: 'source-1' },
  ]);
  writeAuthorNotes(store, chat.id, notes);
  const event = store.event.bind(store);
  let thrown = false;
  vi.spyOn(store, 'event').mockImplementation((...args: Parameters<Store['event']>) => {
    if (args[1] === 'context.notes.updated' && !thrown) {
      thrown = true;
      throw new Error('event write failed');
    }
    return event(...args);
  });

  expect(() =>
    store.transaction(() => restoreSceneCheckpointInTransaction(store, chat.id, null))
  ).toThrow('event write failed');

  expect(readAuthorNotes(store, chat.id)).toBe(notes);
});

test('restore-to-root leaves unreadable authored notes in place', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'corrupt');
  const unreadable = `[{"text":"${SECRET}"`;
  writeAuthorNotes(store, chat.id, unreadable);
  const stderr = captureStderr();

  store.transaction(() => restoreSceneCheckpointInTransaction(store, chat.id, null));

  expect(readAuthorNotes(store, chat.id)).toBe(unreadable);
  expect(String(stderr.mock.calls)).toContain('UNEXPECTED_FAILURE scene-tree.author-notes-parse');
  expect(String(stderr.mock.calls)).not.toContain(SECRET);
});

test('a failed attempt-finish write still ends the attempt with usage and a content-free label', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'attempt');
  const attemptId = store.product.startAttempt(chat.id, null, null, {
    protocol: 'openai-responses-v1',
    role: 'translation',
    connectionId: 'conn-1',
    modelId: 'gpt-test',
    url: 'https://example.invalid/v1/responses',
    headers: {},
    body: { input: 'request' },
  } as unknown as WireRecord);
  const result = {
    status: 'completed',
    text: 'generated',
    toolCalls: [],
    refusal: null,
    error: null,
    opaqueState: null,
    usage: { inputTokens: 120, outputTokens: 45, costUsd: 0.01, raw: null, priceRevision: null },
    get timing(): never {
      throw new Error(SECRET);
    },
  } as unknown as ProviderResult;
  const stderr = captureStderr();

  expect(() => store.product.finishAttempt(attemptId, result)).toThrow(SECRET);

  const row = store.db
    .prepare('SELECT status,input_tokens,output_tokens,cost_usd,response FROM attempts WHERE id=?')
    .get(attemptId)!;
  expect(row).toMatchObject({
    status: 'completed',
    input_tokens: 120,
    output_tokens: 45,
    cost_usd: 0.01,
  });
  const label = JSON.parse(String(row.response)).executionDiagnostic.failureLabel;
  expect(label).toMatch(/^Error at /u);
  expect(label).not.toContain(SECRET);
  expect(String(stderr.mock.calls)).toContain(`UNEXPECTED_FAILURE attempt-finish ${label}`);
  expect(String(stderr.mock.calls)).not.toContain(SECRET);
});

test('a failed attempt-finish write on a direct-provider call preserves estimated cost for usage reporting', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'attempt-estimated');
  const attemptId = store.product.startAttempt(chat.id, null, null, {
    protocol: 'openai-chat-v1',
    role: 'main',
    connectionId: 'conn-direct',
    modelId: 'direct-model',
    method: 'POST',
    url: 'https://example.invalid/v1/chat/completions',
    headers: {},
    body: { messages: [] },
    bodySha256: 'body',
    stablePrefixSha256: 'prefix',
    pricingStartedAt: '2026-09-26T15:30:00.000Z',
    pricingSnapshot: {
      version: 1,
      protocol: 'openai-chat-v1',
      modelId: 'direct-model',
      source: 'manual',
      checkedAt: '2026-09-01T00:00:00Z',
      serviceTier: 'default',
      rates: { input: 2, output: 10, cacheRead: 0, cacheWrite: null },
      notes: [],
    },
  } as unknown as WireRecord);
  store.db
    .prepare('UPDATE attempts SET started_at=? WHERE id=?')
    .run('2026-09-26T15:30:00.000Z', attemptId);
  const result = {
    status: 'completed',
    text: 'generated',
    toolCalls: [],
    refusal: null,
    error: null,
    opaqueState: null,
    usage: {
      inputTokens: 1000,
      outputTokens: 100,
      costUsd: null,
      raw: {
        prompt_tokens: 1000,
        completion_tokens: 100,
        prompt_tokens_details: { cached_tokens: 0 },
        bad: 1n,
      },
      priceRevision: 'manual-v1',
    },
  } as unknown as ProviderResult;
  const stderr = captureStderr();

  expect(() => store.product.finishAttempt(attemptId, result)).toThrow(TypeError);

  const row = store.db
    .prepare(
      'SELECT status,input_tokens,output_tokens,cost_usd,price_revision,estimated_usd,estimate_status FROM attempts WHERE id=?'
    )
    .get(attemptId)!;
  expect(row).toMatchObject({
    status: 'completed',
    input_tokens: 1000,
    output_tokens: 100,
    cost_usd: null,
    price_revision: 'manual-v1',
    estimate_status: 'estimated',
  });
  expect(Number(row.estimated_usd)).toBeCloseTo(0.003, 6);
  expect(store.product.attempts(chat.id)[0]?.estimatedCost?.usd).toBeCloseTo(0.003, 6);

  const report = usageReport(store, { from: '2026-09-27', to: '2026-09-27' });
  expect(report.totals.estimatedUsd).toBeCloseTo(0.003, 6);
  expect(report.totals.unknownCostCalls).toBe(0);
  expect(String(stderr.mock.calls)).toContain('UNEXPECTED_FAILURE attempt-finish');
});

test('response stream finish absorbs flush failures, closes the stream, and records a content-free label', () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'stream-finish');
  const run = store.createRun(
    chat.id,
    {
      request: 'Continue',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: 'stream-finish-fault',
    },
    (current) => ({
      chatId: chat.id,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request: 'Continue',
      history: [],
      resources: [],
    })
  ).run;
  const streams = new ResponseStreamStore(store);
  const writer = streams.createWriter({
    taskKind: 'main',
    taskId: run.id,
    chatId: chat.id,
    signal: new AbortController().signal,
  });
  writer.progress({ attemptId: 'att-1', segment: 0, offset: 5, text: 'hello' });
  vi.spyOn(store, 'transaction').mockImplementationOnce(() => {
    throw new Error(SECRET);
  });
  const stderr = captureStderr();

  expect(() => writer.finish('completed')).not.toThrow();

  const page = streams.read('main', run.id, 0);
  expect(page.status).toBe('completed');
  expect(page.chunks).toEqual([]);
  expect(String(stderr.mock.calls)).toContain('UNEXPECTED_FAILURE response-stream.finish');
  expect(String(stderr.mock.calls)).not.toContain(SECRET);
});
