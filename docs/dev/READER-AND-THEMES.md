# Reader, streaming, Story UI, PWA, themes and usage

Domain invariants for Story UI, reader navigation and streaming, renderer DOM contract, helper sessions, reading state, turn activity, PWA/push, browser storage keys, Korean UI, themes/CSS layers, and usage reports. Index: [APP-INVARIANTS](APP-INVARIANTS.md). Entry points: [CODE-MAP](CODE-MAP.md).

## Story UI scanning, compilation, pins and interactive variables

- **Dynamic-import bundle split (`scanStoryUi`)**: Detects `<a2ui>` tags without `zod` or the Story UI catalog so tag-free prose renders directly and `#story-ui` (`packages/story-ui/src/index.ts`) loads lazily only when tags appear. Web code must never statically import `#story-ui` (`tests/web-runtime-boundary.test.ts`); pure scan/variable helpers live in `#story-ui/scan` (`packages/story-ui/src/scan.ts`, `packages/story-ui/src/story-ui-variables.ts`), while the server validates synchronously via `#story-ui`.
- **Narrative-focused catalog**: Retains all narrative/system components and 4 interactive input widgets (`TextField`, `CheckBox`, `ChoicePicker`, `Slider`) with `?required`, `?regex`, `length`, `numeric`, `formatString`, `formatNumber`, `and`, `or`, `not`. Enterprise form helpers (`DateTimeInput`, `email`, `formatCurrency`, `formatDate`, `pluralize`) are removed; `storyUiPrompt()` ships the compact prompt while `storyUiReference()` provides full signatures and purposes (`tests/story-ui.test.ts`).
- **Interactive widget variable sync (`packages/story-ui/src/story-ui-variables.ts`, `server/story/story-ui-routes.ts`, `web/features/reader/StoryUi.tsx`)**: All 4 interactive widgets (`TextField`, `CheckBox`, `ChoicePicker`, `Slider`) bound to `$/<path>` hydrate from `chat_variable_states` on head scenes, debounce-sync changes to `POST /api/chats/:id/story-ui/inputs`, and atomically flush `inputValues` inside `POST /api/chats/:id/story-ui/actions` before run admission. All Story UI routes register through `registerRawRoute` (`server/endpoint.ts`).
- **Edit compilation, derived pins & failed blocks**: `compileEditedSourceText` compiles direct and helper edits before save; `latestStoryUiPins` derives status-board pins on demand (`/api/chats/:id/story-ui/pins`) with no separate pin store; `compileReadingMarkdown` compiles prose before and after a failed block separately (`tests/story-ui-browser.spec.ts`).

## Reader navigation, streaming, renderer and helper sessions

- **Unused default helper conversation filtering (`listedHelperSessions`)**: Opening the helper creates a chat's default conversation; unmodified empty defaults stay hidden from other chats and the global list while remaining reachable in their own chat and current tab until reload.

### Reader navigation state and SSE synchronization

- **One live connection per tab (`createLiveHub`, `liveStream`)**: `web/lib/live-stream.ts` owns the tab's single `EventSource` (`/api/events`), reopening with `chat=` and `streamAfter` on chat switch so HTTP/1.1's 6-connection-per-origin limit is never exhausted. Global frames carry metadata only (never `id:`); the `live` frame's tails prevent redundant boot resyncs and trigger `resync` only on drift.
- **Typed endpoint contracts & single-bus TanStack Query invalidation (`#contracts`, `web/lib/query-client.ts`, `web/lib/live-frames.ts`)**: JSON API routes register via `registerEndpoint` (`server/endpoint.ts`) and are called through `callEndpoint` (`web/lib/api.ts`) while `registerRawRoute` is reserved for binary, upload, SSE, MCP, and special responses. Metadata, list, settings, and helper read views unify on TanStack Query (`useQuery` / `useInfiniteQuery`), while manuscript scene pages in `web/features/story/useReaderLoader.ts` keep a bounded 24-entry `readerLruCache` so page-size window slicing (`5`/`15`/`30`), adjacent-scene prefetching, and synchronous scroll-position restoration stay deterministic across scene switches; `createCoalescedFocusSetup` coalesces `visibilitychange` + `focus` into one non-canceling refresh pass, and `useSseInvalidationBridge` routes SSE frames and `storage` events directly to targeted `queryKeys` invalidations (deferring fetches while hidden and throttling bursts via `helperRefreshSpacing`). Same-tab writers call `queryClient.invalidateQueries(...)` directly instead of ad-hoc `window` events; `useLiveStreamDown()` activates polling only as a degraded fallback when SSE is down or silent past heartbeat.
- **Post-commit hub publishing (`Store.changed`, `Store.invalidated`)**: Transaction-scoped notifications flush via `setImmediate` only after outermost SQLite commit and drop on rollback. Global prompt workspace updates reserve an `events` sequence via `recordPromptWorkspaceUpdate` so every chat's SSE stream and display revision advance together.
- **Single navigation state machine & idle-tab power saving**: Repeated navigation to the same URL counts as a new intent so late fetches cannot bounce chats. Library view and background tabs pause Reader polling and retries while retaining cursors; `/reader` slices block text on receipt from range-only blocks.
- **Live response streaming (`web/features/reader/response-stream-store.ts`, `web/features/reader/StreamingResponse.tsx`)**:
  - Multiplexes chat and library-scope helper streams over `/api/events` as `event: stream` frames with composite `<chatSeq>;<kind>:<taskId>:<textSeq>,...` `Last-Event-ID`.
  - `createResponseStreamStore` isolates push/poll merging, rAF chunk coalescing, terminal flush, visibility pause/resume, 404 task-status fallback, and offset/identity error handling behind an immutable `useSyncExternalStore` snapshot (`tests/response-stream-store.test.ts`, `tests/response-stream-browser.spec.ts`).
  - `web/features/reader/SourceReader.tsx` renders translation streams via `StreamingResponse` with `quietUntilText`, keeping existing translations visible during re-translation and swapping on completion (`tests/response-stream.test.ts`).
