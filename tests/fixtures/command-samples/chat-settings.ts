import { randomUUID } from 'node:crypto';
import { deleteChat } from '../../../server/chat-deletion.js';
import { executeOperation } from '../../../server/command.js';
import { applyOrphanMemoryCommand } from '../../../server/commands/orphan-memory.js';
import { OrphanMemory, orphanMemoryPorts } from '../../../server/orphan-memory.js';
import { createStorePorts } from '../../../server/store-ports.js';
import { createFixtureChat } from '../chat.js';
import { defineCommandSamples } from '../command-registry.js';
import { completedSource } from '../illustration.js';

export default defineCommandSamples({
  samples: {
    'chat-settings.writeVariables'(store) {
      const { id: chatId } = createFixtureChat(store, 'Variables command probe');
      const head = {
        chatId,
        expectedRevision: 0,
        expectedSourceHash: null,
        idempotencyKey: randomUUID(),
      };
      const ports = createStorePorts(store);
      return {
        inputs: [
          { ...head, values: { mood: 'calm' } },
          { ...head, set: { mood: 'steady' } },
        ],
        stale: {
          chatId: () => deleteChat(store, chatId),
          expectedRevision: () =>
            ports.tx.transaction((tx) => {
              const current = ports.chatVariables.read(chatId);
              ports.chatVariables.save(tx, chatId, { ...current, revision: current.revision + 1 });
            }),
          expectedSourceHash: () => completedSource(store, chatId, 'Another scene'),
        },
      };
    },
    'chat-settings.updateStoryGuide'(store) {
      const { id: chatId } = createFixtureChat(store, 'Guide command probe');
      const head = { chatId, expectedRevision: 0 };
      const current = store.storyGuide.get(chatId);
      const changes = { enabled: true, work: 'Harbor Chronicle' };
      const ports = createStorePorts(store);
      return {
        inputs: [
          { ...head, config: { ...current.config, ...changes } },
          { ...head, changes },
        ],
        stale: {
          chatId: () => deleteChat(store, chatId),
          expectedRevision: () =>
            ports.tx.transaction((tx) => {
              store.storyGuide.save(tx, chatId, current.revision + 1, current.config);
            }),
        },
      };
    },
    'chat-settings.applyOrphanMemory'(store) {
      const { id: chatId } = createFixtureChat(store, 'Orphan memory command probe');
      const entryId = randomUUID();
      store.db.prepare('INSERT INTO author_notes VALUES(?,?,?,NULL,NULL)').run(
        entryId,
        chatId,
        JSON.stringify({
          id: entryId,
          chatId,
          kind: 'author-note',
          atRevision: randomUUID(),
          atHash: 'b'.repeat(64),
          text: 'A note whose scene is gone.',
          declaration: { author: 'Probe', text: 'A note whose scene is gone.' },
        })
      );
      const detail = new OrphanMemory(store).detail(chatId);
      const head = {
        chatId,
        kind: 'note' as const,
        entryId,
        expectedRevision: detail.revision,
        expectedLoreRevision: detail.loreRevision,
        expectedHeadRevision: detail.headRevision,
        expectedHeadHash: detail.headHash,
        idempotencyKey: randomUUID(),
      };
      const laterScene = () => completedSource(store, chatId, 'A scene written later.');
      return {
        inputs: [{ ...head, action: 'reanchor' }],
        stale: {
          chatId: () => deleteChat(store, chatId),
          entryId: () =>
            executeOperation(applyOrphanMemoryCommand, orphanMemoryPorts(store), {
              ...head,
              action: 'retire',
              idempotencyKey: randomUUID(),
            }),
          expectedRevision: () =>
            store.story.notes.write(chatId, {
              text: 'Another note.',
              author: 'Probe',
              expectedRevision: detail.revision,
              expectedHeadRevision: detail.headRevision,
              idempotencyKey: randomUUID(),
            }),
          expectedLoreRevision: () =>
            store.db.prepare('INSERT INTO chat_override_heads VALUES(?,1)').run(chatId),
          expectedHeadRevision: laterScene,
          expectedHeadHash: laterScene,
        },
      };
    },
  },
  ports: (store) => {
    const { orphanMemory, authorNoteReceipt } = orphanMemoryPorts(store);
    return { orphanMemory, authorNoteReceipt };
  },
});
