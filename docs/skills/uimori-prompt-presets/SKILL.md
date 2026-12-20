---
name: uimori-prompt-presets
description: Read, edit, validate, and preview Native Creative Presets (NativeCreativeProgramV1), Native Translation Presets (NativeTranslationProgramV1), and legacy Risu prompt presets in Uimori.
---

# Prompt presets in Uimori

## Goal and data model

A prompt preset is a library resource of `kind="prompt-preset"` (indexed as `kind='prompt'` in `agent_resources`). Prompt presets come in three program kinds:

- **Native Creative Preset (`NativeCreativeProgramV1`, `role="main"`)**: `program.kind="native-semantic"`, `version: 1`, with optional `origin` (`family`: `"pheme" | "uimori"`, `edition`, `sourceDigest`), `defaultPolicy` (`CreativePolicy`: `frame` `"character" | "ensemble"`, `context.epistemicMode` defaulting to `"dramatic_irony"`), `constitution` (`welcomeMd`, `creativePrinciplesMd`, optional `modeContractMd` for OOC/task modes, `characterCraftMd`, `proseCraftMd`), `direction` (`readerPreferencesMd`, `responseStyleMd`, `handoffMd`), plus optional declarative `controls[]` (up to 80 `NativePresetControl` items, up to 60 choices each: `boolean`, `select` with optional `allowCustomText`, `multi` with `maxSelected`, `text`; builtin Phēmē RP & Novel ship in this canonical format with 14 controls and 30 genres) and `defaultControlValues`.
- **Native Translation Preset (`NativeTranslationProgramV1`, `role="translation"`)**: `program.kind="native-translation-v1"`, `version: 1`, with optional `origin` (`family`: `"hermeneia" | "uimori"`, `edition`, `sourceDigest`), `constitution` (`welcomeMd`, `principlesMd`, `proseCraftMd`, `contractMd`), `direction` (`handoffMd`), plus optional declarative `controls[]` and `defaultControlValues` (builtin Hermēneía v1.3.0 ships in this canonical format and compiles directly without CBS evaluation).
- **Legacy Risu preset (`role="main" | "translation"`)**: contains `program.nativeRisuPreset` (`promptTemplate` blocks, `regex` scripts, toggle declarations, and saved `values`) for imported 3rd-party `.risup` files. Legacy saved Phēmē V6.1.1 (RP, Novel, OOC) and Hermēneía (v1.2.x/v1.3.x) `.risup` rows are automatically migrated to their canonical Native formats on startup along with `prompt_workspace`, `prompt-combination`, and per-chat prompt options. Native presets export via `.uimori` (`uimori-native-transfer` v3+) and do not export to `.risup` (returns 400).

- **Discovery and reading**: `resource_read` (`kind="prompt-preset"`, `action="list"`, `query?`, `offset?`, `limit?`) lists presets without SQL, and `db_query` over `agent_resources` (`WHERE kind='prompt'`) finds presets by title or `document` content. `resource_read` (`kind="prompt-preset"`) inspects Native Creative or Translation Preset sections under `/program/constitution/*`, `/program/direction/*`, `/program/defaultPolicy` (main), `/program/controls` (also key-addressed as `/program/controls/<id>`), and `/program/defaultControlValues`, or legacy Risu preset arrays (`promptTemplate`, `regex`, pass `includeBodies=true` to inline bodies).
- **Editing and checks**: `resource_patch` applies atomic `changes[]` (`insert`, `remove`, `move`, `set`, `replaceText` with optional `replaceAll: true`) and supports `dryRun: true` and batch `items[]` (up to 64 resources); `expectedRevision` is optional on local non-paid mutations (enforced with 409 `REVISION_CONFLICT` when provided — recommended when patching by array index or `target` anchor). Changing `controls` or Risu toggle declarations automatically reconciles invalid or removed saved values and reports `reconciledValues` (`removedKeys`, `resetKeys`); `code_check` (`action="diagnose"`) validates Risu CBS blocks, regex, and compatibility (and returns a clean summary for Native Creative/Translation Presets; use `resource_patch` `dryRun: true` to validate schema edits). Use `settings_manage` (`options_read`/`options_update`/`options_fix` and `combinations_list`/`combination_save`/`combination_update`/`combination_apply`/`combination_delete`, supporting both Native Preset `controls` and legacy Risu toggles) for per-chat option values and saved option presets.
- **Compiled preview**: `chat_manage` (`action="preview"`) compiles the next request for a chat with its preset (`NativeCreativeProgramV1`, `NativeTranslationProgramV1`, or legacy Risu), lore or Narrative Entity Graph, and history, showing ordered messages, excluded blocks with reasons, and token estimates without calling a model.

## Invariants

- **Optional Revision CAS**: `expectedRevision` is optional on `resource_patch`, `resource_save`, and `settings_manage` combination edits, and enforced when supplied; pass it when editing by array index or `target` anchor and re-read on `REVISION_CONFLICT`.
- **Reversibility**: `resource_save` (`action="clone"`) copies a preset (blocks, toggles, and values) for variants without altering the source; `action="undo"` retains up to 25 undo steps per resource.
- **No paid generation**: Validation and preview never invoke a model.

## Guides

- [Risu prompt preset fields](../../RISU-PRESET-FIELDS.md): what each native preset field does in Uimori.
- [Native prompt runtime](../../PROMPT-RUNTIME.md): how a preset becomes the messages of one request.
- [Built-in prompts](../../BUILTIN-PROMPTS.md): the presets Uimori ships with.
- [Native transfer](../../NATIVE-TRANSFER.md): `.uimori` v3 archives for sharing Native Creative Presets and Native Works.
