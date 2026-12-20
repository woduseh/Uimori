---
name: uimori-lorebooks
description: Read, edit, reorganize, and diagnose bot and module lorebook entries in Uimori, and inspect which lore reached or missed the writer.
---

# Lorebooks in Uimori

## Where lore lives

- **Legacy Risu bots and modules**: Lorebook entries live under `/package/nativeRisu/card/character_book/entries` or `/package/nativeRisu/module/lorebook` (CHARX bots with an embedded module may use the module lorebook — follow `source.lorePath` from `resource_read`).
- **Native formats**: Native Works (`native-work-v1`) use Narrative Entities and `/documents/<id>` (`canon` | `on-demand`) instead of Risu lorebooks (see `uimori-native-works`). Native Modules (`native-module-v1`) and Native Personas (`native-persona-v1`) store free-form Markdown entries under `/documents/<id>`.
- **Activation**: Pinned entries always load. Other entries follow `/package/loreActivation/mode` (`model` relevance selection retained in `chat_lore_state`, `risu-keyword` full-text keyword/decorator scan, or `discoverable` on-demand reads), so being in a card does not automatically mean delivery to the writer.

## Tools and workflows

- **Discovery and reading**: `resource_read` (`kind="content"`, `action="list"`) lists bots and modules, and `db_query` over `agent_resources` (`json_each` on `$.card.character_book.entries` or `$.module.lorebook`) searches entries quickly. `resource_read` at `source.lorePath` returns paged entries with `target` anchors (pass `includeBodies=true` to inline bodies in one call).
- **Editing and diagnosis**: `resource_patch` applies atomic `changes[]` (`insert`, `remove`, `move`, `set`, `replaceText` with optional `replaceAll`), `dryRun: true`, and batch `items[]`. Using each entry's `target` anchor keeps multi-op edits stable even when array indexes shift. `code_check` (`action="diagnose"`, `sections=["lore","cbs","compatibility"]`) validates keys, CBS, and `@@` decorators.
- **Inspecting actual delivery**: `story_edit` (`action="lore"`) shows which lore entries reached the writer for a saved scene, and `chat_manage` (`action="preview"`) assembles the next request locally with token estimates without calling a model.
- **Reversibility**: `expectedRevision` is optional (pass it if you want optimistic locking on index/anchor edits). Grouping a reorganization into one `changes[]` call makes it revertible in a single `resource_save` (`action="undo"`, up to 25 steps).

## Guides

- [Lore selection and context](../../LORE-CONTEXT.md): pinned and selected lore, folders, budgets, and retention.
- [Editing and saving](../../EDITING.md): editor save, diff, and undo behavior.
