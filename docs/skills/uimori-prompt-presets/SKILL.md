---
name: uimori-prompt-presets
description: Read, edit, validate, and preview legacy Risu prompt presets and Native Creative Presets (NativeCreativeProgramV1) in Uimori.
---

# Prompt presets in Uimori

## Goal and data model

A prompt preset is a library resource of `kind="prompt-preset"` (indexed as `kind='prompt'` in `agent_resources`). Main writing presets (`role="main"`) come in two program kinds:

- **Legacy Risu preset**: contains `program.nativeRisuPreset` (`promptTemplate` blocks, `regex` scripts, toggle declarations, and saved `values`). The display `title` and native preset name are separate fields.
- **Native Creative Preset (`NativeCreativeProgramV1`)**: `program.kind="native-semantic"`, `version: 1`, with optional `origin` (`family`: `"pheme" | "uimori"`, `edition`, `sourceDigest`), `defaultPolicy` (`CreativePolicy`), `constitution` (`welcomeMd`, `creativePrinciplesMd`, `characterCraftMd`, `proseCraftMd`), and `direction` (`readerPreferencesMd`, `responseStyleMd`, `handoffMd`). Supported for `role="main"` only; exports via `.uimori` (`uimori-native-transfer` version 3) and does not export to legacy `.risup` (returns 409).

- **Discovery and reading**: `resource_read` (`kind="prompt-preset"`, `action="list"`, `query?`, `offset?`, `limit?`) lists presets without SQL, and `db_query` over `agent_resources` (`WHERE kind='prompt'`) finds presets by title or `document` content. `resource_read` (`kind="prompt-preset"`) inspects either Risu preset arrays (`promptTemplate`, `regex`, pass `includeBodies=true` to inline bodies) or Native Creative Preset sections under `/program/constitution/*`, `/program/direction/*`, and `/program/defaultPolicy`.
- **Editing and checks**: `resource_patch` applies atomic `changes[]` (`insert`, `remove`, `move`, `set`, `replaceText` with optional `replaceAll: true`) against `expectedRevision`. For legacy Risu presets, changing toggle declarations automatically reconciles invalid or removed saved values and reports `reconciledValues` (`removedKeys`, `resetKeys`); `code_check` (`action="preset_validate"`, `diagnose`, `cbs`) validates toggle definitions, option drift from the previous save, and CBS blocks; use `settings_manage` (`options_read`/`options_update`/`options_fix` and `combinations_list`/`combination_save`/`combination_update`/`combination_apply`/`combination_delete`) for per-chat option values and saved option presets.
- **Compiled preview**: `chat_manage` (`action="preview"`) compiles the next request for a chat with its preset (Risu or `NativeCreativeProgramV1`), lore or Narrative Entity Graph, and history, showing ordered messages, excluded blocks with reasons, and token estimates without calling a model.

## Invariants

- **Revision CAS**: Re-read on `REVISION_CONFLICT` before rebuilding patches.
- **Reversibility**: `resource_save` (`action="clone"`) copies a preset (blocks, toggles, and values) for variants without altering the source; `action="undo"` retains up to 25 undo steps per resource.
- **No paid generation**: Validation and preview never invoke a model.

## Guides

- [Risu prompt preset fields](../../RISU-PRESET-FIELDS.md): what each native preset field does in Uimori.
- [Native prompt runtime](../../PROMPT-RUNTIME.md): how a preset becomes the messages of one request.
- [Built-in prompts](../../BUILTIN-PROMPTS.md): the presets Uimori ships with.
- [Native transfer](../../NATIVE-TRANSFER.md): `.uimori` v3 archives for sharing Native Creative Presets and Native Works.
