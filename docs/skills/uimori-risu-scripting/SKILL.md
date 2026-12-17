---
name: uimori-risu-scripting
description: Write, diagnose, trace, and preview Risu CBS templates, Lua triggers, structured triggers, regex scripts, and chat variables in Uimori without calling a model.
---

# CBS, Lua, regex and triggers in Uimori

## Goal and data model

Uimori executes Risu scripting natively: CBS (`{{...}}`) in card, lore, and prompt text, Lua triggers, structured triggers, and regex scripts stored inside a legacy Risu bot, module, or prompt preset, together with live chat variables (`context_notes` `variables_read` / `variables_update`). Native Works (`format="native-work-v1"`) and Native Creative Presets (`NativeCreativeProgramV1`) do not author CBS, Lua triggers, or Risu regex scripts themselves — author them with structured Entity Graphs, VoiceSeeds, and Turn Frame directing instead (see `uimori-native-works`). However, when a legacy Risu card or module is paired with a Native Creative Preset, the card/module's CBS, regex, `triggerlua`, and `editRequest` (via in-memory safe flattening) still execute normally; similarly, attaching a Risu module (or hook-bearing persona) to a Native Work enables that module's Risu runtime, whereas attaching a plain hook-free Risu persona keeps CBS/`?regex(...)`/chat-variable sync disabled.

- **Diagnosis and tracing**: `code_check` supports 6 actions — `diagnose` (`sections?`, `severity?`) reports CBS syntax/unknown functions, missing asset tags, malformed regex, unsupported triggers, and Lua syntax/compatibility issues with `resource_patch` paths, lines, and columns; `cbs` performs static CBS syntax, function-name, and variable-reference analysis on arbitrary snippets or resource paths without executing them; `references` (`name?`, `scope?: "chat" | "temp" | "global"`) traces where variables and toggles are read and written across CBS, Lua, and triggers in the target resource; `preset_validate` checks legacy Risu preset toggle definitions and choice-meaning drift against the previous save.
- **Editing**: Read `source.regexPath`, `source.triggerPath`, or preset `regex` with `resource_read` (using `includeBodies=true` when needed), and apply atomic `resource_patch` edits (`insert`, `remove`, `move`, `set`, `replaceText` with optional `replaceAll: true`, `target` anchors to avoid index shift, and `dryRun: true` validation).
- **Runtime verification**: `code_check` (`action="regex"` with `stage`, `variables`, `toggles`, `userName`; `action="preview"` with 0-based `greeting` or draft `text`, `toggles`, `userName`, `offset`/`limit`) evaluates CBS, traces regex passes, and renders a first message or draft read-only without calling a model. `guide_read` (`name="CBS-REFERENCE"`, with optional `query` for scoped search) provides the live evaluator's exact CBS function and alias list.

## Invariants

- **Compile-clean is not runtime-proven**: `diagnose` checks syntax and static compatibility only; confirm actual output and variable effects with `preview` or `regex`.
- **Single-resource scope**: `code_check` inspects one saved resource at a time; attached modules, presets, or live chat variables may supply additional scripts or values at runtime.
- **Optional Revision CAS and reversibility**: `expectedRevision` is optional on `resource_patch` and `resource_save` (pass it when editing by array index or `target` anchor and re-read on `REVISION_CONFLICT`; on `context_notes` `variables_update`, `expectedRevision` remains required while `expectedSourceHash` is optional). `resource_save` (`action="undo"`) retains up to 25 undo steps per resource. All checks and previews run read-only without paid model calls.

## Guides

- [Risu Lua trigger API](../../RISU-LUA-API.md): the Lua functions Uimori provides and their limits.
- [Execution order of CBS, Lua, triggers and regex](../../RISU-RUNTIME-INTEROP.md): shared state, one request from start to finish, and which code runs again.
- [Risu prompt preset fields](../../RISU-PRESET-FIELDS.md): preset blocks, toggles, and regex fields kept by Uimori.
