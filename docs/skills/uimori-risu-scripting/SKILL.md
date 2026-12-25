---
name: uimori-risu-scripting
description: Write, diagnose, and preview Risu CBS templates, Lua triggers, structured triggers, regex scripts, and chat variables in Uimori.
---

# CBS, Lua, regex and triggers in Uimori

## Scope and interop

Uimori runs legacy Risu scripting natively — CBS (`{{...}}`), Lua triggers (`triggerlua`), structured triggers, and regex scripts inside legacy Risu bots, modules, or prompt presets, along with live chat variables (`context_notes` `variables_read` / `variables_update`).

- **Native vs. Risu**: Native Works (`native-work-v1`) use QuickJS-NG scripts (`/work/scripts`), custom views (`/work/views`), Narrative Graphs, and Turn Frames instead of CBS/Lua/Risu regex (see `uimori-native-works`).
- **Hybrid pairing**: Pairing a legacy Risu card or module with a Native Creative Preset or Native Work runs that card/module's CBS, regex, `triggerlua`, and `editRequest` normally. Pure native pairings (Native Work + Native Persona + Native Module) skip the Risu scripting pipeline altogether.
- **CBS engine**: Server workers evaluate CBS with **RapidCBS** in `compat` mode (`#when` evaluates both branches in order to preserve legacy variable writes while rendering only the chosen branch, and failed evaluations discard pending writes).

## Tools and workflows

- **Static diagnosis**: `code_check` (`action="diagnose"`, optional `sections` and `severity`) reports CBS syntax/unknown functions, missing asset tags, malformed regex, unsupported triggers, and Lua compile/compatibility issues with exact `resource_patch` paths, lines, and columns.
- **CBS reference**: `guide_read` (`name="CBS-REFERENCE"`, with optional `query`) returns the live evaluator's exact registered CBS functions and aliases.
- **Editing**: Read `source.regexPath`, `source.triggerPath`, or preset `regex` via `resource_read` (`includeBodies=true` to inline bodies), and apply atomic `resource_patch` edits (`insert`, `remove`, `move`, `set`, `replaceText` with optional `replaceAll`, `target` anchors, `dryRun: true`).
- **Runtime preview**: Static `diagnose` checks syntax and compatibility only; `code_check` (`action="preview"` with 0-based `greeting` on cards or draft `text` on cards/standalone modules, plus `toggles` and `userName`) runs CBS, regex, and Lua display passes read-only and returns rendered `html` and `issues`. Keep in mind `code_check` inspects one resource at a time, so attached modules, presets, or live chat variables can add runtime state.
- **Reversibility**: `expectedRevision` is optional on `resource_patch`, `resource_save`, and `context_notes` (`variables_update`, `notes_write`, `work_controls_update`); `resource_save` keeps 25 `undo` steps and up to 10 named `checkpoint` snapshots per resource.

## Guides

- [Risu Lua trigger API](../../RISU-LUA-API.md): Lua functions Uimori provides and their runtime limits.
- [Execution order of CBS, Lua, triggers and regex](../../RISU-RUNTIME-INTEROP.md): shared state and execution pipeline order.
- [Risu prompt preset fields](../../RISU-PRESET-FIELDS.md): preset blocks, toggles, and regex fields kept by Uimori.
- [Native work scripts and interactive views](../../NATIVE-WORK-SCRIPTS.md): QuickJS-NG scripting alternative for Native Works.
