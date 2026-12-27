import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { Store, type Source } from '../../server/store.js';
import { createFixtureChat } from './chat.js';
import { createTestDirectory } from './test-directory.js';

export function createTestStore() {
  const temp = createTestDirectory('uimori-story-');
  onTestFinished(temp.remove);
  return openTestStore(join(temp.directory, 'story.sqlite'));
}

export function reopenTestStore(store: Store) {
  store.close();
  return openTestStore(store.path);
}

function openTestStore(path: string) {
  const store = new Store(path);
  onTestFinished(() => {
    if (store.db.isOpen) store.close();
  });
  return store;
}

export function queued(store: Store, chatId: string, request = 'Requested scene') {
  const chat = store.chat(chatId),
    profile = store.profiles.snapshot(chatId);
  return store.createRun(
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
      resources: store.profiles.resources(chatId, profile),
      profile,
    })
  ).run;
}

export function completedSource(
  store: Store,
  chatId: string,
  text = 'A lantern swung above the quiet river.\n\nMira waited on the pier.'
): Source & { runId: string } {
  const run = queued(store, chatId, `Synthetic scene ${randomUUID()}`);
  store.startRun(run.id);
  return store.source(
    store.completeRun(run.id, text, {
      modelCalls: 0,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
    }).id
  ) as Source & { runId: string };
}

export function chatWithSource(store: Store, title = 'Synthetic illustration chat') {
  const chat = createFixtureChat(store, title);
  return { chat, source: completedSource(store, chat.id) };
}
