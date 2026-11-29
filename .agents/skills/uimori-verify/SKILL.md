---
name: uimori-verify
description: Run Uimori's standard browser verification loop for a UI or app change — doctor, build, npm run verify for the owning feature-map domain, desktop and mobile screenshot review, cleanup. Use for 브라우저 검증, UI 확인, verify 실행, or choosing which browser specs a change needs. Not for unit-only changes, release checks or Oracle deployment.
---
# Uimori verify

One loop for browser evidence. Paths are relative to the repository root. `docs/dev/CHECKS.md` decides which checks a change needs, `docs/dev/DEVELOPMENT.md` lists commands and build rules, and `tests/feature-map.json` registers all runnable domains and presets (`chat`, `library`, `risu`, `providers`, `illustration`, `story-ui`, `outline`, `push`, `self-host`, preset `browser-smoke`, engine `risu-native-samples`, and `all`). On Windows PowerShell, use `npm.cmd` if `npm.ps1` is blocked by execution policy.

1. **Doctor**: `npm run doctor` when the environment is new or a run reported `BLOCKED`. A blocked browser, Node or child process is an environment problem: report it, do not work around it in tests.
2. **Build**: `npm run build`, once, after the edits are finished.
3. **Verify** the owning domain or smoke preset: `npm run verify -- <name>...` (for example `npm run verify -- browser-smoke` or `npm run verify -- chat`).
   - Supported options in `scripts/verify.mjs`: `--grep <pattern>`, `--visual`, `--workers <n>`, `--shard <i/n>`, `--repeat-each <n>`.
   - `--grep` is for diagnosis. A narrowed run is not the domain's evidence; rerun the domain without it before reporting.
   - Report a `SKIP <spec>: set <VAR>` line. Do not set variables to private data you were not given.
   - Leave `npm run verify -- all` to the once-per-bundle full browser regression run.
   - Only `PASS` in the final JSON line is a pass.
4. **Look**, for a change the user can see: rerun with `--visual` (e.g. `npm run verify -- <domain> --visual`), read the `screenshots` list in the run's `summary.json`, and open the captures of the changed surface at desktop and mobile widths (`fixtures/browser-viewports.json` sets them) in light and dark themes. Check layout, overflow, clipped text, focus, and the empty, loading and error states the change touches. If no capture shows the changed surface, say so directly. A screenshot existing does not show that the result looks right.
5. **Clean up**: once a failed run's evidence has been read or reported, remove it with `npm run cleanup -- --run <run-id>`.

## Report

State the command, `runId`, test count and status for each run, any `SKIP` lines, and which screenshots you looked at, at which width. Name the one to three screens and states the user should look at themself, because how it looks and feels is their call. Say what was not covered: the fixtures are synthetic, not live providers or physical devices.
