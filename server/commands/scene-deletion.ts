import { createHash } from 'node:crypto';
import type { SceneDeletionResult } from '#contracts';
import { readerOperations } from '#contracts/operations';
import { AppError } from '../app-errors.js';
import { defineCommand } from '../command.js';
import type { AppPorts, ReceiptPort } from '../store-ports.js';
import type { Tx } from '../tx.js';

export type SceneDeletionState = {
  readonly headRevision: string | null;
  readonly settingsRevision: number;
  readonly sourceHash: string;
  readonly historyHash: string;
  readonly variablesRevision: number;
  readonly fromSource: readonly string[];
};

export type SceneRemoval = {
  readonly chatId: string;
  readonly sourceId: string;
  readonly removed: readonly string[];
  readonly headRevision: string | null;
  readonly settingsRevision: number;
};

export type SceneDeletionPort = {
  readonly read: (tx: Tx, chatId: string, sourceId: string) => SceneDeletionState;
  readonly assertIdle: (tx: Tx, chatId: string) => void;
  readonly remove: (tx: Tx, removal: SceneRemoval) => SceneDeletionResult;
  readonly disposeSessions: (chatId: string) => void;
};

export type SceneDeletionPorts = Pick<AppPorts, 'tx' | 'events'> & {
  readonly sceneDeletion: SceneDeletionPort;
  readonly sceneDeletionReceipt: ReceiptPort<SceneDeletionResult>;
};

export const deleteScenesCommand = defineCommand<SceneDeletionPorts>()(
  readerOperations.deleteScenes,
  {
    receipt: {
      store: (ports) => ports.sceneDeletionReceipt,
      scope: (head) => `transcript:scene-delete:${head.chatId}:`,
      key: (head) => head.idempotencyKey,
      digest: (head, raw) =>
        createHash('sha256')
          .update(
            JSON.stringify({
              chatId: head.chatId,
              sourceId: head.sourceId,
              scope: raw.scope,
              expectedHead: head.expectedHeadRevision,
              expectedSettings: head.expectedSettingsRevision,
              expectedHash: head.expectedSourceHash,
              expectedHistoryHash: head.expectedHistoryHash,
              expectedVariablesRevision: head.expectedVariablesRevision,
            })
          )
          .digest('hex'),
      serialize: (output) => output,
      onReplay: (_tx, _ports, record) => record,
    },
    guard(tx, ports, head) {
      const state = ports.sceneDeletion.read(tx, head.chatId, head.sourceId);
      if (
        state.headRevision !== head.expectedHeadRevision ||
        state.settingsRevision !== head.expectedSettingsRevision ||
        state.sourceHash !== head.expectedSourceHash ||
        state.historyHash !== head.expectedHistoryHash ||
        state.variablesRevision !== head.expectedVariablesRevision
      )
        throw new AppError(409, 'REVISION_CONFLICT');
      ports.sceneDeletion.assertIdle(tx, head.chatId);
      return state;
    },
    apply(tx, ports, input, state) {
      return ports.sceneDeletion.remove(tx, {
        chatId: input.chatId,
        sourceId: input.sourceId,
        removed: input.scope === 'only' ? state.fromSource.slice(0, 1) : state.fromSource,
        headRevision: state.headRevision,
        settingsRevision: state.settingsRevision,
      });
    },
    afterCommit(ports, _output, input) {
      ports.sceneDeletion.disposeSessions(input.chatId);
      ports.events.publish(input.chatId);
    },
  }
);
