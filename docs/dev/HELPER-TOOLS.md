# Helper tools and runtime invariants

Developer-only technical specifications for the helper tools, attachments, and execution diagnostics.

## Overview

Tool arguments, limits, and result contracts live in the model-facing tool descriptions, input schemas, and tests; this document records only what that code does not state. [CODE-MAP](CODE-MAP.md) owns the feature entry files.

The helper's provider-facing tools come from the unified per-domain Action Registry (`AGENT_TOOL_REGISTRY` / `AGENT_TOOL_SPECS` in `server/helper/agent-tools.ts`, composed from `server/helper/actions/*.ts`): 14 direct domain tools (`db_query`, `resource_read`, `resource_patch`, `resource_save`, `code_check`, `chat_manage`, `story_edit`, `outline_manage`, `context_notes`, `illustration_manage`, `settings_manage`, `guide_read`, `task_control`, `helper_ask`), plus `web_search` for Gemini 4 helpers and `HELPER_WRITING_READ_TOOLS` during outline reviews.

Constraints on changing the helper's tools:

- A new capability belongs as an action in `AGENT_TOOL_REGISTRY` (`server/helper/actions/*.ts`) with a Zod v4 schema compiled via `z.toJSONSchema()`, not an ad-hoc provider tool; see [Mutations](TOOL-CONTRACTS.md#mutations).
- An explicit outline review is read-only: `helperToolDefinitions({ review: true, ... })` exposes only tools/actions marked `reviewAllowed` in `agentToolTraits`, which is narrower than the set of read-only operations.
- Safety does not depend on call order; revision checks and uncertain-write handling are enforced at save time, so discovery and confirmation rereads remain optional.
- For non-Codex helper and advisor requests without an authored prompt, unchanged `history` and `catalog` go in the first user-content block so follow-up requests share a prefix without dropping context or promoting it to system instructions. A shared prefix is not a measured cache hit; see [model cache settings](../MODEL-PARAMETERS.md#캐시-위치자동-배치유지-시간).
- A Codex helper registers the same tools as native dynamic tools and runs one task in one thread and turn; see [App Server communication and turn lifecycle](PROVIDERS-AND-CODEX.md#app-server-communication-and-turn-lifecycle).

Outside the helper's tools:

- The writer, advisors and translation jobs have their own source-scoped tools ([Read tools](TOOL-CONTRACTS.md#read-tools)) and never inherit the helper's live cross-chat SQL access.
- Conversation summarization reads its complete selected source prefix, not keyword search hits.

## Unified tool schemas and results

Caller-visible context and tool rules live in [Tool behavior and scope](../HELPER-TOOLS.md#tool-behavior-and-scope).

Constraints on changing these tools:

- Tool names, descriptions, and Zod v4 input schemas (`server/helper/actions/*.ts`, compiled via `zodToToolSchema` / `z.toJSONSchema()`) are shared by the in-app helper and MCP (`assertRegistryIntegrity` and `assertAgentToolSafety` check root object portability, action parity, paid blocks, and delete guards at module load; see [Names, descriptions and parameters](TOOL-CONTRACTS.md#names-descriptions-and-parameters)).

## Stored content images

Caller-visible delivery and memory lifetime live in [Stored content images](../HELPER-TOOLS.md#stored-content-images).

Constraints on changing these operations:

- `prepareHelperImage` is the single choke point that decodes, resizes, and hashes pictures for `image.read`, `illustration.image.read`, and `illustration.cut.read`; transports send the prepared bytes unchanged.
- `providerImagePart` decides per-connection delivery; only a model `imageInputSupported` knows to be text-only is refused before the read.

Outside these operations:

- Unsaved editor drafts, image versions pinned by older chats, and helper message attachments ([도우미 첨부](../HELPER-ATTACHMENTS.md)); `image.list` and `image.read` read current saved library content only.

## Illustration appearance profiles

Outside these operations:

- Shared default profiles of a bot or persona are library data saved via `resource.patch` at `source.appearanceProfilesPath`. `illustration_manage` (`profiles_save`: supporting `gender`, 5-part structured `outfits` with automatic `outfit-<8hex>` IDs, `activeOutfitId`, and `referenceCrop`) never writes library defaults and stores chat-local overrides only; updating outfits in World Hub (`world-current`) synchronizes the matching profile outfit and clears stale `outfitPrompt` fields. See [인물 외형과 참고 이미지](../ILLUSTRATIONS.md#인물-외형과-참고-이미지).

### Work with generated illustrations

Constraints on changing these operations:

- These operations add no generation, deletion, or layout path of their own: `illustration.generate`, `illustration.cut.redraw`, and `illustration.cut.revise` reserve jobs in the normal illustration queue (with ordinary prompt preparation and content checks), `illustration.cut.delete` calls existing deletion, and placement saves the scene's existing layout.

Outside these operations:

- Generators, queueing, limits, and Reader display; see [Scene illustrations](PROVIDERS-AND-CODEX.md#scene-illustrations).

## Conversation history and task results

Caller-visible field behavior lives in [Conversation history and task results](../HELPER-TOOLS.md#conversation-history-and-task-results).

Semantics the response shapes (`HelperTaskResultsView`) leave out:

- A receipt without a compact outcome counts in `unrecordedOperations`; its changes are unknown and are never reconstructed from tool arguments or message text.
- An `outcome` confirms a commit (or queueing, for `scene.request` and `scene.translate`), not the target's current state.
- `usage.toolExecutions` counts recorded `tool.finished` events (interrupted callbacks are excluded); `usage.latestInputEstimate` is the last stored local estimate, not a percentage or a native agent's current context; `usage.latestInputParts` and `usage.latestInputExecution` split measured request parts and loop mode.
- The composer indicator draws a read-only budget bar only for the provider loop and marks automatic compaction at `HELPER_COMPACTION_INPUT_RATIO`. Helper context compaction runs automatically during a task when needed (manual helper compaction was removed in favor of lightweight automatic compaction).
- The summary call shares the main loop's overload retry (`HelperRuntime.waitForProviderRetry`, `HELPER_PROVIDER_RETRY_DELAYS_MS`), chunks inputs on message/event boundaries (including intermediate assistant turns and demoted prior Hot reads), and sends only the attachments the context model accepts (`imageInputSupported`, `fileInputSupported`, the protocol's file-size limits); the attachment names stay in the summarized history JSON. `contextSummaryPolicy` leaves `maxOutputTokens` unclamped for `purpose: 'helper'` and for models with capability-default thinking (`defaultThinkingLevel`, `defaultReasoningEffort`, `thinkingModes`). If summary generation fails or `contextModel` is missing, `maybeCompactHelperContext` continues uncompacted while `estimate <= inputTokenLimit`, or falls back to deterministic metadata-only folding above the limit (`fallback` recorded on `context.compaction`). `context.segment` records `hotCallIds` so `recordedHelperExchanges` reconstructs post-write-fresh Hot reads on `resume`.
- A target names what a task saved, never what changed in it: there is no stored pre-change state or diff. Scene writes (`story_edit` `patch`, `patch_many`, `restore`) report a `scene` target for each saved original and a `translation` target for each saved translation through `helperSceneResultTargets`, which tells a saved primary text from an untouched one by the call's `expectedRevision`; `outline_manage` and `context_notes` report one `outline` or `notes` target whose `id` is the chat.

Constraints on changing these routes:

- Record outcomes inside the `operation` callback so they commit or roll back atomically with their mutation and receipt, preventing duplicate outcomes on replay. A write that records no outcome shows up only as `unrecordedOperations`.
- The results view never exposes resource bodies, pricing notes or source URLs, connection or credential data, request bodies, arbitrary tool arguments, or raw provider usage payloads.
- `kind=all` only lists; it creates and migrates nothing.

Outside these routes:

- Undoing a task. A helper save is an ordinary save: the editor's previous-save restore and backup restore are the ways back.

### What the next task learns

- Declines stay browser-only state (`helperConfirmationDeclined`); the next new request sends the latest task's declined IDs as `declinedConfirmations` (at most `HELPER_DECLINED_CALLS_LIMIT`). `resolveHelperDeclines` keeps only IDs the latest task held, drops the arguments, and snapshots them as `declinedCalls`; a decline grants and revokes nothing. Retries inherit the retried task's list.
- The list reaches the model through `buildHelperRequest` (`server/helper/helper-request-builder.ts`), which feeds the HTTP loop and `nativeHelperRequest` alike, as `source.declinedCalls`; the contract line telling the model not to make them again is part of the stable `helperContract`.

## Confirmation before deletion or paid generation

- Neither an HTTP provider loop nor a native Codex turn can pause mid-tool-call for user input: `helperConfirmationGate` refuses a held call with `CONFIRMATION_REQUIRED`, emits `confirmation.required` (surfaced as `HelperConfirmation`), lets the turn finish, and accepts `confirmations: [id]` on the next request (`confirmation.used`). Because all state lives in SQLite, reloads and restarts lose nothing and declining simply omits the grant; the next request reports the decline to the model ([what the next task learns](#what-the-next-task-learns)).
- A confirmation binds to the conversation, target chat, operation, and exact arguments (revision guards included); a grant is consumed at dispatch even if the save fails, a replayed call identity never consumes it twice, and the granted request carries `source.confirmedCalls` so the next task can repeat arguments verbatim.
- Only confirmations from the conversation's latest task can be granted (`HELPER_CONFIRMATION_UNAVAILABLE` otherwise), and retries keep their task's grants.
- The same call identity may be held again in a later task; each hold's `grantedBy` names only a subsequent task, and declines are keyed per task and confirmation.
- `helperConfirmationTrait`, exposed as `agentToolTraits(...).confirmation`, is the one classification of held calls: `delete` marks a deletion that cannot be undone and is always held; `paid` marks a call that starts paid generation and is held only with `helperConfirmPaidGeneration` (`agentPermissions` in `server/helper/agent-permissions.ts`), which is snapshotted at task admission like the timeout and cannot be changed by the helper's own `settings_manage` calls. Argument-dependent refinements stay in `requirement`: `task_control` (`action: 'retry'`) is held only when `retriesPaidGeneration` says the retried task generates paid output (a run, an illustration, or a translation or image job; never a helper task, which no paid confirmation covers when it is first requested).
- Nothing is held only for its size: the owner released the earlier rule that held a `resource.patchMany` over three or more resources. Non-destructive removals (`resource_save` `organize` `delete-folder`, which moves items back to root, and `outline_manage` `write` `remove`) also run immediately without a delete hold, while irreversible `illustration_manage` (`cut_delete`) holds for delete confirmation. Stored `bulk` holds from before keep their card label so old task results still render.
- The trait lives in its own module (`server/helper/helper-confirmation-traits.ts`) because both `helper-task-results.ts` and `agent-tools.ts` read confirmations; keeping the trait separate prevents module-initialization cycles.
- `assertAgentToolSafety` (`server/helper/agent-tools.ts`, tested in `tests/mcp.test.ts`) fails closed at module load if an MCP-exposed tool or action is paid or named like `delete`/`remove` without a delete guard, preventing unguarded deletions from shipping accidentally.
- A hold records `count` for `illustration.generate` and, for targets the client cannot name (models, fonts, palettes), the title at hold time; titles are display text only and play no part in the grant identity.
- The results view never exposes held-call arguments. `releaseHelperConfirmationArguments` drops stored arguments from `confirmation.required` once a later task exists and from granted calls once completed or retried, while `forgetHelperConfirmationTargets` clears both on chat, scene, or resource deletion (including library holds targeting via `chatId`); argument-stripped holds show as expired and fail grant or retry with `HELPER_CONFIRMATION_UNAVAILABLE`.

## Choice question cards and `@` target references

- `helper_ask` is a read-only tool. Like confirmations, it never blocks an open provider loop: it records a durable `question.asked` event returned as `question` on task results and ends the turn cleanly. `SEQUENTIAL_READS` in `server/helper/helper-turn-execution.ts` keeps only `helper_ask` sequential while allowing parallel `web_search` and data reads.
- `@` target references (capped at `MAX_HELPER_REFERENCES`) store only `{ kind, id }` pointers in the task snapshot—never mutable titles or prose—and resolve live metadata on read and in `source.referencedTargets`, so deleted scenes and resources drop cleanly. On `segment === 0 && !resume` with `inputTokenLimit > 16_384`, `buildHelperRequest` allocates a bounded Turn-1 preload budget (`min(24_000, floor(inputTokenLimit * 0.15))`) across `source.referencedTargets` (scene `editTarget` + `preloaded` excerpt, outline metadata + `preloadedIntent`, content/preset `overview`) and `source.editor` (including saved editor `overview`/`focusedValue` and enlarged draft focus excerpt). Subsequent segments (`segment > 0`) and `resume` keep `min(12_000, floor(inputTokenLimit * 0.1))` for `source.editor` while falling back to lightweight pointers for `@` references; small windows (`<= 16_384`) use lightweight pointers/previews throughout.

## Search and partial reads

Pagination continuations (`nextIndex`, `nextOffset`) and local batch errors live in [Pagination and results](TOOL-CONTRACTS.md#pagination-and-results). Caller-visible read/query rules live in [Search and partial reads](../HELPER-TOOLS.md#search-and-partial-reads).

Constraints on changing these operations:

- Library/lore lookup uses `db_query` over `agent_resources` (`json_extract`/`json_each`), exact field reads use `resource_read`, and scene search/reads use `story_edit` (`search`/`read`) — all execute in-process against SQLite without maintaining a separate search index or second transcript ([Read-only SQL](#read-only-sql)).
- Search does not reproduce effective context; `story_edit` (`lore`) and `chat_manage` (`preview`) own that contract.

Outside these operations:

- The editor target ([Local recovery storage (IndexedDB)](APP-INVARIANTS.md#local-recovery-storage-indexeddb); context only, not a permission boundary per [도우미 작업과 대화](../USAGE.md#도우미-작업과-대화); the prompt library action **도우미에게 묻기** clears when opening an editor, leaving the library, or clearing the target).
- Reader selections (**도우미에게 물어보기** passes the whole passage as task `selection` and keeps it whole across later turns).

## Editor context

`EditorFocus` (`core/editor-focus.ts`) is the shape of where the user is in an open resource editor; `parseEditorFocus` is the request-boundary check (`server/helper/helper-routes.ts`) and the snapshot passes it unchanged as `source.editor.focus` beside `hasUnsavedInput`. User-facing behavior lives in [편집기에서 도우미에게 묻기](../EDITING.md#편집기에서-도우미에게-묻기).

- One publisher: `web/features/library/resource-editor.tsx` builds the focus per editor session from the studio location (`usePublishedEditorLocation`, including `unsavedSections`), the last focused code field's report (`usePublishedEditorField`) and an explicit ask (`useEditorHelperAsk`, the `editor.askHelper` shortcut) that pins the focus until the next field report or a move to another item. `captureActiveEditorContext` adds it to the editor reference the helper composer already sends; there is no second channel. Code fields report on focus, selection and analysis changes after a short debounce, and an ask flushes a pending report first so the shortcut never sends a stale field.
- Offsets, lines and columns are in the field's LF text, the same text `analyzeCbs` reads; diagnostics are the CBS analysis the field already computed (Lua fields and the plain textarea fallback send none). Only the selection carries text, bounded by `EDITOR_FOCUS_SELECTION_MAX_CHARS`; the field's full draft travels in `editor.model` only when the editor is unsaved, as before.
- The focus is context, not a permission boundary or a write target: saves go through `resource.patch` and its revision checks against the saved revision.
- An unsaved draft does not block writes to its resource (the owner released the earlier `EDITOR_SAVE_REQUIRED` refusal). No operation saves the draft, so every write targets the saved revision, and the guards that keep both sides are the ones the editor already has: a helper save moves the saved revision, `ResourceEditorSession.refresh` (run on the `resource.updated` helper frame) marks the dirty session `conflict` instead of adopting it, and a later editor save is refused until the user reviews the saved version (`requestResourceConflictReview`); an editor save that lands first makes the helper's `expectedRevision` stale (`REVISION_CONFLICT`). The draft in `editor.model` and `resource_read` (`source: 'editor'`) carries no `editTarget`, and `helperContract` directs the helper to saved reads for revisions, paths and replaced text, because array indexes and text in the draft can differ. Evidence: the dirty-refresh case in `tests/resource-editor-session.test.ts`.
- The composer chip is removable; removal drops the focus from requests until the focus key (`editorFocusKey`) changes. Suggested requests (`web/features/helper/editor-helper.ts`) only fill the composer, like the empty-conversation starters.

## Editing saved scenes

Caller-visible behavior lives in [Editing saved scenes](../HELPER-TOOLS.md#editing-saved-scenes).

Constraints on changing these operations:

- Saving an original runs `compileEditedSourceText` so `<a2ui>` blocks compile before storage; receipt `expectedTextHash` hashes the stored text and `storyUiFailures` reports blocks saved verbatim after compilation failure. `scene.restore` passes stored fences through unchanged.
- `story_edit` (`action: 'search'`, `regex: true`) runs in-process over visible scenes and is advisory only; `story_edit` (`action: 'patch'`) re-verifies the live guarded text before saving.
- Scene tools add no save path: existing source and translation saves own revision checks, preservation, job invalidation, illustration placement, and shared post-commit cancellation of superseded jobs and reader notifications. Over MCP, `invokeHelperSceneAction` runs with `{ schedulePlacement: false }` and `abortStaleSceneJobs` so translation edits queue no placement at save time while still aborting any running translation or image job for the replaced scene; a later owner-caused scheduling for the scene (including completion of a storyboard the owner had already requested) judges positions for the current translation.
- A source edit invalidates old translation jobs while leaving saved execution inputs untouched; summary usability relies on existing source-hash checks (scene edits never author replacement summaries), and search sends neither a search index nor full scene bodies.

Outside these operations:

- Co-saving `translation` keeps that reviewed translation current without guaranteeing semantic safety for arbitrary source edits; task-pinned older text is not an editing archive; automatic retranslation, scene titles, persistent writing options, and unsaved Reader drafts stay outside ([도우미 본문 편집](../EDITING.md#도우미-본문-편집)).

## Read-only SQL

The `db_query` description lists the view columns so the model needs no schema round, and calling it without `sql` also returns examples and path guidance, so this document does not duplicate them. The read-only SQLite authorizer (live `agent_*` views allowed; secrets, DDL, and writes blocked) is enforced by `tests/helper-core.test.ts`.

Behavior the description leaves out:

- A query naming `sqlite_master`, `sqlite_schema`, or `PRAGMA` returns the view schema instead of an authorization error: production tasks burned whole rounds trying those before calling schema-less `db_query`, and underlying tables remain unreadable.
- `agent_messages.request` holds the scene run's stored request or edited request text, and is `NULL` when the request is disabled for that scene; it does not reflect later native-script projections.
- Row sets also cap at `MAX_RESULT_CHARS` (`128_000` serialized characters, `maxCellChars` up to `64_000`; `truncated` can be true below the row limit); integers outside JavaScript's safe range serialize as decimal strings, and binary values return as byte counts without bytes.

Constraints on changing these operations:

- `db_query` (`server/db/db-query.ts`) runs in-process over a dedicated read-only `DatabaseSync(..., { readOnly: true, allowExtension: false })` connection with `PRAGMA cache_size=-8192`, `PRAGMA temp_store=MEMORY`, `PRAGMA busy_timeout=500`, `PRAGMA query_only=ON`, SQLite `setAuthorizer` restricted to the temporary `agent_*` views, and `MAX_RESULT_CHARS = 128_000`. `resource_read` and `story_edit` (`search`) likewise execute in-process against SQLite without persistent mirrors, pools, schedulers, or extra dependencies.
- The server supplies the database path internally (never a tool argument), and `db_query` never writes.
- Adjacent read-only calls (`agentToolTraits(...).readOnly`) in one HTTP provider response execute concurrently up to `Math.min(4, availableParallelism())`, with results returned in call order; a write, and each read in `SEQUENTIAL_READS` (`server/helper/helper-turn-execution.ts`) or marked `returnsImage`, is a sequential boundary so no read passes an app mutation ([Execution boundaries](TOOL-CONTRACTS.md#execution-boundaries)). `SEQUENTIAL_READS` contains only `helper_ask` (it ends the turn); `web_search` runs in parallel while reserving slots against `limits.totalCalls`, and image-returning reads stay sequential because each decodes and resizes a picture in memory. Synchronous operations gain no parallelism from the group; it lets them run while another async read waits. This cap is a small heuristic, not tuned to container memory.

Outside these operations:

- Native Codex tool callbacks stay serialized; concurrent read grouping applies only to the HTTP provider loop.

## Discovering and executing app operations

Caller-visible behavior lives in [Discovering and executing app operations](../HELPER-TOOLS.md#discovering-and-executing-app-operations), outline tools in [도우미 도구 계약](../OUTLINE.md#도우미-도구-계약-outline_manage), and theme tools in [도우미 도구 호출 계약](../THEME-AUTHORING.md#도우미-도구-호출-계약).

Key semantics and deliberate design rules:

- An explicit `chatId` scopes that single call without altering the conversation's default scope; actions whose registry entry sets `writingSnapshot: true` (`agentToolTraits(...).writing`) prepare an on-demand writing snapshot of that chat, while calls without `chatId` keep the task's original reservation.
- A `target` is the item's indexed path at the read revision, not a persistent ID across revisions.
- `preset.validate` (`code_check` / `preset_validate`) does not lint CBS via the pinned RisuAI evaluator because that evaluator tolerates incomplete tags, reparses dynamic expressions, and can mutate variables; toggle reconciliation retains still-valid choice indices even when reordering changed their meaning (reporting changes against the retained previous save).
- `helperContract` builds the stable contract from the conversation scope (chat or library); both are fixed for every task of a conversation on one server, so tasks of a conversation share one contract prefix. Facts that vary between tasks, such as whether a chat has notes or the original-work reference is on, stay out of it; per-task additions (continuation, resume, outline, outline review, persona) are appended after it.
- `source.writing.chat` (`helperChatOrientation`) and `source.selection.editTarget` are computed at admission and stored in the task snapshot (`orientation`, `selectionTarget`), so every round, a server restart and a resumed continuation send the same source. They hold revisions, hashes and settings but no scene titles, because task snapshots keep only pointers to scenes the user can delete ([`@` target references](#choice-question-cards-and--target-references)). A retry is a new task and computes them afresh.
- `story.search` and `story.read` are offered only during an outline review (`helperToolDefinitions({ review: true })`): they number the frozen history including hidden scenes, while `story_edit` reads number only visible ones. The helper-facing wording of `knowledge.*` and `skills.*` is rewritten by `HELPER_WRITING_READ_TOOLS` (`server/helper/agent-tools.ts`) because the helper receives no catalog; the writer's own descriptions in `core/read-tools.ts` are unchanged.

Constraints on changing these operations:

- `AGENT_TOOL_REGISTRY` / `agentToolTraits` (`server/helper/agent-tools.ts`) is the single policy for read/write classification, outline-review allowlist, MCP exposure/delete guards, confirmation traits, and `writingSnapshot` needs; metadata reads, renames, lore operations, and outline navigation stay out of `writingSnapshot` so explicit `chatId` calls avoid unused snapshots.
- Each resource action declares its effects and target resources once in `server/helper/actions/*.ts` to drive draft protection, receipts, undo tracking, and update events; never add a second target list.
- Resource actions add no save path: `saveResource` owns revision checks, validation, projection regeneration, and the 25-step undo stack (`RESOURCE_UNDO_STACK_LIMIT`), and `resource_save` (`clone`) shares `cloneResource` with HTTP/UI cloning ([Concurrency control and idempotency guarantees](APP-INVARIANTS.md#concurrency-control-and-idempotency-guarantees)).
- `resource_patch` path limits come from `server/helper/helper-resource-path-policy.json` (applied to full editing paths including the native-content prefix), while `isProtectedPatchPath` / `PROTOTYPE_KEYS` in `server/helper/helper-resource-editing.ts` block prototype-pollution keys everywhere and storage-owned paths (`/package/images`, `sourceHash`, binary `assets`, server-owned roots) without blocking legitimate nested `id` fields.
- Model arguments never carry mutation identity (derived by the host from task + provider call ID; new call ID = new operation). Authorization and final reply shape live once in `helperContract`, not per operation ([Mutations](TOOL-CONTRACTS.md#mutations), [Names, descriptions and parameters](TOOL-CONTRACTS.md#names-descriptions-and-parameters)), and the provider tool list stays fixed across continuations ([Provider continuation state](TOOL-CONTRACTS.md#provider-continuation-state)).
- `HELPER_READ_TOO_LARGE` withholds (never truncates) only reads exceeding the model's input budget; confirmed write results are never replaced. Paged reads default to `DEFAULT_TEXT_PAGE_CHARS = 64_000` and trim cleanly via `fitTextPageEnd` and `createHelperBatchReadFit` (`server/helper/helper-read-fit.ts`), dividing parallel batch budgets fairly so single reads stay within `min(32_000, floor(inputTokenLimit / 3))` and parallel read batches stay within `min(64_000, floor(inputTokenLimit / 2))`, while post-execution `fitsHelperRead` still checks the full `inputTokenLimit`.
- Composer recovery: short-chat helper input text, selection, and outline chips store in `sessionStorage` (`web/features/helper/helper-recovery.ts`), unsent attachments stay in tab memory per conversation (`web/features/helper/helper-attachment-draft.ts`), and request deduplication uses deterministic `requestKey` hashes (`buildDeterministicHelperRequestKey` in `core/helper.ts`, hashed from conversation ID, history anchor, request text, and attachment hashes) so retrying the same draft after a lost response deduplicates cleanly in SQLite without an IndexedDB outbox state machine; an accepted send clears only if the stored draft still matches, and post-acceptance refresh failures are not failed sends.

Outside these operations:

- Complete models (bounded pages/receipts apply to helper calls only), arbitrary object/root `resource.patch`, automatic resend after reload, and retired helper hypothetical-scene artifacts (schema 19 dropped `helper_artifacts` and `helper_artifact_jobs`; alternate story paths use scene branches or `chat_manage` fork + `story_edit` request).

## Creating a new helper session

- Definite rejections (4xx other than 408 or 429) clear a first-sent pending request; a request re-sent after recovery is retained even on rejection and removed only on success.
- Other drafts or settings are never evicted to make room for a pending request.
- A request stored only in `sessionStorage` may not survive closing the tab.

## Activity and task limits

Call limits (`HELPER_TASK_LIMITS`, `HELPER_TOOL_CALL_LIMIT`), queued follow-ups, and bounded activity projections govern helper runs (limit values summarized in [실행 한도와 주요 정책 요약](../CODEX.md#실행-한도와-주요-정책-요약)).

Recorded state semantics:

- Call limits are observable host boundaries on model requests and tool callbacks, not money caps or native Codex internal sampling counters; activity explains execution, not answer quality.

Constraints on changing this behavior:

- Call limits and timeout (`DEFAULT_HELPER_TASK_TIMEOUT_MINUTES`) are internal policies snapshotted at admission, with the deadline timed from execution start.
- The helper run loop retries HTTP 429 and 5xx failures using `HELPER_PROVIDER_RETRY_DELAYS_MS`: because helper tasks make many calls, one transient 429 previously killed a production task on its sixteenth call. The retry stays in the helper loop (including helper summary calls via `waitForProviderRetry`) rather than shared transport so main and translation runs still fail fast while respecting connection-scoped 429 cooldowns; it applies only to pre-output HTTP status failures, skips native Codex turns (tools already ran), keeps `stable.tools` with `toolChoice: 'none'` on `finalCall`, and counts every attempt toward `totalCalls` without consuming `helperCalls`.
- Stopped tasks continue via a retry carrying `resume`: tool exchanges rebuild solely from existing `tool.finished` events and attempt responses (no second manuscript copy to clean up; retention/deletion cleanly ends resumability). Pre-compaction exchanges keep only non-read events and read references, while remaining exchanges pass as `completedToolHistory` reference data in a fresh request (allowing another model and subsequent compaction). `retryOf` chains preserve change counts and block start-from-scratch retries across the whole chain so earlier changes cannot repeat.
- Refused HTTP calls retry immediately up to the app-wide automatic refusal retry count ([GENERATION](../GENERATION.md#거절-뒤-자동-다시-생성)), read on arrival and reset per call; chat overrides do not apply (chat generation settings never govern helpers), no refusal judgment runs on helper output, and native Codex turns are not repeated.
- Exhausted refusals fail with `HELPER_RESPONSE_REFUSED` plus any structured provider reason code (e.g. `SAFETY`), never storing prose refusal text as a host error; deadline stops fail with `HELPER_TASK_TIMEOUT`, keeping `cancelled` strictly for user-initiated stops.

## Original-work reference and authored notes

[Original-work reference](../STORY-GUIDE.md) owns **원작 참고** settings, character voice cards, and the pre-writing step. `context_notes` exposes `storyGuide:{revision,config,cards}` and `worldState` via `read`, structured world state reads/writes via `world_read`/`world_write` (`saveChatWorldState` CAS), and non-paid character voice card saves via `guide_cards_write` (`StoryGuideStore.saveCards`). `story_edit` additionally exposes per-scene memos (`memo_read`/`memo_write`) and CAS multi-scene bulk replacement (`bulk_replace_preview`/`bulk_replace_apply`) across both in-app helper and MCP while keeping the 13 top-level MCP tool names unchanged.

- `context.read` returns settings, never a generated brief; prior briefs are not a source of story facts, and neither helper answers nor automatic briefs create a branch ledger.
- **Risu 작가 노트** is neither an event log nor proof of character knowledge ([이야기 기억과 컨텍스트·메모](../USAGE.md#이야기-기억과-컨텍스트메모)).

## Risu code checks

Caller-visible limits live in [Risu code checks](../HELPER-TOOLS.md#risu-code-checks).

Constraints on changing these operations:

- They add no evaluation or analysis path. `code.cbs` and the cbs section use `analyzeCbs` with `nativeRisuCbsFunctionCatalog`; `code.references` uses `indexCbsReferences` over the same reference input as the editors; `code.regex` runs `processNativeRisuText` with `trace`, which records each changing step without altering processing; `code.preview` calls `nativeRisuStartPreview` or `nativeRisuDraftPreview` with `toggleValues`, which only replaces the toggle defaults the preview already passes as `globalVariables`.
- Every compatibility rule reads the constant or function that the runtime or importer enforces: `RISU_NATIVE_LUA_UNSUPPORTED_FUNCTIONS`, `RISU_NATIVE_LUA_FUNCTIONS` and `RISU_NATIVE_LUA_MODEL_FUNCTIONS` (`server/risu/risu-native-lua.ts`; the first two are parsed from `RISU_NATIVE_LUA_PRELUDE`, the inventory `scripts/risu-lua-diff.mjs` also reads, which is why the prelude stays a static `String.raw` template), the trigger constants and `mixesNativeRisuLua` in `server/risu/risu-native-runtime.ts`, `NATIVE_RISU_REGEX_MODES` and `nativeRisuRegexPlan` in `server/risu/risu-native-render.ts`, `NATIVE_RISU_PRESET_BLOCKS` and `NATIVE_RISU_PRESET_SKIPPED_BLOCKS` in `core/risu-native-preset.ts`, `RISU_PRESET_IGNORED_SETTINGS` in `server/risu/risu-preset-program.ts` and `nativeLoreDecoratorReport` shared with the lore import. A new rule is exported from its owning module and used there; `server/risu/risu-code-diagnosis.ts` never keeps a second list.
- The Lua syntax check runs a compile-only program through `runNativeRisuLua`, so the worker's memory, time and source limits apply; each chunk is loaded with an empty environment, never called, and the host rejects every call.
- Deprecated fields are deliberately not reported: the content projection (`normalizeRisuContentSource`) and preset validation and storage (`stripDeprecatedRisuPresetFields`) remove them before a resource is stored, so such a finding could never appear.
- `CBS-REFERENCE` is a virtual guide generated from `nativeRisuCbsFunctionCatalog` rather than a committed document, so the descriptions that ship with the vendored GPL evaluator stay out of the repository's documents and only the existing adapter imports `third_party/risuai/`.

## App guides

- Guides are the Markdown files directly under `docs/`, packaged into `dist/docs` on build (read from `docs/` in source mode), and accessed via `guide_read`.
- Guides mix Korean prose and English identifiers, so search matches by section with partial-word fallback and attaches guidance that empty/partial results never prove a feature is absent; there is intentionally no translation or synonym table.
- Developer documents live under `docs/dev/` and are excluded from `dist/docs` and `guide.read`; any Markdown file placed directly under `docs/` becomes a user guide.
- Virtual guide `CBS-REFERENCE` may span several pages; see [Risu code checks](#risu-code-checks).
- Virtual guide `STORY-UI-REFERENCE` (`storyUiPrompt()`) stays out of `helperContract` because it is several times larger and needed only for Story UI work; it must fit within `MAX_PAGE_CHARS` for one `guide.read` call.
- `helperContract` instructs the helper to check guides before saying a feature is absent because a production helper once claimed thought summaries did not exist (UI-only behavior with no tool or setting).

## Web search and model pricing

Protocol search selection is owned by `helperWebSearchCapability`, pricing rules by [비용 계산과 단가 관리](../USAGE-REPORT.md#비용-계산과-단가-관리) and [모델 요금과 추정 비용](../MODEL-PRICING.md), and Codex search modes by [실행 한도와 주요 정책 요약](../CODEX.md#실행-한도와-주요-정책-요약).

- `source.currentDateUtc` is the UTC date the task was created, not the date of each model request. `source.usageDate` comes from `usageReportDate`, which shares its offset and time-zone name with `usageReport`, so the helper's "today" and the report's calendar cannot drift apart.
- An adapter without search support reports search as unavailable without falling back to another service.
- Gemini 4 helpers on Google AI Studio and Vertex expose `web_search` as a read-only provider-facing tool: each call executes a separately billed search-only `generateContent` request to the **same configured Gemini model and connection** (with `thinkingLevel: 'LOW'` when the model capability supports `'LOW'`) while keeping `webSearch` off on the main tool-bearing helper call. This avoids the `generateContent` restriction against combining `googleSearch` with function declarations (unlike the Gemini Interactions API; Google Cloud grounding docs checked 2026-11-23: https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/grounding/grounding-with-google-search). Non-Gemini-4 models keep prior behavior. Multiple `web_search` calls in one tool batch run in parallel while reserving in-flight slots against `limits.totalCalls`, record normal attempt accounting, send only the search query (never conversation or library data), and remain available during read-only review.
- Grounded `searchEntryPoint` markup is neither stored nor displayed; only verified source URLs reach the helper and the user. The Vertex pricing page (https://cloud.google.com/model-garden/pricing, read 2026-11-25) lets a customer below one million grounded prompts a day choose not to display Search Suggestions at standard pricing; the same exemption was not confirmed for Google AI Studio keys. Missing search or sources must never be presented as grounded evidence; synthetic adapter tests do not prove live model/account availability or billing.
- `vertex.location.compare` must stay on the shared connection test runner so comparisons record like response tests and replayed operations send nothing new.
- Outside these operations: search-tool fees may be absent from token-rate estimates ([Usage report and backfill](APP-INVARIANTS.md#usage-report-and-backfill)), and the original-work reference step uses its own `storyGuideWebSearchCapability` ([Original-work reference](../STORY-GUIDE.md)).

## Requesting the next scene or a translation

- `scene.request` builds its run via `composerRunSnapshot` and reserves it through `store.createRunInTransaction`, and `scene.translate` delegates to `requestTranslation`; neither adds a parallel path.
- Reservation, helper receipt, and result target commit in one transaction with the run's idempotency key derived from the receipt; execution starts strictly post-commit and only when this call created it, so a replayed receipt never executes twice.
- A chat with a queued or running run returns `SCENE_REQUEST_BUSY` before conflict checks.
- With `helperConfirmPaidGeneration` enabled, both operations require [confirmation](#confirmation-before-deletion-or-paid-generation); reference images and lore-selection reset remain composer-only.

## Next request preview, scene lore and card variables

Caller-visible paging, placeholders, and guard behavior live in [Next request preview, scene lore and card variables](../HELPER-TOOLS.md#next-request-preview-scene-lore-and-chat-variables) and [다음 요청 미리보기](../CONTEXT-LIMITS.md#다음-요청-미리보기).

- Zero duplicate computation: `chat.preview` calls `inspectNextRequest`, `scene.lore` calls `sceneRequestLore`, and `chat.variables.read` calls `chatVariableView`.
- `chat.variables.update` writes via `writeChatVariables` inside the helper operation transaction (keeping revision, source-hash, busy-chat, and journal checks with a receipt-derived journal key).
- Preparation errors stay bounded to `PREVIEW_UNAVAILABLE` so author-controlled compilation errors never leak source text.

## Fixed options, scene names, original-work reference and model parameters

User docs for `options.fix`, `scene.title`, `chat.guide.update`, and `model.parameters.read/update`: [장면 이름과 목차 관리](../READING-STATE.md#장면-이름과-목차-관리), [Original-work reference](../STORY-GUIDE.md), [저장과 실행](../MODEL-PARAMETERS.md#저장과-실행).

- Each operation delegates to the UI's existing save function without adding a parallel path: `ChatOptionsStore.fixed`, `setSceneTitle`, `storyGuide.update`, and `prepareModel`.
- `chat.guide.update` validates the merged configuration before saving so invalid values return `STORY_GUIDE_INVALID` rather than an unknown write outcome.
- `model.parameters.update` rebuilds the full saved model input from `SAVED_MODEL_KEYS` before calling `prepareModel`; any saved model field omitted from `SAVED_MODEL_KEYS` is dropped on update.
- Recorded `setting` keys (`chat.options`, `chat.storyGuide`, `model.parameters`) determine which settings view opens from the result row (`openResultDestination` in `web/features/workspace/WorkspaceNavContext.tsx`).
- Connections, credentials, execution mode, service tier, and cache options stay outside `model.parameters.update`.

## Model registration, chat profile, scene context, bookmarks and bot chat organization

- Each operation delegates to the save function the UI uses: `product.model` (`model.register`), `deleteLibraryItem` (`model.delete`), `product.updateProfile` (`chat.profile.update`), `updateSceneContext` (`scene.context.update`), `addBookmark`/`updateBookmark` (`chat.bookmark`), the `ChatOrganizationStore` methods (`chat.organize`), `selectIllustrationPreset` (`illustration-preset.select`), and `applyWorkspacePromptPreset`, `saveAutoTranslationDefaults`, `saveChatGenerationDefaults` and `updateLoreContextDefaults` for the added `settings.update` keys.
- `model.register` takes only connection, provider model id, title and maximum output. Execution mode, provider options, enablement and pricing stay in the model editor and in `model.parameters.update`/`model.pricing.update`.
- `model.delete` refuses while `managementImpact` reports a global role, refusal fallback, or a pinned chat. `deleteLibraryItem` clears the main, translation, title, and `refusalFallbackModel` choices and deliberately leaves the helper, context and script choices pointing at the unavailable model so those calls fail instead of falling back to the main model; the helper must not cause any of that as a side effect of a delete request.
- An author note change is reported as the `chat.authorNote` setting target without `before` and `after`, because the note is prose the result row would print inline; a scene request change and a bookmark change are reported as their scene or chat.
- `modelInUse` is shared by `model.delete` and the confirmation gate, so a model that would be refused is not held first and does not spend a grant.
- `chat.organize` is `direct`: its `chatId` names the chat to reorder or pin, not a scope to retarget the call to.
- Workspace settings are built host-side from an enumerated key, never from a model-supplied object, so the helper cannot reach the task timeout stored in the same workspace. `helperConfirmPaidGeneration` and `mcpAllowDelete` are not in that workspace: they are [agent permissions](PROVIDERS-AND-CODEX.md#global-models-and-prompt-workspace), which no helper tool writes.

## Creating and deleting chats, and option presets

- `chat.create` adds no creation path: it calls `createChat` (`server/chat/chat-creation.ts`, also behind `POST /api/chats`) and then `createPackageStart`, the same pair the risu import uses and the new chat screen reaches through its pending profile. `store.createChat` already attaches the bot and the default or chosen persona, so the helper skips the profile save the screen makes for modules; attaching modules is `chat.profile.update` afterwards. The default opening (`start-0`, or the only start) and the bot-title placeholder with automatic retitling stand in for choices the screen makes in the browser. The chat is created in the operation transaction; title enrolment (`chatCreated`) and an opening run that is queued (`story.started`) happen after commit and only when this call created the chat, so a replayed receipt neither enrols nor starts twice. The helper never navigates: the result target of kind `chat` is what lets the user open it.
- `chat.delete` calls `deleteChat`, the permanent deletion behind the chat list, and the app's `onChatDeleted` effects through `chatDeleted`. The chat list deletes without undo after a confirmation dialog, so the operation keeps the `delete` trait and its hold names the chat. Deleting the chat of the calling conversation is refused before any hold (`CURRENT_CHAT_DELETION`): `helper_conversations.chat_id` cascades, so the deletion would remove the conversation and the running task with it, and `assertChatIdleForDeletion` would refuse it anyway while the task runs.
- `prompt.combination.*` call `ProductStore.promptCombination`, `updatePromptCombination` (`PUT /api/prompt-combinations/:id`), `deleteLibraryItem` and `applyPromptCombination` (`POST /api/prompt-workspace/apply-options`). Applying a preset to one chat, as the composer does, is `options.fix` with the preset's values, so there is no second chat path. Deletion keeps the `delete` trait because the settings screen deletes without undo. Results are `settings` targets named by the operation, so they open the prompt settings.

## Settings, diagnostics and task control

- After `settings.update` commits, the helper publishes `settings.updated` on its own conversation so the browser refreshes open settings even from a library helper with no selected chat.
- Tool diagnostic timings: `elapsedMs` spans dispatch and result preparation (including worker/provider wait, excluding sibling-read wait), and `queueMs` measures native Codex pre-dispatch wait behind the previous call; overlapping calls mean summed times are not wall time.
- A no-op save can still write a receipt and appear in `committedEffects`.
- `settings.update` delegates to the existing settings services and `usage.read` delegates to the shared usage report projection ([작업실 사용량](../USAGE-REPORT.md)) without parallel paths or accounting rules.
- `helper_operations` is the sole evidence that a helper save committed, attributed strictly by host call identity—never inferred from `tool.finished`, tool name, or result body. `receiptId` identifies an existing record and is never an idempotency key for submitting another write.
- `task.cancel` and `task.retry` invoke the app's existing task-control transitions; `canCancel`, `canRetry`, and `retryBlock` are advisory and never replace service eligibility checks (including refusing retry when a helper task has committed effects).
- A task state transition and the calling helper's receipt commit in one transaction; controller aborts, event publishing, and worker startup occur strictly post-commit.
- Unsaved settings/drafts keep their conflict rules; diagnostic scope and retention live in [Execution diagnostics and retention](#execution-diagnostics-and-retention).

## Accounting and summary preparation

Tool-event folding (`foldToolEvents`) is verified by `tests/helper-core.test.ts`. Related specs: [재사용·실패·복원](../CONTEXT-LIMITS.md#재사용실패복원), [수동 정리와 요약 편집](../CONTEXT-LIMITS.md#수동-정리와-요약-편집), [도우미 기록과 화면 전환](../EXECUTION.md#도우미-기록과-화면-전환), [문제 확인과 실행 상세](../DIAGNOSTICS.md), and [App Server communication and turn lifecycle](PROVIDERS-AND-CODEX.md#app-server-communication-and-turn-lifecycle).

- Host compaction triggers only under context pressure (`HELPER_COMPACTION_INPUT_RATIO`) to preserve exact evidence as long as it fits—never earlier for model size, cost, or repeated reads, and with no claim about provider cost or cache reuse.
- Component estimates in `input.measured` are serialized separately for diagnosis and need not sum to the encoded request estimate.
- `originalResultChars` and `providedResultChars` measure serialized JSON at the helper boundary, not source resource sizes.
- `elapsedMs` on `attempt.finished` spans the host provider request (neither first-token latency nor an internal Codex call); streaming calls record `firstByteMs` and `firstTextMs` separately on the execution diagnostic.
- Local input estimates cover what Uimori sends; a native Codex turn adds its own tool descriptions and runtime context, so provider-reported input can exceed the local estimate.
- Native Codex tool callbacks go through the exact same dispatcher (result limits, revision checks, receipts) as HTTP providers; Codex has no separate tool path.

## Illustration presets

`illustration-preset.list` and `illustration-preset.guide` inspect presets, while reads, saves, undo, and deletion use `resource.*` (`kind: illustration-preset`) with no separate save path; helper saves neither select a preset nor generate an image ([삽화 프리셋](../ILLUSTRATIONS.md#삽화-프리셋)).

## Bounded composition reads

Modes and fields live in [도우미 도구 계약](../OUTLINE.md#도우미-도구-계약-outline_manage).

- A writing whose scene is absent from the chat's current history returns as unavailable without a reference and is never rematched to another scene.
- When an `outline_manage` (`read`) result exceeds the model's input budget, `nextRead` requests the same range with a smaller `limit` rather than falling back to library search.
- Bounded pages apply to helper views only (the browser outline API keeps its full tree); `coverage.wholeField` applies to intent reads only (distinct from search `complete`) and never certifies a complete review.
- `knowledge.search` with `mode: browse` is exposed via `HELPER_WRITING_READ_TOOLS` during read-only outline reviews ([Folder navigation](TOOL-CONTRACTS.md#folder-navigation)).

### Token budgets and read limits

Unit rules live in [Units and model-facing budgets](TOOL-CONTRACTS.md#units-and-model-facing-budgets).

- A continuation of a limit-less page read carries no limit so one page's measured length never freezes into a character default.
- For helper models with `inputTokenLimit > 32_000`, paged reads default to `DEFAULT_TEXT_PAGE_CHARS = 64_000` and `createHelperBatchReadFit` (`server/helper/helper-read-fit.ts`) sizes pages via `fitTextPageEnd` against a soft per-call ceiling (`min(32_000, floor(inputTokenLimit / 3))`) and cumulative batch ceiling (`min(64_000, floor(inputTokenLimit / 2))`) with a `4_000`-token minimum per-call floor so oversized paged reads return page 1 with `nextOffset`/`nextIndex` instead of triggering `HELPER_READ_TOO_LARGE`; post-execution `fitsHelperRead` remains at full `inputTokenLimit` so non-paged reads keep full headroom.
- `db_query` enforces its own character caps (`MAX_RESULT_CHARS = 128_000`, `maxCellChars` up to `64_000`), row limits (up to 200), and read-only SQLite limits (`cache_size = -8192`, `temp_store = MEMORY`, `busy_timeout = 500 ms`, `query_only = ON`) without tokenizing; the host applies model token budgets to returned tool results.
- Exact mutation receipts stay separate from these token budgets.

## Helper attachments

Supported formats, size caps, and image-tool sizing live in [도우미 첨부](../HELPER-ATTACHMENTS.md) and [Stored content images](../HELPER-TOOLS.md#stored-content-images).

- Only explicitly attached file references convert into transmitted bytes; strings resembling file references inside ordinary prose or tool output never grant read access.
- Image tools register only image references whose ownership the server verified, and downloads serve as attachment responses from authenticated app routes.
- Unsent composer and helper image/file attachment drafts stay in per-tab memory (`web/features/story/request-image-draft.ts`, `web/features/helper/helper-attachment-draft.ts`) rather than IndexedDB; helper request deduplication uses deterministic `requestKey` hashes (`buildDeterministicHelperRequestKey` in `core/helper.ts`) without an IndexedDB outbox ([Local recovery storage (IndexedDB)](APP-INVARIANTS.md#local-recovery-storage-indexeddb)).

## Execution diagnostics and retention

User- and helper-facing diagnostic field explanations live in [진단 기록과 해석](../DIAGNOSTICS.md#진단-기록과-해석); this section records the persistence, timing, and cleanup invariants.

- **Execution data lifecycle**: Full request inputs and tool results exist during execution and are pruned on success to compact summaries; originals, notes, variables, Lua message changes, and current lore stay separate because later turns depend on them ([Execution input lifetime](../EXECUTION.md)).
- **`attempts` ledger**: All model roles share this ledger (including `codex-content-preflight`, input translation, and selection revision, none of which retain originals or unsaved drafts). Exception-terminated attempts close with an unknown outcome and never auto-resend. Streaming calls record `firstByteMs`, `firstTextMs`, `firstThoughtMs`, stream length, and request/response bytes without estimating unobservable paths (Codex, Anthropic Batch, non-streaming responses, Vertex search first text); inter-call gaps are never stored.
- **`runs.snapshot.phaseSpans`**: Written once when a main run ends (failed/cancelled runs keep reached phases). `preflightTokenize` is measured inside `mainModel`, so spans do not sum to total elapsed time (`preflightTokenize` covers main-call request sizing only; transport budget checks belong inside `mainModel`). Judgment-only recovery overwrites only the phases it executed.
- **Tool diagnostics (`execution_tool_diagnostics` vs `helper_events`)**: Main, story-guide, translation, and illustration tool diagnostics live in `execution_tool_diagnostics` (pre-call ID/kind/bounded redacted preview via `ARGUMENT_PREVIEW_CHARS`/hash; post-call status/timing/error/size), while helper tool records live in `helper_events`. A start-only record means observation stopped and is never proof that no change occurred; completion receipts and diagnostics are separate.
- **Native Codex internal activity (`recordNativeActivity`)**: Caps recorded search/planning/waiting/image activities at 64 and context compactions at 16 with overflow counts; never duplicates private reasoning, queries, result bodies, or app-recorded dynamic tools. Unreported internal model calls stay unknown, and premature process exit leaves undelivered internal activity unrecoverable.
- **`task.inspect` diagnostics contract**: `includeDiagnostics: true` pages attempts and tool diagnostics via `attemptsOffset` and `toolsOffset` (page size owned by tool schema); manual context summary attempts link through `context_job_attempts` and are not a separate `task.inspect` kind; individual Codex internal activity entries remain in attempt raw usage.
- **Retention and privacy**: Diagnostics are never injected into model prompts, previews stay bounded and redacted (`ARGUMENT_PREVIEW_CHARS`) so originals cannot be reconstructed (personal snippets may still appear), and records follow parent deletion and SQLite backups. Deleting a scene calls `redactHelperArgumentPreviews` at chat scope—because pruned completed inputs cannot prove which scene a call referenced—while keeping call IDs, hashes, timestamps, outcomes, and usage numbers; missing historical fields are never fabricated retroactively.
- **Environment troubleshooting**: See [DEVELOPMENT](DEVELOPMENT.md).

## MCP endpoint (experimental)

An experiment that may be removed: outside agents such as Claude Code or Codex reach a subset of the helper's operations over MCP at `POST /api/mcp`, without the in-app helper. It is off until `UIMORI_MCP_TOKEN` is set (32–1000 visible ASCII characters, different from `UIMORI_ACCESS_TOKEN`); unset, the route does not exist.

- **Access.** Only `Authorization: Bearer <UIMORI_MCP_TOKEN>` opens it (`AccessSessions.authorizeMcp`), and that token opens nothing else; the session cookie is not accepted here. A wrong token counts toward the same failed-attempt limit as the browser login. In self-host mode `deniedBrowserRequest` lets a POST to this route through without `Origin` only when it carries no cookie either, so a CLI can call it and a browser page cannot. A closed maintenance gate answers `503` to every MCP request, reads included.
- **No paid generation; deletion only behind the owner's setting.** Helper and MCP share one Action Registry (`AGENT_TOOL_REGISTRY` / `AGENT_TOOL_SPECS` in `server/helper/agent-tools.ts`, composed from per-domain modules under `server/helper/actions/`) dispatched through `executeAgentTool`; `server/helper/mcp-tools.ts` is a thin adapter supplying `McpPorts` (the store, a disconnect signal and the chat/scene notifications writes and deletions need), which has no credential, model, Codex or run port. `assertRegistryIntegrity` and `assertAgentToolSafety` fail module load if any exposed tool or action is paid or carries an unguarded delete. MCP calls the task-independent services directly without writing `helper_tasks`, `helper_events`, or `helper_operations` rows (receipts require a `helper_tasks` FK, and MCP stays stateless); without a task, reads serve only stored library and chat data. `task_control` reads tasks of every chat without a current task; a run's inspection carries its request text (cut at about 4,000 tokens, with its total length) and a model summary. `settleSnapshot` empties `profile.models` when a run ends, so the summary takes the title from `displayModelTitle` and the provider model id, protocol and execution mode from the run's latest writing attempt (`usage_kind='writing'`, so refusal judgments and preflights that also record `role: main` are skipped; a missing `executionMode` there means realtime); a run that failed before its first provider call has the title alone, and authored openings, transcript imports and native authored runs have `model: null`.
- **Save guards.** Exposed write operations keep revision/hash guards and validate arguments at every depth against their Zod v4 schemas (`parseToolArgs` in `server/helper/agent-action-types.ts`, which also generates provider and MCP JSON Schemas via `z.toJSONSchema()`), refusing unlisted fields such as `coverImageHash`. A save replaces content exactly as it does in the app, guarded by its revision: library resources retain up to 25 previous saved versions (`RESOURCE_UNDO_STACK_LIMIT = 25` in `resource_undo_entries`, restored via `resource_save` `action: "undo"`), while original scenes support `story_edit` `action: "restore"`, and an image that nothing references any more, kept versions included, is reclaimed later. Scene writes (`story_edit`) call `invokeHelperSceneAction` with `{ schedulePlacement: false }` and notify `sceneChanged` (`abortStaleSceneJobs`, which aborts superseded translation/image jobs and publishes the chat event without calling `pumpIllustrations`): saving a translation edit queues no placement at save time and leaves non-hero cuts in the reader's collapsed supplement drawer until a later owner-caused scheduling for the scene judges positions for the current translation.
- **Deletion.** Deleting actions carry `deletes` metadata in `AGENT_TOOL_SPECS` (`server/helper/agent-tools.ts`), and `executeMcpTool` refuses matching calls with `MCP_DELETE_DISABLED` (`retryMode: never`, naming `MCP_DELETE_SETTING` and `MCP_SETTINGS_MENU`) unless `mcpDeleteAllowed` (`server/helper/agent-permissions.ts`) reads the setting on at that call; a missing or unreadable value reads as off. The setting is an [agent permission](PROVIDERS-AND-CODEX.md#global-models-and-prompt-workspace): it lives outside the model and prompt workspaces and every resource MCP can save, and is written only by `updateAgentPermissions` (`PUT /api/agent-permissions`). The MCP bearer token opens `/api/mcp` and nothing else, so with an access token set (self-host) an MCP client cannot turn the setting on, nor change `helperConfirmPaidGeneration`, which is stored the same way; in loopback mode without an access token every `/api` route, this one included, is open to local processes by design. With it on, a delete runs at once through the same store service and guards as in the app (`expectedRevision` where the operation has one, the latest-job/source-hash/presentation guards for a cut, the in-use check for a model, and the idle check for a chat). `chat.delete` closes the chat's open streams as the HTTP route does, and `deleteChat` and `deleteLibraryItem` send the `chats` and `resources` invalidations that refresh open lists ([APP-INVARIANTS](APP-INVARIANTS.md)). A cut deletion never leaves paid work behind: `removeIllustration` keeps the translation positions of the remaining cuts when the removed cut belonged to the placed set (`placedSetWithout` moves `targetSetHash` to the remaining set), and MCP passes `schedulePlacement: false`. `assertAgentToolSafety` fails closed at module load when a listed tool or action is paid or named like a deletion without `deletes`.
- **Budget and boundaries.** Paid operations, task retries, model-calling operations (including `chat_manage` `create` with non-authored `opening.mode`), external HTTPS font `url` downloads (`settings_manage` `presentation_save` `kind: "font"`), and task-snapshot-only reads stay blocked from MCP, while non-paid `task_control` `cancel` and authored-only `chat_manage` `create` (`autoTitle: false`) are open over MCP. Because MCP has no running model input budget, paged MCP reads use the fixed `MCP_READ_TOKEN_BUDGET` (120,000 estimated tokens). A tool failure returns `isError: true` carrying the `helperToolError` body. A successful write signals `Store.changed`, as a helper write does through its events, so open chat streams receive the profile events the save recorded.
- **Protocol.** `server/helper/mcp-routes.ts` speaks revision 2026-07-28 (requests with the `_meta` envelope, the discover method, header checks) and the earlier stateless `initialize` handshake for clients that still open with it, such as Codex. Both answer `application/json`; there are no sessions or SSE.
- **Skills.** Each folder under `docs/skills/` is one skill of the `io.modelcontextprotocol/skills` extension, packaged into `dist/docs/skills/`. A link to `../../<GUIDE>.md` in a `SKILL.md` makes that guide a supporting file at `skill://<skill>/guides/<GUIDE>.md`, and the served `SKILL.md` links there; sizes and digests are computed from the served bytes at first use. The same files are listed by `resources/list`. `guide_read` stays a tool for clients that do not load skills.
- **Clients (checked 2026-11-28).** Interactive Claude Code (v2.1.331 or later, signed in with feature-flag fetching on) calls the discover method, then `skills/list`, and offers each skill as `<server>:<name>`, such as `uimori:uimori-lorebooks`. It reads `SKILL.md` and guides through `resources/read` and does not call `skills/get`. `claude -p` and the Agent SDK do not load MCP skills; they still negotiate 2026-07-28 and see the tools. Codex 0.172.0 opens with `initialize` and has no client for the skills extension, so it reaches the guides only through `guide_read`.

A client connects with the URL `https://<host>/api/mcp` (or `http://127.0.0.1:<port>/api/mcp` locally) and the bearer header. `tests/mcp.test.ts` covers the access boundary, `assertAgentToolSafety`, the edit flow without helper rows, the refusal of paid operations, the `mcpAllowDelete` setting toggle, and the skill digests.
