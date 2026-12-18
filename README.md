# Uimori

**English** · [한국어](README.ko.md)

Uimori is a personal creative-writing web app for reading long manuscripts and continuing them scene by scene. Run it on your own PC, or host it on a personal server and use the same workspace from your PC and phone.

- Organize and pin chats per bot, group library items in folders, and use CCv3-free Native Works (`native-work-v1`), Narrative Graphs, and branch-safe ledgers alongside original Risu bots, personas, and modules.
- Configure prompts (6-zone `Semantic Prompt IR`, Native Creative Presets, and Risu presets) and models separately.
- Edit source text and translations directly, write flashback scenes, branch within a chat, or fork into an independent copy.
- Keep story memory, original-work references, scene illustrations, and portable/full backups.

> **Current version `v0.63.0` · DB schema 29**
>
> **Native custom views (`<ui:tag>`), embedded media & 0-LLM actions · writer auto-writeback, invariant prefix cache & 450K budget · DAG single-branch state · full MCP/ACP asset pipeline**: renders short semantic tags inside isolated Shadow DOM surfaces (`CustomViewSurface`), bundles scoped work CSS, custom webfonts, and BGM/SFX audio inside `.uimori` `v6` archives, and updates `workControls`/branch `workState`/dice/BGM with zero LLM calls (`data-ui-*` / `uimori.state`); adds writer-model narrative auto-writeback (`story.submit` / `<narrative_writeback>`) with 1-click Undo, session-invariant tool schemas for prefix-cache stability, BM25-ranked `story.search`, and a balanced 450,000-token default budget for 1M models; unifies scene-tree (`source_id`) branch state in `scene_checkpoints` with first-class `story_edit` DAG manuscript tools; and opens headless MCP/ACP work/theme asset upload, single-call Work+Graph+Views creation, `$0` `narrative_eyes` inspection, and 18 read-only `db_query` author views (automatic lossless SQLite schema `28 → 29` migration). See the [v0.63.0 release notes](docs/releases/v0.63.0.md) and [update guide](docs/UPDATES.md).

> [!NOTE]
> Both the app interface and the detailed guides under `docs/` are written in Korean. Manuscripts, prompts, and translations support any language.

## Quick start (Windows)

**Requirements**: Node **26.13.0 or later 26.x**, npm, and Chrome or Edge. SQLite comes built into Node, so no separate install is needed.

