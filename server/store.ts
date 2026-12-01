import { enqueueTerminalNotification } from './push-events.js';
import { deleteExternalBlobs } from './db/blob-store.js';
import { initializeActivityFeed } from './activity-feed.js';
import {
  latestPromptWorkspaceUpdate,
  PROMPT_WORKSPACE_UPDATED,
  reserveEventSequence,
} from './library/prompt-workspace-events.js';

import { normalizeChatSettings } from '../core/chat-settings.js';
import { autoTranslationDefaults } from './execution/auto-translation-defaults.js';
import { isWrittenIn } from '../core/written-language.js';
import { chatGenerationDefaults } from './chat/chat-generation-defaults.js';
import { pruneSourceEdits, pruneTranslationHistory } from './chat/text-retention.js';
import { retainCompletedLore } from './story/lore-retention-state.js';
import { verifiedRunLoreReads } from './story/lore-context.js';
import { captureNativeMessageChanges } from './chat/native-message-changes.js';
import {
  releaseCompletedRunInputs,
  releaseCompletedJobInputs,
} from './execution/execution-retention.js';
import { recordToolDiagnostic } from './execution/execution-diagnostics.js';
import { retryRun as retryPersonalRun } from './execution/run-retry.js';
import { releaseEndedSnapshot, settleSnapshot } from './execution/execution-snapshot.js';
import { readRunSnapshot, readRunState } from './execution/run-projections.js';
import { canRecoverMainJudgment } from '../core/main-judgment-recovery.js';
import { CredentialStore, initCredentials } from './providers/credentials.js';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { instrumentDatabase, isMeasuringSql } from './db/sql-metrics.js';
import { initHelperWorkspace } from './helper/helper-workspace.js';
import { databaseSchemaVersion, initializeDatabaseSchema } from './db/database-schema.js';
import { initChatOverrides } from './chat/chat-overrides.js';
import { initChatOptions } from './chat/chat-options.js';
import { initResponseStreams } from './execution/response-stream.js';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import type { Controls } from './controls.js';
import {
  editSource,
  editTranslation,
  requestTranslation,
  latestTranslation,
} from './chat/source-editing.js';
import { validateTranslationArtifact } from './execution/translation-artifacts.js';
import { ProductStore } from './library/product-store.js';
import {
  initializePromptWorkspaceReferences,
  promptWorkspace,
} from './library/prompt-workspace.js';
import { mainJudgmentThreshold } from '../core/main-judgment-settings.js';
import { isSourceOnlyTranscript } from '../core/authored-history.js';
import { HttpError, text } from './request-validation.js';
import { StoryStore } from './story/story-store.js';
import { StoryGuideStore } from './story/story-guide-store.js';
import { OutlineStore } from './story/outline-store.js';
import { ChatOrganizationStore } from './chat/chat-organization.js';
import { LibraryOrganizationStore } from './library/library-organization.js';
import { initMaintenance } from './db/maintenance.js';
import { ContextStore } from './story/context-store.js';
import { freezeReservationSnapshot } from './execution/reservation-snapshot.js';
import {
  checkpointChatVariablesInTransaction,
  writeChatVariablesInTransaction,
} from './chat/chat-variables.js';
import {
  captureSceneCheckpointInTransaction,
  ensureSceneCheckpointInTransaction,
} from './chat/scene-tree.js';
import { splitSource, validateSourceIdentity } from '../core/auxiliary.js';
import { IDENTITY_PATTERN } from '../core/identity.js';
import {
  imageJobInput,
  imageCatalog,
  mergedReaderAssets,
  imageTargetSource,
  scheduleTranslationImages,
  translationImageSelection,
  latestImageJob,
} from './illustration/package-images.js';
import {
  recoverIllustrations,
  scheduleAutomaticIllustration,
  scheduleIllustrationPlacement,
} from './illustration/illustrations.js';
import { recoverableAnthropicBatchRun } from './providers/anthropic-batch.js';
import type { SynchronousResult } from './db/synchronous-transaction.js';
import type {
  Settings,
  Chat as BaseChat,
  Run as BaseRun,
  Source as BaseSource,
  Job as BaseJob,
  RunSnapshot,
  Usage,
  ModelInput,
  ToolEvent,
  ToolEventTiming,
} from '../core/types.js';
import { AppError } from './app-errors.js';

export type Chat = BaseChat & { createdAt: string };
export type Run = BaseRun & { createdAt: string; updatedAt: string };
export type Source = BaseSource & { createdAt: string };
export type Job = BaseJob & {
  generation: number;
  input: unknown;
  createdAt: string;
  updatedAt: string;
};
export type ChatEvent = { seq: number; chatId: string; kind: string; entityId: string; at: string };
export type VolatileChange =
  | 'helper-list'
  | 'activity'
  | 'themes'
  | 'fonts'
  | 'illustration-presets'
  | 'illustration-settings'
  | 'resources'
  | 'chats'
  | 'agent-permissions';
const SOURCE_HASH_PATTERN = /^[a-f0-9]{64}$/u;
type Row = Record<string, any>;
const CHAT_SELECT = `SELECT c.*,
  COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=c.id AND kind IN ('chat.title.manual','chat.title.generated')),0) AS title_revision,
  MAX(c.created_at, COALESCE((SELECT MAX(r.created_at) FROM runs r WHERE r.chat_id=c.id), c.created_at)) AS last_activity_at,
  o.bot_id AS organization_bot_id, o.folder_id AS organization_folder_id,
  o.revision AS organization_revision, o.sort_position AS organization_sort_position
  FROM chats c LEFT JOIN chat_organization o ON o.chat_id=c.id`;
