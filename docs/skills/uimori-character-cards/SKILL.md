---
name: uimori-character-cards
description: Read and edit bots, personas, modules, appearance profiles, translation guides, and saved content images in Uimori through the Uimori MCP tools.
---

# Character cards in Uimori

## Goal and data model

Each bot, persona, or module is a library resource of `kind="content"`. Legacy Risu cards store authored data under `/package/nativeRisu/card` or `/package/nativeRisu/module` (top-level `title`, `description`, `text`, and package `body`/`lore`/`starts` projections are derived read-only fields, so always edit the native fields). CCv3-free Native Works (`format="native-work-v1"`) store authored fields under `/work/*` together with a Narrative Entity Graph — use the `uimori-native-works` skill and `entity_manage` for Native Works (hybrid legacy bots can also attach a Narrative Graph via `entity_manage`).

- **Discovery and reading**: `resource_read` (`kind="content"`, `action="list"`, `query?`, `offset?`, `limit?`) lists resources without SQL, and `db_query` over `agent_resources` filters and searches `document` (`json_extract`/`json_each`); `resource_read` (`kind="content"`) returns `revision`, `readyPaths`, `source.appearanceProfilesPath`, and `source.translationGuidePath`, and reads fields via `path`/`paths`/`items` with `textOffset`/`textLimit` paging.
- **Images**: `resource_read` (`kind="image"`, `action="read"`, `mode="thumbnail"|"full"`, also accepts `presetId` for preset thumbnails) and `illustration_manage` (`image_read`/`cut_read`) return actual image content blocks for visual inspection; `action="list"` lists metadata and `resource_save` (`action="image_metadata"`) updates titles and descriptions.
- **Editing and checks**: `resource_patch` applies atomic `changes[]` (`set`, `replaceText` with optional `replaceAll: true`, and array `insert`/`remove`/`move` on existing arrays such as `alternate_greetings` and `illustrationProfiles` at `source.appearanceProfilesPath` — initialize missing non-structured arrays with `op="set"` first; batch up to 64 resources via `items[]`) against `expectedRevision`. `code_check` (`action="diagnose"`) reports CBS, asset-tag, regex, trigger, and Lua issues with exact `resource_patch` paths.

## Invariants

- **Revision CAS**: `REVISION_CONFLICT` means the saved resource moved (for example from an open editor); re-read the current revision before patching.
- **Reversibility**: `resource_save` (`action="clone"`) creates an independent copy without altering the source; `action="undo"` restores from the 25-step undo history (inspect `version="previous"` when comparing).
- **No paid generation**: MCP tools never run paid writing, translation, or image generation; those run only from the app at the user's request.

## Guides

These are Uimori's Korean user guides (also readable via `guide_read`):

- [Editing and saving](../../EDITING.md): how the editors save, compare, and restore a resource.
- [Library](../../LIBRARY.md): bots, personas, modules, and how a chat attaches them.
- [Translation guides](../../TRANSLATION-GUIDES.md): per-resource translation guides at `source.translationGuidePath` (auto-merged across bot, persona, and attached/required modules).
