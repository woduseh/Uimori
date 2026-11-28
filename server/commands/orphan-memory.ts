import { randomUUID } from 'node:crypto';
import type { OrphanMemoryResult } from '#contracts';
import { chatSettingsOperations } from '#contracts/operations';
import type { ChatLoreOverride } from '../../core/chat-overrides.js';
import type { AuthorNote } from '../../core/notes.js';
import type { OrphanMemoryDetail } from '../../core/orphan-memory.js';
import { AppError } from '../app-errors.js';
import { defineCommand } from '../command.js';
import type { AppPorts, ReceiptPort } from '../store-ports.js';
import type { Tx } from '../tx.js';

export type OrphanMemoryPort = {
  readonly detail: (tx: Tx, chatId: string) => OrphanMemoryDetail;
  readonly saveNote: (
    tx: Tx,
    chatId: string,
    note: AuthorNote,
    replacesId: string,
    revision: number
  ) => void;
  readonly saveLore: (tx: Tx, chatId: string, override: ChatLoreOverride) => void;
};

export type OrphanMemoryPorts = Pick<AppPorts, 'tx' | 'events' | 'chatGuard'> & {
  readonly orphanMemory: OrphanMemoryPort;
  readonly authorNoteReceipt: ReceiptPort<OrphanMemoryResult>;
};

export const applyOrphanMemoryCommand = defineCommand<OrphanMemoryPorts>()(
  chatSettingsOperations.applyOrphanMemory,
  {
    receipt: {
      store: (ports) => ports.authorNoteReceipt,
      scope: (head) => head.chatId,
      key: (head) => head.idempotencyKey,
      digest: (head, raw) =>
        JSON.stringify({
          orphanMemory: {
            kind: head.kind,
            entryId: head.entryId,
            action: raw.action,
            expectedRevision: head.expectedRevision,
            expectedLoreRevision: head.expectedLoreRevision,
            expectedHeadRevision: head.expectedHeadRevision,
            expectedHeadHash: head.expectedHeadHash,
            idempotencyKey: head.idempotencyKey,
          },
        }),
      conflictMessage: 'Note request key reused',
      serialize: (output) => output,
      onReplay: (_tx, _ports, record) => record,
    },
    guard(tx, ports, head) {
      ports.chatGuard.writableChat(tx, head.chatId);
      const current = ports.orphanMemory.detail(tx, head.chatId);
      if (
        current.revision !== head.expectedRevision ||
        current.loreRevision !== head.expectedLoreRevision ||
        current.headRevision !== head.expectedHeadRevision ||
        current.headHash !== head.expectedHeadHash
      )
        throw new AppError(409, 'REVISION_CONFLICT');
      const selected = current.entries.find(
        (entry) =>
          entry.kind === head.kind &&
          (entry.kind === 'note' ? entry.note.id : entry.override.id) === head.entryId
      );
      if (!selected) throw new AppError(409, 'REVISION_CONFLICT');
      return { current, selected };
    },
    apply(tx, ports, input, { current, selected }) {
      const retire = input.action === 'retire';
      const id = randomUUID();
      if (selected.kind === 'note') {
        ports.orphanMemory.saveNote(
          tx,
          input.chatId,
          {
            ...selected.note,
            id,
            atRevision: retire ? selected.note.atRevision : current.headRevision,
            atHash: retire ? selected.note.atHash : current.headHash,
            ...(retire ? { retired: true } : {}),
          },
          selected.note.id,
          input.expectedRevision + 1
        );
      } else {
        ports.orphanMemory.saveLore(tx, input.chatId, {
          ...selected.override,
          id,
          revision: input.expectedLoreRevision + 1,
          atSource: retire ? selected.override.atSource : current.headRevision,
          atHash: retire ? selected.override.atHash : current.headHash,
          retired: retire,
          createdAt: new Date().toISOString(),
        });
      }
      return {
        entryId: id,
        revision: input.expectedRevision + (selected.kind === 'note' ? 1 : 0),
        loreRevision: input.expectedLoreRevision + (selected.kind === 'lore' ? 1 : 0),
      };
    },
    afterCommit(ports, _output, input) {
      ports.events.publish(input.chatId);
    },
  }
);
