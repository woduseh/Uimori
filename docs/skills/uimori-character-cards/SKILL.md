---
name: uimori-character-cards
description: Read and edit bots, personas, modules, appearance profiles, translation guides, and saved content images in Uimori through the Uimori MCP tools.
---

# Character cards in Uimori

## Goal and data model

Each bot, persona, or module is a library resource of `kind="content"`. Authored Risu data lives under `/package/nativeRisu/card` or `/package/nativeRisu/module`; top-level package `title`, `description`, `text`, and lore projections are derived read-only fields, so always edit the native fields.

- **Discovery and reading**: `db_query` over `agent_resources` lists, filters, and searches `document` (`json_extract`/`json_each`); `resource_read` (`kind="content"`) returns `revision`, `readyPaths`, `source.appearanceProfilesPath`, and `source.translationGuidePath`, and reads fields via `path`/`paths`/`items` with `textOffset`/`textLimit` paging.
- **Images**: `resource_read` (`kind="image"`, `action="read"`) and `illustration_manage` (`image_read`/`cut_read`) return actual image content blocks for visual inspection; `action="list"` lists metadata and `resource_save` (`action="image_metadata"`) updates titles and descriptions.
- **Editing and checks**: `resource_patch` applies atomic `changes[]` (`set`, `replaceText`, `replaceAll`, and array `insert`/`remove`/`move` on supported arrays like `alternate_greetings` and `appearanceProfiles`) against `expectedRevision`. `code_check` (`action="diagnose"`) reports CBS, asset-tag, and script issues with exact `resource_patch` paths.

## Invariants

- **Revision CAS**: `REVISION_CONFLICT` means the saved resource moved (for example from an open editor); re-read the current revision before patching.
- **Reversibility**: `resource_save` (`action="clone"`) creates an independent copy without altering the source; `action="undo"` restores from the 25-step undo history (inspect `version="previous"` when comparing).
- **No paid generation**: MCP tools never run paid writing, translation, or image generation; those run only from the app at the user's request.

## Guides

These are Uimori's Korean user guides (also readable via `guide_read`):

- [Editing and saving](../../EDITING.md): how the editors save, compare, and restore a resource.
- [Library](../../LIBRARY.md): bots, personas, modules, and how a chat attaches them.
- [Translation guides](../../TRANSLATION-GUIDES.md): per-resource translation guides at `source.translationGuidePath` (auto-merged across bot, persona, and attached/required modules).
