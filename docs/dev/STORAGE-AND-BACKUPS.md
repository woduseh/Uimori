# Storage, backups, transfers and maintenance

Domain invariants for workspace SQLite storage, deletion/reclamation, backups, transfers, and HTTP/maintenance boundaries. Index: [APP-INVARIANTS](APP-INVARIANTS.md). Entry points: [CODE-MAP](CODE-MAP.md).

## Personal workspace schema

- **Backup horizon (v0.18.0, current schema 20)**: Opening a DB and importing `.uimori` or `.chat.uimori` archives read all shapes v0.18.0 and later write (`DATABASE_SCHEMA_VERSION = 20`; schema 15/16/17/18/19 DBs auto-migrate after `VACUUM INTO` pre-migration backup; canonical DDL lives in `server/db/schema-ddl.ts`). Schema 16+ tables hold `chats.pinned_at`, `scene_titles`, `illustration_presentations`, `helper_conversation_reads`, `activity_acknowledgements`, and `bot_defaults`; schema 17 adds `scene_memos`, `chat_world_state`, `chats.forked_from_*`, and `chat_story_guides.cards`; schema 18 externalizes `image_blobs`/`theme_assets`/`font_assets` bytes to `${dbPath}.blobs/sha256/<prefix>/<hash>` (with inline fallback and portable `.sqlite` hydration on download), replaces monolithic `resource_undo` with row-based `resource_undo_entries`, and adds `versions.{title,subkind,summary_json}`; schema 19 collapses `author_notes`/`author_note_heads`/`author_note_commands` into `chat_author_notes`, adds 400-day sliding `access_sessions.last_seen_at` (with 24-hour throttled touch on authenticated requests), drops dead ghost tables, `chat_lore_overrides`, `chat_folders`, and general CRUD receipt tables (`chat_option_operations`, `outline_batches`), prunes transient `events` older than 7 days (permanently keeping `chat.title.*` and `chat.forked`), and immediately strips large cached fields (`research`, `characterProfiles`, `sceneAppearanceNotes`, preserving lightweight `visualCanon` for redraws) from completed `illustration_jobs.input` while garbage-collecting unreferenced `illustration-research:<sha256>` snapshots; schema 20 rebuilds `chat_variable_states`/`chat_variable_journal`/`chat_variable_outputs` from `CHAT_VARIABLE_TABLES` with `ON DELETE CASCADE` foreign keys and drops the unused `helper_conversations.limits` column. When a migration skips orphan or malformed rows, it writes one content-free `SCHEMA_MIGRATION_ROWS_SKIPPED` line to stderr after commit while the pre-migration backup keeps the original rows. `tests/backup-horizon.test.ts` and `tests/schema-migration-equivalence.test.ts` (against `tests/fixtures/production-schema-v19.json` and the v0.18.0 snapshot) guard compatibility and fresh-vs-migrated structural equivalence.
- **SQLite runtime pragmas and snapshot invalidation (`server/store.ts`)**: `PRAGMA synchronous = FULL` is always preserved for durability; runtime read performance uses `cache_size = -131072` (128 MiB) and `mmap_size = 536870912` (512 MiB). Snapshot-epoch invalidation watches only tables that affect projected resource/history snapshots (excluding high-churn non-snapshot tables `scene_context`, `chat_variable_states`, `chat_organization`), while immutable `(id:revision)` projections stay cached across epochs (`server/library/product-store.ts`).
- **Authored opening (`isAuthoredOpening`, `authoredOpeningSql` in `server/chat/authored-opening.ts`)**: A run is the chat's authored opening when its snapshot has `packageStart.mode === 'authored'` or `nativeRisuAuthored.greeting`. All consumers (reader navigation, model title, `ReaderRun.opening`, manuscript export/search, archive export, native presentation) share this pair (`tests/native-transfer-archive.test.ts`).
- **Legacy copy receipts & single head**: Chat copy records lacking a recorded copy command return `CHAT_COPY_RECEIPT_UNVERIFIED` (409) on retry so the browser clears the leftover key. Each chat owns its manuscript head (`chats.head_revision`) and execution state directly; task owner/generation tracking, revision CAS, post-cancel late-save blocking, and request-key deduplication remain strictly enforced.
- **On-demand tables**: `execution_tool_diagnostics`, `image_cleanup_candidates`, `theme_assets` (unreferenced uploads pruned at startup after one day), and `search_trigrams` (derived index; retired `search_fts` and `helper_changes` are dropped on open with orphan hashes queued for reclamation; `tests/database-schema.test.ts`).
- **`app_metadata` key conventions**:
  - `illustration-research:<sha256>`: Content-addressed frozen `{ packages, attachments }` snapshot referenced by `illustration_jobs.input.research.packagesHash` (`server/illustration/illustrations.ts`, `server/illustration/illustration-runner.ts`), preserving frozen-snapshot semantics without duplicating megabytes per job and garbage-collected once no active/retryable job references it.
  - `agent-permission:<name>`: Owner permission switch (`'true'` | `'false'`; see [PROVIDERS-AND-CODEX](PROVIDERS-AND-CODEX.md#global-models-and-prompt-workspace)).
  - Workspace-level singleton preferences such as illustration preset selection, activity feed baseline (`activity-feed:baseline:v1`), and maintenance state (`maintenance:*`); domain records promoted in schema 16+ (`chats.pinned_at`, `scene_titles`, `illustration_presentations`, `helper_conversation_reads`, `activity_acknowledgements`, `bot_defaults`) live exclusively in their dedicated tables/columns without legacy `app_metadata` fallback readers.

### Chat and scene state 5-axis checklist

Any new per-scene or per-chat state (including `SceneStateCheckpoint.variableState`, `SceneStateCheckpoint.worldState`, and `SceneStateCheckpoint.authorNotes` stored alongside checkpoints in `server/chat/scene-tree.ts`, `server/chat/chat-variables.ts`, `server/story/world-state.ts`, and `server/story/story-notes.ts`) must verify all five paths (`tests/scene-tree-and-directing.test.ts`, `tests/chat-ownership-completeness.test.ts`):
1. **Normal turn completion**: checkpointed inside `completeRunInTransaction` (`server/store.ts`) alongside the new head revision.
2. **Branch switch / rewind & null-root**: restored on `selectChatBranch` / `rewindChatBranch` (including rewinding to `null` root) and followed by `evictChatReaderCache`.
3. **Subtree deletion (`only` / `following`)**: cleaned up or remapped in `server/chat/scene-deletion.ts`, including any legacy `app_metadata` keys.
4. **Copy & episode handover**: carried over through `captureChatCopy` and `applyEpisodeHandover` without leaking sibling/future branches.
5. **Strict-ancestor continuity**: derived lookups (e.g., `isStrictAncestorSource` in `server/illustration/illustration-continuity.ts`) walk only strict ancestors on the active line, never inactive branches.

## Deletion, unused-data reclamation and helper cleanup

- **Stale tabs and deleted library items (`isLive`, `available`, `writable`, `editable` in `server/library/product-store.ts`)**: `ProductStore.stored` reads rows regardless of hidden state for history/copy preservation (`ReferenceSource` `'preserve'`), while current-item reads and actions use `available`/`writable`/`editable`. Authoring saves, resource clones, and workspace-checked selections return `REVISION_CONFLICT` on stale revision or missing target, while non-authoring CRUD writes (folders, moves, pins, bot defaults, appearance scopes, theme/palette deletes, push device updates) omit `expectedRevision` and return 404 or `LIBRARY_ITEM_DELETED`. Fonts return `FONT_NOT_FOUND`; disabled/deleted models return `MODEL_SELECTION_UNAVAILABLE`; deleted helper conversations return 404 `HELPER_CONVERSATION_NOT_FOUND`.
- **Role references to a deleted model or connection (`deleteLibraryItem` in `server/library/library-deletion.ts`)**: Clears title, main, translation, and main/translation `refusalFallbackModel` routes and disables matching legacy collaboration fields, while intentionally keeping helper, context-compaction, card script, and judgment selections pointing at the deleted target so runs fail explicitly rather than silently redirecting paid calls.
- **Reference-based reclamation (`pruneUnusedData`, `PendingImageCleanup`)**: Tracks live references without scanning during Reader reads or streaming. Active tasks queue candidates in `image_cleanup_candidates`; on task completion a read-only Worker scans references and discards its plan if `total_changes()` advanced on the main connection. Images referenced only in helper prose text or individual illustration deletions stay exempt from immediate queuing so open drafts remain safe; historical diagnostic snapshots never block reclamation.
- **Helper call-argument cleanup**: Scene, chat, library resource, theme, and illustration preset deletions call `forgetHelperConfirmationTargets`; scene and chat deletions call `redactHelperArgumentPreviews`.

## Automatic backups

- **Storage path and Docker volumes**: See [AUTOMATIC-BACKUPS](../AUTOMATIC-BACKUPS.md#저장-경로와-docker-볼륨).
- **Online snapshot and verification worker (`BackupService`)**: A separate Worker verifies `quick_check`, foreign keys, DB format, and schema version before recording size, SHA-256, and version metadata and atomically renaming into place. Prior backups are never pruned before a new backup succeeds, and `.partial-*` directories are excluded.
- **API security boundary (`backupRoutes`)**: Backup routes and `GET /api/backup` never accept filesystem paths as arguments and reuse workspace auth and maintenance gates (`tests/personal-workspace-flow.test.ts`).

## Independent chat backups and copies

### `.chat.uimori` archive structure and BLOB deduplication

- **Archive layout and deduplication**: Uncompressed ZIP (`uimori-archive` v1) holding `uimori-personal-chat` v1 metadata JSON and `images/<SHA-256>.bin`, converting imported images to WebP and committing atomically without base64 JSON serialization.
- **Restored resource references & profile checks (`remapRestoredResources`, `checkedCopyProfile`)**: Missing imported package/lore targets refuse the entire restore with `CHAT_BACKUP_INVALID`; missing pinned prompt drops only the pin. Profiles validate strictly before write (dropping retired `imageTranslation`), and the restored chat's own profile revision and attachments win over file values.
- **Retired JSON export**: `GET /api/chats/:id/backup` returns 404 while legacy JSON backups and multi-chat `chats` arrays remain restorable.

### Staging file lifecycle and concurrency protection

- **Staging TTL and process lock**: Staged files clean up on restore or after 24 hours (cleaned at startup and hourly). Staging shares the 1-at-a-time `acquireImportPreparation` lock with Risu imports and `.uimori` resource bundles; client disconnect cancels and cleans up immediately. See [CHAT-BACKUP](../CHAT-BACKUP.md#이미지-보존과-복원-시-실행-범위).

### Retry and copy API (`/api/runs/:id/retry`)

- **Mode and idempotency**: Accepts `mode` (`'replace'` | `'copy'`), reusing an existing replacement reservation on failed replace retry and preserving request keys across copy-check errors unless the target copy was deleted or unverified. Related contracts: [DATA-MIGRATIONS](../DATA-MIGRATIONS.md), [READING-STATE](../READING-STATE.md).

## Chat transcript import/export

- **Upfront atomic validation**: Validates format, memo target scenes, text size limits, and linked bot existence before writing so any failure rolls back cleanly (`tests/personal-workspace-flow.test.ts`).

## Portable resource transfers

- **Retired JSON export**: `POST /api/native-transfers/export` returns 404; new exports use `.uimori` archives containing current saved resource state only.

### Two-stage atomic apply pipeline

- **Review-to-apply reuse and streaming export**: Pre-validation verifies TOC, CRCs, and image SHA-256 and stages WebP conversions once; confirmed apply reuses the staged review summary atomically. Export streams images one by one from a read-only DB snapshot.

### Concurrency lock and staging file lifecycle

- **Single-job lock and cancellation**: `acquireImportPreparation` serializes staging to 1 active job per process without queuing; disconnect cancels immediately, and incomplete 32-hex staging entries expire after 24 hours.

### Idempotency receipt retention policy

- **Receipts are never pruned (`saveImportReceipt`)**: Every import, restore, copy, and retry receipt stays permanently so lost-response retries return the original result. Matching request hashes consult receipts before draft checks, ensuring 409 `*_DRAFT_CHANGED` and 410 `NATIVE_TRANSFER_EXPIRED` mean nothing was written under that key (`definiteImportFailure`).

## HTTP compression, private ETag and maintenance mode

- **Compression (`registerResponseCompression`)**: Hashed `/assets/*` serve 1-year `immutable` with prebuilt `.br`/`.gz` copies (`vite.config.ts`). JSON/text API responses >= `COMPRESSION_THRESHOLD_BYTES` (1 KiB) compress with Brotli (`BROTLI_QUALITY = 4`) or gzip; SSE, images, fonts, and archives stay uncompressed.
- **Private ETag (`revalidatePrivateJson`)**: Attaches `ETag` and `Cache-Control: private, no-cache` on authenticated `GET` routes marked `cache: 'revalidate'`, returning `304` when unchanged.
- **Maintenance boot boundary (`maintenanceRoutes`)**: `UIMORI_MAINTENANCE=1` opens the DB for reads without task recovery or workers and refuses API entry (`409 MAINTENANCE_BOOT`). Always verify maintenance operations against a DB copy rather than the sole production DB ([SELF-HOST](../SELF-HOST.md#유지보수-모드), [ORACLE-RELEASE](ORACLE-RELEASE.md)).
