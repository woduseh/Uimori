---
name: uimori-lorebooks
description: Read, edit, reorganize, and diagnose bot and module lorebook entries in Uimori, and inspect which lore reached or missed the writer.
---

# Lorebooks in Uimori

## Goal and data model

Lorebook entries live in a legacy Risu bot (`/package/nativeRisu/card/character_book/entries`, or `/package/nativeRisu/module/lorebook` when the CHARX bot embeds a module with a lorebook — always follow `source.lorePath` from `resource_read`) or a module (`/package/nativeRisu/module/lorebook`). Native Works (`format="native-work-v1"`) do not use Risu lorebooks; manage their characters, world entries, relations, secrets, and free-form reference documents (`/documents/<id>`, `mode: "canon" | "on-demand"`) through unified Work `resource_read`/`resource_patch` or `entity_manage` (see the `uimori-native-works` skill). Pinned entries always load; other entries follow `/package/loreActivation/mode` (`model` relevance selection retained in `chat_lore_state`, `risu-keyword` zero-token full-text Risu keyword/decorator rescan without `chat_lore_state` retention, or `discoverable` on-demand reads), so presence in a card does not guarantee delivery to the writer.

- **Discovery and reading**: `resource_read` (`kind="content"`, `action="list"`, `query?`, `offset?`, `limit?`) lists bots/modules, and `db_query` over `agent_resources` with `json_each(json_extract(document, '$.card.character_book.entries'))` (or `'$.module.lorebook'` for modules and CHARX bots with an embedded module lorebook) finds matching entries and indexes. `resource_read` at `source.lorePath` returns paged entries with revision-scoped `target` anchors (pass `includeBodies=true` to read entry bodies inline in one pass).
- **Editing and checks**: `resource_patch` applies atomic `changes[]` (`insert`, `remove`, `move`, `set`, `replaceText` with optional `replaceAll: true`), supports `dryRun: true` and batch `items[]` (up to 64 resources), and treats `expectedRevision` as optional (enforced with 409 `REVISION_CONFLICT` when provided — recommended when using array indexes or `target` anchors). Using each entry's `target` anchor (supported on `set`, `replaceText`, and `remove` with `path=""`) keeps edits stable when other operations in the same call shift array indexes. `code_check` (`action="diagnose"`, `sections=["lore","cbs","compatibility"]`) checks keys, CBS syntax, and `@@` decorator compatibility.
- **Effective delivery**: `story_edit` (`action="lore"`) shows which lore entries actually reached the writer for a saved scene, and `chat_manage` (`action="preview"`) shows what the next request would carry without calling a model.

## Invariants

- **Optional Revision CAS**: `expectedRevision` is optional on `resource_patch`, but pass it whenever patching by array index or `target` anchor and re-read on `REVISION_CONFLICT`, because array indexes and `target` anchors belong to a single revision.
- **Reversibility**: `resource_save` (`action="undo"`) retains up to 25 undo steps per resource; batching a logical reorganization into one `changes[]` call keeps it atomic and revertible in one step.
- **No paid generation**: `chat_manage` (`action="preview"`) assembles requests and estimates tokens locally without calling a model.

## Guides

- [Lore selection and context](../../LORE-CONTEXT.md): pinned and selected lore, folders, budgets, and retention.
- [Editing and saving](../../EDITING.md): how the editor saves and restores a resource.
