import { randomUUID } from 'node:crypto';
import { deleteChat } from '../../../server/chat-deletion.js';
import { updateSceneContext } from '../../../server/scene-context.js';
import { createStorePorts } from '../../../server/store-ports.js';
import {
  deleteScenes,
  sceneDeletionImpact,
  sceneDeletionPorts,
} from '../../../server/scene-deletion.js';
import { createFixtureChat } from '../chat.js';
import { defineCommandSamples } from '../command-registry.js';
import { completedSource } from '../illustration.js';

export default defineCommandSamples({
  samples: {
    'reader.deleteScenes'(store) {
      const { id: chatId } = createFixtureChat(store, 'Scene deletion command probe');
      const { id: sourceId } = completedSource(store, chatId, 'A scene the reader deletes.');
      const review = () => ({
        ...sceneDeletionImpact(store, chatId, sourceId).request,
        scope: 'only' as const,
        idempotencyKey: randomUUID(),
      });
      const ports = createStorePorts(store);
      return {
        inputs: [{ chatId, sourceId, ...review() }],
        stale: {
          chatId: () => deleteChat(store, chatId),
          sourceId: () => deleteScenes(store, chatId, sourceId, review()),
          expectedHeadRevision: () => completedSource(store, chatId, 'A later scene.'),
          expectedSettingsRevision: () => {
            const chat = store.chat(chatId);
            store.settings(chatId, chat.settingsRevision, chat.settings);
          },
          expectedSourceHash: () =>
            store.editSource(sourceId, { expectedRevision: 0, text: 'The scene, edited.' }),
          expectedHistoryHash: () =>
            updateSceneContext(store, sourceId, {
              expectedRevision: 0,
              requestText: 'A revised request.',
            }),
          expectedVariablesRevision: () =>
            ports.tx.transaction((tx) => {
              const current = ports.chatVariables.read(chatId);
              ports.chatVariables.save(tx, chatId, { ...current, revision: current.revision + 1 });
            }),
        },
      };
    },
  },
  ports: (store) => {
    const { sceneDeletion, sceneDeletionReceipt } = sceneDeletionPorts(store);
    return { sceneDeletion, sceneDeletionReceipt };
  },
});
