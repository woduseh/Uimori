import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { createApp } from '../server/app.js';
import { BackupService } from '../server/db/backup-service.js';
import { restoreBackup } from '../server/db/restore-backup.js';
import { restoreIllustrations } from '../server/illustration/illustration-copy.js';
import { PNG_BASE64 } from './fixtures/illustration.js';
import { expect, onTestFinished, test } from 'vitest';
import { readChatVariables } from '../server/chat/chat-variables.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { captureLogicalHistory } from '../server/library/prompt-snapshot.js';
import { applyNativeRisuAction, nativeSourceSnapshot } from '../server/risu/risu-native-actions.js';
import { disposeNativeRisuChatSessions } from '../server/risu/risu-native-lua-session.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { completedSource, createTestStore, reopenTestStore } from './fixtures/story.js';
import { nativeContent } from './fixtures/native-content.js';

const script = `
onButtonClick = async(function(id, name)
  setChatVar(id, "seen", getChatLength(id))
  if name == "reset" then
    cbs("{{setvar::seen}}{{setvar::empty::}}")
    setChatVar(id, "viaLua", getChatVar(id, "seen"))
    setChatVar(id, "viaCbs", cbs("{{getvar::seen}}"))
  end
  if name == "edit" then setChat(id, 1, "Revised") end
  if name == "append" then addChat(id, "char", "Added") end
  if name == "delete" then removeChat(id, 0) removeChat(id, 0) end
  if name == "bundle" then
    addChat(id, "user", "First input")
    addChat(id, "user", "Second input")
    addChat(id, "char", "Reply")
  end
  if name == "edit-input" then setChat(id, -2, "New override") end
end)
`;

function fixture() {
  const store = createTestStore();
  const input = fixtureBotInput();
  input.package = nativeContent({
    ...input.package.nativeRisu.card,
    extensions: {
      risuai: {
        triggerscript: [
          { type: 'start', conditions: [], effect: [{ type: 'triggerlua', code: script }] },
        ],
      },
    },
  });
  const bot = store.product.content(input);
  const { id } = createFixtureChat(store, 'Native actions', { botId: bot.id });
  onTestFinished(() => disposeNativeRisuChatSessions(id));
  const history = () => store.history(store.chat(id).headRevision);
  const variables = () => readChatVariables(store, id);
  const add = (text: string) => completedSource(store, id, text);
  const command = (name: string) => {
    const source = store.source(store.chat(id).headRevision!);
    const body = {
      kind: 'button',
      name,
      expectedHeadRevision: source.id,
      expectedHeadHash: source.hash,
      expectedVariableRevision: variables().revision,
      idempotencyKey: randomUUID(),
    };
    return (options?: Parameters<typeof applyNativeRisuAction>[4]) =>
      applyNativeRisuAction(store, id, source.id, body, options);
  };
  return { store, id, add, history, variables, command };
}

