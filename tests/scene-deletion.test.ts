import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { forkChat } from '../server/chat-fork.js';
import { readChatVariables, writeChatVariables } from '../server/chat-variables.js';
import { OrphanMemory } from '../server/orphan-memory.js';
import { nativeSourceSnapshot } from '../server/risu-native-actions.js';
import { readStoredRunSnapshot } from '../server/run-projections.js';
import { deleteScenes, sceneDeletionImpact } from '../server/scene-deletion.js';
import { updateSceneContext } from '../server/scene-context.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestDirectory } from './fixtures/test-directory.js';
import { recordToolDiagnostic } from '../server/execution-diagnostics.js';
import { helperArgumentDiagnostic } from '../server/helper-diagnostics.js';
import { helperCallOperationId, HelperWorkspace } from '../server/helper-workspace.js';
import { invokeTaskTool, type TaskControlActions } from '../server/helper-task-tools.js';
import type { HelperConversation, HelperTask } from '../core/helper.js';
import { deleteChat } from '../server/chat-deletion.js';
import {
  helperCall,
  helperDone,
  runScriptedChatHelper,
  selectFixtureModels,
} from './fixtures/scripted-helper.js';

const owned: { store: Store; remove: () => void }[] = [];
afterEach(() => {
  for (const item of owned.splice(0)) {
    item.store.close();
    item.remove();
  }
});
function database() {
  const temporary = createTestDirectory('uimori-scene-deletion-');
  const store = new Store(join(temporary.directory, 'synthetic.sqlite'));
  owned.push({ store, remove: temporary.remove });
  return store;
}
function queued(store: Store, chatId: string) {
  const chat = store.chat(chatId),
    profile = store.product.snapshot(chatId);
  return store.createRun(
    chatId,
    {
      request: 'Synthetic continuation',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    },
    (current) => ({
      chatId,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request: 'Synthetic continuation',
      history: store.history(current.headRevision),
      resources: store.product.resources(chatId, profile),
      profile,
    })
  ).run;
}
function complete(store: Store, chatId: string, text: string) {
  const run = queued(store, chatId);
  store.startRun(run.id);
  return store.completeRun(run.id, text, {
    modelCalls: 0,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
  });
}
function variable(store: Store, chatId: string, value: string) {
  const chat = store.chat(chatId);
  return writeChatVariables(store, chatId, {
    expectedRevision: readChatVariables(store, chatId).revision,
    expectedSourceHash: chat.headRevision ? store.source(chat.headRevision).hash : null,
    idempotencyKey: randomUUID(),
    values: { chapter: value },
  });
}
function manuscript() {
  const store = database(),
    chat = createFixtureChat(store, 'Synthetic A B C');
  variable(store, chat.id, 'A');
  const a = complete(store, chat.id, 'Scene A: the beginning.');
  variable(store, chat.id, 'B');
  const b = complete(store, chat.id, 'Scene B: the bridge.');
  const note = store.story.notes.write(chat.id, {
    text: 'A remembered bridge.',
    author: 'Synthetic author',
    expectedRevision: 0,
    expectedHeadRevision: b.id,
    idempotencyKey: 'bridge-note',
  }).note;
  variable(store, chat.id, 'C');
  const c = complete(store, chat.id, 'Scene C: the conclusion.');
  return { store, chatId: chat.id, a, b, c, note };
}
function request(f: ReturnType<typeof manuscript>, scope: 'only' | 'following' = 'only') {
  return {
    ...sceneDeletionImpact(f.store, f.chatId, f.b.id).request,
    scope,
    idempotencyKey: randomUUID(),
  };
}
function intact(store: Store) {
  expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
}

