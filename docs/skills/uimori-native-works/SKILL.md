---
name: uimori-native-works
description: Author and edit CCv3-free Native Works, multi-resolution Entity Graphs, situational VoiceSeeds, epistemic secrets and holders, single-source projections, narrative ledgers, and Turn Frame directing in Uimori.
---

# Native Works and Entity Graph in Uimori

## Goal and data model

A Native Work is a first-class library resource of `kind="content"` with `format="native-work-v1"` and `kind="bot"`, free of legacy CCv3/Risu card wrappers. Authored work fields live under `/work`: `premiseMd`, `worldMd`, `defaultPolicy` (`CreativePolicy`), optional `policyInheritance` (`perspective`, `authorship`, `form`, `context`), `openings[]` (up to 200, each with optional `staging` and optional gallery `card`: `routeId`, `language`, `group`, `coverImageId`, `summary`, `tags`, `recommended`), optional `defaultOpeningId` (`string` opening id for explicit default, `null` to start without an opening message, omitted for default first-opening behavior), optional `controls[]` (up to 40 declarative `WorkField` items of type `boolean`, `select` with optional `allowCustomText`, `multi`, or `text`) and `startSetup` (`title`, `description`, `controlIds`, `presets[]`, `allowBlankStart`), `defaultCastIds`, `defaultLocationId`, `protagonistIds`, `images[]` (up to 12,288 `PackageImage` entries), `portraitImageId`, plus optional work-wide `translationInstructionsMd` (up to 20,000 chars) and `extraTranslationTerms[]` (up to 500 terms).

- **Multi-resolution Entity Graph**: Both Native Works and hybrid legacy bots can own a structured Narrative Graph (up to 1,000 entities, 5,000 relations, 5,000 voice seeds, 1,000 epistemics with 500 holders each). Each entity (`character`, `location`, `faction`, `item`, `rule`, `concept`) uses three tiers: Tier 0 `summaryMd` (always-on `<entity_index>`, ~1,600-token cap — public identity only), Tier 1 `sceneBriefMd` (injected into `<turn_frame>` for active scene cast), and Tier 2 `canonDetailMd` (discoverable on demand as `entity:<contentId>:<entityId>` via `knowledge.search`/`knowledge.read`). Keep core cast ordered first via `sortOrder` and keep `aliases` (up to 50) specific (single-character aliases and generic honorifics are skipped by auto-casting).
- **Situational VoiceSeeds**: Each entity carries a `voiceProfile` (`baselineMd`, `interiorityMd`, `addressFormsMd`, `avoidanceMd`) and pure-Markdown `VoiceSeed` records (`channel`: `dialogue`, `interior`, `narration`, `letter`; `partnerIds`, `situationTags`, `intentTags`, `visibility`, `priority`, `textMd`) selected per scene without scripting.
- **Epistemic secrets and holders**: Store hidden truths in `epistemics` (`truthMd`, `revealConditionMd`, `disclosurePolicy`: `strict`, `hint_only`, `dramatic_irony`, `defaultRevealed`) and model each character's view in `holders` (`state`: `knows`, `believes`, `suspects`, `unaware`; `perceivedMd`, `observableBehaviorMd`, `coverStoryMd`, `permittedCluesMd`). Never place unrevealed `strict` secret truth into public `premiseMd`, `worldMd`, `openings`, or `summaryMd`.
- **Single-source projections**: Configure `entity.projection` once to feed three downstream systems: `translation` (`sourceTerm`, `targetTerm`, `note`, `registerMd` — merged with work-level `translationInstructionsMd` and `extraTranslationTerms`), `illustration` (`appearanceMd`, `gender`, `referenceImageId`, up to 50 `outfits[]` with optional `referenceImageId` and normalized `referenceCrop`, `activeOutfitId`), and `storyUi` (`assetAliases[]` up to 250 per entity, rendering allowlisted `{{img::<alias>}}` and `{{img::<slug>/<alias>}}` across openings, scenes, translations, and previews without CBS when `botAssets` is enabled; `profile`-only images and ambiguous bare aliases across entities are excluded).
- **Turn Frame, NarrativeTimeAnchor, and branch-safe ledger**: Per-chat directing separates durable `defaults` (`defaultPerspective`, `creativeOverrides`, `autoExtract`, `sceneOverrides`) from head-bound 1-shot `direction` (`includeIds`, `excludeIds`, `locationId`, `perspective`, `revealAuthorizations` scoped to `next-generation`, `situationTags`, and `timeAnchor`: `{ sourceId, sourceHash }` for flashback scenes that replay epistemic/ledger state as of a past scene).

