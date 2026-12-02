# Resource editing, recovery, outline, Story Guide and search

Domain invariants for long-form editors, local recovery, translation/selection edits, outline workspace, Story Guide, and manuscript search. Index: [APP-INVARIANTS](APP-INVARIANTS.md). Entry points: [CODE-MAP](CODE-MAP.md).

## Resource editing, recovery, selection revision and helper results

- **Touch-selected reader bar (`placeDocked`)**: On mobile long-press selection, docks to the bottom edge of the reading area (or top edge if covered) clear of native handles, waits until handle dragging settles, and acts on the pre-press selection if tapping clears it.

### Input state and session ownership (`ResourceEditorSession`)

- **Single owner (`ResourceEditorSession`)**: Exclusively owns form model, raw text, saved baseline, dirty state, and save progress using functional updates with no parent sync loop; switching roles or presets only selects sessions.
- **Load lifecycle and auto-save**: Starting a new draft or returning to the list cancels in-flight fetches. Auto-save schedules only on fresh edits, migrates recovery keys to real IDs on create/clone, and refreshes clean editors while flagging conflicts on dirty editors (`resourceFrame`, cross-tab `storage`, or focus). `ResourceEditorSession.refresh` compares against the editor's base revision and waits for in-flight saves or undos so it never cancels a discard or restore.
- **Long-form vs settings conflict UX**: `SaveConflictDialog` is mounted on long-form authoring boundaries (`web/features/library/resource-editor.tsx` covering library, prompt, theme, and illustration-preset editors, `web/features/reader/SceneTextEditor.tsx`, `web/features/story/AuthorNotesEditor.tsx`, and `web/features/story/StoryGuidePanel.tsx` alongside its `cardsDirty` unsaved character-card guard) and paid-generation paths, while routine settings editors surface non-modal inline refresh/conflict notices.
- **`Esc`, scroll, and focus restoration**: `Esc` in original/translation editors prompts only when dirty; **편집 취소** discards without prompting. Opening original/translation editing scrolls only the Reader and `data-uimori-body-scroll`, restoring reading position and trigger focus on exit.

### Local recovery storage (IndexedDB)