test('deleting only B preserves C identity, text and hash, reconnects it to A and leaves an independent copy untouched', async () => {
  const f = manuscript(),
    { store, chatId, a, b, c } = f;
  const copied = forkChat(store, chatId, {
    fromRevision: c.id,
    idempotencyKey: 'independent-copy',
  });
  const copyBefore = store.history(copied.headRevision);
  const tool = {
    callId: 'audit',
    name: 'story.search',
    args: { query: 'Scene B: the bridge.' },
    result: { items: [] },
    denied: false,
  };
  for (const source of [a, b, c])
    recordToolDiagnostic(store.db, { kind: 'run', id: source.runId, origin: 'writer' }, tool);
  const copiedRunId = store.source(copied.headRevision!).runId;
  recordToolDiagnostic(store.db, { kind: 'run', id: copiedRunId, origin: 'writer' }, tool);
  expect(copyBefore.map((source) => source.revision)).not.toContain(b.id);
  const variables = readChatVariables(store, chatId);
  const impact = sceneDeletionImpact(store, chatId, b.id);
  expect(impact).toMatchObject({
    sourceId: b.id,
    onlyCount: 1,
    followingCount: 2,
    orphanNoteCount: { only: 1, following: 1 },
  });
  const result = await deleteScenes(store, chatId, b.id, request(f));
  const diagnostics = (runId: string) =>
    store.db
      .prepare('SELECT COUNT(*) AS n FROM execution_tool_diagnostics WHERE run_id=?')
      .get(runId)!.n;
  expect([a.runId, b.runId, c.runId, copiedRunId].map(diagnostics)).toEqual([1, 0, 0, 1]);
  expect(result).toMatchObject({ deleted: true, sourceIds: [b.id], headRevision: c.id });
  expect(store.history(store.chat(chatId).headRevision).map((source) => source.revision)).toEqual([
    a.id,
    c.id,
  ]);
  expect(store.source(c.id)).toMatchObject({
    id: c.id,
    text: c.text,
    hash: c.hash,
    parentRevision: a.id,
  });
  expect(store.run(c.runId).parentRevision).toBe(a.id);
  expect(readChatVariables(store, chatId)).toEqual(variables);
  expect(store.history(store.chat(copied.id).headRevision)).toEqual(copyBefore);
  expect(store.db.prepare('SELECT id FROM sources WHERE id=?').get(b.id)).toBeUndefined();
  expect(store.db.prepare('SELECT id FROM runs WHERE id=?').get(b.runId)).toBeUndefined();
  intact(store);
});

test('scene deletion removes retained helper previews without changing outcomes or other chats', async () => {
  const f = manuscript();
  const workspace = new HelperWorkspace(f.store);
  const conversation = workspace.open({ kind: 'chat', chatId: f.chatId });
  const otherChat = createFixtureChat(f.store, 'Independent helper chat');
  const otherConversation = workspace.open({ kind: 'chat', chatId: otherChat.id });
  const createTask = (target: HelperConversation, key: string, status: 'completed' | 'failed') => {
    const task = workspace.enqueue(target.id, key, 'Edit the scene', {
      scope: target.scope,
      model: {} as never,
      history: [{ id: f.b.id, role: 'assistant', text: f.b.text }],
      persona: '',
      limits: { totalCalls: 3, helperCalls: 2 },
    });
    expect(workspace.start(task.id, 'owner')).toBe(true);
    const callId = `call-${key}`;
    const args = helperArgumentDiagnostic({
      name: 'scene.patch',
      arguments: { sourceId: f.b.id, target: 'original', text: f.b.text },
    });
    workspace.event(target.id, task.id, 'tool.started', {
      name: 'scene.patch',
      callId,
      startedAt: '2026-01-01T00:00:00.000Z',
      queueMs: 4,
      ...args,
    });
    const receiptId = `${task.id}:${helperCallOperationId(task.id, callId)}`;
    workspace.operation(task.id, receiptId, { name: 'scene.patch' }, () => ({ changed: true }));
    workspace.event(target.id, task.id, 'tool.finished', {
      name: 'scene.patch',
      callId,
      denied: false,
      elapsedMs: 12,
      queueMs: 4,
      originalResultChars: 20,
      providedResultChars: 20,
      finishedAt: '2026-01-01T00:00:00.012Z',
      result: { changed: true },
    });
    expect(workspace.finish(task.id, 'owner', 1, status, 'Finished', null)).toBe(true);
    return task;
  };
  const completed = createTask(conversation, 'completed', 'completed');
  const failed = createTask(conversation, 'failed', 'failed');
  const other = createTask(otherConversation, 'other', 'completed');
  expect(workspace.task(completed.id).snapshot.history).toEqual([]);
  expect(workspace.task(failed.id).snapshot.history).toHaveLength(1);
  const inspect = (id: string) => {
    const result = invokeTaskTool(
      f.store,
      { id: 'inspector' } as HelperTask,
      'task.inspect',
      { kind: 'helper', id, includeDiagnostics: true },
      randomUUID(),
      {} as TaskControlActions
    );
    if (!('id' in result)) throw new Error('Expected one inspected helper task');
    return result;
  };
  const before = [completed, failed, other].map((task) => inspect(task.id));
  const messages = f.store.db.prepare('SELECT * FROM helper_messages ORDER BY rowid').all();
  for (const view of before)
    expect(view.diagnostics?.tools?.items[0]?.argsPreview).toContain(f.b.text);

  await deleteScenes(f.store, f.chatId, f.b.id, request(f));

  const after = [completed, failed, other].map((task) => inspect(task.id));
  for (let i = 0; i < 2; i++) {
    expect(after[i].diagnostics?.tools?.items[0]).toEqual({
      ...before[i].diagnostics?.tools?.items[0],
      argsPreview: '[arguments removed after scene deletion]',
      argsRedacted: true,
    });
    expect(after[i].status).toBe(before[i].status);
    expect(after[i].usage).toEqual(before[i].usage);
    expect(after[i].committedEffects).toEqual(before[i].committedEffects);
    expect(after[i].diagnostics?.toolResultSizes).toEqual(before[i].diagnostics?.toolResultSizes);
    expect(JSON.stringify(after[i].diagnostics?.tools)).not.toContain(f.b.text);
  }
  expect(after[2].diagnostics?.tools).toEqual(before[2].diagnostics?.tools);
  expect(f.store.db.prepare('SELECT * FROM helper_messages ORDER BY rowid').all()).toEqual(
    messages
  );
  expect(workspace.task(failed.id).snapshot.invalidatedBySceneDeletion).toBe(true);
  intact(f.store);
});

