---
name: uimori-prompt-presets
description: Read, edit, validate, and preview Native Creative Presets, Native Translation Presets, and legacy Risu prompt presets in Uimori.
---

# Prompt presets in Uimori

## Preset formats

A prompt preset is a library resource of `kind="prompt-preset"` (`kind='prompt'` in `agent_resources`):

- **Native Creative Preset (`role="main"`, `program.kind="native-semantic"`, `version: 1`)**: `defaultPolicy` (`CreativePolicy`: `frame` `"character" | "ensemble"`, `context.epistemicMode` defaulting to `"dramatic_irony"`), `constitution` (`welcomeMd`, `creativePrinciplesMd`, optional `modeContractMd`, `characterCraftMd`, `proseCraftMd`), `direction` (`readerPreferencesMd`, `responseStyleMd`, `handoffMd`), declarative `controls[]` (`boolean`, `select` with optional `allowCustomText`, `multi`, `text`), and `defaultControlValues`. Built-in Phēmē RP and Novel use this format. The active preset sets mode and authorship. A Native Work can override individual `frame`, `perspective`, `form` and `context` fields under `/work/policy`.
- **Native Translation Preset (`role="translation"`, `program.kind="native-translation-v1"`, `version: 1`)** includes `constitution` (`welcomeMd`, `principlesMd`, `proseCraftMd`, `contractMd`), `direction` (`handoffMd`), declarative `controls[]`, and `defaultControlValues`. In Hermēneía v2, `prose_tone` and `translation_preference` appear in the scene request after the system cache anchor and any work reference anchor.
- **Legacy Risu Preset (`role="main" | "translation"`)** stores `promptTemplate`, `regex`, `customPromptTemplateToggle` and `templateDefaultVariables` under `/program/nativeRisuPreset/preset`. Direct `.risup` imports start as `main` with switches off, selects at index zero and empty text controls. Read `/values` for saved toggle settings. `templateDefaultVariables` supplies CBS variable defaults. Use a `.uimori` resource backup to preserve a preset's role and saved options or to transfer a native preset.

## Tools and workflows

- **Discovery and reading**: `resource_read` (`kind="prompt-preset"`, `action="list"`) lists presets, and `db_query` over `agent_resources` (`WHERE kind='prompt'`) searches titles and documents. `resource_read` inspects native sections (`/program/constitution/*`, `/program/direction/*`, `/program/defaultPolicy`, `/program/controls/<id>`, `/program/defaultControlValues`) or legacy Risu arrays (`promptTemplate`, `regex`, with `includeBodies=true`).
- **Editing and options**: `resource_patch` applies atomic `changes[]` (`insert`, `remove`, `move`, `set`, `replaceText` with optional `replaceAll`), supports `dryRun: true` and batch `items[]`, and automatically reconciles saved values when `controls` or toggle definitions change (`reconciledValues`). `settings_manage` manages per-chat option overrides (`options_read`/`options_update`/`options_fix`) and saved option combinations (`combinations_list`, `combination_save`/`update`/`apply`/`delete`).
- **Diagnosis and preview**: `code_check` (`action="diagnose"`) validates legacy Risu CBS/regex/compatibility (and checks native presets cleanly). `chat_manage` (`action="preview"`) compiles the next request locally with the active preset, lore or Narrative Graph, and history — returning ordered messages, excluded blocks with reasons, and token estimates.
- **Reversibility**: `expectedRevision` is optional on preset and combination edits. `resource_save` provides `clone` for variants, 25-step `undo`, and up to 10 named `checkpoint` snapshots per preset.

## Guides

- [Risu prompt preset fields](../../RISU-PRESET-FIELDS.md): what each legacy Risu preset field does in Uimori.
- [Native prompt runtime](../../PROMPT-RUNTIME.md): how presets compile into provider requests.
- [Built-in prompts](../../BUILTIN-PROMPTS.md): the presets Uimori ships with.
- [Native transfer](../../NATIVE-TRANSFER.md): `.uimori` archives for Native Presets and Native Works.
