import type { FastifyInstance } from 'fastify';
import {
  chatSettingsEndpoints,
  type OperationParsedInput,
  type OrphanMemoryResult,
} from '#contracts';
import { chatSettingsOperations } from '#contracts/operations';
import { chatLoreKey, type ChatLoreOverride } from '../core/chat-overrides.js';
import type { AuthorNote } from '../core/notes.js';
import type {
  OrphanMemoryDetail,
  OrphanMemoryEntry,
  OrphanMemoryReason,
} from '../core/orphan-memory.js';
import { sourceHash } from '../core/source-history.js';
import { ChatOverridesStore } from './chat-overrides.js';
import { HttpError } from './app-errors.js';
import { executeOperation } from './command.js';
import { applyOrphanMemoryCommand, type OrphanMemoryPorts } from './commands/orphan-memory.js';
import { registerCommand, registerEndpoint } from './endpoint.js';
import { createStorePorts } from './store-ports.js';
import type { Store } from './store.js';
import { assertTx } from './tx.js';

export class OrphanMemory {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  detail(chatId: string): OrphanMemoryDetail {
    const chat = this.store.chat(chatId);
    const history = new Map(
      this.store
        .history(chat.headRevision)
        .map((item) => [item.revision, item.contentHash ?? sourceHash(item.text)])
    );
    const reason = (revision: string | null, hash: string | null): OrphanMemoryReason | null => {
      if (revision === null) return null;
      if (history.has(revision)) return history.get(revision) === hash ? null : 'source-changed';
      return this.store.db
        .prepare('SELECT id FROM sources WHERE id=? AND chat_id=?')
        .get(revision, chatId)
        ? 'outside-history'
        : 'missing-source';
    };
    const rows = this.store.db
      .prepare('SELECT entry,replaces_id FROM author_notes WHERE chat_id=? ORDER BY rowid')
      .all(chatId);
    const replaced = new Set(rows.map((row) => row.replaces_id).filter(Boolean));
    const entries: OrphanMemoryEntry[] = [];
    for (const row of rows) {
      const note = JSON.parse(String(row.entry)) as AuthorNote;
      if (note.retired || replaced.has(note.id)) continue;
      const why = reason(note.atRevision, note.atHash);
      if (why) entries.push({ kind: 'note', note, reason: why });
    }
    const latestLore = new Map<string, ChatLoreOverride>();
    for (const row of this.store.db
      .prepare('SELECT body FROM chat_lore_overrides WHERE chat_id=? ORDER BY revision')
      .all(chatId)) {
      const override = JSON.parse(String(row.body)) as ChatLoreOverride;
      latestLore.set(chatLoreKey(override.selector), override);
    }
    for (const override of latestLore.values()) {
      if (override.retired) continue;
      const why = reason(override.atSource, override.atHash);
      if (why) entries.push({ kind: 'lore', override, reason: why });
    }
    return {
      headRevision: chat.headRevision,
      headHash: chat.headRevision ? history.get(chat.headRevision)! : null,
      revision: this.store.story.notes.revision(chatId),
      loreRevision: new ChatOverridesStore(this.store).revision(chatId),
      entries,
    };
  }

  apply(
    chatId: string,
    body: Omit<OperationParsedInput<typeof chatSettingsOperations.applyOrphanMemory>, 'chatId'>
  ) {
    return executeOperation(applyOrphanMemoryCommand, orphanMemoryPorts(this.store), {
      chatId,
      ...body,
    });
  }
}

export function orphanMemoryPorts(
  store: Store,
  publish?: (chatId: string) => void
): OrphanMemoryPorts {
  const memory = new OrphanMemory(store);
  return {
    ...createStorePorts(store, { publish }),
    orphanMemory: {
      detail(tx, chatId) {
        assertTx(tx, store.db);
        return memory.detail(chatId);
      },
      saveNote(tx, chatId, note, replacesId, revision) {
        assertTx(tx, store.db);
        store.db
          .prepare('INSERT INTO author_notes VALUES(?,?,?,NULL,?)')
          .run(note.id, chatId, JSON.stringify(note), replacesId);
        store.db
          .prepare(
            'INSERT INTO author_note_heads VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision'
          )
          .run(chatId, revision);
        store.event(chatId, 'context.notes.updated', note.id);
      },
      saveLore(tx, chatId, override) {
        assertTx(tx, store.db);
        store.db
          .prepare('INSERT INTO chat_lore_overrides VALUES(?,?,?,?)')
          .run(override.id, chatId, override.revision, JSON.stringify(override));
        store.db
          .prepare(
            'INSERT INTO chat_override_heads VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision'
          )
          .run(chatId, override.revision);
        store.event(chatId, 'chat.lore.override', override.id);
      },
    },
    authorNoteReceipt: {
      read(tx, lookup) {
        if (tx !== null) assertTx(tx, store.db);
        const prior = store.db
          .prepare(
            'SELECT command,result FROM author_note_commands WHERE chat_id=? AND request_key=?'
          )
          .get(lookup.scope, lookup.key);
        if (!prior) return undefined;
        if (prior.command !== lookup.digest)
          throw new HttpError(409, lookup.conflictMessage ?? 'Note request key reused');
        return JSON.parse(String(prior.result)) as OrphanMemoryResult;
      },
      save(tx, lookup, result) {
        assertTx(tx, store.db);
        store.db
          .prepare('INSERT INTO author_note_commands VALUES(?,?,?,?)')
          .run(lookup.scope, lookup.key, lookup.digest, JSON.stringify(result));
      },
    },
  };
}

export function orphanMemoryRoutes(
  app: FastifyInstance,
  store: Store,
  hooks: { publish: (chatId: string) => void }
) {
  const memory = new OrphanMemory(store);
  registerEndpoint(
    app,
    chatSettingsEndpoints.readOrphanMemory,
    chatSettingsOperations.readOrphanMemory,
    ({ chatId }) => memory.detail(chatId)
  );
  registerCommand(
    app,
    chatSettingsEndpoints.applyOrphanMemory,
    applyOrphanMemoryCommand,
    orphanMemoryPorts(store, hooks.publish)
  );
}