- **Side-panel width, bottom follow & auto-translation guard**: Resizing updates `--panel-w` outside React with browser scroll anchoring (`overflow-anchor: auto`). `useBottomFollow` follows only from send until completion, stopping immediately on upward scroll and resuming within 80px. `SourceReader` tracks user scroll/selection/editor interactions per scene and persists manual representation choices in `sessionStorage` (`reader-mode:<sceneId>`).

### Renderer architecture and DOM contract

- **Memoized streaming paragraphs (`splitCompletedParagraphBlocks`, `Prose`)**: Completed blank-line-delimited paragraphs render through `memo(Prose)` so only the active `<PendingParagraph>` updates on each animation frame, ignoring blank lines inside unclosed fences or `<a2ui>` blocks. Finished bot scenes render via the server Risu renderer inside a scene theme frame.
- **Safe Markdown subset & immutable markers**: Only attributeless `ruby`, `rb`, `rt`, `rp`, `u`, `sup`, `sub`, `mark`, `small`, `b`, `i`, `s`, and `br` render as HTML. Coordinate-mapping markers stay outside selection and accessibility trees; reading preferences affect presentation only and never alter stored text, hashes, or anchors.

### Helper sessions

- **Session ownership, limits & read state**: Each chat owns independent helper sessions whose background tasks continue across panel close. Editing or deleting helper messages preserves original execution evidence and immediately detaches any active helper summary. Monotonic read state lives in the `helper_conversation_reads` table (`ON DELETE CASCADE`) with ahead browser state in `uimori:helper-seen:<conversationId>`.
- **Presentation cache and revalidation**: Route cache keys hash source/translation hashes, actually-used snapshots, image jobs/assets, viewport, and renderer version (`ETag` pairs with process startup ID and `Cache-Control: private, no-cache`). `trackNativeRisuEntropy` disables caching when CBS `{{random}}`/`{{roll}}` or Lua `math.random` runs. `package-presentation-routes.ts` / `package-presentation.ts` use 256 MiB / 128 MiB caches and `risu-native-lua-session.ts` retains up to 12 pooled sessions with a 5-minute idle sweep and 192 MiB heap budget.
- **Original and translation retention**: Keeps the immutable initial original, latest 2 edited versions, and versions pinned by unfinished tasks; translation history keeps current and immediately previous successful translations plus active image targets.

### Reader and renderer verification tests