const json = (value: unknown) => JSON.stringify(value);
const parse = (value: any) => (value === null ? null : JSON.parse(String(value)));
const now = () => new Date().toISOString();
export class Store {
  readonly db: DatabaseSync;
  readonly product: ProductStore;
  readonly credentials: CredentialStore;
  readonly story: StoryStore;
  readonly storyGuide: StoryGuideStore;
  readonly outline: OutlineStore;
  readonly context: ContextStore;
  readonly organization: ChatOrganizationStore;
  readonly libraryOrganization: LibraryOrganizationStore;
  private readonly ownership: DatabaseSync;
  private changeListener?: (chatId: string | null) => void;
  private invalidationListener?: (name: VolatileChange) => void;
  private imageCleanupListener?: () => void;
  private pendingInvalidations: Set<VolatileChange> | null = null;
  private pendingChanges: Set<string | null> | null = null;
  private pendingBlobUnlinks: Set<string> | null = null;
  private blobUnlinkHoldCount = 0;
  private readonly deferredBlobUnlinks = new Set<string>();
  private pendingImageCleanup = false;
  private readonly statements = new Map<string, StatementSync>();
  readonly path: string;
  readonly testMode: boolean;
  constructor(path: string, options?: { testMode?: boolean }) {
    this.path = path;
    this.testMode = options?.testMode === true;
    mkdirSync(dirname(path), { recursive: true });
    this.path = existsSync(path)
      ? realpathSync(path)
      : join(realpathSync(dirname(path)), basename(path));
    this.ownership = new DatabaseSync(`${this.path}.owner.sqlite`);
    try {
      this.ownership.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;');
    } catch {
      this.ownership.close();
      throw new Error('Database already has a running server owner');
    }
    try {
      this.db = instrumentDatabase(new DatabaseSync(this.path));
    } catch (error) {
      this.ownership.close();
      throw error;
    }
    try {
      databaseSchemaVersion(this.db);
      this.db.exec(
        'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA journal_size_limit=67108864; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA cache_size=-131072; PRAGMA mmap_size=536870912; PRAGMA temp_store=MEMORY;'
      );
      this.credentials = new CredentialStore(this.db);
      this.product = new ProductStore(this);
      this.story = new StoryStore(this);
      this.storyGuide = new StoryGuideStore(this);
      this.outline = new OutlineStore(this);
      this.context = new ContextStore(this);
      this.organization = new ChatOrganizationStore(this);
      this.libraryOrganization = new LibraryOrganizationStore(this);
      initializeDatabaseSchema(
        this.db,
        () => {
          this.db.exec(`
      CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, title TEXT NOT NULL, head_revision TEXT, settings_revision INTEGER NOT NULL, settings TEXT NOT NULL, created_at TEXT NOT NULL, pinned_at TEXT, forked_from_chat_id TEXT, forked_from_source_id TEXT);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), parent_revision TEXT, status TEXT NOT NULL, request TEXT NOT NULL, snapshot TEXT NOT NULL, request_key TEXT NOT NULL, command TEXT NOT NULL, source_revision TEXT, error TEXT, usage TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, partial_text TEXT, UNIQUE(chat_id,request_key));
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_run_per_chat ON runs(chat_id) WHERE status IN ('queued','running');
      CREATE INDEX runs_chat_activity ON runs(chat_id,created_at DESC);
      CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), run_id TEXT NOT NULL UNIQUE REFERENCES runs(id), parent_revision TEXT REFERENCES sources(id), text TEXT NOT NULL, hash TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), source_revision TEXT NOT NULL REFERENCES sources(id), source_hash TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('translation','status','image')), status TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0, owner TEXT, input TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, UNIQUE(source_revision,kind,revision));
      CREATE TABLE IF NOT EXISTS job_results (job_id TEXT PRIMARY KEY REFERENCES jobs(id), generation INTEGER NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS model_inputs (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id), input TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tool_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id), event TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL REFERENCES chats(id), kind TEXT NOT NULL, entity_id TEXT NOT NULL, at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_events ON events(chat_id,seq);
      CREATE TABLE provider_connection_tests (id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, model_id TEXT NOT NULL, model_revision INTEGER NOT NULL, status TEXT NOT NULL, sent_at TEXT, body TEXT NOT NULL);
      CREATE UNIQUE INDEX one_active_connection_test_per_model ON provider_connection_tests(model_id) WHERE status='running';
      `);
          initCredentials(this.db);
          this.product.initFresh();
          this.story.initFresh();
          this.context.initFresh();
          this.organization.init();
          this.libraryOrganization.init();
          initHelperWorkspace(this);
          initChatOverrides(this);
          initChatOptions(this);
          initResponseStreams(this.db);
        },
        this.path
      );
      initializePromptWorkspaceReferences(this);
      initializeActivityFeed(this);
      initMaintenance(this);
      this.initSnapshotEpoch();
    } catch (error) {
      this.db.close();
      this.ownership.close();
      throw error;
    }
  }
  private initSnapshotEpoch() {
    this.db.exec('CREATE TEMP TABLE IF NOT EXISTS _snapshot_epoch(v INTEGER NOT NULL);');
    this.db.exec(
      'INSERT INTO temp._snapshot_epoch(v) SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM temp._snapshot_epoch);'
    );
    const watchedTables = [
      'versions',
      'provider_settings',
      'profiles',
      'prompt_workspace',
      'library_hidden',
      'chat_lore_overrides',
      'chat_override_heads',
      'chat_prompt_options',
      'bot_defaults',
      'credentials',
      'sources',
      'source_edits',
      'chats',
      'lore_context_defaults',
    ];
    const existing = new Set(
      (
        this.db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as {
          name: string;
        }[]
      ).map((row) => row.name)
    );
    for (const table of watchedTables) {
      if (!existing.has(table)) continue;
      for (const op of ['INSERT', 'UPDATE', 'DELETE'] as const) {
        this.db.exec(
          `CREATE TEMP TRIGGER IF NOT EXISTS _snap_ep_${table}_${op} AFTER ${op} ON main.${table} BEGIN UPDATE temp._snapshot_epoch SET v = v + 1; END;`
        );
      }
    }
  }
  stmt(sql: string): StatementSync {
    if (isMeasuringSql()) return this.db.prepare(sql);
    let cached = this.statements.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.statements.set(sql, cached);
    }
    return cached;
  }
  snapshotEpoch(): number {
    try {
      const row = this.stmt('SELECT v FROM temp._snapshot_epoch LIMIT 1').get() as
        | { v: number }
        | undefined;
      return row ? Number(row.v) : -1;
    } catch {
      return -1;
    }
  }
  close() {
    this.statements.clear();
    try {
      this.db.exec('PRAGMA analysis_limit=400; PRAGMA optimize;');
    } finally {
      this.db.close();
      this.ownership.close();
    }
  }
  transaction<T>(fn: () => SynchronousResult<T>): SynchronousResult<T> {
    if (this.db.isTransaction) {
      const savepoint = `nested_${randomUUID().replaceAll('-', '')}`;
      const pending = this.pendingInvalidations;
      const before = pending ? new Set(pending) : null;
      const changes = this.pendingChanges;
      const beforeChanges = changes ? new Set(changes) : null;
      const blobUnlinks = this.pendingBlobUnlinks;
      const beforeBlobs = blobUnlinks ? new Set(blobUnlinks) : null;
      const beforeCleanup = this.pendingImageCleanup;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      try {
        const value = fn();
        this.db.exec(`RELEASE ${savepoint}`);
        return value;
      } catch (error) {
        this.db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
        if (pending && before) {
          pending.clear();
          for (const name of before) pending.add(name);
        }
        if (changes && beforeChanges) {
          changes.clear();
          for (const chatId of beforeChanges) changes.add(chatId);
        }
        if (blobUnlinks && beforeBlobs) {
          blobUnlinks.clear();
          for (const hash of beforeBlobs) blobUnlinks.add(hash);
        }
        this.pendingImageCleanup = beforeCleanup;
        throw error;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    const pending = new Set<VolatileChange>();
    const changes = new Set<string | null>();
    const blobUnlinks = new Set<string>();
    this.pendingInvalidations = pending;
    this.pendingChanges = changes;
    this.pendingBlobUnlinks = blobUnlinks;
    this.pendingImageCleanup = false;
    let value: SynchronousResult<T>;
    let shouldCleanup = false;
    try {
      value = fn();
      this.db.exec('COMMIT');
      shouldCleanup = this.pendingImageCleanup;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.pendingInvalidations = null;
      this.pendingChanges = null;
      this.pendingBlobUnlinks = null;
      this.pendingImageCleanup = false;
    }
    if (blobUnlinks.size) this.flushOrDeferBlobUnlinks(blobUnlinks);
    for (const chatId of changes) this.changeListener?.(chatId);
    for (const name of pending) this.invalidationListener?.(name);
    if (shouldCleanup) this.imageCleanupListener?.();
    return value;
  }
  private flushOrDeferBlobUnlinks(hashes: Iterable<string>) {
    if (this.blobUnlinkHoldCount > 0) {
      for (const hash of hashes) this.deferredBlobUnlinks.add(hash);
    } else {
      deleteExternalBlobs(this.db, hashes);
    }
  }
  holdBlobUnlinks(): () => void {
    this.blobUnlinkHoldCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.blobUnlinkHoldCount = Math.max(0, this.blobUnlinkHoldCount - 1);
      if (
        this.blobUnlinkHoldCount === 0 &&
        !this.db.isTransaction &&
        this.deferredBlobUnlinks.size > 0
      ) {
        const batch = [...this.deferredBlobUnlinks];
        this.deferredBlobUnlinks.clear();
        deleteExternalBlobs(this.db, batch);
      }
    };
  }
  scheduleBlobUnlink(hashes: Iterable<string>) {
    if (this.pendingBlobUnlinks) {
      for (const hash of hashes) this.pendingBlobUnlinks.add(hash);
    } else {
      this.flushOrDeferBlobUnlinks(hashes);
    }
  }
  observeChanges(listener: (chatId: string | null) => void) {
    this.changeListener = listener;
  }
  changed(chatId: string | null) {
    if (this.pendingChanges) this.pendingChanges.add(chatId);
    else this.changeListener?.(chatId);
  }
  observeImageCleanup(listener: () => void) {
    this.imageCleanupListener = listener;
  }
  requestImageCleanup(): boolean {
    if (!this.imageCleanupListener) return false;
    if (this.db.isTransaction) this.pendingImageCleanup = true;
    else this.imageCleanupListener();
    return true;
  }
  observeInvalidations(listener: (name: VolatileChange) => void) {
    this.invalidationListener = listener;
  }
  invalidated(name: VolatileChange) {
    if (this.pendingInvalidations) this.pendingInvalidations.add(name);
    else this.invalidationListener?.(name);
  }
  event(chatId: string, kind: string, entityId: string, options: { notify?: boolean } = {}) {
    const write = () => {
      const at = now();
      const seq = reserveEventSequence(this.db);
      this.stmt('INSERT INTO events(seq,chat_id,kind,entity_id,at) VALUES(?,?,?,?,?)').run(
        seq,
        chatId,
        kind,
        entityId,
        at
      );
      if (options.notify !== false)
        enqueueTerminalNotification(this.db, chatId, kind, entityId, at);
    };
    if (this.db.isTransaction) write();
    else this.transaction(write);
    this.changed(chatId);
  }
  latestEventSequence(chatId: string): number {
    return Math.max(
      Number(
        this.db
          .prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE chat_id=?')
          .get(chatId)!.seq
      ),
      latestPromptWorkspaceUpdate(this.db)?.seq ?? 0
    );
  }
  events(chatId: string, after: number): ChatEvent[] {
    const events = this.db
      .prepare(
        'SELECT seq,chat_id AS chatId,kind,entity_id AS entityId,at FROM events WHERE chat_id=? AND seq>? ORDER BY seq'
      )
      .all(chatId, after) as ChatEvent[];
    const workspace = latestPromptWorkspaceUpdate(this.db);
    if (!workspace || workspace.seq <= after) return events;
    const update = {
      seq: workspace.seq,
      chatId,
      kind: PROMPT_WORKSPACE_UPDATED,
      entityId: chatId,
      at: workspace.at,
    };
    const position = events.findIndex((event) => event.seq > update.seq);
    return position < 0
      ? [...events, update]
      : [...events.slice(0, position), update, ...events.slice(position)];
  }
  private mapChat(row: Row): Chat {
    if (row.organization_revision === null) throw new HttpError(409, 'Chat organization missing');
    const organization = {
      botId: row.organization_bot_id,
      folderId: row.organization_folder_id,
      organizationRevision: row.organization_revision,
      sortPosition: row.organization_sort_position,
    };
    return {
      id: row.id,
      title: row.title,
      titleRevision: row.title_revision ?? 0,
      headRevision: row.head_revision,
      settingsRevision: row.settings_revision,
      settings: normalizeChatSettings(parse(row.settings)),
      createdAt: row.created_at,
      lastActivityAt: row.last_activity_at ?? row.created_at,
      ...organization,
      ...(row.pinned_at ? { pinnedAt: row.pinned_at } : {}),
      ...(row.forked_from_chat_id ? { forkedFromChatId: row.forked_from_chat_id } : {}),
      ...(row.forked_from_source_id ? { forkedFromSourceId: row.forked_from_source_id } : {}),
    };
  }
  chat(id: string): Chat {
    const row = this.stmt(`${CHAT_SELECT} WHERE c.id=?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, 'LIBRARY_ITEM_DELETED');
    return this.mapChat(row);
  }
  writableChat(id: string): Chat {
    const row = this.stmt(`${CHAT_SELECT} WHERE c.id=?`).get(id) as Row | undefined;
    if (!row) throw new AppError(409, 'REVISION_CONFLICT');
    return this.mapChat(row);
  }
  chats(): Chat[] {
    return (this.stmt(`${CHAT_SELECT} ORDER BY c.created_at,c.id`).all() as Row[]).map((row) =>
      this.mapChat(row)
    );
  }
  createChat(
    title: string,
    organization: {
      botId?: string;
      folderId?: string | null;
      persona?: import('../core/product.js').ContentRef | null;
    } = {},
    internalId?: string
  ): Chat {
    return this.transaction(() => this.createChatInTransaction(title, organization, internalId));
  }
  createChatInTransaction(
    title: string,
    organization: {
      botId?: string;
      folderId?: string | null;
      persona?: import('../core/product.js').ContentRef | null;
    } = {},
    internalId?: string
  ): Chat {
    const id = internalId === undefined ? randomUUID() : text(internalId, 'internal chat ID', 100);
    if (!IDENTITY_PATTERN.test(id)) throw new HttpError(400, 'Invalid internal chat ID');
    const { maxCalls, storyUi, storyUiStyle } = chatGenerationDefaults(this.db);
    this.db
      .prepare(
        'INSERT INTO chats(id,title,head_revision,settings_revision,settings,created_at) VALUES(?,?,NULL,1,?,?)'
      )
      .run(id, title, json({ maxCalls, storyUi, storyUiStyle }), now());
    this.organization.create(id, organization);
    return this.chat(id);
  }
  renameChat(id: string, title: string, expectedTitleRevision: number): Chat {
    return this.transaction(() => {
      const prior = this.writableChat(id);
      if (prior.titleRevision !== expectedTitleRevision)
        throw new AppError(409, 'REVISION_CONFLICT');
      this.db.prepare('UPDATE chats SET title=? WHERE id=?').run(title, id);
      this.event(id, 'chat.title.manual', id);
      return this.chat(id);
    });
  }
  history(head: string | null): RunSnapshot['history'] {
    if (!head) return [];
    const rows = this.db
      .prepare(`WITH RECURSIVE chain(id, depth, path, cycle) AS (
        SELECT CAST(? AS TEXT), 0, char(31) || ? || char(31), 0
        UNION ALL
        SELECT s.parent_revision, c.depth + 1, c.path || s.parent_revision || char(31),
          CASE WHEN instr(c.path, char(31) || s.parent_revision || char(31)) > 0 THEN 1 ELSE 0 END
        FROM chain c
        JOIN sources s ON s.id = c.id
        JOIN runs r ON r.id = s.run_id
        WHERE c.cycle = 0 AND s.parent_revision IS NOT NULL
      )
      SELECT c.cycle,
        s.id,
        s.chat_id AS chatId,
        s.text,
        s.hash,
        e.text AS editedText,
        e.hash AS editedHash,
        sc.revision AS sceneControlRevision,
        sc.request_text AS sceneControlRequest,
        sc.request_enabled AS sceneControlRequestEnabled,
        sc.scene_enabled AS sceneControlSceneEnabled
      FROM chain c
      LEFT JOIN sources s ON s.id = c.id AND EXISTS (SELECT 1 FROM runs r WHERE r.id = s.run_id)
      LEFT JOIN scene_context sc ON sc.source_id = s.id
      LEFT JOIN source_edits e ON e.source_id = s.id
        AND e.revision = (SELECT MAX(revision) FROM source_edits WHERE source_id = s.id)
      ORDER BY c.depth DESC`)
      .all(head, head) as {
      cycle: number;
      id: string | null;
      chatId: string | null;
      text: string | null;
      hash: string | null;
      editedText: string | null;
      editedHash: string | null;
      sceneControlRevision: number | null;
      sceneControlRequest: string | null;
      sceneControlRequestEnabled: number | null;
      sceneControlSceneEnabled: number | null;
    }[];
    const history: RunSnapshot['history'] = [];
    for (const source of rows) {
      if (source.cycle) throw new HttpError(400, 'Source ancestry cycle');
      if (!source.id) throw new HttpError(404, 'Source not found');
      if (
        !source.chatId ||
        !source.text?.trim() ||
        !source.hash ||
        !SOURCE_HASH_PATTERN.test(source.hash)
      )
        throw new Error('SOURCE_IDENTITY_INVALID');
      if (
        source.editedText !== null &&
        (!source.editedText.trim() ||
          !source.editedHash ||
          !SOURCE_HASH_PATTERN.test(source.editedHash))
      )
        throw new Error('SOURCE_IDENTITY_INVALID');
      history.push({
        ...(source.sceneControlRevision === null
          ? {}
          : {
              sceneContext: {
                revision: source.sceneControlRevision,
                requestText: source.sceneControlRequest,
                requestEnabled: source.sceneControlRequestEnabled !== 0,
                sceneEnabled: source.sceneControlSceneEnabled !== 0,
              },
            }),
        revision: source.id,
        text: source.editedText ?? source.text,
        ...(source.editedHash !== null && source.editedHash !== source.hash
          ? { contentHash: source.editedHash }
          : {}),
      });
    }
    return history;
  }
  settings(id: string, expected: number, settings: Settings): Chat {
    settings = normalizeChatSettings(settings);
    return this.transaction(() => {
      this.chat(id);
      const changed = this.db
        .prepare(
          'UPDATE chats SET settings=?, settings_revision=settings_revision+1 WHERE id=? AND settings_revision=?'
        )
        .run(json(settings), id, expected);
      if (Number(changed.changes) !== 1) throw new AppError(409, 'REVISION_CONFLICT');
      this.event(id, 'settings.updated', id);
      return this.chat(id);
    });
  }
  createRun(
    chatId: string,
    command: {
      request: string;
      expectedRevision: string | null;
      expectedSourceHash?: string;
      expectedSettingsRevision: number;
      idempotencyKey: string;
      expectedProfileRevision?: number;
      sceneCommandId?: string;
      loreContextReset?: boolean;
      packageStart?: import('../core/package-start.js').PackageStartRef;
      retryOf?: string;
      requestEdited?: boolean;
      requestImages?: { sha256: string; name: string }[];
      storyUiAction?: Omit<NonNullable<RunSnapshot['storyUiAction']>, 'roll'>;
    },
    snapshot: (chat: Chat) => RunSnapshot
  ): { run: Run; created: boolean } {
    return this.transaction(() => this.createRunInTransaction(chatId, command, snapshot));
  }
  assertRunAdmission(chatId: string, command: Parameters<Store['createRun']>[1]): Chat {
    const chat = this.chat(chatId);
    if (chat.headRevision !== command.expectedRevision)
      throw new AppError(409, 'REVISION_CONFLICT');
    if (
      command.expectedSourceHash !== undefined &&
      (!chat.headRevision || this.source(chat.headRevision).hash !== command.expectedSourceHash)
    )
      throw new AppError(409, 'REVISION_CONFLICT');
    if (chat.settingsRevision !== command.expectedSettingsRevision)
      throw new AppError(409, 'REVISION_CONFLICT');
    if (
      command.expectedProfileRevision !== undefined &&
      this.product.profile(chatId).revision !== command.expectedProfileRevision
    )
      throw new AppError(409, 'REVISION_CONFLICT');
    if (
      this.db
        .prepare("SELECT id FROM runs WHERE chat_id=? AND status IN ('queued','running')")
        .get(chatId)
    )
      throw new HttpError(409, 'A run already owns this head');
    return chat;
  }
  findRunByCommand(chatId: string, command: Parameters<Store['createRun']>[1]): Run | undefined {
    const prior = this.db
      .prepare('SELECT id,command FROM runs WHERE chat_id=? AND request_key=?')
      .get(chatId, command.idempotencyKey) as Row | undefined;
    if (!prior) return undefined;
    if (prior.command !== this.runCommandIdentity(command))
      throw new HttpError(409, 'Idempotency key reused with different command');
    return this.run(prior.id);
  }
  private runCommandIdentity(command: Parameters<Store['createRun']>[1]): string {
    return json({
      request: command.request,
      expectedRevision: command.expectedRevision,
      ...(command.expectedSourceHash !== undefined
        ? { expectedSourceHash: command.expectedSourceHash }
        : {}),
      expectedSettingsRevision: command.expectedSettingsRevision,
      expectedProfileRevision: command.expectedProfileRevision,
      ...(command.sceneCommandId ? { sceneCommandId: command.sceneCommandId } : {}),
      ...(command.packageStart ? { packageStart: command.packageStart } : {}),
      ...(command.loreContextReset ? { loreContextReset: true } : {}),
      ...(command.retryOf ? { retryOf: command.retryOf } : {}),
      ...(command.requestEdited ? { requestEdited: true } : {}),
      ...(command.requestImages?.length
        ? { requestImages: command.requestImages.map(({ sha256, name }) => ({ sha256, name })) }
        : {}),
      ...(command.storyUiAction ? { storyUiAction: command.storyUiAction } : {}),
    });
  }
  createRunInTransaction(
    chatId: string,
    command: Parameters<Store['createRun']>[1],
    snapshot: (chat: Chat) => RunSnapshot
  ): { run: Run; created: boolean } {
    if (command.loreContextReset !== undefined && typeof command.loreContextReset !== 'boolean')
      throw new HttpError(400, 'Invalid lore context reset');
    const prior = this.findRunByCommand(chatId, command);
    if (prior) return { run: prior, created: false };
    const canonical = this.runCommandIdentity(command);
    const chat = this.assertRunAdmission(chatId, command);
    const id = randomUUID();
    const time = now();
    const captured = snapshot(chat);
    const workspace = isSourceOnlyTranscript(captured) ? null : promptWorkspace(this);
    const base = {
      ...captured,
      settings: {
        ...captured.settings,
        autoTranslate:
          captured.settings.autoTranslate ?? autoTranslationDefaults(this.db).autoTranslate,
      },
      ...(workspace
        ? {
            mainJudgmentEnabled: workspace.mainJudgmentEnabled === true,
            mainJudgmentThreshold: mainJudgmentThreshold(workspace.mainJudgmentThreshold),
          }
        : {}),
      ...(command.loreContextReset ? { loreContextReset: true } : {}),
      executionClock: { iso: time, unix: Math.floor(Date.parse(time) / 1000) },
    };
    const authored =
      base.packageStart?.mode === 'authored' ||
      base.transcriptImport !== undefined ||
      base.nativeRisuAuthored !== undefined;
    const frozen = freezeReservationSnapshot(this, base, {
      purpose: authored ? 'authored' : 'run',
      runId: id,
      sceneCommandId: command.sceneCommandId,
      supersedesRunId: command.retryOf,
    });
    if (!authored) frozen.imageCatalog = imageCatalog(imageJobInput(this, frozen));
    const status = 'queued';
    this.db
      .prepare(
        'INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        id,
        chatId,
        frozen.replacement ? frozen.parentRevision : command.expectedRevision,
        status,
        command.request,
        json(frozen),
        command.idempotencyKey,
        canonical,
        time,
        time
      );
    if (command.sceneCommandId) this.story.bindCommandInTransaction(command.sceneCommandId, id);
    this.event(chatId, `run.${status}`, id);
    return { run: this.run(id), created: true };
  }
  retryRun(
    runId: string,
    key: string,
    validate?: (snapshot: RunSnapshot) => void,
    editedRequest?: string,
    mode?: 'replace' | 'copy'
  ) {
    return retryPersonalRun(this, runId, key, { request: editedRequest, validate, mode });
  }
  candidate(runId: string, key: string) {
    return retryPersonalRun(this, runId, key, { judgmentOnly: true });
  }
  run(id: string): Run {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as Row | undefined;
    if (!row) throw new HttpError(404, 'Run not found');
    const snapshot = parse(row.snapshot) as RunSnapshot;
    const calls = row.usage
      ? undefined
      : (this.db
          .prepare(
            "SELECT count(*) AS count FROM attempts WHERE run_id=? AND job_id IS NULL AND role!='title'"
          )
          .get(id) as Row | undefined);
    return {
      id: row.id,
      chatId: row.chat_id,
      parentRevision: row.parent_revision,
      settingsRevision: snapshot.settingsRevision,
      status: row.status,
      request: row.request,
      snapshot,
      sourceRevision: row.source_revision,
      error: row.error,
      usage: parse(row.usage) ?? {
        modelCalls: calls?.count ?? 0,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
      },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      partialText: row.partial_text ?? '',
      inputs: (
        this.db
          .prepare('SELECT input FROM model_inputs WHERE run_id=? ORDER BY seq')
          .all(id) as Row[]
      ).map((r) => parse(r.input)),
      toolEvents: (
        this.db
          .prepare('SELECT event FROM tool_events WHERE run_id=? ORDER BY seq')
          .all(id) as Row[]
      ).map((r) => parse(r.event)),
    };
  }
  startRun(id: string) {
    return this.transaction(() => {
      const run = readRunState(this, id);
      if (run.status !== 'queued') return false;
      this.db.prepare("UPDATE runs SET status='running',updated_at=? WHERE id=?").run(now(), id);
      this.event(run.chatId, 'run.running', id);
      return true;
    });
  }
  input(id: string, input: ModelInput) {
    this.db.prepare('INSERT INTO model_inputs(run_id,input) VALUES(?,?)').run(id, json(input));
  }
  tool(id: string, event: ToolEvent, timing?: ToolEventTiming) {
    this.transaction(() => {
      this.db.prepare('INSERT INTO tool_events(run_id,event) VALUES(?,?)').run(id, json(event));
      recordToolDiagnostic(
        this.db,
        {
          kind: 'run',
          id,
          origin: event.name === 'agents.read' ? 'advisor' : 'writer',
        },
        event,
        timing
      );
    });
  }
  stageRunOutput(id: string, output: string): void {
    if (typeof output !== 'string') throw new HttpError(400, 'Invalid run output');
    this.transaction(() => {
      const row = this.db
        .prepare('SELECT chat_id,status,partial_text FROM runs WHERE id=?')
        .get(id) as Row | undefined;
      if (!row) throw new HttpError(404, 'Run not found');
      if (row.status !== 'running') throw new HttpError(409, 'Run no longer owns output');
      if (row.partial_text !== null) {
        if (row.partial_text !== output) throw new HttpError(409, 'Run output is already staged');
        return;
      }
      this.db
        .prepare('UPDATE runs SET partial_text=?,updated_at=? WHERE id=?')
        .run(output, now(), id);
      this.event(row.chat_id, 'run.output.staged', id);
    });
  }
  finishRun(
    id: string,
    status: 'failed' | 'cancelled' | 'interrupted' | 'refused' | 'partial',
    error: string,
    partialText?: string,
    usage?: Usage,
    options: { notify?: boolean } = {}
  ) {
    return this.transaction(() => {
      const run = readRunState(this, id);
      if (!['queued', 'running'].includes(run.status)) return this.run(id);
      this.db
        .prepare(
          'UPDATE runs SET status=?,error=?,partial_text=COALESCE(?,partial_text),usage=COALESCE(?,usage),updated_at=? WHERE id=?'
        )
        .run(
          status,
          error,
          partialText === undefined ? null : partialText,
          usage ? json(usage) : null,
          now(),
          id
        );
      this.story.finishCommandInTransaction(id, status === 'cancelled' ? 'cancelled' : 'failed');
      this.event(run.chatId, `run.${status}`, id, options);
      return this.releaseEndedRunInTransaction(id);
    });
  }
  releaseEndedRunInTransaction(id: string): Run {
    const run = this.run(id);
    if (
      ['queued', 'running', 'completed'].includes(run.status) ||
      run.snapshot.settled ||
      canRecoverMainJudgment(run)
    )
      return run;
    const snapshot = releaseEndedSnapshot(run.snapshot);
    this.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(json(snapshot), id);
    return { ...run, snapshot };
  }
  settleCancelledUsage(id: string, usage: Usage): Run {
    return this.transaction(() => {
      const run = readRunState(this, id);
      const changed = this.db
        .prepare(
          "UPDATE runs SET usage=?,updated_at=? WHERE id=? AND status='cancelled' AND usage IS NULL"
        )
        .run(json(usage), now(), id);
      if (changed.changes) this.event(run.chatId, 'run.usage', id);
      return this.run(id);
    });
  }
  completeRun(id: string, text: string, usage: Usage, controls?: Controls): Source {
    return this.transaction(() => this.completeRunInTransaction(id, text, usage, controls));
  }
  completeRunInTransaction(id: string, text: string, usage: Usage, controls?: Controls): Source {
    const run = this.run(id);
    if (run.status !== 'running') throw new HttpError(409, 'Run no longer owns completion');
    const chat = this.chat(run.chatId);
    const replacement = run.snapshot.replacement;
    if (
      chat.headRevision !== (replacement?.sourceRevision ?? run.parentRevision) ||
      (replacement && this.source(replacement.sourceRevision).hash !== replacement.sourceHash)
    )
      throw new AppError(409, 'REVISION_CONFLICT');
    const action = run.snapshot.storyUiAction;
    if (action) {
      const parent = this.sourceMetadata(action.sourceRevision);
      if (
        run.parentRevision !== parent.id ||
        parent.chatId !== chat.id ||
        parent.hash !== action.sourceHash
      )
        throw new AppError(409, 'STORY_UI_STALE_SOURCE');
    }
    const source: Source = {
      id: randomUUID(),
      runId: id,
      chatId: run.chatId,
      parentRevision: run.parentRevision,
      text,
      hash: createHash('sha256').update(text).digest('hex'),
      createdAt: now(),
    };
    validateSourceIdentity(source);
    if (run.parentRevision) {
      ensureSceneCheckpointInTransaction(this, source.chatId, run.parentRevision);
    }
    const native = run.snapshot.nativeRisuExecution;
    if (native || replacement)
      writeChatVariablesInTransaction(
        this,
        run.chatId,
        {
          expectedRevision:
            native?.beforeVariableRevision ?? run.snapshot.profile?.variableState?.revision ?? 0,
          expectedSourceHash: chat.headRevision ? this.source(chat.headRevision).hash : null,
          idempotencyKey: `native-run:${run.id}`,
          values:
            native?.output?.variables ??
            native?.variables ??
            run.snapshot.profile?.variableState?.values ??
            {},
        },
        false
      );
    this.db
      .prepare('INSERT INTO sources VALUES(?,?,?,?,?,?,?)')
      .run(
        source.id,
        source.chatId,
        id,
        source.parentRevision,
        source.text,
        source.hash,
        source.createdAt
      );
    this.db
      .prepare(
        "UPDATE runs SET status='completed',source_revision=?,partial_text=NULL,usage=?,updated_at=? WHERE id=?"
      )
      .run(source.id, json(usage), now(), id);
    controls?.fail('source-transaction', run.chatId);
    this.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(source.id, source.chatId);
    if (replacement) {
      this.db
        .prepare(`UPDATE context_heads SET revision=revision+1,checkpoint_id=NULL
        WHERE chat_id=? AND EXISTS (SELECT 1 FROM context_checkpoints c
          WHERE c.id=context_heads.checkpoint_id AND (
            EXISTS (SELECT 1 FROM json_each(c.plan,'$.compacted') item WHERE json_extract(item.value,'$.revision')=?)
            OR EXISTS (SELECT 1 FROM json_each(c.plan,'$.recentSourceRevisions') item WHERE item.value=?)
          ))`)
        .run(source.chatId, replacement.sourceRevision, replacement.sourceRevision);
      for (const table of ['jobs', 'illustration_jobs']) {
        const cancelled = this.db
          .prepare(
            `SELECT id FROM ${table} WHERE source_revision=? AND status IN ('queued','running')`
          )
          .all(replacement.sourceRevision);
        this.db
          .prepare(
            `UPDATE ${table} SET status='cancelled',generation=generation+1,owner=NULL,updated_at=? WHERE source_revision=? AND status IN ('queued','running')`
          )
          .run(now(), replacement.sourceRevision);
        for (const job of cancelled)
          this.event(
            source.chatId,
            table === 'jobs' ? 'job.cancelled' : 'illustration.cancelled',
            String(job.id)
          );
      }
    }
    if (
      !run.snapshot.packageStart &&
      !run.snapshot.transcriptImport &&
      !run.snapshot.nativeRisuAuthored
    ) {
      this.story.reserveSourceInTransaction(source, run);
      this.outline.linkFocusSource(source, run.snapshot.outline);
      scheduleAutomaticIllustration(this, source);
    }
    checkpointChatVariablesInTransaction(this, source.id, source.chatId);
    retainCompletedLore(
      this,
      run,
      source,
      verifiedRunLoreReads(this, { ...run, status: 'completed', sourceRevision: source.id })
    );
    captureSceneCheckpointInTransaction(this, source.chatId, source.id);
    let translationPlacesImages = false;
    const { translationLanguage } = autoTranslationDefaults(this.db);
    if (
      run.snapshot.settings.autoTranslate === true &&
      !run.snapshot.packageStart &&
      !run.snapshot.transcriptImport &&
      !run.snapshot.nativeRisuAuthored &&
      !run.snapshot.executionPurpose &&
      !(translationLanguage && isWrittenIn(source.text, translationLanguage))
    ) {
      try {
        translationPlacesImages = !!translationImageSelection(
          requestTranslation(this, source.id, false, undefined, id)
        );
      } catch {
        const jobId = randomUUID();
        const time = now();
        this.db
          .prepare(
            "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,input,error,created_at,updated_at) VALUES(?,?,?,?,'translation','failed',?,?,?,?)"
          )
          .run(
            jobId,
            source.chatId,
            source.id,
            source.hash,
            json({ autoTranslateRunId: id }),
            'AUTO_TRANSLATION_PREPARE_FAILED',
            time,
            time
          );
        this.event(source.chatId, 'job.failed', jobId);
      }
    }
    if (
      run.snapshot.packageStart?.mode !== 'authored' &&
      !run.snapshot.transcriptImport &&
      !run.snapshot.nativeRisuAuthored &&
      run.snapshot.profile?.image &&
      !translationPlacesImages
    ) {
      const imageInput = imageJobInput(this, run.snapshot);
      if (imageInput.imageCatalog.entries.length) {
        const jobId = randomUUID();
        const time = now();
        this.db
          .prepare(
            "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,input,created_at,updated_at) VALUES(?,?,?,?,'image','queued',?,?,?)"
          )
          .run(
            jobId,
            source.chatId,
            source.id,
            source.hash,
            json({
              ...imageInput,
              imageTarget: { mode: 'original', textHash: source.hash },
            }),
            time,
            time
          );
        this.event(source.chatId, 'job.queued', jobId);
      }
    }
    this.event(source.chatId, 'source.ready', source.id);
    this.event(source.chatId, 'run.completed', id);
    this.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(
      json({
        ...settleSnapshot(run.snapshot),
        messageChanges: captureNativeMessageChanges(this, run.snapshot, source),
      }),
      id
    );
    releaseCompletedRunInputs(this.db, id);
    return source;
  }
  sourceMetadata(id: string): Pick<Source, 'id' | 'chatId' | 'runId' | 'hash'> {
    const row = this.db
      .prepare(`SELECT s.id,s.chat_id AS chatId,s.run_id AS runId,
        COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash) AS hash
        FROM sources s WHERE s.id=?`)
      .get(id) as Pick<Source, 'id' | 'chatId' | 'runId' | 'hash'> | undefined;
    if (!row) throw new HttpError(404, 'Source not found');
    return row;
  }
  readableSource(id: string): Source {
    if (!this.db.prepare('SELECT 1 FROM sources WHERE id=?').get(id))
      throw new AppError(404, 'LIBRARY_ITEM_DELETED');
    return this.source(id);
  }
  writableSource(id: string): Source {
    if (!this.db.prepare('SELECT 1 FROM sources WHERE id=?').get(id))
      throw new AppError(409, 'REVISION_CONFLICT');
    return this.source(id);
  }
  sourceOriginal(id: string): Source {
    const row = this.db
      .prepare(
        'SELECT id,chat_id AS chatId,run_id AS runId,parent_revision AS parentRevision,text,hash,created_at AS createdAt FROM sources WHERE id=?'
      )
      .get(id) as Source | undefined;
    if (!row) throw new HttpError(404, 'Source not found');
    const translation = this.db
      .prepare(
        "SELECT revision FROM jobs WHERE source_revision=? AND kind='translation' ORDER BY revision DESC,created_at DESC,id DESC LIMIT 1"
      )
      .get(id) as Row | undefined;
    return {
      ...row,
      editRevision: 0,
      translationRevision: translation?.revision ?? 0,
      blocks: splitSource(row),
    };
  }
  source(id: string): Source {
    const original = this.sourceOriginal(id);
    const edit = this.db
      .prepare(
        'SELECT text,hash,revision FROM source_edits WHERE source_id=? ORDER BY revision DESC LIMIT 1'
      )
      .get(id) as Row | undefined;
    if (!edit) return original;
    const source = { ...original, text: edit.text, hash: edit.hash, editRevision: edit.revision };
    return { ...source, blocks: splitSource(source) };
  }
  sourcesBatch(ids: string[]): Source[] {
    if (!ids.length) return [];
    const rows = this.db
      .prepare(
        `SELECT s.id, s.chat_id AS chatId, s.run_id AS runId, s.parent_revision AS parentRevision,
          s.text, s.hash, s.created_at AS createdAt,
          e.text AS editText, e.hash AS editHash, e.revision AS editRevision,
          (SELECT j.revision FROM jobs j WHERE j.source_revision=s.id AND j.kind='translation'
            ORDER BY j.revision DESC, j.created_at DESC, j.id DESC LIMIT 1) AS translationRevision
         FROM sources s
         LEFT JOIN source_edits e ON e.source_id=s.id
           AND e.revision=(SELECT MAX(revision) FROM source_edits WHERE source_id=s.id)
         WHERE s.id IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(ids)) as unknown as (Source & {
      editText: string | null;
      editHash: string | null;
      editRevision: number | null;
      translationRevision: number | null;
    })[];
    const byId = new Map<string, Source>();
    for (const row of rows) {
      const base: Source = {
        id: row.id,
        chatId: row.chatId,
        runId: row.runId,
        parentRevision: row.parentRevision,
        text: row.editText !== null ? row.editText : row.text,
        hash: row.editHash !== null ? row.editHash : row.hash,
        createdAt: row.createdAt,
        editRevision: row.editRevision ?? 0,
        translationRevision: row.translationRevision ?? 0,
      };
      byId.set(row.id, { ...base, blocks: splitSource(base) });
    }
    return ids.map((id) => {
      const found = byId.get(id);
      if (!found) throw new HttpError(404, 'Source not found');
      return found;
    });
  }
  sourceAtHash(id: string, hash: string): Source {
    const original = this.sourceOriginal(id);
    if (original.hash === hash) return original;
    const edit = this.db
      .prepare(
        'SELECT text,hash,revision FROM source_edits WHERE source_id=? AND hash=? ORDER BY revision DESC LIMIT 1'
      )
      .get(id, hash) as Row | undefined;
    if (!edit) throw new HttpError(400, 'Unknown source content hash');
    const source = { ...original, text: edit.text, hash: edit.hash, editRevision: edit.revision };
    return { ...source, blocks: splitSource(source) };
  }
  editSource(id: string, value: { text: string; expectedRevision: number }): Source {
    return editSource(this, id, value);
  }
  editTranslation(
    id: string,
    value: {
      text: string;
      expectedRevision: number;
      expectedSourceHash: string;
      expectedTextHash?: string;
    },
    options: { schedulePlacement?: boolean } = {}
  ): Job {
    const job = editTranslation(this, id, value);
    if (options.schedulePlacement !== false) scheduleIllustrationPlacement(this, id);
    return job;
  }
  requestTranslation(id: string, validate?: (id: string) => void): Job {
    return requestTranslation(this, id, false, validate);
  }
  private mapJobRow(row: Row, view: 'execution' | 'reader'): Job {
    const input = parse(row.input),
      result = parse(row.result ?? null);
    return {
      id: row.id,
      chatId: row.chat_id,
      sourceRevision: row.source_revision,
      sourceHash: row.source_hash,
      kind: row.kind,
      status: row.status,
      attempt: row.generation,
      generation: row.generation,
      input: input,
      ...(row.kind === 'image' && input?.imageTarget ? { imageTarget: input.imageTarget } : {}),
      ...(row.kind === 'translation' &&
      row.status === 'completed' &&
      typeof result?.text === 'string'
        ? (() => {
            const body = result.text;
            const textHash = createHash('sha256').update(body).digest('hex');
            return {
              translationLayout: {
                textHash,
                blocks: splitSource({
                  id: row.source_revision,
                  chatId: row.chat_id,
                  text: body,
                  hash: textHash,
                }),
              },
            };
          })()
        : {}),
      result,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      revision: row.revision,
      ...(row.kind === 'translation' && row.status !== 'completed'
        ? (() => {
            const previous = this.db
              .prepare(
                "SELECT j.id,j.revision,r.result FROM jobs j JOIN job_results r ON r.job_id=j.id WHERE j.source_revision=? AND j.source_hash=? AND j.kind='translation' AND j.status='completed' AND j.revision<? ORDER BY j.revision DESC LIMIT 1"
              )
              .get(row.source_revision, row.source_hash, row.revision) as Row | undefined;
            if (!previous) return {};
            const saved = this.job(previous.id, view);
            try {
              validateTranslationArtifact(saved, this.source(row.source_revision));
            } catch {
              return {};
            }
            return {
              previousResult: {
                jobId: previous.id,
                revision: previous.revision,
                result: parse(previous.result),
                translationLayout: saved.translationLayout,
              },
            };
          })()
        : {}),
    };
  }
  job(id: string, view: 'execution' | 'reader' = 'execution'): Job {
    const row = this.db
      .prepare(
        `SELECT j.id,j.chat_id,j.source_revision,j.source_hash,j.kind,j.status,j.generation,
          j.error,j.created_at,j.updated_at,j.revision,
          ${view === 'reader' ? "CASE WHEN j.kind='image' THEN json_object('imageTarget',json_extract(j.input,'$.imageTarget')) ELSE NULL END" : 'j.input'} AS input,
          r.result FROM jobs j LEFT JOIN job_results r ON r.job_id=j.id WHERE j.id=?`
      )
      .get(id) as Row | undefined;
    if (!row) throw new HttpError(404, 'Job not found');
    return this.mapJobRow(row, view);
  }
  jobsBatch(ids: string[], view: 'execution' | 'reader' = 'execution'): Map<string, Job> {
    const map = new Map<string, Job>();
    if (!ids.length) return map;
    const rows = this.db
      .prepare(
        `SELECT j.id,j.chat_id,j.source_revision,j.source_hash,j.kind,j.status,j.generation,
          j.error,j.created_at,j.updated_at,j.revision,
          ${view === 'reader' ? "CASE WHEN j.kind='image' THEN json_object('imageTarget',json_extract(j.input,'$.imageTarget')) ELSE NULL END" : 'j.input'} AS input,
          r.result FROM jobs j LEFT JOIN job_results r ON r.job_id=j.id
          WHERE j.id IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(ids)) as Row[];
    for (const row of rows) map.set(String(row.id), this.mapJobRow(row, view));
    return map;
  }
  queuedJobs(): string[] {
    return (
      this.db
        .prepare(
          "SELECT id FROM jobs WHERE status='queued' AND kind!='status' ORDER BY created_at,id"
        )
        .all() as Row[]
    ).map((row) => row.id);
  }
  claimJob(id: string, owner: string, input: unknown): Job | null {
    if (this.job(id).kind === 'status') throw new HttpError(410, 'SCENE_COMMENTARY_RETIRED');
    return this.transaction(() => {
      const pending = this.job(id);
      if (pending.kind === 'image') imageTargetSource(this, pending, true);
      const prior = pending.input;
      const claimedInput =
        input && typeof input === 'object' && !Array.isArray(input)
          ? {
              ...(prior && typeof prior === 'object' && !Array.isArray(prior) ? prior : {}),
              ...input,
            }
          : input;
      const changed = this.db
        .prepare(
          "UPDATE jobs SET status='running',generation=generation+1,owner=?,input=?,error=NULL,updated_at=? WHERE id=? AND status='queued'"
        )
        .run(owner, json(claimedInput), now(), id);
      if (!changed.changes) return null;
      const job = this.job(id);
      this.event(job.chatId, 'job.running', id);
      return job;
    });
  }

  failJob(id: string, generation: number, owner: string, error: string) {
    this.transaction(() => {
      const changed = this.db
        .prepare(
          "UPDATE jobs SET status='failed',error=?,updated_at=? WHERE id=? AND status='running' AND generation=? AND owner=?"
        )
        .run(error, now(), id, generation, owner);
      if (changed.changes) this.event(this.job(id).chatId, 'job.failed', id);
    });
  }
  failQueuedJob(id: string, expectedGeneration: number, error: string) {
    this.transaction(() => {
      const changed = this.db
        .prepare(
          "UPDATE jobs SET status='failed',error=?,updated_at=? WHERE id=? AND status='queued' AND generation=?"
        )
        .run(error, now(), id, expectedGeneration);
      if (changed.changes) this.event(this.job(id).chatId, 'job.failed', id);
    });
  }
  retryJob(id: string, validate?: (id: string) => void): Job {
    const job = this.job(id);
    if (job.kind === 'status') throw new HttpError(410, 'SCENE_COMMENTARY_RETIRED');
    if (job.kind === 'translation')
      return requestTranslation(this, job.sourceRevision, true, validate);
    return this.transaction(() => {
      const job = this.job(id);
      if (job.kind === 'image') {
        imageTargetSource(this, job, true);
        const mode = job.imageTarget?.mode ?? 'original';
        if (latestImageJob(this, job.sourceRevision, mode)?.id !== id)
          throw new HttpError(409, 'Image job replaced');
      }
      validate?.(id);
      if (['failed', 'partial', 'interrupted', 'cancelled'].includes(job.status)) {
        this.db
          .prepare("UPDATE jobs SET status='queued',error=NULL,updated_at=? WHERE id=?")
          .run(now(), id);
        this.event(job.chatId, 'job.queued', id);
      }
      return this.job(id);
    });
  }
  cancelJob(id: string): Job {
    return this.transaction(() => {
      const job = this.job(id);
      if (['queued', 'running'].includes(job.status)) {
        this.db
          .prepare(
            "UPDATE jobs SET status='cancelled',error='Job cancelled',updated_at=? WHERE id=?"
          )
          .run(now(), id);
        this.event(job.chatId, 'job.cancelled', id);
      }
      return this.job(id);
    });
  }
  retranslate(id: string, validate?: (id: string) => void): Job {
    return requestTranslation(this, id, true, validate);
  }
  finishAuxiliary(
    id: string,
    generation: number,
    owner: string,
    value: {
      status: Exclude<Job['status'], 'queued' | 'running' | 'stale'>;
      result: unknown;
      error: string | null;
      diagnostic?: import('../core/auxiliary-diagnostic.js').AuxiliaryFailureDiagnostic;
    },
    controls?: Controls
  ) {
    return this.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM jobs WHERE id=? AND generation=? AND owner=? AND status='running'")
        .get(id, generation, owner) as Row | undefined;
      if (!row) return false;
      const source = this.source(row.source_revision);
      if (source.hash !== row.source_hash || source.chatId !== row.chat_id)
        throw new Error('Job source dependency changed');
      if (row.kind === 'image') imageTargetSource(this, this.job(id), true);
      if (value.diagnostic) {
        const input = parse(row.input) ?? {};
        this.db
          .prepare('UPDATE jobs SET input=? WHERE id=?')
          .run(json({ ...input, failureDiagnostic: value.diagnostic }), id);
      }
      if (value.result) {
        this.db
          .prepare(
            'INSERT INTO job_results VALUES(?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET generation=excluded.generation,result=excluded.result,created_at=excluded.created_at'
          )
          .run(id, generation, json(value.result), now());
        controls?.fail('job-transaction', row.chat_id);
      }
      this.db
        .prepare('UPDATE jobs SET status=?,error=?,updated_at=? WHERE id=?')
        .run(value.status, value.error, now(), id);
      if (row.kind === 'translation' && value.status === 'completed') {
        scheduleTranslationImages(this, this.job(id));
        scheduleIllustrationPlacement(this, row.source_revision);
      }
      if (value.status === 'completed') {
        releaseCompletedJobInputs(this.db, id);
        if (row.kind === 'translation') pruneTranslationHistory(this.db, row.source_revision);
        pruneSourceEdits(this.db, { sourceId: row.source_revision });
      }
      this.event(row.chat_id, `job.${value.status}`, id);
      return true;
    });
  }

  recover(): string[] {
    const resumed: string[] = [];
    this.transaction(() => {
      for (const run of this.db
        .prepare("SELECT id,chat_id AS chatId FROM runs WHERE status IN ('queued','running')")
        .all() as { id: string; chatId: string }[]) {
        if (recoverableAnthropicBatchRun(this, run.id)) {
          this.db
            .prepare("UPDATE runs SET status='queued',error=NULL,updated_at=? WHERE id=?")
            .run(now(), run.id);
          this.event(run.chatId, 'run.queued', run.id);
          resumed.push(run.id);
          continue;
        }
        this.db
          .prepare("UPDATE runs SET status='interrupted',error=?,updated_at=? WHERE id=?")
          .run('Server stopped; generation was not automatically replayed', now(), run.id);
        this.story.finishCommandInTransaction(run.id, 'failed');
        this.releaseEndedRunInTransaction(run.id);
        this.event(run.chatId, 'run.interrupted', run.id);
      }
      this.db
        .prepare(
          "UPDATE jobs SET status='interrupted',generation=generation+1,owner=NULL,error='SCENE_COMMENTARY_RETIRED',updated_at=? WHERE kind='status' AND status IN ('queued','running')"
        )
        .run(now());
      for (const row of this.db
        .prepare("SELECT id,source_revision,kind FROM jobs WHERE status='running'")
        .all() as Row[]) {
        const source = this.sourceAtHash(row.source_revision, this.job(row.id).sourceHash);
        const snapshot = this.product.resolveJobPrompt(
          readRunSnapshot(this, source.runId),
          this.job(row.id).input
        );
        const input = this.job(row.id).input;
        const live =
          row.kind === 'image'
            ? !!this.db
                .prepare('SELECT 1 FROM attempts WHERE job_id=? AND is_synthetic=0')
                .get(row.id)
            : !!snapshot.profile?.models.translation;
        this.db
          .prepare('UPDATE jobs SET status=?,owner=NULL,error=?,updated_at=? WHERE id=?')
          .run(
            live ? 'interrupted' : 'queued',
            live ? 'Provider outcome uncertain; explicit retry required' : null,
            now(),
            row.id
          );
        if (
          live &&
          row.kind === 'translation' &&
          input &&
          typeof input === 'object' &&
          'autoTranslateRunId' in input
        )
          this.event(this.job(row.id).chatId, 'job.interrupted', row.id);
      }
      this.db
        .prepare(`
          UPDATE attempts
          SET status='interrupted',error='Provider outcome uncertain; not replayed'
          WHERE status='running'
            AND NOT EXISTS(
              SELECT 1 FROM anthropic_batches b
              JOIN runs r ON r.id=b.run_id
              WHERE b.attempt_id=attempts.id AND r.status='queued'
            )
        `)
        .run();
      recoverIllustrations(this);
    });
    return resumed;
  }

  detail(id: string) {
    const chat = this.chat(id);
    return {
      chat,
      runs: (
        this.db
          .prepare('SELECT id FROM runs WHERE chat_id=? ORDER BY created_at,id')
          .all(id) as Row[]
      ).map((row) => this.run(row.id)),
      sources: (
        this.db
          .prepare('SELECT id FROM sources WHERE chat_id=? ORDER BY created_at,id')
          .all(id) as Row[]
      ).map((row) => this.source(row.id)),
      jobs: (
        this.db
          .prepare('SELECT id FROM jobs WHERE chat_id=? ORDER BY created_at,id')
          .all(id) as Row[]
      )
        .map((row) => this.job(row.id))
        .filter((job) => {
          const source = this.source(job.sourceRevision);
          if (job.sourceHash !== source.hash) return false;
          if (job.kind !== 'translation') return true;
          if (latestTranslation(this, source.id)?.id !== job.id) return false;
          if (job.status === 'completed') {
            try {
              validateTranslationArtifact(job, source);
            } catch {
              return false;
            }
          }
          return true;
        }),
      profile: this.product.profile(id),
      attempts: this.product.attempts(id),
      assets: mergedReaderAssets(this, id),
    };
  }
}