## MCP tools and discovery

- **Work fields**: `resource_read` (`kind="content"`) returns `readyPaths` under `/work/*` (including `/work/defaultOpeningId`, `/work/controls`, `/work/startSetup`, `/work/translationInstructionsMd`, and `/work/extraTranslationTerms`) and a narrative graph summary; `resource_patch` edits `/work/*` atomically against `expectedRevision`. `db_query` can inspect `agent_resources`, `agent_narrative_entities`, `agent_narrative_relations`, and `agent_narrative_voice_seeds` (epistemic truths are intentionally omitted from SQL views).
- **Entity Graph (`entity_manage`)**: 12 actions — `graph_read` (paged, `includeSecrets` defaults to `false`; pass `includeSecrets=true` when authoring secrets), `entity_read`, `entity_upsert`, `entity_delete`, `relation_upsert`, `relation_delete`, `voice_seed_upsert`, `voice_seed_delete`, `epistemic_upsert`, `epistemic_delete`, `holder_upsert`, `holder_delete`.
- **Chat ledger and Turn Frame (`context_notes`)**: `ledger_read`, `ledger_write` (`ledgerOp`: `append`, `update`, `delete`; `kind`: `fact`, `epistemic`, `thread`; `op`: `assert`, `supersede`, `resolve`, `retract`), and `frame_update` (updates `defaults` and/or `direction` with optional `expectedHeadRevision` / `expectedFrameRevision`).

## Invariants

- **Boundary with Risu formats**: Native Works do not carry `package.nativeRisu`, CBS/Lua triggers, or `.charx` export (export via `.uimori` `uimori-native-transfer` v2/v3, or v4 when using opening `card` metadata, `defaultOpeningId`, `controls`, or `startSetup`).
- **Image integrity**: Every `portraitImageId`, `openings[].card.coverImageId`, entity `projection.illustration.referenceImageId`, outfit `referenceImageId`, and `storyUi.assetAliases[].imageId` must exist in `/work/images`; removing a content image prunes dangling projection references automatically. `(routeId, language)` pairs across `openings[].card` must be unique when both are specified.
- **Revision CAS and reversibility**: Re-read on `REVISION_CONFLICT`; `resource_save` (`action="clone"`) copies a work along with its narrative graph, and `action="undo"` retains 25 undo steps for `/work` edits. MCP tools never trigger paid model calls.

## Guides

These are Uimori's Korean user guides (also readable via `guide_read`):

- [Native works and narrative engine](../../NARRATIVE.md): Native Work studio, multi-resolution Entity Graph, visibility gate, Turn Frame, branch-safe ledger, flashbacks, and Character Eyes.
- [Library](../../LIBRARY.md): works, bots, personas, modules, and how a chat attaches them.
- [Editing and saving](../../EDITING.md): how the editors save, compare, and restore a resource.
- [Native transfer](../../NATIVE-TRANSFER.md): `.uimori` v2/v3/v4 archives carrying Native Works, Opening Gallery cards, Entity Graphs, and Native Creative Presets.
- [Translation guides](../../TRANSLATION-GUIDES.md): how work-level instructions, extra terms, and entity projections merge at translation time.
- [Illustrations](../../ILLUSTRATIONS.md): character profiles, outfit reference images, crops, and illustration defaults.
