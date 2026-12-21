import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { AuxiliaryFailureDiagnostic } from '../core/auxiliary-diagnostic.js';
import { normalizeChatSettings } from '../core/chat-settings.js';
import { IDENTITY_PATTERN } from '../core/identity.js';
import type { ContentRef } from '../core/product.js';
import type { WorkSession } from '../core/work-fields.js';
import type {
  Chat as BaseChat,
  Job as BaseJob,
  Run as BaseRun,
  Source as BaseSource,
  ModelInput,
  RunSnapshot,
  Settings,
  ToolEvent,
  ToolEventTiming,
  Usage,
} from '../core/types.js';
import { initializeActivityFeed } from './activity-feed.js';
import { AppError } from './app-errors.js';
import { chatGenerationDefaults } from './chat/chat-generation-defaults.js';
import { deferredChatTitles } from './chat/chat-title.js';
import { ChatOrganizationStore } from './chat/chat-organization.js';
import { type SourceHistoryMeta, SourceStore } from './chat/source-store.js';
import type { Controls } from './controls.js';
import { deleteExternalBlobs } from './db/blob-store.js';
import { databaseSchemaVersion, initializeDatabaseSchema } from './db/database-schema.js';
import { initMaintenance } from './db/maintenance.js';
import { consumeWorkspaceBackup } from './db/workspace-backup.js';
import { instrumentDatabase } from './db/sql-metrics.js';
import type { SynchronousResult } from './db/synchronous-transaction.js';
import { JobStore } from './execution/job-store.js';
import { type RunCommand, RunStore } from './execution/run-store.js';
import { recoverIllustrations } from './illustration/illustrations.js';
import { LibraryOrganizationStore } from './library/library-organization.js';
import { ProductStore } from './library/product-store.js';
import { initializePromptWorkspaceReferences } from './library/prompt-workspace.js';
import {
  latestPromptWorkspaceUpdate,
  PROMPT_WORKSPACE_UPDATED,
  type PromptWorkspaceUpdate,
  reserveEventSequence,
} from './library/prompt-workspace-events.js';
import { CredentialStore } from './providers/credentials.js';
import { enqueueTerminalNotification } from './push-events.js';
import { HttpError, text } from './request-validation.js';
import { NarrativeLedgerStore } from './story/narrative-ledger-store.js';
import { StoryStore } from './story/story-store.js';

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
  | 'agent-permissions'
  | 'settings'
  | 'usage'
  | 'models'
  | 'mcp-audit';
type Row = Record<string, any>;
export type ReaderHeader = {
  chat: Chat;
  profileBody: string | null;
  wsRoutesType: string | null;
  wsRoutesJson: string | null;
  wsHasNativeRisu: boolean;
  workspaceUpdate: PromptWorkspaceUpdate | null;
  cursor: number;
  assetEventSeq: number;
  sharedEventSeq: number;
  sourceEventSeq: number;
  frameDefaultsJson: string | null;
  genDefaultsJson: string | null;
  assetsBodiesJson: string;
  hasNarrativeGraph: boolean;
  hasNarrativeLedger: boolean;
  hasIllustrations: boolean;
};

const CHAT_SELECT = `SELECT c.*,
  COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=c.id AND kind IN ('chat.title.manual','chat.title.generated')),0) AS title_revision,
  MAX(c.created_at, COALESCE((SELECT MAX(r.created_at) FROM runs r WHERE r.chat_id=c.id), c.created_at)) AS last_activity_at,
  o.bot_id AS organization_bot_id,
  o.revision AS organization_revision, o.sort_position AS organization_sort_position
  FROM chats c LEFT JOIN chat_organization o ON o.chat_id=c.id`;

