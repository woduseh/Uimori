import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import type { RequestImage } from '../core/request-images.js';
import type { RunSnapshot } from '../core/types.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { measureSql } from '../server/db/sql-metrics.js';
import {
  pruneExpiredExecutionInputs,
  releaseCompletedRunInputs,
} from '../server/execution/execution-retention.js';
import { captureLogicalHistory } from '../server/library/prompt-snapshot.js';
import { HttpError } from '../server/request-validation.js';
import type { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestStore } from './fixtures/story.js';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function commitSceneWithSnapshot(
  store: Store,
  chatId: string,
  request: string,
  text: string,
  snapshotPatch?: Partial<RunSnapshot>
) {
  const chat = store.chat(chatId);
  const profile = store.product.snapshot(chatId);
  const run = store.createRun(
    chatId,
    {
      request,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    },
    (current) => ({
      chatId,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request,
      history: store.history(current.headRevision),
      resources: store.product.resources(chatId, profile),
      profile,
    })
  ).run;
  store.startRun(run.id);
  const source = store.completeRun(run.id, text, {
    modelCalls: 1,
    inputTokens: 10,
    outputTokens: 20,
    costUsd: 0.001,
  });
  if (snapshotPatch) {
    const saved = store.run(run.id).snapshot;
    store.db
      .prepare('UPDATE runs SET snapshot=? WHERE id=?')
      .run(JSON.stringify({ ...saved, ...snapshotPatch }), run.id);
  }
  return { run: store.run(run.id), source };
}

function snapshotForHistory(history: RunSnapshot['history']): RunSnapshot {
  return { history } as RunSnapshot;
}

function sampleImage(id: string): RequestImage {
  const hash = sha256(id);
  return {
    hash,
    mime: 'image/webp',
    name: `${id}.webp`,
    width: 64,
    height: 64,
    input: { hash, width: 64, height: 64 },
  };
}