1. Check that the `v0.63.0` release is published on [GitHub Releases](https://github.com/woduseh/Uimori/releases).
2. Get the source and start the app.

   ```powershell
   git clone --branch v0.63.0 --single-branch https://github.com/woduseh/Uimori.git
   cd Uimori
   npm ci
   npm run dev
   ```

3. Open the [local app](http://127.0.0.1:4310) in your browser.

Notes:

- If you already have the source, start with `npm ci` in the project root.
- `npm run dev` builds and then starts the server. If it is already built, `npm start` starts it directly.
- If a previous server is still running, stop it with Ctrl+C in its terminal before starting again.

### First steps

1. **Create a chat**: In **Library → Bot**, create or choose a bot and select **New chat as bot**. You can also pick a bot in the left navigation and select **New chat**.
   - A bot is required, and you can switch a chat's owning bot later in chat settings.
   - Persona, prompt and creative preset are optional.
2. **Add models**: In **Settings → Providers and models**, register a provider and models, then assign them in **Models by role**. Enter API keys directly in the app.
   - You can create chats or use a written opening without a model. Roles that run a model, such as text generation and translation, need one.
3. **Request a scene**: Send a scene request from the input box at the bottom. The default send key is Ctrl/Cmd+Enter.
4. **Translate**: Select **Generate translation** on a manuscript to start translating. Open saved translations with **View translation**, and request failed ones again with **Retry translation**.
   - Switching views of a saved translation and saving source or translation edits do not call a model.

> **Judgment provider and JEV (optional)**: Refusal checks for text and translations, lore relevance, and pre-generation checks share one judgment provider, chosen under **Settings → Models by role → Judgment provider**. The default is **TypeSafe AI / JEV**; choosing **TypeSafe AI** when adding a provider registers JEV in the model list, and OpenAI, Gemini or compatible APIs can be selected instead. Only features that use the judgment provider need its key. New workspaces start with refusal checks off for both writing and translation.

The interface is Korean-only, while manuscripts, saved translations, prompts, and generation targets support any language.

### Run helper agents with personal subscriptions (optional)

Uimori's in-app helper supports **Antigravity**, **Codex (ChatGPT subscription)**, and **Claude Code** side by side. Prepare the server runner(s) you want ([Codex connection guide](docs/CODEX.md), [Antigravity ACP & Claude Code setup](docs/SELF-HOST.md#antigravity-acp-도우미-연결)), then manage logins, subscription quotas, NovelAI illustration status, and CLI auto-updates from **Settings → Agents and subscriptions (`설정 → 에이전트와 구독`)**.

## Personal Linux server

The [self-hosting guide](docs/SELF-HOST.md) covers Docker Compose and an Nginx HTTPS setup (or [Tailscale Serve/Funnel](docs/TAILSCALE-DEPLOY.md)). With a domain, certificate and access token configured, you can reach the same workspace from your PC and phone. The SQLite database is stored in a persistent volume.

## Versions and updates

- **Settings → About** shows the server's app version and build identifier, and checks GitHub Releases for newer versions (12-hour cache; disable with `UIMORI_UPDATE_CHECK=0`). Open tabs show a reload banner after the server build changes. The app version is the release number and is separate from the DB schema number.
- In-app Uimori app installation and unattended Uimori app automatic updates are not provided (installed agent CLIs `agy`/`codex`/`claude` have an optional CLI auto-updater under **Settings → Agents and subscriptions**).
- Update an existing installation with the [manual update](docs/UPDATES.md#수동-릴리스-업데이트) procedure. The running Oracle installation uses `npm run release:oracle` (see [Oracle release guardrails](docs/dev/ORACLE-RELEASE.md)).
- Creating a tag or GitHub Release does not update any server by itself.

## Documentation (Korean)

### Using the app

| Guide | Covers |
| --- | --- |
| [Usage](docs/USAGE.md) | Per-bot chat organization and pinning, scene branches and Directing Board, settings search, prompts and creative presets, delivery receipts, translation, independent chat copies, backups |
| [Native works & narrative engine](docs/NARRATIVE.md) | CCv3-free Native Works, unified `Work` document & reference `documents`, multi-resolution Entity Graph, Opening Gallery, live Work Controls, Native Visuals stage, visibility gate, Turn Frame directing, branch-safe narrative ledger (with opt-in extraction), flashbacks and Character Eyes |
| [Prompt runtime & Semantic IR](docs/PROMPT-RUNTIME.md) · [Built-in prompts](docs/BUILTIN-PROMPTS.md) | 6-zone Semantic Prompt IR, intent/cache separation and `deliveryReceipt`, built-in Phēmē promotion and declarative Native Creative Preset controls, legacy Risu prompt runtime |
| [Story guide](docs/STORY-GUIDE.md) | Optional writing reference with preview generation and character voice cards, asking the helper about the original work, notes and corrections |
| [Library and prompts](docs/LIBRARY.md) · [Deleting items](docs/DELETION.md) | Organizing resources, folders and cover images; where deletion happens and reference protection |
| [Story UI](docs/STORY-UI.md) · [Theme authoring](docs/THEME-AUTHORING.md) | Interactive `<a2ui>` panels, Directing Board pinned status, custom layouts, palettes, fonts and Story UI themes |
| [Lore context](docs/LORE-CONTEXT.md) · [Translation guides](docs/TRANSLATION-GUIDES.md) · [Bot crafting](docs/BOT-CRAFT.md) | Pinned/model/keyword lore activation, per-resource translation guides, and authoring conventions for Uimori/Risu |
| [Risu import](docs/RISU-IMPORT.md) · [Risu export](docs/RISU-EXPORT.md) | Original `.charx`/CCv2 cards, modules and `.risup` prompts; CBS, Lua, regex and CSS support; exporting CHARX, RISUM and RISUP |
| [Risu Lua API](docs/RISU-LUA-API.md) · [Risu runtime order](docs/RISU-RUNTIME-INTEROP.md) · [Risu preset fields](docs/RISU-PRESET-FIELDS.md) | The Lua trigger functions Uimori provides, when CBS, Lua, triggers and regex run, and the preset fields Uimori keeps |
| [Reading position and bookmarks](docs/READING-STATE.md) · [Manuscript search](docs/MANUSCRIPT-SEARCH.md) | Per-device resume reading, panel reflow preservation, bookmarks, full-text search and bulk replace |
| [Scene illustrations](docs/ILLUSTRATIONS.md) | Per-response illustrations via Codex image generation, remote ComfyUI or NovelAI; style previews, gallery, retries and limits |
| [Helper tools](docs/HELPER-TOOLS.md) · [Codex connection](docs/CODEX.md) | Antigravity/Codex/Claude Code helper, partial reads and edits, settings and task control, MCP tools |
| [Chat backup & export](docs/CHAT-BACKUP.md) · [Native transfer](docs/NATIVE-TRANSFER.md) | Portable `.chat.uimori` chat backups, Markdown/HTML/EPUB manuscript export, and `.uimori` resource bundles |
| [Workspace usage](docs/USAGE-REPORT.md) | Calls, tokens and reported/estimated costs by day, model and purpose |
| [App install and notifications](docs/PWA.md) | PWA install, a service worker without manuscript caching, explicit per-device Web Push |

### Setup and operations

| Guide | Covers |
| --- | --- |
| [Providers](docs/PROVIDERS.md) | Vertex (Interactions & Deferred) and Google AI Studio Gemini, Responses/Chat-compatible APIs, Anthropic realtime and Batch, Vercel, DeepSeek, Codex and synthetic tests |
| [Self-hosting](docs/SELF-HOST.md) · [Tailscale deploy](docs/TAILSCALE-DEPLOY.md) | Docker Compose, Nginx HTTPS or Tailscale Serve/Funnel, sign-in, persistent data, agent CLIs and updates |
| [Automatic backups](docs/AUTOMATIC-BACKUPS.md) · [Data migrations](docs/DATA-MIGRATIONS.md) · [Updates](docs/UPDATES.md) | Daily KST snapshots, verified `backup:restore`, schema upgrades, manual updates and rollback |
| [Diagnostics and run details](docs/DIAGNOSTICS.md) | Task status, errors, retained run inputs, recovery behavior and server latency/SQL diagnostics |

### Development

| Guide | Covers |
| --- | --- |
| [Agent & development rules](AGENTS.md) · [Repository map](docs/dev/REPO-MAP.md) | Protection boundaries, directory map, development/release rules and verification commands |

## Data and access

**Database and backups**

- The default database is `.local/uimori.sqlite`.
- Uimori opens empty databases and databases in the [current data format](docs/DATA-MIGRATIONS.md#현재-버전) (schema 29) directly, and automatically upgrades schema 27–28 databases to schema 29 after creating a `VACUUM INTO` pre-migration backup; schema 26 and older databases are rejected without changes (upgrade older workspaces through `v0.61.0` first). Full SQLite workspace restores (`npm run backup:restore`) accept schema 27–29 backups, while portable `.uimori` and `.chat.uimori` imports remain compatible with files exported by v0.18.0 or later; keep older DB backups together with the app version that created them.
- Save a SQLite backup from **Settings → Data management → Backup and restore**, and prepare verified full-workspace restores with `npm run backup:restore` ([restore guide](docs/AUTOMATIC-BACKUPS.md#새-폴더에-전체-작업실-복원하기)). Individual resources and chats can be imported as new copies. [Backups and isolated databases](docs/USAGE.md)
- To reset a disposable development database, stop the server and run `npm run reset:dev`.

**Access**

- The default is local mode on `127.0.0.1`; you can enable authentication with `UIMORI_ACCESS_TOKEN`.
- Personal server mode requires a single HTTPS address in `UIMORI_PUBLIC_ORIGIN` and an access token of at least 32 characters.
- `UIMORI_HOST` sets the listen address. External listening is allowed only in personal server mode. [Access requirements](docs/SELF-HOST.md#프록시와-접속-조건)

**API keys**

- Provider API keys and the JEV key are entered in the app and stored in the database.
- A full SQLite backup includes keys and images. User databases and run artifacts are excluded from Git.

## License

- Uimori's project source is provided under [AGPL-3.0-only](LICENSE).
- See the [third-party notices](THIRD_PARTY_NOTICES.md) for the original terms and copyrights of third-party components, including RPack.
- Rights to your own resources, chats and generated output follow their respective terms; the app's source license does not apply to them automatically.
- When serving the app to others or distributing a modified version, follow the [corresponding-source guide for the running build](docs/SELF-HOST.md#라이선스와-대응-소스).