const READER_HEADER_SELECT = `SELECT c.*,
  COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=c.id AND kind IN ('chat.title.manual','chat.title.generated')),0) AS title_revision,
  MAX(c.created_at, COALESCE((SELECT MAX(r.created_at) FROM runs r WHERE r.chat_id=c.id), c.created_at)) AS last_activity_at,
  o.bot_id AS organization_bot_id,
  o.revision AS organization_revision, o.sort_position AS organization_sort_position,
  (SELECT body FROM profiles WHERE chat_id=c.id) AS profile_body,
  (SELECT json_type(body,'$.modelRoutes') FROM prompt_workspace WHERE id=1) AS ws_routes_type,
  (SELECT json_extract(body,'$.modelRoutes') FROM prompt_workspace WHERE id=1) AS ws_routes_json,
  (SELECT CASE
    WHEN json_type(body,'$.main.program.nativeRisuPreset') IS NOT NULL
      OR json_type(body,'$.translation.program.nativeRisuPreset') IS NOT NULL THEN 1
    WHEN EXISTS(
      SELECT 1 FROM versions
      WHERE kind='prompt-preset'
        AND id IN (json_extract(prompt_workspace.body,'$.main.presetId'), json_extract(prompt_workspace.body,'$.translation.presetId'))
        AND json_type(versions.body,'$.program.nativeRisuPreset') IS NOT NULL
    ) THEN 1
    ELSE 0
  END FROM prompt_workspace WHERE id=1) AS ws_has_native_risu,
  (SELECT seq FROM prompt_workspace_state WHERE id=1) AS ws_seq,
  (SELECT updated_at FROM prompt_workspace_state WHERE id=1) AS ws_at,
  COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=c.id),0) AS max_event_seq,
  COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=c.id AND kind GLOB 'asset.*'),0) AS asset_event_seq,
  COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=c.id AND kind IN ('profile.updated','prompt-workspace.updated','chat.variables.changed','source.deleted')),0) AS shared_event_seq,
  COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=c.id AND kind GLOB 'source.*'),0) AS source_event_seq,
  (SELECT defaults_json FROM chat_turn_frame WHERE chat_id=c.id) AS frame_defaults_json,
  (SELECT value FROM app_metadata WHERE key='chat-generation-defaults') AS gen_defaults_json,
  COALESCE((SELECT json_group_array(body) FROM assets WHERE chat_id=c.id),'[]') AS assets_bodies_json,
  CASE WHEN o.bot_id IS NOT NULL THEN EXISTS(
    SELECT 1 FROM narrative_entities WHERE content_id=o.bot_id
    UNION ALL SELECT 1 FROM narrative_epistemics WHERE content_id=o.bot_id
  ) ELSE 0 END AS has_narrative_graph,
  EXISTS(SELECT 1 FROM narrative_ledger_events WHERE chat_id=c.id) AS has_narrative_ledger,
  EXISTS(SELECT 1 FROM illustration_jobs WHERE chat_id=c.id) AS has_illustrations
  FROM chats c LEFT JOIN chat_organization o ON o.chat_id=c.id`;
const json = (value: unknown) => JSON.stringify(value);
const parse = (value: any) => (value === null ? null : JSON.parse(String(value)));
const now = () => new Date().toISOString();