describe('captureLogicalHistory SQLite batching and parity', () => {
  test('executes at most 2 SQLite queries on an unedited 100-scene chat and scales O(1)', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Unedited 100-scene chat');
    for (let i = 0; i < 5; i++) {
      commitSceneWithSnapshot(store, chat.id, `Request ${i}`, `Scene prose ${i}.`);
    }
    const fiveHistory = store.history(store.chat(chat.id).headRevision);
    const fiveUsage = { statements: 0, elapsedMs: 0 };
    const fiveResult = measureSql(fiveUsage, () =>
      captureLogicalHistory(store, snapshotForHistory(fiveHistory))
    );
    expect(fiveResult).toHaveLength(10);
    expect(fiveUsage.statements).toBeLessThanOrEqual(2);

    for (let i = 5; i < 100; i++) {
      commitSceneWithSnapshot(store, chat.id, `Request ${i}`, `Scene prose ${i}.`);
    }
    const hundredHistory = store.history(store.chat(chat.id).headRevision);
    const hundredUsage = { statements: 0, elapsedMs: 0 };
    const hundredResult = measureSql(hundredUsage, () =>
      captureLogicalHistory(store, snapshotForHistory(hundredHistory))
    );
    expect(hundredResult).toHaveLength(200);
    expect(hundredUsage.statements).toBe(fiveUsage.statements);
    expect(hundredUsage.statements).toBeLessThanOrEqual(2);
    expect(hundredResult[0]).toMatchObject({ role: 'user', text: 'Request 0' });
    expect(hundredResult[199]).toMatchObject({ role: 'assistant', text: 'Scene prose 99.' });
  });

  test('executes at most 3 SQLite queries when scenes have edits and selects the highest revision per (source_id, hash)', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Edited scenes chat');
    const sources: { id: string; hash: string }[] = [];
    for (let i = 0; i < 20; i++) {
      const { source } = commitSceneWithSnapshot(
        store,
        chat.id,
        `Turn ${i}`,
        `Original scene ${i}.`
      );
      sources.push(source);
    }
    for (let i = 0; i < 10; i++) {
      store.sources.edit(sources[i]!.id, { text: `Edited once ${i}.` });
      store.sources.edit(sources[i]!.id, { text: `Edited twice ${i}.` });
    }
    // Insert a duplicate-hash higher revision on source 0 to ensure MAX(revision) selection works cleanly.
    const dupText = 'Edited twice 0.';
    const dupHash = sha256(dupText);
    store.db
      .prepare(
        'INSERT INTO source_edits(source_id,revision,text,hash,created_at) VALUES(?,?,?,?,?)'
      )
      .run(sources[0]!.id, 99, dupText, dupHash, new Date().toISOString());

    const history = store.history(store.chat(chat.id).headRevision);
    const usage = { statements: 0, elapsedMs: 0 };
    const messages = measureSql(usage, () =>
      captureLogicalHistory(store, snapshotForHistory(history))
    );
    expect(usage.statements).toBeLessThanOrEqual(3);
    expect(messages).toHaveLength(40);
    expect(messages[1]).toMatchObject({
      id: `source:${sources[0]!.id}`,
      role: 'assistant',
      text: 'Edited twice 0.',
      sourceHash: dupHash,
    });
    expect(messages[19]).toMatchObject({
      id: `source:${sources[9]!.id}`,
      role: 'assistant',
      text: 'Edited twice 9.',
    });
    expect(messages[21]).toMatchObject({
      id: `source:${sources[10]!.id}`,
      role: 'assistant',
      text: 'Original scene 10.',
    });
  });

  test('keeps SQLite query count constant for chats with native Risu outputs and avoids SourceStore.original', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Native Risu output scaling');
    const originalSpy = vi.spyOn(store.sources, 'original');

    const appendNativeOutputScene = (index: number) => {
      const currentHistory = store.history(store.chat(chat.id).headRevision);
      const priorMessages = currentHistory.flatMap((entry) => [
        { id: `request:${entry.revision}`, role: 'user' as const, data: `Req ${entry.revision}` },
        { id: `source:${entry.revision}`, role: 'char' as const, data: entry.text },
      ]);
      return commitSceneWithSnapshot(store, chat.id, `Turn ${index}`, `Native prose ${index}.`, {
        nativeRisuExecution: {
          fields: {},
          request: `Turn ${index}`,
          requestPresent: true,
          messages: priorMessages,
          output: {
            messages: [
              ...priorMessages,
              { id: 'current-input', role: 'user', data: `Turn ${index}` },
              { id: 'current-output', role: 'char', data: `Native prose ${index}.` },
            ],
            variables: {},
          },
        } as RunSnapshot['nativeRisuExecution'],
      });
    };

    for (let i = 0; i < 5; i++) appendNativeOutputScene(i);
    const fiveHistory = store.history(store.chat(chat.id).headRevision);
    originalSpy.mockClear();
    const fiveUsage = { statements: 0, elapsedMs: 0 };
    const fiveResult = measureSql(fiveUsage, () =>
      captureLogicalHistory(store, snapshotForHistory(fiveHistory))
    );
    expect(fiveUsage.statements).toBeLessThanOrEqual(3);
    expect(originalSpy).not.toHaveBeenCalled();

    for (let i = 5; i < 40; i++) appendNativeOutputScene(i);
    const fortyHistory = store.history(store.chat(chat.id).headRevision);
    originalSpy.mockClear();
    const fortyUsage = { statements: 0, elapsedMs: 0 };
    const fortyResult = measureSql(fortyUsage, () =>
      captureLogicalHistory(store, snapshotForHistory(fortyHistory))
    );
    expect(fortyUsage.statements).toBe(fiveUsage.statements);
    expect(fortyUsage.statements).toBeLessThanOrEqual(3);
    expect(originalSpy).not.toHaveBeenCalled();
    expect(fiveResult.at(-1)?.text).toBe('Native prose 4.');
    expect(fortyResult.at(-1)?.text).toBe('Native prose 39.');
  });

  test('fetches missing owner.history hashes in one fallback batch query when referencing revisions outside snapshot.history', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Native Risu fallback hashes');
    const originalSpy = vi.spyOn(store.sources, 'original');

    const { source: external1 } = commitSceneWithSnapshot(
      store,
      chat.id,
      'External req 1',
      'External prose 1.'
    );
    const { source: external2 } = commitSceneWithSnapshot(
      store,
      chat.id,
      'External req 2',
      'External prose 2.'
    );
    const { source: current } = commitSceneWithSnapshot(
      store,
      chat.id,
      'Current req',
      'Current prose.',
      {
        history: [
          { revision: external1.id, text: external1.text },
          { revision: external2.id, text: external2.text },
        ],
        nativeRisuExecution: {
          fields: {},
          request: 'Current req',
          requestPresent: true,
          messages: [{ id: `source:${external1.id}`, role: 'char', data: external1.text }],
          output: {
            messages: [
              { id: 'current-input', role: 'user', data: 'Current req' },
              { id: 'current-output', role: 'char', data: 'Current prose.' },
            ],
            variables: {},
          },
        } as RunSnapshot['nativeRisuExecution'],
      }
    );

    // Also edit `current` so all 3 possible queries (sources+runs, source_edits, fallback hashes) run.
    store.sources.edit(current.id, { text: 'Current prose edited.' });
    const fullHistory = store.history(store.chat(chat.id).headRevision);
    const tailOnlyHistory = fullHistory.slice(-1);

    originalSpy.mockClear();
    const usage = { statements: 0, elapsedMs: 0 };
    const result = measureSql(usage, () =>
      captureLogicalHistory(store, snapshotForHistory(tailOnlyHistory))
    );
    expect(usage.statements).toBe(3);
    expect(originalSpy).not.toHaveBeenCalled();
    expect(
      result.map((message) => ({ id: message.id, role: message.role, text: message.text }))
    ).toEqual([
      { id: `request:${current.id}`, role: 'user', text: 'Current req' },
      { id: `source:${current.id}`, role: 'assistant', text: 'Current prose edited.' },
    ]);
  });

  test('reuses cached prepared statements via store.stmt across repeated calls', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Cached stmt check');
    commitSceneWithSnapshot(store, chat.id, 'Req 1', 'Scene 1.');
    const history = store.history(store.chat(chat.id).headRevision);

    // Warm up the statement cache on the first call.
    captureLogicalHistory(store, snapshotForHistory(history));

    const stmtSpy = vi.spyOn(store, 'stmt');
    const result = captureLogicalHistory(store, snapshotForHistory(history));
    expect(result).toHaveLength(2);
    expect(stmtSpy).toHaveBeenCalledTimes(1);
    stmtSpy.mockRestore();
  });

  test('preserves exact PromptHistoryMessage output across authored starts, standalone scenes, sceneContext, requestImages, messageChanges, nativeRisuAuthored, and nativeRisuExecution.output', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Full parity chat');
    const img1 = sampleImage('img-1');
    const img2 = sampleImage('img-2');

    // 1. Authored start via packageStart.mode === 'authored'
    const { source: authoredStart } = commitSceneWithSnapshot(
      store,
      chat.id,
      'Ignored authored req',
      'Opening authored prose.',
      {
        packageStart: {
          mode: 'authored',
          packageId: 'pkg-1',
          packageRevision: 1,
          startId: 'start-1',
        } as RunSnapshot['packageStart'],
      }
    );

    // 2. Standalone opening & non-opening scenes (run_id IS NULL)
    const standaloneOpening = store.transaction(() =>
      store.sources.createStandaloneInTransaction(chat.id, {
        text: 'Standalone opening.',
        isOpening: true,
      })
    );
    const standaloneTurn = store.transaction(() =>
      store.sources.createStandaloneInTransaction(chat.id, {
        text: 'Standalone reply.',
        requestText: 'Standalone prompt',
      })
    );

    // 3. Standard scene with requestImages and messageChanges
    const { source: withImagesAndChanges } = commitSceneWithSnapshot(
      store,
      chat.id,
      'Look at this image',
      'Image scene prose.',
      {
        requestImages: [img1],
        messageChanges: {
          removed: [],
          updated: [
            {
              message: {
                id: `source:${standaloneTurn.id}`,
                role: 'assistant',
                text: 'Standalone reply (changed by messageChanges).',
                sourceRevision: standaloneTurn.id,
                sourceHash: standaloneTurn.hash,
              },
            },
          ],
        },
      }
    );

    // 4. nativeRisuAuthored scene with requestImageIndexes
    const { source: authoredNative } = commitSceneWithSnapshot(
      store,
      chat.id,
      'Native authored req',
      'Native authored prose.',
      {
        requestImages: [img1, img2],
        nativeRisuAuthored: {
          version: 1,
          action: 'button',
          greeting: false,
          messages: [
            { role: 'user', data: 'Native user turn', requestImageIndexes: [1] },
            { role: 'char', data: 'Ignored char body' },
          ],
        } as unknown as RunSnapshot['nativeRisuAuthored'],
      }
    );

    // 5. Scene with sceneContext overrides (requestText override, requestEnabled false, sceneEnabled false)
    const { source: hiddenScene } = commitSceneWithSnapshot(
      store,
      chat.id,
      'Hidden req',
      'Hidden.'
    );
    const { source: overriddenScene } = commitSceneWithSnapshot(
      store,
      chat.id,
      'Original req',
      'Overridden scene.'
    );
    updateSceneContext(store, hiddenScene.id, { expectedRevision: 0, sceneEnabled: false });
    updateSceneContext(store, standaloneTurn.id, { expectedRevision: 0, requestEnabled: false });
    updateSceneContext(store, overriddenScene.id, {
      expectedRevision: 0,
      requestText: 'Overridden prompt',
    });

    // Edit an earlier scene so preserveSource triggers in nativeRisuExecution.output
    const editedWithImages = store.sources.edit(withImagesAndChanges.id, {
      text: 'Edited image scene prose.',
    });

    const historyBeforeOutput = store.history(store.chat(chat.id).headRevision);
    const messagesBeforeOutput = captureLogicalHistory(
      store,
      snapshotForHistory(historyBeforeOutput)
    );

    expect(messagesBeforeOutput).toEqual([
      {
        id: `source:${authoredStart.id}`,
        role: 'assistant',
        text: 'Opening authored prose.',
        sourceRevision: authoredStart.id,
        sourceHash: authoredStart.hash,
        runId: authoredStart.runId,
        sourceKind: 'authored-start',
      },
      {
        id: `source:${standaloneOpening.id}`,
        role: 'assistant',
        text: 'Standalone opening.',
        sourceRevision: standaloneOpening.id,
        sourceHash: standaloneOpening.hash,
        sourceKind: 'authored-start',
      },
      {
        id: `source:${standaloneTurn.id}`,
        role: 'assistant',
        text: 'Standalone reply (changed by messageChanges).',
        sourceRevision: standaloneTurn.id,
        sourceHash: standaloneTurn.hash,
      },
      {
        id: `request:${withImagesAndChanges.id}`,
        role: 'user',
        text: 'Look at this image',
        requestImages: [img1],
        sourceRevision: withImagesAndChanges.id,
        sourceHash: editedWithImages.hash,
        runId: withImagesAndChanges.runId,
      },
      {
        id: `source:${withImagesAndChanges.id}`,
        role: 'assistant',
        text: 'Edited image scene prose.',
        sourceRevision: withImagesAndChanges.id,
        sourceHash: editedWithImages.hash,
        runId: withImagesAndChanges.runId,
      },
      {
        id: `native:${authoredNative.id}:0`,
        role: 'user',
        text: 'Native user turn',
        requestImages: [img2],
        sourceRevision: authoredNative.id,
        sourceHash: authoredNative.hash,
        runId: authoredNative.runId,
      },
      {
        id: `native:${authoredNative.id}:1`,
        role: 'assistant',
        text: 'Native authored prose.',
        sourceRevision: authoredNative.id,
        sourceHash: authoredNative.hash,
        runId: authoredNative.runId,
      },
      {
        id: `request:${overriddenScene.id}`,
        role: 'user',
        text: 'Overridden prompt',
        requestImages: [],
        sourceRevision: overriddenScene.id,
        sourceHash: overriddenScene.hash,
        runId: overriddenScene.runId,
      },
      {
        id: `source:${overriddenScene.id}`,
        role: 'assistant',
        text: 'Overridden scene.',
        sourceRevision: overriddenScene.id,
        sourceHash: overriddenScene.hash,
        runId: overriddenScene.runId,
      },
    ]);

    // 6. Append nativeRisuExecution.output that preserves authored-starts and edited prior source
    const { source: outputScene } = commitSceneWithSnapshot(
      store,
      chat.id,
      'Final turn',
      'Final output prose.',
      {
        requestImages: [img2],
        history: [
          {
            revision: withImagesAndChanges.id,
            text: 'Image scene prose.',
            // Original hash (differs from editedWithImages.hash -> preserveSource should keep edited text!)
          },
        ],
        logicalHistory: [
          {
            id: `source:${withImagesAndChanges.id}`,
            role: 'assistant',
            text: 'Image scene prose.',
          },
        ],
        nativeRisuExecution: {
          fields: {},
          request: 'Final turn',
          requestPresent: true,
          messages: [],
          output: {
            messages: [
              {
                id: `source:${withImagesAndChanges.id}`,
                role: 'char',
                data: 'Stale output rewrite',
              },
              { id: 'current-input', role: 'user', data: 'Final turn' },
              { id: 'current-output', role: 'char', data: 'Final output prose.' },
            ],
            variables: {},
          },
        } as unknown as RunSnapshot['nativeRisuExecution'],
      }
    );

    const finalHistory = store.history(store.chat(chat.id).headRevision);
    const finalMessages = captureLogicalHistory(store, snapshotForHistory(finalHistory));
    expect(finalMessages.map((m) => ({ id: m.id, role: m.role, text: m.text }))).toEqual([
      { id: `source:${authoredStart.id}`, role: 'assistant', text: 'Opening authored prose.' },
      { id: `source:${standaloneOpening.id}`, role: 'assistant', text: 'Standalone opening.' },
      {
        id: `source:${withImagesAndChanges.id}`,
        role: 'assistant',
        text: 'Edited image scene prose.',
      },
      { id: `request:${outputScene.id}`, role: 'user', text: 'Final turn' },
      { id: `source:${outputScene.id}`, role: 'assistant', text: 'Final output prose.' },
    ]);
    expect(finalMessages[3]?.requestImages).toEqual([img2]);
  });

  test('preserves exact error types for missing source, invalid identity, unknown edit hash, and missing owning run', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Error parity chat');
    const { source } = commitSceneWithSnapshot(store, chat.id, 'Req 1', 'Scene 1.');

    // Missing source -> HttpError(404, 'Source not found')
    expect(() =>
      captureLogicalHistory(store, snapshotForHistory([{ revision: 'missing-id', text: 'x' }]))
    ).toThrow(HttpError);
    try {
      captureLogicalHistory(store, snapshotForHistory([{ revision: 'missing-id', text: 'x' }]));
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      expect((error as HttpError).statusCode).toBe(404);
      expect((error as HttpError).message).toBe('Source not found');
    }

    // Unknown edit contentHash -> HttpError(400, 'Unknown source content hash')
    try {
      captureLogicalHistory(
        store,
        snapshotForHistory([
          { revision: source.id, text: source.text, contentHash: '0'.repeat(64) },
        ])
      );
      expect.unreachable('Expected HttpError(400)');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      expect((error as HttpError).statusCode).toBe(400);
      expect((error as HttpError).message).toBe('Unknown source content hash');
    }

    // Corrupted source hash -> Error('SOURCE_IDENTITY_INVALID')
    store.db.prepare('UPDATE sources SET hash=? WHERE id=?').run('bad-hash', source.id);
    expect(() =>
      captureLogicalHistory(store, snapshotForHistory([{ revision: source.id, text: source.text }]))
    ).toThrow('SOURCE_IDENTITY_INVALID');
    store.db.prepare('UPDATE sources SET hash=? WHERE id=?').run(source.hash, source.id);

    // Missing owning run -> Error('PROMPT_HISTORY_REQUEST_MISSING')
    store.db.exec('PRAGMA foreign_keys = OFF');
    store.db.prepare('UPDATE sources SET run_id=? WHERE id=?').run('missing-run-id', source.id);
    store.db.exec('PRAGMA foreign_keys = ON');
    expect(() =>
      captureLogicalHistory(store, snapshotForHistory([{ revision: source.id, text: source.text }]))
    ).toThrow('PROMPT_HISTORY_REQUEST_MISSING');
  });

  test('guards optional json_extract calls and compacts unsettled completed snapshots to avoid quadratic extraction', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Compacted native Risu scaling');
    const img = sampleImage('compact-img');
    const sceneProse = 'Scene narrative body '.repeat(60);

    // 1. Unsettled authored-start completed run with receipts
    const { run: authoredRun } = commitSceneWithSnapshot(
      store,
      chat.id,
      'Authored start request',
      `Opening: ${sceneProse}`,
      {
        settled: undefined,
        packageStart: {
          mode: 'authored',
          packageId: 'pkg-compact',
          packageRevision: 1,
          startId: 'start-compact',
        } as RunSnapshot['packageStart'],
        narrativeReceipt: {
          compilerVersion: 2,
          authorizedSecretIds: [],
        } as unknown as RunSnapshot['narrativeReceipt'],
        visualReceipt: {
          version: 1,
          initial: {},
          beats: [],
          initialOutfitByEntity: {},
          activeOutfitByEntity: {},
        } as unknown as RunSnapshot['visualReceipt'],
        history: [{ revision: 'synthetic-prior', text: sceneProse }],
      }
    );

    // 2. Unsettled standard run with requestImages and nativeRisuAuthored
    const { run: authoredNativeRun, source: authoredNativeSource } = commitSceneWithSnapshot(
      store,
      chat.id,
      'Authored native turn',
      `Authored native prose: ${sceneProse}`,
      {
        settled: undefined,
        requestImages: [img],
        nativeRisuAuthored: {
          version: 1,
          action: 'button',
          greeting: false,
          messages: [
            { role: 'user', data: 'Button prompt', requestImageIndexes: [0] },
            { role: 'char', data: 'Ignored' },
          ],
        } as unknown as RunSnapshot['nativeRisuAuthored'],
        history: store.history(store.chat(chat.id).headRevision),
      }
    );

    // 3. 18 unsettled legacy Native Risu runs with O(k) history, logicalHistory, and nativeRisuExecution.output
    for (let i = 0; i < 18; i++) {
      const currentHistory = store.history(store.chat(chat.id).headRevision);
      const priorMessages = captureLogicalHistory(store, snapshotForHistory(currentHistory));
      const priorNativeMessages = priorMessages
        .filter((message) => message.sourceKind !== 'authored-start')
        .map((message) => ({
          id: message.id,
          role: message.role === 'user' ? ('user' as const) : ('char' as const),
          data: message.text,
        }));
      const outputMessages = [
        ...priorNativeMessages.map((message) =>
          i === 5 && message.id === `native:${authoredNativeSource.id}:0`
            ? { ...message, data: 'Button prompt (rewritten by native output)' }
            : message
        ),
        { id: 'current-input', role: 'user' as const, data: `Native turn ${i}` },
        { id: 'current-output', role: 'char' as const, data: `Native prose ${i}: ${sceneProse}` },
      ];
      commitSceneWithSnapshot(
        store,
        chat.id,
        `Native turn ${i}`,
        `Native prose ${i}: ${sceneProse}`,
        {
          settled: undefined,
          history: currentHistory,
          logicalHistory: priorMessages,
          nativeRisuExecution: {
            fields: {},
            request: `Native turn ${i}`,
            requestPresent: true,
            messages: priorNativeMessages,
            output: {
              messages: outputMessages,
              variables: {},
            },
          } as RunSnapshot['nativeRisuExecution'],
        }
      );
    }

    const fullHistory = store.history(store.chat(chat.id).headRevision);
    const beforeMessages = captureLogicalHistory(store, snapshotForHistory(fullHistory));
    const storedBytesBefore = (
      store.db
        .prepare('SELECT SUM(length(snapshot)) AS total FROM runs WHERE chat_id=?')
        .get(chat.id) as { total: number }
    ).total;

    // Compact a single unsettled completed run via releaseCompletedRunInputs
    releaseCompletedRunInputs(store.db, authoredRun.id);
    const compactedAuthored = store.run(authoredRun.id).snapshot;
    expect(compactedAuthored.settled).toBe(true);
    expect(compactedAuthored.history).toEqual([]);
    expect(compactedAuthored.packageStart?.mode).toBe('authored');
    expect(compactedAuthored.narrativeReceipt).toBeDefined();
    expect(compactedAuthored.visualReceipt).toBeDefined();

    // Compact all remaining unsettled completed runs via pruneExpiredExecutionInputs
    const firstSweep = pruneExpiredExecutionInputs(store.db);
    expect(firstSweep.runs).toBeGreaterThanOrEqual(19);

    // Idempotent: second sweep performs zero rewrites
    const secondSweep = pruneExpiredExecutionInputs(store.db);
    expect(secondSweep.runs).toBe(0);

    // Preserves requestImages and nativeRisuAuthored on compacted runs
    const compactedNativeAuthored = store.run(authoredNativeRun.id).snapshot;
    expect(compactedNativeAuthored.settled).toBe(true);
    expect(compactedNativeAuthored.requestImages).toEqual([img]);
    expect(compactedNativeAuthored.nativeRisuAuthored?.messages).toHaveLength(2);

    // Stored snapshot size shrinks dramatically (no O(k) history/logicalHistory/nativeRisuExecution)
    const storedBytesAfter = (
      store.db
        .prepare('SELECT SUM(length(snapshot)) AS total FROM runs WHERE chat_id=?')
        .get(chat.id) as { total: number }
    ).total;
    expect(storedBytesAfter).toBeLessThan(storedBytesBefore / 5);

    // Inspect primary SQL and verify guarded json_extract + zero legacy snapshot extraction + exact parity
    const executedSql: string[] = [];
    const origStmt = store.stmt.bind(store);
    const stmtSpy = vi.spyOn(store, 'stmt').mockImplementation((sql: string) => {
      executedSql.push(sql);
      return origStmt(sql);
    });
    const usage = { statements: 0, elapsedMs: 0 };
    const afterMessages = measureSql(usage, () =>
      captureLogicalHistory(store, snapshotForHistory(fullHistory))
    );
    stmtSpy.mockRestore();

    expect(afterMessages).toEqual(beforeMessages);
    expect(usage.statements).toBeLessThanOrEqual(2);

    const primarySql = executedSql.find((sql) => sql.includes('FROM sources s'));
    expect(primarySql).toBeDefined();
    // Every optional json_extract in the primary query must be guarded by a CASE WHEN substring check
    expect(primarySql).not.toMatch(/,\s*json_extract\(r\.snapshot,/);
    expect(primarySql).not.toContain(
      "CASE WHEN json_extract(r.snapshot, '$.nativeRisuExecution.output') IS NOT NULL"
    );

    // Verify all compacted rows return null for legacyNativeSnapshotJson (no quadratic extraction)
    const primaryRows = origStmt(primarySql!).all(
      JSON.stringify(fullHistory.map((entry) => entry.revision))
    ) as { legacyNativeSnapshotJson?: string | null }[];
    expect(primaryRows).toHaveLength(fullHistory.length);
    for (const row of primaryRows) {
      expect(row.legacyNativeSnapshotJson ?? null).toBeNull();
    }
  });
});
