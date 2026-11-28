import { deleteChat } from '../../../server/chat-deletion.js';
import { chatAssetPort, chatAssetPorts } from '../../../server/chat-asset-routes.js';
import { executeOperation } from '../../../server/command.js';
import {
  deleteChatAssetCommand,
  updateChatAssetCommand,
} from '../../../server/commands/chat-assets.js';
import type { Store } from '../../../server/store.js';
import { createFixtureChat } from '../chat.js';
import { defineCommandSamples } from '../command-registry.js';

function chatWithAsset(store: Store, title: string) {
  const { id: chatId } = createFixtureChat(store, title);
  const asset = store.product.createAsset(chatId, {
    title: 'Probe image',
    mime: 'image/png',
    base64: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64'),
    description: '',
    actor: '',
    outfit: '',
    location: '',
    allowedUse: 'both',
  });
  const ports = chatAssetPorts(store);
  const target = { chatId, assetId: asset.id };
  return {
    target,
    stale: {
      chatId: () => deleteChat(store, chatId),
      assetId: () => executeOperation(deleteChatAssetCommand, ports, target),
    },
    rename: (title: string) => ({
      ...target,
      expectedRevision: asset.revision,
      title,
      description: '',
    }),
    ports,
  };
}

export default defineCommandSamples({
  samples: {
    'chat.updateAsset'(store) {
      const { stale, rename, ports } = chatWithAsset(store, 'Image edit command probe');
      return {
        inputs: [rename('Renamed')],
        stale: {
          ...stale,
          expectedRevision: () =>
            executeOperation(updateChatAssetCommand, ports, rename('Renamed in another tab')),
        },
      };
    },
    'chat.deleteAsset'(store) {
      const { target, stale } = chatWithAsset(store, 'Image deletion command probe');
      return { inputs: [target], stale };
    },
  },
  ports: (store) => ({ chatAssets: chatAssetPort(store) }),
});
