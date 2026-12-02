---
name: uimori-prompt-presets
description: Read, edit, validate, and preview prompt presets, prompt template blocks, toggles, regex scripts, and saved values in Uimori.
---

# Prompt presets in Uimori

## Goal and data model

A prompt preset is a library resource of `kind="prompt-preset"` (indexed as `kind='prompt'` in `agent_resources`): a native Risu preset containing `promptTemplate` blocks, `regex` scripts, toggle declarations, and saved values. The display `title` and native preset name are separate fields.

- **Discovery and reading**: `db_query` over `agent_resources` (`WHERE kind='prompt'`) finds presets by title or `document` content. `resource_read` (`kind="prompt-preset"`) inspects the preset overview or arrays such as `promptTemplate` and `regex` (pass `includeBodies=true` to include block/script bodies inline).
- **Editing and checks**: `resource_patch` applies atomic `changes[]` (`insert`, `remove`, `move`, `set`, `replaceText`, `replaceAll`) against `expectedRevision`. Changing toggle declarations automatically reconciles invalid saved values and lists them in `resetKeys`. `code_check` (`action="preset_validate"`, `diagnose`, `cbs`) validates toggle definitions, option drift from the previous save, and CBS blocks.
- **Compiled preview**: `chat_manage` (`action="preview"`) compiles the next request for a chat with its preset, lore, and history, showing ordered messages, excluded blocks with reasons, and token estimates without calling a model.

## Invariants

- **Revision CAS**: Re-read on `REVISION_CONFLICT` before rebuilding patches.
- **Reversibility**: `resource_save` (`action="clone"`) copies a preset (blocks, toggles, and values) for variants without altering the source; `action="undo"` retains up to 25 undo steps per resource.
- **No paid generation**: Validation and preview never invoke a model.

## Guides

- [Risu prompt preset fields](../../RISU-PRESET-FIELDS.md): what each native preset field does in Uimori.
- [Native prompt runtime](../../PROMPT-RUNTIME.md): how a preset becomes the messages of one request.
- [Built-in prompts](../../BUILTIN-PROMPTS.md): the presets Uimori ships with.