test('a restored Risu scene serves its illustration and accepts an action only once', async () => {
  const { store, id, add, history, variables } = fixture();
  const source = add('The harbor lamp');
  const art = await sharp(Buffer.from(PNG_BASE64, 'base64')).webp().toBuffer();
  store.transaction(() =>
    restoreIllustrations(store, history(), [
      { entry: 0, mime: 'image/webp', base64: art.toString('base64'), title: 'Harbor' },
    ])
  );
  const imageId = store.db.prepare('SELECT id FROM illustration_images').get()!.id;
  const payload = {
    kind: 'button',
    name: 'append',
    expectedHeadRevision: source.id,
    expectedHeadHash: source.hash,
    expectedVariableRevision: variables().revision,
    idempotencyKey: randomUUID(),
  };
  const backups = new BackupService(store, 'test', join(dirname(store.path), 'snapshots'));
  backups.start();
  await backups.close();
  const [snapshot] = await backups.list();
  store.close();
  const { file } = await restoreBackup(
    join(backups.directory, snapshot.id),
    join(dirname(store.path), 'restored')
  );
  const app = await createApp({
    dbPath: file,
    buildId: 'restore',
    testMode: true,
    updateCheck: false,
  });
  onTestFinished(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  const imgResponse = await app.inject({
    method: 'GET',
    url: `/api/illustration-images/${imageId}`,
  });
  expect(imgResponse.statusCode).toBe(200);
  expect(imgResponse.rawPayload).toEqual(art);
  for (const created of [true, false]) {
    const response = await app.inject({
      method: 'POST',
      url: `/api/chats/${id}/sources/${source.id}/risu-action`,
      payload,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ created });
  }
  expect(app.store.history(app.store.chat(id).headRevision).map((scene) => scene.text)).toEqual([
    source.text,
    'Added',
  ]);
});

test('Lua sees omitted CBS values as unset and the removal survives reopening the chat', async () => {
  const { store, id, add, command } = fixture();
  add('A quiet room');
  await command('variables')();
  expect(readChatVariables(store, id).values.seen).toBe('2');
  await command('reset')();
  const saved = readChatVariables(reopenTestStore(store), id).values;
  expect(saved).not.toHaveProperty('seen');
  expect(saved).toMatchObject({ empty: '', viaLua: 'null', viaCbs: 'null' });
});

test('an action changing only variables preserves the whole branch when a scene is excluded', async () => {
  const { store, add, history, variables, command } = fixture();
  const hidden = add('Hidden');
  add('Visible');
  updateSceneContext(store, hidden.id, { expectedRevision: 0, sceneEnabled: false });
  const before = history();
  const reader = nativeSourceSnapshot(store, hidden.chatId, hidden.id, undefined, 'reader');
  expect(
    reader.snapshot.logicalHistory
      ?.filter((message) => message.role === 'assistant')
      .map((message) => message.text)
  ).toEqual(['Hidden', 'Visible']);
  const click = command('variables');
  const result = await click();
  expect(variables().values.seen).toBe('2');
  expect(history()).toEqual(before);
  expect(store.db.prepare('SELECT count(*) AS n FROM sources').get()?.n).toBe(2);
  expect(await click()).toMatchObject({ created: false, runId: result.runId });
});

test('appending to a fully excluded history keeps the original head as parent', async () => {
  const { add, history, variables, command, store } = fixture();
  const hidden = add('Hidden');
  updateSceneContext(store, hidden.id, { expectedRevision: 0, sceneEnabled: false });
  const before = history();
  await command('append')();
  expect(variables().values.seen).toBe('0');
  expect(history()).toEqual([...before, expect.objectContaining({ text: 'Added' })]);
});

test('a simulated model call is accounted once on the reserved action when it appends a scene', async () => {
  const { store, add, command, history } = fixture();
  const first = add('First');
  const result = await command('append')({
    createHost: (_id, _snapshot, usage) => {
      usage.modelCalls = 1;
      usage.inputTokens = 123;
      return undefined;
    },
  });
  expect(history().map((item) => item.text)).toEqual(['First', 'Added']);
  expect(history()[0].revision).toBe(first.id);
  expect(store.run(result.runId).usage).toMatchObject({ modelCalls: 1, inputTokens: 123 });
});

test('an override survives appending, and editing it preserves the original grouped requests', async () => {
  const { store, add, history, command } = fixture();
  add('First');
  await command('bundle')();
  const bundled = history().at(-1)!;
  updateSceneContext(store, bundled.revision, { expectedRevision: 0, requestText: 'Override' });
  await command('edit-input')();
  const edited = history().at(-1)!;
  expect(edited.sceneContext?.requestText).toBe('New override');
  const snapshot = store.run(store.source(edited.revision).runId!).snapshot;
  expect(snapshot.nativeRisuAuthored?.messages.map((message) => message.data)).toEqual([
    'First input',
    'Second input',
    'Reply',
  ]);
  await command('append')();
  expect(history().at(-2)).toEqual(edited);
});

test('a context toggle while a script runs prevents applying a stale rewrite', async () => {
  const { store, add, history, command } = fixture();
  const first = add('First');
  const last = add('Last');
  await expect(
    command('edit')({
      createHost: () => {
        updateSceneContext(store, first.id, { expectedRevision: 0, sceneEnabled: false });
        return undefined;
      },
    })
  ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  expect(history().map((entry) => entry.revision)).toEqual([first.id, last.id]);
  expect(history()[0].sceneContext?.sceneEnabled).toBe(false);
});

test.each(['edit', 'delete'])(
  'a real %s keeps excluded scenes, requests and context overrides in the rewritten tail',
  async (name) => {
    const { store, add, history, variables, command } = fixture();
    const first = add('First');
    const hidden = add('Hidden');
    const answer = add('Answer');
    const replacement = add('Last');
    updateSceneContext(store, hidden.id, { expectedRevision: 0, sceneEnabled: false });
    updateSceneContext(store, answer.id, { expectedRevision: 0, requestEnabled: false });
    updateSceneContext(store, replacement.id, { expectedRevision: 0, requestText: 'Override' });
    const before = history();
    await command(name)();
    expect(variables().values.seen).toBe('5');
    const after = history();
    expect(after.map((entry) => entry.text)).toEqual([
      ...(name === 'edit' ? ['Revised'] : []),
      'Hidden',
      'Answer',
      'Last',
    ]);
    expect(store.source(first.id).text).toBe('First');
    expect(after.slice(-3).map((entry) => entry.sceneContext)).toEqual(
      before.slice(-3).map((entry) => entry.sceneContext)
    );
    const requests = after
      .slice(-3)
      .map((entry) => store.run(store.source(entry.revision).runId!).request);
    expect(requests).toEqual(
      [hidden, answer, replacement].map((source) => store.run(source.runId).request)
    );
    const logical = captureLogicalHistory(store, {
      ...store.run(first.runId).snapshot,
      history: after,
    });
    expect(logical.slice(-3).map((message) => message.text)).toEqual([
      'Answer',
      'Override',
      'Last',
    ]);
  }
);
