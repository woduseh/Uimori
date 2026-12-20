---
name: uimori-character-cards
description: Read and edit bots, native works, personas, modules, appearance profiles, translation guides, and content assets in Uimori through MCP tools.
---

# Character cards and content in Uimori

## Content formats and edit paths

Each bot, work, persona, or module is a library resource of `kind="content"`. Top-level `title`, `description`, `text`, and legacy package `body`/`lore`/`starts` projections are derived read-only views, so edit the format's authored paths:

- **Native Work (`format="native-work-v1"`, `kind="bot"`)**: Authored fields under `/work/*` (shorthand roots like `/premiseMd`, `/worldMd`, `/openings`, `/documents`, `/views`, `/scripts` auto-normalize) plus unified Narrative Graph paths (`/entities/<slug>`, `/relations/<id>`, `/voiceSeeds/<id>`, `/epistemics/<slug>`). See the `uimori-native-works` skill.
- **Native Persona (`format="native-persona-v1"`, `kind="persona"`)**: Authored fields under `/persona/*` (shorthand roots `/profileMd`, `/documents`, `/loreActivationMode`, `/portraitImageId`, `/images`, `/appearanceProfiles`, `/translationGuide`, `/modules`).
- **Native Module (`format="native-module-v1"`, `kind="module"`)**: Authored fields under `/module/*` (shorthand roots `/documents`, `/loreActivationMode`, `/portraitImageId`, `/images`, `/appearanceProfiles`, `/translationGuide`, `/modules`).
- **Legacy Risu content (`card` / `module`)**: Authored fields under `/package/nativeRisu/card` or `/package/nativeRisu/module` (follow `source.appearanceProfilesPath`, `source.translationGuidePath`, and `readyPaths` returned by `resource_read`). Hybrid legacy bots with a Narrative Graph also support `entity_manage` and unified graph paths.

## Tools and workflows

- **Discovery and reading**: `resource_read` (`kind="content"`, `action="list"`, `query?`) lists resources, and `db_query` over `agent_resources` searches `document` JSON directly. `resource_read` (`kind="content"`, `id`) returns `revision`, `readyPaths`, and `source.*` paths, and supports `path`/`paths`/`items[]` with `textOffset`/`textLimit` paging.
- **Images and media assets**:
  - Visual inspection: `resource_read` (`kind="image"`, `action="read"`, `mode="thumbnail"|"full"`, or `presetId` for preset thumbnails) and `illustration_manage` (`image_read`/`cut_read`) return image content blocks directly.
  - Binary management: `resource_save` (`action="asset_upload"|"asset_upload_batch"|"asset_delete"`) uploads, batch-uploads (`items[]` up to 64 in one revision), deletes, or prunes (`pruneUnused=true`) `work-image`, `work-audio`, `work-font`, and `theme-asset` files from local `filePath`, `uploadId`, or `base64`/data URI.
  - Metadata: `resource_save` (`action="image_metadata"`, single or `updates[]`) updates `title`, `description`, `allowedUse` (`profile`|`inline`|`both`), `setAsPortrait`, `visualAsset`, `syncNativeName`, `cleanUriExt`, and Native Work `newImageId` slug renames.
- **Patching and checks**: `resource_patch` applies atomic `changes[]` (`set`, `replaceText` with optional `replaceAll`, array `insert`/`remove`/`move`, `target` anchors, `dryRun: true`, or batch `items[]`). Non-binary asset metadata (e.g. `/images/<id>/description`, `/fonts/<id>/family`, `/audio/tracks/<id>/volume`) is directly patchable, while binary add/replace/delete goes through `resource_save` (saving a payload that drops stored assets returns `409 RESOURCE_SAVE_WOULD_DROP_ASSETS`). `code_check` (`action="diagnose"`) inspects CBS, asset tags, regex, triggers, Lua, and Native Work scripts.
- **Reversibility**: `expectedRevision` is optional (enforced with `409 REVISION_CONFLICT` only when supplied). `resource_save` supports `clone` (independent deep copy including Narrative Graph), `undo` (25-step atomic history, inspectable via `version="previous"`), and `checkpoint` (named snapshots for multi-step overhauls).

## Guides

These Korean user guides are also readable via `guide_read`:

- [Editing and saving](../../EDITING.md): editor save, diff, and undo behavior.
- [Library](../../LIBRARY.md): works, bots, personas, modules, and chat attachments.
- [Translation guides](../../TRANSLATION-GUIDES.md): per-resource translation guides and auto-merging.
- [Risu import](../../RISU-IMPORT.md) and [Risu export](../../RISU-EXPORT.md): `.charx`/`.risum` fields, assets, and export rules.
- [Illustrations](../../ILLUSTRATIONS.md): appearance profiles (`illustrationProfiles`) and reference images.
- [Native works and narrative engine](../../NARRATIVE.md): Native Works and Narrative Graphs.