test('scene and chat deletion remove previews another conversation recorded for the deleted chat', async () => {
  const f = manuscript();
  selectFixtureModels(f.store);
  const otherChat = createFixtureChat(f.store, 'Helper elsewhere');
  const note = (text: string) => helperCall('notes', 'notes.write', { chatId: f.chatId, text });
  const first = await runScriptedChatHelper(f.store, otherChat.id, [
    helperCall('scene', 'scene.patch', {
      chatId: f.chatId,
      sourceId: f.b.id,
      target: 'original',
      text: 'Hidden scene replacement',
    }),
    note('Private note before scene deletion'),
    helperDone,
  ]);
  const previews = () =>
    first.runtime.workspace
      .events(first.task.conversationId)
      .filter((event) => event.kind === 'tool.started')
      .map((event) => (event.data as { argsPreview: string }).argsPreview);
  expect(previews().join()).toContain('Hidden scene replacement');
  await deleteScenes(f.store, f.chatId, f.b.id, request(f));
  expect(previews()).toEqual(Array(2).fill('[arguments removed after scene deletion]'));
  await runScriptedChatHelper(f.store, otherChat.id, [
    note('Private note before chat deletion'),
    helperDone,
  ]);
  expect(previews()[2]).toContain('Private note before chat deletion');
  deleteChat(f.store, f.chatId);
  expect(previews()[2]).toBe('[arguments removed after chat deletion]');
});

test('deleting B and following scenes restores A checkpoint and preserves the removed note as invisible orphan memory', async () => {
  const f = manuscript(),
    { store, chatId, a, b, c, note } = f;
  const variables = readChatVariables(store, chatId);
  store.editSource(b.id, { expectedRevision: 0, text: 'Edited bridge.' });
  store.editTranslation(b.id, {
    expectedRevision: 0,
    expectedSourceHash: store.source(b.id).hash,
    text: '번역된 다리.',
  });
  const result = await deleteScenes(store, chatId, b.id, request(f, 'following'));
  expect(result.sourceIds).toEqual([b.id, c.id]);
  expect(store.chat(chatId).headRevision).toBe(a.id);
  expect(readChatVariables(store, chatId)).toEqual({
    revision: variables.revision + 1,
    values: { chapter: 'A' },
  });
  expect(store.story.detail(chatId).notes).toEqual([]);
  expect(
    JSON.parse(
      String(store.db.prepare('SELECT entry FROM author_notes WHERE id=?').get(note.id)?.entry)
    )
  ).toEqual(note);
  expect(new OrphanMemory(store).detail(chatId).entries).toContainEqual({
    kind: 'note',
    note,
    reason: 'missing-source',
  });
  for (const id of [b.id, c.id]) {
    expect(store.db.prepare('SELECT id FROM sources WHERE id=?').get(id)).toBeUndefined();
    expect(
      store.db.prepare('SELECT source_id FROM chat_variable_outputs WHERE source_id=?').get(id)
    ).toBeUndefined();
  }
  expect(
    store.db.prepare('SELECT source_id FROM source_edits WHERE source_id=?').get(b.id)
  ).toBeUndefined();
  expect(store.db.prepare('SELECT id FROM jobs WHERE source_revision=?').get(b.id)).toBeUndefined();
  intact(store);
});