- **Async persistence and transactional clear**: Long-form editors asynchronously persist device-local drafts to IndexedDB (never syncing whole resources to `localStorage`) and compare save identifiers inside one IndexedDB transaction on save/cancel/revert so another tab's later unsaved edits are never wiped.
- **Partial path updates**: Regular form edits allocate new objects only along the changed path and skip unchanged subtrees during dirty checks.
- **Helper request keys and short-chat drafts**: On a helper request, saved resources send ID + revision while unsaved resources send editor input; helper edits still target the saved revision and reach open drafts as an editor conflict ([Editor context](HELPER-TOOLS.md#editor-context)). Helper requests derive deterministic idempotency keys via `buildDeterministicHelperRequestKey` (`core/helper.ts`) so duplicate submissions deduplicate server-side without maintaining a client IndexedDB outbox state machine, while short-chat composer text, selection, and outline chips store in `sessionStorage` and clear on accepted send; unsent image/file attachments stay in tab memory.

### Concurrency control and idempotency guarantees

- **Single save path and CAS (`saveResource`)**: Both user and helper go through `saveResource` with `expectedRevision` CAS. Existing revision-conflict warnings persist across subsequent save failures until copy-save succeeds or an explicit reload occurs.
- **Creation/clone idempotency and receipts**: Browser new-resource saves and list clones attach per-request idempotency keys backed by permanent created-ID receipts; unconfirmed new-resource saves keep a per-tab IndexedDB record for **이전 요청 확인** without overwriting newer edits.
- **Cloning and decoupled post-save work**: Cloning checks source revision and copies saved content only. Post-creation folder placement checks the post-creation organization revision and skips with a notice on concurrent changes; list refresh and folder placement decouple from save completion.

### Internal data structure for context control (`scene_context`)

- **Separate revisioned table**: Context toggles live in `scene_context` with their own revision number governing model context, compaction summaries, search, and helper chat reads. Context-compaction validity incorporates the scene-context revision because visibility toggles do not change text hashes.
- **Copies, backups, and transcript v2 fallback**: Chat copies, chat backups, and transcript v2 `sceneContext` preserve this state (missing legacy `sceneContext` defaults to all scenes active).

### Selection revision, chunked translation and in-reader refinement

- **Shared hook and displayed-translation hash**: `SelectionRevision` and `ReaderSelectionTools` share `useSelectionRevision` and `POST /api/sources/:id/selection-revision`. Translation targets send `target: 'translation'` and the displayed translation hash verified by `shownTranslationChanged`.
- **Context slicing, strict matching & overlay placement**: `surroundingDraft` slices server-side while verifying against the full draft; `resolveSelectionRange` returns a range only when it is unambiguous (a single exact match, else the one candidate the surrounding context singles out, else the same rule over markup-stripped text); overlay bar/popover mount fixed on `document.body` outside Shadow DOM theme frames.
- **Content-hashed translation chunk checkpoints (`server/library/product-auxiliary.ts`, `server/execution/auxiliary-bridge.ts`)**: Multi-chunk translations record both sequential progress (`completed`) and per-chunk SHA-256 results (`completedByHash`), matching across prior `translation-progress:${chatId}:${sourceId}:%` checkpoints for the same prompt context so partial scene edits reuse unchanged chunks without repeating paid model calls.

### Helper result rows

- **Rows name saved targets only**: See [HELPER-TOOLS](HELPER-TOOLS.md#conversation-history-and-task-results). `HelperTaskResultItems` renders one row per saved result target and a Story UI preview under a saved theme; `openHelperResult` never reloads an already open editor so unsaved drafts survive.

### Text diff (`TextDiffView`)

- **Non-color diff accessibility**: Additions and deletions pair `--success-bg` and `--error-bg` with underline, strikethrough, leading `+`/`−`, and screen-reader labels, capped at `--diff-max-h`.

### Helper partial edits and string replacement algorithm

- **Block references and tolerant matching (`matchHelperText`)**: Block references stay bound across earlier deletions or moves. `resource.patch` and `scene.patch` share `matchHelperText`: exact → CRLF/LF → trailing spaces/tabs (unique matches only, never normalizing quotes or dashes).
- **Toggles and retained undo**: Toggle definition changes prune newly invalid selections and report removed/reset keys while rejecting invalid new values. Up to 25 retained previous saves (`RESOURCE_UNDO_STACK_LIMIT = 25` in `resource_undo_entries`) are kept for comparison and undo.

## Outline workspace and writing pipeline

Five outline levels use `OUTLINE_LEVELS`. Helper tool contracts live in [OUTLINE](../OUTLINE.md#도우미-도구-계약-outline_manage) and [HELPER-TOOLS](HELPER-TOOLS.md#bounded-composition-reads).

### Writing context assembly and pipeline

- **Programmatic brief (`GET /api/outline-nodes/:id/brief`)**: Assembles `path`, `children`, deduplicated `related`, same-parent/level `neighbors`, and up to 40 recent current-branch `sources` without a model call; Run execution adds up to 40 lineage `written` nodes.
- **Context injection and reservation boundaries**: `RunSnapshot.outline → MainInput.outline → main-host-context` reuses the main writing budget check. `POST /api/outline-nodes/:id/scene-command` binds `additionalInstruction`, target revision, and plan hash before `POST /api/scene-commands/:id/run` schedules generation.

### Reservation cancellation, idempotency and change detection

- **Cancellation on substantive plan edits**: Editing an unexecuted reservation's ancestor path, direct children, or related plans cancels it inside the same save transaction (admitted Runs keep their frozen input).
- **Focus freezing and batch concurrency**: `GET/PUT /api/chats/:id/outline/focus` overwrites focus idempotently; normal Run admission calls `freezeOutlineFocus` and manuscript commit calls `linkFocusSource`. Batch mutations (`applyOutlineBatch`) enforce per-node `expectedRevision` CAS inside one SQLite transaction (the retired `outline_batches` receipt table was dropped in schema 19).

### Review technical contract

- **Read-only boundary**: **원문과 점검** restricts app tools to `outline_manage` (`read`) and manuscript/lore reads with no persistent review table; outputs stay in helper history and task records ([OUTLINE](../OUTLINE.md#원문-점검과-복사백업-범위)).

### Database schema and data preservation

- **Tables and single source of truth**: Active tables are `outline_nodes`, `outline_links`, `outline_writings` (`origin`: `planned` | `focus`), and `outline_focus` (schema 19 drops legacy `outline_reviews` and `outline_batches`; [DATA-MIGRATIONS](../DATA-MIGRATIONS.md)). Succeeded execution payloads prune down to revision, hash, and source references.

### Outline verification and scope

- **Single mounted instance (`OutlinePanel`)**: Right-panel tab (`sidecar`) and full-screen view (`workspace`) share one mounted `OutlinePanel` instance toggled by visibility so selection and drafts survive switches (`tests/outline-browser.spec.ts`).

## Original-work reference (Story Guide)

### Execution pipeline and cache policy

- **Context composition, cards & cache policy**: Receives conversation, summary, card, persona, lorebook, example dialogue (tone reference only), cached character voice cards (`cards`, injected as `[Cached Character Voice Cards]`), author memos/notes, turn outline, and user request, generating briefs and cards in the story/request language; regeneration excludes the replaced response. When cached character cards alone suffice without calling a model, `renderCharacterCardsBrief` builds a zero-call brief directly; `fromBrief` card extraction merges non-destructively without overwriting existing fields. Non-search briefs reuse identical-fingerprint cache, and standalone preview briefs (`origin: 'preview'`) are preserved across retries and reused once on the next writing run when `parentRevision` and `configRevision` match so previewing with web search does not trigger duplicate paid calls.
- **Web search & citations**: Story-guide requests pass `controls.inlineCitations = false` so provider grounding redirect URLs stay in `webSearch.sources` rather than bloating `brief.text` or writer input tokens; `boundedWebSearch` caps metadata without discarding briefs. On Gemini/Vertex with call budget ≥ 3 and either local read tools or cached character cards present, `web.search` is exposed as a tool alongside local read tools (parallel per-round execution, query deduplication, capped at 4 search sub-calls per brief); cold starts without local tools/cards or smaller budgets use single-shot native search.
- **Record ownership**: **마지막 집필 참고문** shows either a current-head preview brief (`chat_story_guides.brief` with `origin: 'preview'`) or the last brief actually included in a final main writing call ([STORY-GUIDE](../STORY-GUIDE.md#사용량실패-처리와-복사백업-범위)).

### Schema and verification

- **Database contract & tests**: Uses lightweight chat metadata with no separate task-queue table or long-term memory store (`tests/story-guide-runtime.test.ts`).

## Manuscript search (FTS5 trigram)

### Index structure and change tracking (FTS5 trigram)

- **Derived tables and dirty queue**: `search_documents` and `search_trigrams` are derived data; edit transactions enqueue `(source_id, revision)` in `search_dirty_sources`. Each batch caps around 256 KiB or 8 scenes so interactive responsiveness beats batch completion time.
- **Storage format and latest-body overlay**: `search_documents.text` stores a single plain-text copy feeding positionless `search_trigrams` (`detail=none`, `contentless_delete=1`), and search overlays dirty rows inside the same read transaction so edits appear immediately.

### Search queries and segment scanning

- **Trigram vs sequential scan**: Terms of 3+ characters narrow via `search_trigrams`; shorter queries scan sequentially in 200-scene segments ([MANUSCRIPT-SEARCH](../MANUSCRIPT-SEARCH.md#검색-범위유지보수-모드와-제한-시간)).

### API contract and ReaderTarget contract

- **Resident read-only worker (`server/chat/manuscript-search.ts`, `server/chat/manuscript-search-worker.ts`)**: `manuscriptSearchRoutes` executes via a lazy resident read-only Worker (`PRAGMA query_only=ON`, per-request `BEGIN`/`ROLLBACK` WAL snapshot reads, bounded queue 16, 8s timeout respawn, idle `unref()`, active in maintenance mode) against only the server-chosen DB.
- **`ReaderTarget` & coverage**: Shared navigation contract carrying chat, scene, representation, hash, and paragraph without placing queries or excerpts in URLs (`tests/manuscript-search.test.ts`).
