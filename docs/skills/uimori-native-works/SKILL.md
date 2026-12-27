---
name: uimori-native-works
description: Author and edit CCv3-free Native Works, multi-resolution Entity Graphs, situational VoiceSeeds, epistemic secrets and holders, single-source projections, QuickJS-NG scripts, custom views, and Turn Frame directing in Uimori.
---

# Native Works and Entity Graph in Uimori

## Work model (`/work`)

A Native Work is a library resource of `kind="content"` with `format="native-work-v1"` and `kind="bot"`, free of CCv3/Risu wrappers. `resource_read` and `resource_patch` automatically normalize shorthand roots to `/work/*`:

- **Core narrative**: `/premiseMd`, `/worldMd`, `/policy` (optional individual overrides for `frame`, `form`, `perspective` and `context`), `/defaultCastIds`, `/defaultLocationId`, `/protagonistIds`. Omitted fields follow the active writing prompt. Choose roleplay, novel and authorship in the prompt preset.
- **Openings & reference docs**: `/openings` (each supports optional `hidden`, `staging`, `visualPresetId`, and gallery `card`: `routeId`, `language`, `group`, `coverImageId`, `summary`, `tags`, `recommended`), `/defaultOpeningId` (`string` | `null` for blank start), and `/documents` (free-form Markdown entries with `mode: "canon" | "on-demand"` and visibility rules).
- **Controls, visuals & media**: `/controls` (declarative `WorkField`: `boolean`, `select` with optional `allowCustomText`, `multi`, `number`, `text`), `/visuals` (`guideMd`, `defaultDensity`: `off`|`subtle`|`expressive`|`vn`, `assets`, `expressionAliases`, `presets`, `variants`), `/presentation` (`reader` theme/prose/stage/figure defaults and `@scope`-isolated `css.readerCss` / `css.viewCss`), `/images`, `/portraitImageId`, `/fonts`, `/audio` (`guideMd`, `tracks[]` `bgm`|`sfx`, crossfade BGM `themes`, triggered via `{{bgm::...}}`/`{{sfx::...}}` or scripts), plus `/translationInstructionsMd` and `/extraTranslationTerms`.

## Entity Graph, VoiceSeeds and Epistemics

Both Native Works and hybrid legacy bots can attach a Narrative Graph (managed via unified `resource_read`/`resource_patch` paths or `entity_manage`):

- **Entities** live at `/entities/<slug>`. Use `character`, `location`, `faction`, `item`, `rule`, `concept` or a custom kind matching `^[a-z0-9][a-z0-9_-]{0,39}$`. Keep `summaryMd` short and put scene cues in `sceneBriefMd`. The 16,000-token Zone 2 index caches complete public sheets when they fit. Large casts use a compact index and load relevant briefs and relations in `<turn_frame>`. Matching a name selects a reference without assigning a stage role. Set `presentIds` and `absentIds` on the opening staging for explicit placement. The writer can read `canonDetailMd` with `knowledge.read` using `entity:<slug>`, find omitted material with `knowledge.search`, read documents by `doc:<id>` and find visuals with `assets.search`.
- **VoiceSeeds (`/voiceSeeds/<id>`)**: Per-entity `voiceProfile` (`baselineMd`, `interiorityMd`, `addressFormsMd`, `avoidanceMd`) and pure-Markdown `VoiceSeed` entries (`channel`: `dialogue`, `interior`, `narration`, `letter`, or custom slug; `partnerIds`, `situationTags`, `intentTags`, `visibility`, `priority`, `textMd`). Non-interior channels stay open across cast while `interior` respects POV boundaries.
- **Epistemics and holders (`/epistemics/<slug>`)**: Store hidden truths in `epistemics` (`truthMd`, `revealConditionMd`, `disclosurePolicy`: `dramatic_irony` [default] | `hint_only` | `strict`, `defaultRevealed`) and character viewpoints in `holders` (`knows`|`believes`|`suspects`|`unaware`, `perceivedMd`, `observableBehaviorMd`, `coverStoryMd`, `permittedCluesMd`). With `dramatic_irony`, frontier writer models receive the truth plus ignorance boundaries for natural foreshadowing; use `strict` when the writer model itself should not see the secret (in which case keep it out of public fields like `premiseMd`/`worldMd`/`summaryMd`).
- **Single-source projections**: `entity.projection` feeds `translation` (merged with work-level translation settings), `illustration` (`appearanceMd`, `gender`, `referenceImageId`, `outfits[]` with crops), and `storyUi` (`assetAliases[]` merged with work/visual aliases for `{{img::...}}` resolution without CBS).

## Custom Views, Stage Layers and QuickJS-NG Scripts

