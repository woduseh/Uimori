---
name: uimori-character-cards
description: Read and edit bots, personas, modules, appearance profiles, translation guides, and saved content images in Uimori through the Uimori MCP tools.
---

# Character cards in Uimori

## Goal and data model

Each bot, persona, or module is a library resource of `kind="content"`. Legacy Risu cards store authored data under `/package/nativeRisu/card` or `/package/nativeRisu/module` (top-level `title`, `description`, `text`, and package `body`/`lore`/`starts` projections are derived read-only fields, so always edit the native fields). CCv3-free Native Works (`format="native-work-v1"`) store authored fields under `/work/*` together with a Narrative Entity Graph — use the `uimori-native-works` skill, unified `resource_read`/`resource_patch` (`/entities/<slug>`, `/relations/<id>`, `/voiceSeeds/<id>`, `/epistemics/<slug>`, `/documents/<id>`), or `entity_manage` (hybrid legacy bots with a Narrative Graph support both `entity_manage` and unified graph paths on `resource_read`/`resource_patch`).

- **Discovery and reading**: `resource_read` (`kind="content"`, `action="list"`, `query?`, `offset?`, `limit?`) lists resources without SQL, and `db_query` over `agent_resources` filters and searches `document` (`json_extract`/`json_each`); `resource_read` (`kind="content"`) returns `revision`, `readyPaths`, `source.appearanceProfilesPath`, and `source.translationGuidePath`, and reads fields via `path`/`paths`/`items` with `textOffset`/`textLimit` paging.
- **Images & Assets**: `resource_read` (`kind="image"`, `action="read"`, `mode="thumbnail"|"full"`, also accepts `presetId` for preset thumbnails) and `illustration_manage` (`image_read`/`cut_read`) return actual image content blocks for visual inspection; `action="list"` lists metadata. `resource_save` (`action="asset_upload"|"asset_delete"`) uploads, replaces, deletes, or prunes (`pruneUnused=true`) `work-image`, `work-audio`, `work-font`, and `theme-asset` binaries via `base64`/data URI or `uploadId` without manual browser uploads, and `resource_save` (`action="image_metadata"`, supporting both legacy Risu content and Native Works, including Native Work `newImageId` slug renames) updates `title`, `description`, `allowedUse` (`profile`|`inline`|`both`), `setAsPortrait`, `visualAsset`, `syncNativeName`, and `cleanUriExt` (single or batch `updates[]` up to 200).
- **Editing and checks**: `resource_patch` applies atomic `changes[]` (`set`, `replaceText` with optional `replaceAll: true`, and array `insert`/`remove`/`move` on existing arrays such as `alternate_greetings` and `illustrationProfiles` at `source.appearanceProfilesPath` — initialize missing non-structured arrays with `op="set"` first; use `target` anchors on structured lists to avoid index shift; validate via `dryRun: true`; batch up to 64 resources via `items[]`). Protected binary paths (`/package/images`, `/package/nativeRisu/assets`, `/card/assets`, `/module/assets`, `/work/images`, `/work/fonts`, `/work/audio`, `/work/audio/tracks`, root replacement) cannot be replaced via `resource_patch` (whereas Native Work `/views/<tag>` and non-binary metadata subfields such as `/images/<id>/description`, `/fonts/<id>/family`, `/audio/tracks/<id>/volume`, `/audio/themes/...` are directly patchable), and `resource_save` (`action="save"`) rejects edits that would drop stored images, fonts, audio tracks, or Risu assets (`409 RESOURCE_SAVE_WOULD_DROP_ASSETS`). `code_check` (`action="diagnose"`) reports CBS, asset-tag, regex, trigger, and Lua issues with exact `resource_patch` paths.

## Invariants

- **Optional Revision CAS**: `expectedRevision` is optional on `resource_patch` and `resource_save` (`save`/`clone`/`undo`/`delete`/`image_metadata`) and enforced with 409 `REVISION_CONFLICT` when supplied; pass it when patching by array index or `target` anchor and re-read on conflict.
- **Reversibility**: `resource_save` (`action="clone"`) creates an independent copy without altering the source (including Narrative Graph deep copy when attached); `action="undo"` restores from the 25-step undo history atomically for body + Narrative Graph (inspect `version="previous"` when comparing).
- **No paid generation**: MCP tools never run paid writing, translation, or image generation; those run only from the app at the user's request.

## Guides

These are Uimori's Korean user guides (also readable via `guide_read`):

- [Editing and saving](../../EDITING.md): how the editors save, compare, and restore a resource.
- [Library](../../LIBRARY.md): bots, personas, modules, and how a chat attaches them.
- [Translation guides](../../TRANSLATION-GUIDES.md): per-resource translation guides at `source.translationGuidePath` (auto-merged across bot, persona, and attached/required modules).
- [Risu import](../../RISU-IMPORT.md) and [Risu export](../../RISU-EXPORT.md): supported `.charx`/`.risum` fields, assets, and export rules.
- [Illustrations](../../ILLUSTRATIONS.md): appearance profiles (`illustrationProfiles`) and reference images.
- [Native works and narrative engine](../../NARRATIVE.md): hybrid Narrative Graphs on legacy bots and Native Works.