- **Specs**: `tests/browser.spec.ts`, `tests/response-stream-browser.spec.ts`, `tests/response-stream-store.test.ts`, `tests/reading-markdown.test.ts`, `tests/risu-native-render.test.ts` (commands in [DEVELOPMENT](DEVELOPMENT.md#주요-명령) and [CHECKS](CHECKS.md)).

## Reading state and bookmarks

### Reading position data schema and storage layers

- **Storage split**: `reading_positions` keeps 1 latest semantic position per browser and chat (`chatId`, `sourceId`, `representation`, `contentHash`, `blockAnchor`, `offsetRatio`); `localStorage` holds device scroll cache (falling back to `sessionStorage`), and `clientId` is not an auth credential.

### Concurrent tab saves and sequential handoff

- **Last-write-wins**: Reading position saves omit `expectedRevision`, increment `reading_positions.revision`, and chain sequential saves on tab leave/close.

### Bookmark data model and atomic management

- **Ownership boundary (`readingStateRoutes`)**: Bookmarks have no TTL, survive anchor drift, and delete only with their chat; routes always verify scene ownership in the current chat path.

## Turn activity

- **Phase derivation (`runPhase`)**: Derives **컨텍스트 정리** → **로어 선별** → **원작 참고** → **본문 작성** from saved execution snapshots exposed on `reader.runs[].phase` via `run.context.updated`.
- **Scoped activity split & context parts**: `reader.activity` serves active/last-30 tasks while historical scenes use `reader.responseActivity`. Scene inspector context bars use `CONTEXT_COMPACTION_TRIGGER_RATIO` (`core/context-compaction.ts`), never the helper's `HELPER_COMPACTION_INPUT_RATIO`. `RequestContext.parts` (`mainContextParts`, `continuedContextParts`) sums to `estimatedInputTokens` and renders via `ContextBreakdown.tsx`.

## PWA, activity feed, Web Push and auto-translation language detection

- **Language detection (`isWrittenIn`)**: Character-composition classifier for `WRITTEN_LANGUAGES` (Korean, English, Japanese, Chinese) without a judgment model; **번역 결과 언어** is stored independently of UI language.

### PWA manifest, icon generation and service worker specification

- **Manifest & non-caching SW**: Static Korean manifest fixed to `/`; `web/public/sw.js` bypasses HTTP cache on update, never caches manuscripts or API responses in CacheStorage, and formats notifications from its static Korean catalog. Icon sources (`web/public/icons/halo*.svg`, `web/public/favicon.svg`) regenerate via `scripts/generate-app-icons.mjs`.

### Activity feed and acknowledgement API

- **Feed & acknowledgements (`activityFeed`, `acknowledgeActivities`)**: `GET /api/activity-feed` reads the latest 500 tasks excluding manuscript text/images from `activity-feed:baseline:v1`. Per-run acknowledgements persist in SQLite `activity_acknowledgements` synced via TanStack Query (`queryKeys.activityFeed`, `queryKeys.activityAcknowledgements`) and refresh via `useActivityFeed` on live frames (`activityFrame`).

### Web Push delivery queue and VAPID architecture

- **Atomic enqueue & security (`pushRoutes`)**: Enqueues inside task-completion transactions, enforces HTTPS-only non-redirect relay URLs, omits `expectedRevision` on subscription updates/tests (404 when missing), and never exposes private VAPID keys (`tests/push-service.test.ts`, [PWA](../PWA.md#푸시-재시도보안과-자동-번역-사전-검사)).

## Browser storage keys

- **Single registry (`storageKeys` in `web/lib/storage-keys.ts`)**: Declares every `localStorage`/`sessionStorage` key or family with its lifetime owner; existing key names never change. Deleting chats/bots purges owned keys (`forgetChatStorage`, `forgetBotStorage`); unbounded families use `writeRecentStorage` caps (500 illustration folds, 200 prompt option groups, 200 helper declines).
- **Presentation settings & refused writes**: `usePresentationSetting` writes only on value changes and syncs across tabs via `storage` (except single-window sidebar/panel width). Refused draft writes show an inline storage warning; cosmetic state fails silently.

## Korean UI and error wire

- **Korean-only UI vs. model prompt language (`web/lib/format.ts`, `web/lib/ui-error.ts`)**: All app chrome, error messages, and notifications are inline Korean (`<html lang="ko">`, `ko-KR` formatters, Korean `sw.js` notifications). Model-prompt outputs match user/manuscript language instead: the in-app helper follows the user's input language, while World Hub updates, Story Guide briefs/cards, and AI translation guide generation follow the manuscript/request language.
- **Structured error wire (`server/app-errors.ts`, `packages/contracts/src/errors/wire.ts`, `web/lib/api-errors.ts`)**: `AppError` returns `{ code, params? }`; `web/lib/api-errors.ts` exhaustively maps `AppErrorCode` to Korean display copy. Automatic chat titles (`server/chat/chat-title.ts`), copy labels (`server/chat/chat-fork.ts`), and CSV usage headers (`server/providers/usage-report.ts`) use Korean.

## Themes, built-in assets and verification

- **Built-in assets, color keys & CSS layers**: Built-in theme assets live in `third_party/theme-assets` (`BUILTIN_THEME_ASSET_FILES`), regenerated via `scripts/theme-art/<layout>.mjs`; canonical color keys are `THEME_COLOR_KEYS` (`packages/contracts/src/domains/appearance/theme-vocabulary.ts`). `web/style.css` declares `@layer tokens, base;` for `:root` design tokens and element resets, while `web/features/reader/story-ui-core.css` and `web/features/reader/story-ui-styles/*.css` share explicit Story UI cascade layers (`story-ui-base` through `story-ui-tail`) with cross-theme rules centralized in `story-ui-core.css`.

### Built-in layouts and palette sources of truth

- **Sources of truth & deleted scopes**: Built-in layouts and `BUILTIN_PALETTES` never overwrite user themes. Deleting a bot or chat drops its appearance scopes (`removeThemeScope`, `removeIllustrationPresetScope`); missing targets answer 404 / `LIBRARY_ITEM_DELETED` (`assertAppearanceTargetLive`). Theme JSON stores layout colors only (palettes and scope bindings stay in workspace backups).

## Usage report and backfill

- **Lightweight `attempts` ledger**: Stores compact timestamps, purposes, test flags, and numeric estimates without reading manuscripts or prompt JSON. Host code owns `agentId` and helper `purpose` classification.
- **Backfill & read-only boundary (`backfillUnpricedCalls`, `usageRoutes`)**: Backfill estimates only historical calls lacking provider-reported cost without rewriting recorded prices; read-only usage queries never trigger model calls or jobs (`tests/usage-report.test.ts`, [USAGE-REPORT](../USAGE-REPORT.md#추가-집계-규칙과-단가-소급-적용)).