- **Custom Views (`/views/<tag>`)**: Declare short prose tags (`<ui:tag attr="...">...</ui:tag>`) with `placement: "block" | "inline" | "stage"`, optional `frameless?: boolean` on `block` views, `props`, `slots` (`translatable` marks translated fields), `css`, and `includeInPrompt`. Rendered in isolated Shadow DOM with full HTML, CSS, MathML, and procedural SVG (`marker`, `textPath`, filters, SMIL animations, fragment `url(#id)`). `placement: "stage"` mounts persistent floating triggers/panels bounded to `.reader-stage`, with Top Layer `<dialog data-ui-modal>` support.
- **QuickJS-NG Scripts (`/scripts`)**: Pure-Wasm ES2023 JS or Erasable TypeScript modules (`entry`, `modules[]`, `aux`: `maxCallsPerHook` default 2 / max 6, `maxOutputTokens` default 1,024 / max 65,536 for `ctx.askAux` in `onAction`/`onTurnCommitted`) exporting optional hooks: `onAction` (0-LLM server actions), `onTurnCommitted` (branch-safe, idempotent on edit), `renderView` (0-RTT browser Web Worker receiving `ctx.sceneText` and `ctx.recentScenes`), `projectContext` (Zone 5 dynamic briefing without invalidating Zone 1–4 prefix cache), and `renderOpening` (one-shot opening expansion). All hooks expose `ctx.meta.hostApi === 'host-v1'`; returning `{ state: { key: undefined } }` (or `statePatch: { key: undefined }`) deletes top-level `workState` keys, and state nesting is validated uniformly up to depth 16. See `docs/uimori-work-script.d.ts`.
- **0ms declarative Shadow DOM wiring**: Because `<script>` and inline `on*` handlers are stripped for XSS safety, Shadow DOM views provide zero-latency client hooks:
  - Server script actions: `data-ui-script`, `data-ui-payload`, `data-ui-arg-*`, `<form data-ui-script>`
  - Local tabs, modals & stage docks: `data-ui-tab`/`data-ui-tab-panel`/`data-ui-tab-group`, `data-ui-open-modal`/`data-ui-close-modal`/`data-ui-modal` (including cross-view `"tag:id"` and `data-ui-keep-open`), `data-ui-open-dock`/`data-ui-close-dock`/`data-ui-toggle-dock`
  - Dragging & audio feedback: `data-ui-draggable`, `data-ui-drag-flush`, `data-ui-drag-mode="free"`, `data-edge="left"|"right"`, `data-ui-reset-drag`, `data-ui-sfx`/`data-ui-hover-sfx`/`data-ui-focus-sfx`

## MCP tools, workflows and recovery

- **Create & edit**: `resource_save(action="save", kind="content")` creates or replaces a Native Work together with `views` and `narrativeGraph` (passed either as the `narrativeGraph` tool argument or as `entities`/`relations`/`voiceSeeds`/`epistemics` inside `model`, with slug-to-ID resolution) in one transaction. `resource_read` and `resource_patch` directly address `/work/*`, graph paths (`/entities/<slug>`, `/relations/<id>`, `/voiceSeeds/<id>`, `/epistemics/<slug>`), and non-binary asset metadata (`/images/<id>/description`, `/fonts/<id>/family`, `/audio/tracks/<id>/volume`, `/audio/themes/...`), with `dryRun: true` validation. `entity_manage` provides focused graph CRUD (`graph_read`, `entity_upsert`, `relation_upsert`, `voice_seed_upsert`, `epistemic_upsert`, `holder_upsert`, etc.).
- **Asset pipeline**: `resource_save` (`asset_upload`, `asset_upload_batch` up to 64 items in one revision, `asset_delete` with `pruneUnused`, `image_metadata` with cascading `newImageId` rename) registers `work-image`, `work-audio` (with `themeId` BGM pool wiring), `work-font`, and `theme-asset` files from local `filePath`, `uploadId`, or `base64`/data URI.
- **Verification & live state**: `code_check` (`diagnose` / `preview`) checks TypeScript/QuickJS-NG script syntax, hooks, `views`/`renderView` parity, and previews rendered openings (`openingId`/`greeting`) or views (`viewTag` + `text`). `story_edit` manages the full multi-branch scene DAG; `context_notes` handles branch-safe ledger (`ledger_read`/`ledger_write`/`writeback_undo`), Turn Frame (`frame_update` with durable `defaults.sceneOverrides` for omitted scenes and one-shot `direction.timeAnchor` or `direction.revealAuthorizations`), `work_controls_*`, `work_state_*`, and `$0` `narrative_eyes`. `chat_manage(preview)` returns `$0` `preview.prefixDiff`, `promptHash`, `lore`, `excludedBlocks`, `warnings`, and `messages` to inspect prompt compilation and cache stability. `db_query` exposes 18 read-only `agent_*` views.
- **Boundaries & reversibility**: Native Works export via `.uimori` (`uimori-native-transfer`), not `.charx`. Referenced `imageId`s must exist in `/work/images` (removing an image prunes dangling references automatically), and public surfaces (`portraitImageId`, `coverImageId`, `visuals.guideMd`) exclude hidden/restricted assets. `expectedRevision` is optional; `resource_save` offers `clone`, 25-step atomic body+graph `undo`, and up to 10 named `checkpoint` snapshots per resource.

## Guides

- [Native works and narrative engine](../../NARRATIVE.md): studio, Entity Graph, visibility gate, Turn Frame, ledger, flashbacks, and Character Eyes.
- [Library](../../LIBRARY.md): works, bots, personas, modules, and chat attachments.
- [Editing and saving](../../EDITING.md): editor save, diff, and undo behavior.
- [Native work scripts and interactive views](../../NATIVE-WORK-SCRIPTS.md): QuickJS-NG hooks, `askAux`, stage layers, Turn-0 launchers, and `.uimori` v7/v8.
- [Native transfer](../../NATIVE-TRANSFER.md): `.uimori` archives for Native Works, media, scripts, graphs, and presets.
- [Story UI](../../STORY-UI.md): `<story-ui>` interactive blocks, `<Canvas>` Shadow DOM, host intents, and Directing Board pins.
- [Translation guides](../../TRANSLATION-GUIDES.md): work-level instructions, terms, and entity projections.
- [Illustrations](../../ILLUSTRATIONS.md): appearance profiles, outfits, crops, and illustration defaults.
