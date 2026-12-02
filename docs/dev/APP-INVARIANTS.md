# App storage, editing, outline, search, reading, PWA, I18N, themes and usage

Developer invariants index (`DATABASE_SCHEMA_VERSION = 20`). Detailed invariants are split into three domain documents while preserving every section anchor below for existing cross-links. Entry files live in [CODE-MAP](CODE-MAP.md); verification runners live in [DEVELOPMENT](DEVELOPMENT.md).

- **Storage, backups, transfers & maintenance**: [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md)
- **Resource editing, recovery, outline, Story Guide & search**: [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md)
- **Reader, streaming, Story UI, PWA, themes & usage**: [READER-AND-THEMES](READER-AND-THEMES.md)

## Personal workspace schema

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#personal-workspace-schema) (`DATABASE_SCHEMA_VERSION = 20`, backup horizon v0.18.0, SQLite pragmas, authored opening, `app_metadata` keys).

### Chat and scene state 5-axis checklist

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#chat-and-scene-state-5-axis-checklist).

## Deletion, unused-data reclamation and helper cleanup

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#deletion-unused-data-reclamation-and-helper-cleanup).

## Automatic backups

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#automatic-backups).

## Independent chat backups and copies

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#independent-chat-backups-and-copies).

### `.chat.uimori` archive structure and BLOB deduplication

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#chatuimori-archive-structure-and-blob-deduplication).

### Staging file lifecycle and concurrency protection

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#staging-file-lifecycle-and-concurrency-protection).

### Retry and copy API (`/api/runs/:id/retry`)

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#retry-and-copy-api-apirunsidretry).

## Chat transcript import/export

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#chat-transcript-importexport).

## Portable resource transfers

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#portable-resource-transfers).

### Two-stage atomic apply pipeline

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#two-stage-atomic-apply-pipeline).

### Concurrency lock and staging file lifecycle

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#concurrency-lock-and-staging-file-lifecycle).

### Idempotency receipt retention policy

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#idempotency-receipt-retention-policy).

## Resource editing, recovery, selection revision and helper results

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#resource-editing-recovery-selection-revision-and-helper-results).

### Input state and session ownership (`ResourceEditorSession`)

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#input-state-and-session-ownership-resourceeditorsession).

### Local recovery storage (IndexedDB)

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#local-recovery-storage-indexeddb).

### Concurrency control and idempotency guarantees

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#concurrency-control-and-idempotency-guarantees).

### Internal data structure for context control (`scene_context`)

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#internal-data-structure-for-context-control-scene_context).

### Selection revision and in-reader refinement

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#selection-revision-chunked-translation-and-in-reader-refinement).

### Helper result rows

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#helper-result-rows).

### Text diff (`TextDiffView`)

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#text-diff-textdiffview).

### Helper partial edits and string replacement algorithm

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#helper-partial-edits-and-string-replacement-algorithm).

## Outline workspace and writing pipeline

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#outline-workspace-and-writing-pipeline).

### Writing context assembly and pipeline

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#writing-context-assembly-and-pipeline).

### Reservation cancellation, idempotency and change detection

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#reservation-cancellation-idempotency-and-change-detection).

### Review technical contract

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#review-technical-contract).

### Database schema and data preservation

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#database-schema-and-data-preservation).

### Outline verification and scope

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#outline-verification-and-scope).

## Original-work reference (Story Guide)

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#original-work-reference-story-guide).

### Execution pipeline and cache policy

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#execution-pipeline-and-cache-policy).

### Schema and verification

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#schema-and-verification).

## Story UI scanning, compilation and pins

See [READER-AND-THEMES](READER-AND-THEMES.md#story-ui-scanning-compilation-pins-and-interactive-variables).

## Manuscript search (FTS5 trigram)

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#manuscript-search-fts5-trigram).

### Index structure and change tracking (FTS5 trigram)

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#index-structure-and-change-tracking-fts5-trigram).

### Search queries and segment scanning

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#search-queries-and-segment-scanning).

### API contract and ReaderTarget contract

See [EDITING-AND-RECOVERY](EDITING-AND-RECOVERY.md#api-contract-and-readertarget-contract).

## Reader navigation, streaming, renderer and helper sessions

See [READER-AND-THEMES](READER-AND-THEMES.md#reader-navigation-streaming-renderer-and-helper-sessions).

### Reader navigation state and SSE synchronization

See [READER-AND-THEMES](READER-AND-THEMES.md#reader-navigation-state-and-sse-synchronization).

### Renderer architecture and DOM contract

See [READER-AND-THEMES](READER-AND-THEMES.md#renderer-architecture-and-dom-contract).

### Helper sessions

See [READER-AND-THEMES](READER-AND-THEMES.md#helper-sessions).

### Reader and renderer verification tests

See [READER-AND-THEMES](READER-AND-THEMES.md#reader-and-renderer-verification-tests).

## Reading state and bookmarks

See [READER-AND-THEMES](READER-AND-THEMES.md#reading-state-and-bookmarks).

### Reading position data schema and storage layers

See [READER-AND-THEMES](READER-AND-THEMES.md#reading-position-data-schema-and-storage-layers).

### Concurrent tab saves and sequential handoff

See [READER-AND-THEMES](READER-AND-THEMES.md#concurrent-tab-saves-and-sequential-handoff).

### Bookmark data model and atomic management

See [READER-AND-THEMES](READER-AND-THEMES.md#bookmark-data-model-and-atomic-management).

## Turn activity

See [READER-AND-THEMES](READER-AND-THEMES.md#turn-activity).

## PWA, activity feed, Web Push and auto-translation language detection

See [READER-AND-THEMES](READER-AND-THEMES.md#pwa-activity-feed-web-push-and-auto-translation-language-detection).

### PWA manifest, icon generation and service worker specification

See [READER-AND-THEMES](READER-AND-THEMES.md#pwa-manifest-icon-generation-and-service-worker-specification).

### Activity feed and acknowledgement API

See [READER-AND-THEMES](READER-AND-THEMES.md#activity-feed-and-acknowledgement-api).

### Web Push delivery queue and VAPID architecture

See [READER-AND-THEMES](READER-AND-THEMES.md#web-push-delivery-queue-and-vapid-architecture).

## Browser storage keys

See [READER-AND-THEMES](READER-AND-THEMES.md#browser-storage-keys).

## Korean UI and error wire

See [READER-AND-THEMES](READER-AND-THEMES.md#korean-ui-and-error-wire).

## Themes, built-in assets and verification

See [READER-AND-THEMES](READER-AND-THEMES.md#themes-built-in-assets-and-verification).

### Built-in layouts and palette sources of truth

See [READER-AND-THEMES](READER-AND-THEMES.md#built-in-layouts-and-palette-sources-of-truth).

## Usage report and backfill

See [READER-AND-THEMES](READER-AND-THEMES.md#usage-report-and-backfill).

## HTTP compression, private ETag and maintenance mode

See [STORAGE-AND-BACKUPS](STORAGE-AND-BACKUPS.md#http-compression-private-etag-and-maintenance-mode).
