import { chatOperations } from '#contracts/operations';
import type { Asset } from '../../core/product.js';
import { assertRevision } from '../app-errors.js';
import { defineCommand } from '../command.js';
import type { AppPorts } from '../store-ports.js';
import type { Tx } from '../tx.js';

export type ChatAssetPort = {
  readonly writable: (tx: Tx, chatId: string, assetId: string) => Asset;
  readonly save: (tx: Tx, asset: Asset) => void;
  readonly hide: (tx: Tx, chatId: string, assetId: string) => void;
};

export type ChatAssetPorts = Pick<AppPorts, 'tx' | 'events'> & {
  readonly chatAssets: ChatAssetPort;
};

export const updateChatAssetCommand = defineCommand<ChatAssetPorts>()(chatOperations.updateAsset, {
  guard(tx, ports, head) {
    const current = ports.chatAssets.writable(tx, head.chatId, head.assetId);
    assertRevision(current.revision, head.expectedRevision);
    return current;
  },
  apply(tx, ports, input, current) {
    const saved: Asset = {
      ...current,
      revision: current.revision + 1,
      title: input.title,
      description: input.description,
    };
    ports.chatAssets.save(tx, saved);
    return saved;
  },
  afterCommit(ports, _output, input) {
    ports.events.publish(input.chatId);
  },
});

export const deleteChatAssetCommand = defineCommand<ChatAssetPorts>()(chatOperations.deleteAsset, {
  guard(tx, ports, head) {
    ports.chatAssets.writable(tx, head.chatId, head.assetId);
  },
  apply(tx, ports, input) {
    ports.chatAssets.hide(tx, input.chatId, input.assetId);
    return { deleted: true as const, id: input.assetId };
  },
  afterCommit(ports, _output, input) {
    ports.events.publish(input.chatId);
  },
});