export class Store {
  readonly db: DatabaseSync;
  readonly product: ProductStore;
  readonly credentials: CredentialStore;
  readonly story: StoryStore;
  readonly narrativeLedger: NarrativeLedgerStore;
  readonly organization: ChatOrganizationStore;
  readonly libraryOrganization: LibraryOrganizationStore;
  readonly sources: SourceStore;
  readonly runs: RunStore;
  readonly jobs: JobStore;
  private readonly ownership: DatabaseSync;
  private changeListener?: (chatId: string | null) => void;
  onTurnEffects?: (chatId: string, effects: { notice?: string; sfx: string[] }) => void;
  private invalidationListener?: (name: VolatileChange) => void;
  private imageCleanupListener?: () => void;
  private pendingInvalidations: Set<VolatileChange> | null = null;
  private pendingChanges: Set<string | null> | null = null;
  private pendingBlobUnlinks: Set<string> | null = null;
  private blobUnlinkHoldCount = 0;
  private readonly deferredBlobUnlinks = new Set<string>();
  private pendingImageCleanup = false;
  private readonly statements = new Map<string, StatementSync>();
  private readonly basePrepare: DatabaseSync['prepare'];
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
      this.basePrepare = this.db.prepare;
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
      this.narrativeLedger = new NarrativeLedgerStore(this);
      this.organization = new ChatOrganizationStore(this);
      this.libraryOrganization = new LibraryOrganizationStore(this);
      this.sources = new SourceStore(this);
      this.runs = new RunStore(this);
      this.jobs = new JobStore(this);
      initializeDatabaseSchema(this.db, undefined, this.path);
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
    this.db.exec('CREATE TEMP TABLE IF NOT EXISTS _narrative_graph_epoch(v INTEGER NOT NULL);');
    this.db.exec(
      'INSERT INTO temp._narrative_graph_epoch(v) SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM temp._narrative_graph_epoch);'
    );
    const graphTables = [
      'narrative_entities',
      'narrative_relations',
      'narrative_voice_seeds',
      'narrative_epistemics',
      'narrative_epistemic_holders',
    ];
    for (const table of graphTables) {
      if (!existing.has(table)) continue;
      for (const op of ['INSERT', 'UPDATE', 'DELETE'] as const) {
        this.db.exec(
          `CREATE TEMP TRIGGER IF NOT EXISTS _ng_ep_${table}_${op} AFTER ${op} ON main.${table} BEGIN UPDATE temp._narrative_graph_epoch SET v = v + 1; END;`
        );
      }
    }
    this.db.exec('CREATE TEMP TABLE IF NOT EXISTS _narrative_ledger_epoch(v INTEGER NOT NULL);');
    this.db.exec(
      'INSERT INTO temp._narrative_ledger_epoch(v) SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM temp._narrative_ledger_epoch);'
    );
    for (const table of ['narrative_ledger_events', 'chat_turn_frame']) {
      if (!existing.has(table)) continue;
      for (const op of ['INSERT', 'UPDATE', 'DELETE'] as const) {
        this.db.exec(
          `CREATE TEMP TRIGGER IF NOT EXISTS _nl_ep_${table}_${op} AFTER ${op} ON main.${table} BEGIN UPDATE temp._narrative_ledger_epoch SET v = v + 1; END;`
        );
      }
    }
    this.db.exec('CREATE TEMP TABLE IF NOT EXISTS _gallery_epoch(v INTEGER NOT NULL);');
    this.db.exec(
      'INSERT INTO temp._gallery_epoch(v) SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM temp._gallery_epoch);'
    );
    for (const table of [
      'illustration_jobs',
      'illustration_images',
      'scene_titles',
      'chats',
      'chat_organization',
      'versions',
    ]) {
      if (!existing.has(table)) continue;
      for (const op of ['INSERT', 'UPDATE', 'DELETE'] as const) {
        this.db.exec(
          `CREATE TEMP TRIGGER IF NOT EXISTS _gal_ep_${table}_${op} AFTER ${op} ON main.${table} BEGIN UPDATE temp._gallery_epoch SET v = v + 1; END;`
        );
      }
    }
  }
  stmt(sql: string): StatementSync {
    // Only bypass the prepared-statement cache when tests swap db.prepare with a spy;
    // normal production requests already wrap cached statements via instrumentDatabase().
    if (this.db.prepare !== this.basePrepare) return this.db.prepare(sql);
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
  narrativeGraphEpoch(): number {
    try {
      const row = this.stmt('SELECT v FROM temp._narrative_graph_epoch LIMIT 1').get() as
        | { v: number }
        | undefined;
      return row ? Number(row.v) : -1;
    } catch {
      return -1;
    }
  }
  narrativeLedgerEpoch(): number {
    try {
      const row = this.stmt('SELECT v FROM temp._narrative_ledger_epoch LIMIT 1').get() as
        | { v: number }
        | undefined;
      return row ? Number(row.v) : -1;
    } catch {
      return -1;
    }
  }
  galleryEpoch(): number {
    try {
      const row = this.stmt('SELECT v FROM temp._gallery_epoch LIMIT 1').get() as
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
  assertInTransaction(): void {
    if (!this.db.isTransaction) throw new Error('TRANSACTION_REQUIRED');
  }
  readTransaction<T>(fn: () => SynchronousResult<T>): SynchronousResult<T> {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN DEFERRED');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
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
    const row = this.stmt(
      'SELECT MAX(COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=?),0), COALESCE((SELECT seq FROM prompt_workspace_state WHERE id=1),0)) AS seq'
    ).get(chatId) as { seq: number };
    return Number(row.seq);
  }
  events(
    chatId: string,
    after: number,
    workspaceUpdate?: PromptWorkspaceUpdate | null
  ): ChatEvent[] {
    const events = this.stmt(
      'SELECT seq,chat_id AS chatId,kind,entity_id AS entityId,at FROM events WHERE chat_id=? AND seq>? ORDER BY seq'
    ).all(chatId, after) as ChatEvent[];
    const workspace =
      workspaceUpdate === undefined ? latestPromptWorkspaceUpdate(this.db) : workspaceUpdate;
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
  readerHeader(id: string): ReaderHeader {
    const row = this.stmt(`${READER_HEADER_SELECT} WHERE c.id=?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, 'LIBRARY_ITEM_DELETED');
    const chat = this.mapChat(row);
    const workspaceUpdate: PromptWorkspaceUpdate | null =
      row.ws_seq !== null && row.ws_seq !== undefined
        ? { seq: Number(row.ws_seq), at: String(row.ws_at) }
        : null;
    const cursor = Math.max(Number(row.max_event_seq ?? 0), workspaceUpdate?.seq ?? 0);
    return {
      chat,
      profileBody:
        row.profile_body !== null && row.profile_body !== undefined
          ? String(row.profile_body)
          : null,
      wsRoutesType:
        row.ws_routes_type !== null && row.ws_routes_type !== undefined
          ? String(row.ws_routes_type)
          : null,
      wsRoutesJson:
        row.ws_routes_json !== null && row.ws_routes_json !== undefined
          ? String(row.ws_routes_json)
          : null,
      wsHasNativeRisu: Boolean(row.ws_has_native_risu),
      workspaceUpdate,
      cursor,
      assetEventSeq: Number(row.asset_event_seq ?? 0),
      sharedEventSeq: Number(row.shared_event_seq ?? 0),
      sourceEventSeq: Number(row.source_event_seq ?? 0),
      frameDefaultsJson:
        row.frame_defaults_json !== null && row.frame_defaults_json !== undefined
          ? String(row.frame_defaults_json)
          : null,
      genDefaultsJson:
        row.gen_defaults_json !== null && row.gen_defaults_json !== undefined
          ? String(row.gen_defaults_json)
          : null,
      assetsBodiesJson: String(row.assets_bodies_json ?? '[]'),
      hasNarrativeGraph: Boolean(row.has_narrative_graph),
      hasNarrativeLedger: Boolean(row.has_narrative_ledger),
      hasIllustrations: Boolean(row.has_illustrations),
    };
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
      persona?: ContentRef | null;
      workSession?: WorkSession;
      storyUi?: boolean;
      modules?: ContentRef[];
    } = {},
    internalId?: string
  ): Chat {
    return this.transaction(() => this.createChatInTransaction(title, organization, internalId));
  }
  createChatInTransaction(
    title: string,
    organization: {
      botId?: string;
      persona?: ContentRef | null;
      workSession?: WorkSession;
      storyUi?: boolean;
      modules?: ContentRef[];
    } = {},
    internalId?: string
  ): Chat {
    this.assertInTransaction();
    const id = internalId === undefined ? randomUUID() : text(internalId, 'internal chat ID', 100);
    if (!IDENTITY_PATTERN.test(id)) throw new HttpError(400, 'Invalid internal chat ID');
    const { maxCalls, storyUi, storyUiStyle } = chatGenerationDefaults(this.db);
    this.stmt(
      'INSERT INTO chats(id,title,head_revision,settings_revision,settings,created_at) VALUES(?,?,NULL,1,?,?)'
    ).run(
      id,
      title,
      json({ maxCalls, storyUi: organization.storyUi ?? storyUi, storyUiStyle }),
      now()
    );
    this.organization.create(id, organization);
    return this.chat(id);
  }
  renameChat(id: string, title: string, expectedTitleRevision: number): Chat {
    return this.transaction(() => {
      const prior = this.writableChat(id);
      if (prior.titleRevision !== expectedTitleRevision)
        throw new AppError(409, 'REVISION_CONFLICT');
      this.stmt('UPDATE chats SET title=? WHERE id=?').run(title, id);
      this.event(id, 'chat.title.manual', id);
      return this.chat(id);
    });
  }
  settings(id: string, expected: number, settings: Settings): Chat {
    settings = normalizeChatSettings(settings);
    return this.transaction(() => {
      this.chat(id);
      const changed = this.stmt(
        'UPDATE chats SET settings=?, settings_revision=settings_revision+1 WHERE id=? AND settings_revision=?'
      ).run(json(settings), id, expected);
      if (Number(changed.changes) !== 1) throw new AppError(409, 'REVISION_CONFLICT');
      this.event(id, 'settings.updated', id);
      return this.chat(id);
    });
  }

  history(head: string | null): RunSnapshot['history'] {
    return this.sources.history(head);
  }
  historyMeta(head: string | null): SourceHistoryMeta[] {
    return this.sources.historyMeta(head);
  }
  sourceMetadata(
    id: string
  ): Pick<Source, 'id' | 'chatId' | 'runId' | 'hash' | 'requestText' | 'isOpening'> {
    return this.sources.metadata(id);
  }
  writableSource(id: string): Source {
    return this.sources.writable(id);
  }
  sourceOriginal(id: string): Source {
    return this.sources.original(id);
  }
  source(id: string): Source {
    return this.sources.get(id);
  }
  sourcesBatch(ids: string[]): Source[] {
    return this.sources.batch(ids);
  }
  sourceAtHash(id: string, hash: string): Source {
    return this.sources.atHash(id, hash);
  }
  editSource(id: string, value: { text: string; expectedRevision?: number }): Source {
    return this.sources.edit(id, value);
  }

  createRun(
    chatId: string,
    command: RunCommand,
    snapshot: (chat: Chat) => RunSnapshot
  ): { run: Run; created: boolean } {
    return this.runs.create(chatId, command, snapshot);
  }
  assertRunAdmission(chatId: string, command: RunCommand): Chat {
    return this.runs.assertAdmission(chatId, command);
  }
  findRunByCommand(chatId: string, command: RunCommand): Run | undefined {
    return this.runs.findByCommand(chatId, command);
  }
  createRunInTransaction(
    chatId: string,
    command: RunCommand,
    snapshot: (chat: Chat) => RunSnapshot
  ): { run: Run; created: boolean } {
    return this.runs.createInTransaction(chatId, command, snapshot);
  }
  retryRun(
    runId: string,
    key: string,
    validate?: (snapshot: RunSnapshot) => void,
    editedRequest?: string,
    mode?: 'replace' | 'copy'
  ) {
    return this.runs.retry(runId, key, validate, editedRequest, mode);
  }
  candidate(runId: string, key: string) {
    return this.runs.candidate(runId, key);
  }
  run(id: string): Run {
    return this.runs.get(id);
  }
  startRun(id: string) {
    return this.runs.start(id);
  }
  input(id: string, input: ModelInput) {
    this.runs.input(id, input);
  }
  tool(id: string, event: ToolEvent, timing?: ToolEventTiming) {
    this.runs.tool(id, event, timing);
  }
  stageRunOutput(id: string, output: string): void {
    this.runs.stageOutput(id, output);
  }
  finishRun(
    id: string,
    status: 'failed' | 'cancelled' | 'interrupted' | 'refused' | 'partial',
    error: string,
    partialText?: string,
    usage?: Usage,
    options: { notify?: boolean; failureLabel?: string } = {}
  ) {
    return this.runs.finish(id, status, error, partialText, usage, options);
  }
  settleCancelledUsage(id: string, usage: Usage): Run {
    return this.runs.settleCancelledUsage(id, usage);
  }
  completeRun(
    id: string,
    text: string,
    usage: Usage,
    controls?: Controls
  ): Source & { runId: string } {
    return this.runs.complete(id, text, usage, controls) as Source & { runId: string };
  }
  completeRunInTransaction(
    id: string,
    text: string,
    usage: Usage,
    controls?: Controls,
    options?: {
      writerWriteback?: import('../core/writer-writeback.js').WriterWritebackSubmission;
    }
  ): Source & { runId: string } {
    return this.runs.completeInTransaction(id, text, usage, controls, options) as Source & {
      runId: string;
    };
  }
  completePartialRunInTransaction(
    id: string,
    text: string,
    options?: { nativeRisuExecution?: RunSnapshot['nativeRisuExecution'] }
  ): Source & { runId: string } {
    return this.runs.completePartialInTransaction(id, text, options) as Source & { runId: string };
  }

  editTranslation(
    id: string,
    value: {
      text: string;
      expectedRevision?: number;
      expectedSourceHash?: string;
      expectedTextHash?: string;
    },
    options: { schedulePlacement?: boolean } = {}
  ): Job {
    return this.jobs.editTranslation(id, value, options);
  }
  requestTranslation(id: string, validate?: (id: string) => void): Job {
    return this.jobs.requestTranslation(id, validate);
  }
  job(id: string, view: 'execution' | 'reader' = 'execution'): Job {
    return this.jobs.get(id, view);
  }
  jobsBatch(
    ids: string[],
    view: 'execution' | 'reader' = 'execution',
    sourcesById?: Map<string, Source>
  ): Map<string, Job> {
    return this.jobs.batch(ids, view, sourcesById);
  }
  queuedJobs(): string[] {
    return this.jobs.queued();
  }
  claimJob(id: string, owner: string, input: unknown): Job | null {
    return this.jobs.claim(id, owner, input);
  }
  failJob(id: string, generation: number, owner: string, error: string, failureLabel?: string) {
    this.jobs.fail(id, generation, owner, error, failureLabel);
  }
  failQueuedJob(id: string, expectedGeneration: number, error: string, failureLabel?: string) {
    this.jobs.failQueued(id, expectedGeneration, error, failureLabel);
  }
  retryJob(id: string, validate?: (id: string) => void): Job {
    return this.jobs.retry(id, validate);
  }
  cancelJob(id: string): Job {
    return this.jobs.cancel(id);
  }
  retranslate(id: string, validate?: (id: string) => void): Job {
    return this.jobs.retranslate(id, validate);
  }
  finishAuxiliary(
    id: string,
    generation: number,
    owner: string,
    value: {
      status: Exclude<Job['status'], 'queued' | 'running' | 'stale'>;
      result: unknown;
      error: string | null;
      diagnostic?: AuxiliaryFailureDiagnostic;
    },
    controls?: Controls
  ) {
    return this.jobs.finishAuxiliary(id, generation, owner, value, controls);
  }

  recover(): string[] {
    const resumed: string[] = [];
    this.transaction(() => {
      const restoring = consumeWorkspaceBackup(this.db);
      if (restoring) {
        for (const { chatId, runId } of deferredChatTitles(this))
          this.event(chatId, 'chat.title.failed', runId, { notify: false });
      }
      resumed.push(...this.runs.recoverInTransaction(restoring));
      this.jobs.recoverInTransaction(restoring);
      this.db
        .prepare(`
          UPDATE attempts
          SET status='interrupted',error='Provider outcome uncertain; not replayed'
          WHERE status='running'
            AND NOT EXISTS(
              SELECT 1 FROM provider_batches b
              LEFT JOIN runs r ON r.id=b.run_id
              LEFT JOIN jobs j ON j.id=b.job_id
              WHERE b.attempt_id=attempts.id
                AND (
                  (b.owner_kind='run' AND r.status='queued')
                  OR (b.owner_kind='job' AND j.status='queued')
                )
            )
        `)
        .run();
      recoverIllustrations(this, restoring);
    });
    return resumed;
  }

  detail(id: string) {
    const chat = this.chat(id);
    return {
      chat,
      runs: this.runs.listForChat(id),
      sources: this.sources.listForChat(id),
      jobs: this.jobs.listForChat(id),
      profile: this.product.profile(id),
      attempts: this.product.attempts(id),
      assets: this.product.assets(id, true),
    };
  }
}