test('a stale head, settings, or hash review rejects deletion without changing the manuscript', async () => {
  const f = manuscript();
  const stale = [
    { expectedHeadRevision: f.a.id },
    { expectedSettingsRevision: request(f).expectedSettingsRevision + 1 },
    { expectedSourceHash: '0'.repeat(64) },
  ];
  for (const change of stale)
    await expect(
      deleteScenes(f.store, f.chatId, f.b.id, { ...request(f), ...change })
    ).rejects.toThrow('REVISION_CONFLICT');
  expect(
    f.store.history(f.store.chat(f.chatId).headRevision).map((source) => source.revision)
  ).toEqual([f.a.id, f.b.id, f.c.id]);
  intact(f.store);
});

test('a later source, request context, or variables change after reviewing a following deletion requires a fresh review', async () => {
  const f = manuscript();
  const changes = [
    () => f.store.editSource(f.c.id, { expectedRevision: 0, text: 'Revised conclusion.' }),
    () =>
      updateSceneContext(f.store, f.b.id, {
        expectedRevision: 0,
        requestText: 'Revised bridge request.',
      }),
    () => variable(f.store, f.chatId, 'Revised after review'),
  ];
  for (const change of changes) {
    const command = request(f, 'following');
    change();
    const variables = readChatVariables(f.store, f.chatId);
    await expect(deleteScenes(f.store, f.chatId, f.b.id, command)).rejects.toThrow(
      'REVISION_CONFLICT'
    );
    expect(
      f.store.history(f.store.chat(f.chatId).headRevision).map((source) => source.revision)
    ).toEqual([f.a.id, f.b.id, f.c.id]);
    expect(readChatVariables(f.store, f.chatId)).toEqual(variables);
  }
  intact(f.store);
});

test('active generation and outstanding provider calls reject a reviewed deletion; an identical completed request is idempotent', async () => {
  const f = manuscript(),
    command = request(f),
    pending = queued(f.store, f.chatId);
  expect(() => sceneDeletionImpact(f.store, f.chatId, f.b.id)).toThrow('CHAT_DELETE_WORK_ACTIVE');
  await expect(deleteScenes(f.store, f.chatId, f.b.id, command)).rejects.toThrow(
    'CHAT_DELETE_WORK_ACTIVE'
  );
  f.store.finishRun(pending.id, 'cancelled', 'Synthetic cancellation');
  f.store.db
    .prepare(
      "INSERT INTO attempts(id,chat_id,run_id,role,connection_id,model_id,status,request) VALUES('scene-delete-attempt',?,?,'main','fixture','fixture','running','{}')"
    )
    .run(f.chatId, pending.id);
  await expect(deleteScenes(f.store, f.chatId, f.b.id, command)).rejects.toThrow(
    'CHAT_DELETE_PROVIDER_ACTIVE'
  );
  f.store.db
    .prepare("UPDATE attempts SET status='cancelled' WHERE id='scene-delete-attempt'")
    .run();
  const published: string[] = [];
  const remove = () =>
    deleteScenes(f.store, f.chatId, f.b.id, command, (chatId) => published.push(chatId));
  const deleted = await remove();
  expect(published).toEqual([f.chatId]);
  expect(await remove()).toEqual(deleted);
  await expect(
    deleteScenes(f.store, f.chatId, f.b.id, { ...command, scope: 'following' })
  ).rejects.toThrow();
  const active = queued(f.store, f.chatId);
  expect(await remove()).toEqual(deleted);
  expect(published).toEqual([f.chatId]);
  expect(f.store.run(active.id).status).toBe('queued');
  expect(f.store.chat(f.chatId).settingsRevision).toBe(deleted.settingsRevision);
  intact(f.store);
});

test('C native message edits cannot resurrect the removed B in reconstructed history', async () => {
  const f = manuscript(),
    { store, chatId, b, c } = f;
  const snapshot = readStoredRunSnapshot(store, c.runId);
  snapshot.messageChanges = {
    removed: [],
    updated: [
      {
        message: {
          id: `source:${b.id}`,
          role: 'assistant',
          text: 'Native revised bridge.',
          sourceRevision: b.id,
          sourceHash: b.hash,
        },
      },
    ],
    order: [`request:${b.id}`, `source:${b.id}`, `source:${c.id}`],
  };
  store.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify(snapshot), c.runId);
  expect(nativeSourceSnapshot(store, chatId, c.id).snapshot.logicalHistory).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: `source:${b.id}`, text: 'Native revised bridge.' }),
    ])
  );
  await deleteScenes(store, chatId, b.id, request(f));
  const history = nativeSourceSnapshot(store, chatId, c.id).snapshot.logicalHistory!;
  expect(
    history.some(
      (message) =>
        message.id === `source:${b.id}` ||
        message.id === `request:${b.id}` ||
        message.sourceRevision === b.id
    )
  ).toBe(false);
  expect(
    history.some((message) => message.id === `source:${c.id}` && message.text === c.text)
  ).toBe(true);
  intact(store);
});

test('failed runs that captured deleted text lose that captured context and cannot be retried', async () => {
  const f = manuscript(),
    failed = queued(f.store, f.chatId);
  f.store.finishRun(failed.id, 'failed', 'Synthetic provider failure');
  const at = new Date().toISOString();
  f.store.db
    .prepare(`INSERT INTO context_jobs
    (id,chat_id,request_key,command,status,snapshot,error,created_at,updated_at)
    VALUES(?,?,?,?,'failed',?,?,?,?)`)
    .run('failed-context', f.chatId, 'failed', '{}', '{}', 'PROVIDER_FAILED', at, at);
  const released = readStoredRunSnapshot(f.store, failed.id);
  expect(released.history).toEqual([]);
  expect(released.capturedSources).toContain(f.b.id);
  await deleteScenes(f.store, f.chatId, f.b.id, request(f));
  const snapshot = readStoredRunSnapshot(f.store, failed.id);
  expect(snapshot.invalidatedBySceneDeletion).toBe(true);
  expect(snapshot.capturedSources).toBeUndefined();
  expect(
    f.store.db.prepare("SELECT snapshot,error FROM context_jobs WHERE id='failed-context'").get()
  ).toEqual({ snapshot: null, error: 'CONTEXT_JOB_SCENE_DELETED' });
  expect(() => f.store.retryRun(failed.id, 'deleted-context-retry')).toThrow(
    'SCENE_DELETED_RETRY_UNAVAILABLE'
  );
  intact(f.store);
});

test('a deletion an earlier version recorded replays its recorded result', async () => {
  const f = manuscript();
  const command = request(f);
  const recorded = {
    deleted: true,
    chatId: f.chatId,
    sourceIds: [f.b.id],
    headRevision: f.c.id,
    settingsRevision: command.expectedSettingsRevision + 1,
  };
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        chatId: f.chatId,
        sourceId: f.b.id,
        scope: command.scope,
        expectedHead: command.expectedHeadRevision,
        expectedSettings: command.expectedSettingsRevision,
        expectedHash: command.expectedSourceHash,
        expectedHistoryHash: command.expectedHistoryHash,
        expectedVariablesRevision: command.expectedVariablesRevision,
      })
    )
    .digest('hex');
  f.store.db
    .prepare('INSERT INTO import_operations VALUES(?,?,?)')
    .run(
      `transcript:scene-delete:${f.chatId}:${command.idempotencyKey}`,
      digest,
      JSON.stringify(recorded)
    );
  expect(await deleteScenes(f.store, f.chatId, f.b.id, command)).toEqual(recorded);
  expect(
    f.store.history(f.store.chat(f.chatId).headRevision).map((source) => source.revision)
  ).toEqual([f.a.id, f.b.id, f.c.id]);
});
