# Uimori

**English** · [한국어](README.ko.md)

Uimori is a personal creative-writing web app for reading long manuscripts and continuing them scene by scene. Run it on your own PC, or host it on a personal server and use the same workspace from your PC and phone.

- Organize and pin chats per bot, group library items in folders, and use CCv3-free Native Works (`native-work-v1`), Native Personas (`native-persona-v1`), Native Modules (`native-module-v1`), Narrative Graphs, and branch-safe ledgers alongside original Risu bots, personas, and modules.
- Configure prompts (6-zone `Semantic Prompt IR`, Native Creative Presets, and Risu presets) and models separately.
- Edit source text and translations directly, write flashback scenes, branch within a chat, or fork into an independent copy.
- Keep story memory, author notes, scene illustrations, and portable/full backups.

> **Current version `v1.5.6` · DB schema 34**
>
> Uimori rewrites the built-in `Hermēneía v2.0.0` literary translation preset (auto-upgrading unmodified `v1.3.0` copies once with undo history preserved), unifies translation two-anchor and illustration shared-director cache prefixes, enables default automatic caching on repeated auxiliary calls, registers `GPT-6.3 Astra`, and stabilizes ultra-long-form context compaction with an 85% hysteresis watermark and inherited boundaries. It also adds a zero-install Windows x64 portable bundle, unified multi-file Risu set dropzone and `.risuChat` history import, direct bot-edit shortcuts with return-to-chat navigation, quick role assignment for newly added models, and Basic-tab verbosity controls with wire-parameter tooltips. Upgrades from v1.3.x through v1.5.5 require no manual migration. If you use an older release, check the [upgrade path](docs/UPDATES.md#구형-db-이관-경로) first. Review your writing preset and the work's secret visibility settings before continuing a story. See the [changelog](CHANGELOG.md), [compatibility policy](docs/COMPATIBILITY.md), and [update guide](docs/UPDATES.md).

> [!NOTE]
> Both the app interface and the detailed guides under `docs/` are written in Korean. Manuscripts, prompts, and translations support any language.

## Screenshots

![Manuscript reader and Directing Board](docs/images/reader-directing.png)

| Native Work Studio (Entity Graph) | Opening Gallery & New Chat | Mobile Reader |
| :---: | :---: | :---: |
| ![Native Work Studio](docs/images/native-studio.png) | ![Opening Gallery](docs/images/opening-gallery.png) | <img src="docs/images/mobile-reader.png" alt="Mobile manuscript reader" width="220" /> |

## Quick start (Windows)

### Option 1. Portable package (recommended · no Git or Node install needed)

**Requirements**: 64-bit Windows and Chrome or Edge. The required Node.js 26 runtime and built-in SQLite are bundled inside.

1. Download the latest Windows portable archive (`uimori-v1.5.6-win-x64.zip`) from [GitHub Releases](https://github.com/woduseh/Uimori/releases) and extract all files into a folder.
2. Double-click **`Uimori 실행.cmd`** to start the local server and automatically open [http://127.0.0.1:4310](http://127.0.0.1:4310) in your browser (press `Ctrl+C` in the console window to stop).
3. To upgrade later, stop the server and double-click **`Uimori 업데이트.cmd`** — it snapshots your SQLite DB into `backups/` and swaps only `app/` while keeping `data/` and `backups/` untouched.

### Option 2. Run from source

**Requirements**: Node **26.13.0 or later 26.x**, npm, and Chrome or Edge. SQLite comes built into Node, so no separate install is needed.

1. Check that the `v1.5.6` release is published on [GitHub Releases](https://github.com/woduseh/Uimori/releases).
2. Get the source and start the app.

   ```powershell
   git clone --branch v1.5.6 --single-branch https://github.com/woduseh/Uimori.git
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

**Try without an API key** — Click **체험 작품 열기** on the welcome screen or inside **우이모리 시작 안내** to install the built-in public-domain starter work (*Sherlock Holmes: Baker Street Chronicles*) with a ready-to-read demo chat, narrative graph, ledger recap, and opening gallery.

1. **Create a chat**: In **Library → Bot**, create or choose a bot and select **New chat as bot**. You can also pick a bot in the left navigation and select **New chat**.
   - A bot is required, and you can switch a chat's owning bot later in chat settings.
   - Persona, prompt and creative preset are optional.
2. **Add models**: In **Settings → Providers and models**, register a provider and models, then assign them in **Models by role**. Enter API keys directly in the app.
   - You can create chats or use a written opening without a model. Roles that run a model, such as text generation and translation, need one.
3. **Request a scene**: Send a scene request from the input box at the bottom. The default send key is Ctrl/Cmd+Enter.
4. **Translate**: Select **Generate translation** on a manuscript to start translating. Open saved translations with **View translation**, and request failed ones again with **Retry translation**.
   - Viewing or editing a saved translation does not call a model. When you save changes to the original text, a [Native Work script can call an auxiliary model](docs/NATIVE-WORK-SCRIPTS.md#보조-모델과-비용).

> **Judgment provider and JEV (optional)**: Refusal checks for text and translations, lore relevance, and illustration translation placement share one judgment provider, chosen under **Settings → Models by role → Judgment provider**. The default is **TypeSafe AI / JEV**; choosing **TypeSafe AI** when adding a provider registers JEV in the model list, and OpenAI, Gemini or compatible APIs can be selected instead. Only features that use the judgment provider need its key. New workspaces start with refusal checks off for both writing and translation.

The interface is Korean-only, while manuscripts, saved translations, prompts, and generation targets support any language.

### Run helper agents with personal subscriptions (optional)

Uimori's in-app helper runs on **Antigravity (`agy acp`)**, while **Codex (ChatGPT subscription)** is available as a model and illustration provider. Prepare the server runner(s) you want ([Codex connection guide](docs/CODEX.md), [Antigravity ACP setup](docs/SELF-HOST.md#antigravity-acp-도우미-연결)), then manage logins, subscription quotas, NovelAI illustration status, and CLI auto-updates (`agy`/`codex`) from **Settings → Agents and subscriptions (`설정 → 에이전트와 구독`)**.

## Personal Linux server

The [self-hosting guide](docs/SELF-HOST.md) covers Docker Compose with Nginx HTTPS, a GHCR multi-arch image setup (`compose.proxy.yaml`) for existing reverse proxies (Caddy, Traefik, Cloudflare Tunnel), and [Tailscale Serve/Funnel](docs/TAILSCALE-DEPLOY.md). With a domain, certificate and access token configured, you can reach the same workspace from your PC and phone. The SQLite database is stored in a persistent volume.

## Versions and updates

- **Settings → About** shows the server's app version and build identifier, and checks GitHub Releases for newer versions (12-hour cache; disable with `UIMORI_UPDATE_CHECK=0`). Open tabs show a reload banner after the server build changes. The app version is the release number and is separate from the DB schema number.
- [Install the PWA](docs/PWA.md) from **설정 → 일반 → 앱과 알림** to open the same server in a standalone window. Server upgrades are manual. You can manage automatic updates for the `agy` and `codex` CLIs in **Settings → Agents and subscriptions**.
- Update an existing installation with the [manual update](docs/UPDATES.md#수동-릴리스-업데이트) procedure. The running Oracle installation uses `npm run release:oracle` (see [Oracle release guardrails](docs/dev/ORACLE-RELEASE.md)).
- Creating a tag or GitHub Release does not update any server by itself.

## Documentation (Korean)

Use [Uifumi](https://github.com/woduseh/Uifumi) to edit RisuAI cards, modules and presets as plain-text folders, or [Uibeni](https://github.com/woduseh/Uibeni) to review and export artwork. Edit Uimori Native Works in the built-in Studio or through [MCP](docs/HELPER-TOOLS.md).

### Using the app

| Guide | Covers |
| --- | --- |
| [Usage](docs/USAGE.md) | Per-bot chat organization and pinning, scene branches and Directing Board, settings search, prompts and creative presets, delivery receipts, translation, independent chat copies, backups |
| [Reading](docs/READING.md) · [Editing](docs/EDITING.md) | Scene menus, mobile navigation, passage edits, draft recovery and version comparisons |
| [Generation and translation](docs/GENERATION.md) · [Context limits](docs/CONTEXT-LIMITS.md) · [Scene activity](docs/TURN-ACTIVITY.md) | Web search and sources, queued requests, refusal handling, retries and per-scene calls |
| [Native works & narrative engine](docs/NARRATIVE.md) · [Work scripts](docs/NATIVE-WORK-SCRIPTS.md) | Characters and world, writing settings, openings and controls, secret visibility, flashbacks, ledger updates, custom views and QuickJS |
| [Prompt runtime & Semantic IR](docs/PROMPT-RUNTIME.md) · [Built-in prompts](docs/BUILTIN-PROMPTS.md) | 6-zone Semantic Prompt IR, intent/cache separation and `deliveryReceipt`, canonical native Phēmē/Hermēneía presets and declarative controls, legacy Risu prompt runtime |
| [Library and prompts](docs/LIBRARY.md) · [Deleting items](docs/DELETION.md) | Organizing resources, folders and cover images; where deletion happens and reference protection |
| [Story UI](docs/STORY-UI.md) · [Theme authoring](docs/THEME-AUTHORING.md) | Interactive `<story-ui>` & `<Canvas>` panels, Directing Board pinned status, custom layouts, palettes, fonts and Story UI themes |
| [Lore context](docs/LORE-CONTEXT.md) · [Bot crafting](docs/BOT-CRAFT.md) | Pinned, model-selected and keyword lore, authoring for Uimori and Risu |
| [Translation guides](docs/TRANSLATION-GUIDES.md) · [Input translation](docs/INPUT-TRANSLATION.md) | Resource-specific voice and terminology, translating a request before sending it |
| [Risu import](docs/RISU-IMPORT.md) · [Risu export](docs/RISU-EXPORT.md) | Original `.charx`/CCv2 cards, modules and `.risup` prompts; CBS, Lua, regex and CSS support; exporting CHARX, RISUM and RISUP |
| [Risu Lua API](docs/RISU-LUA-API.md) · [Risu runtime order](docs/RISU-RUNTIME-INTEROP.md) · [Risu preset fields](docs/RISU-PRESET-FIELDS.md) | The Lua trigger functions Uimori provides, when CBS, Lua, triggers and regex run, and the preset fields Uimori keeps |
| [Reading position and bookmarks](docs/READING-STATE.md) · [Manuscript search](docs/MANUSCRIPT-SEARCH.md) | Per-device resume reading, panel reflow preservation, bookmarks, full-text search and bulk replace |
| [Scene illustrations](docs/ILLUSTRATIONS.md) | Per-response illustrations via Codex image generation, remote ComfyUI or NovelAI; style previews, gallery, retries and limits |
| [Helper tools](docs/HELPER-TOOLS.md) · [Attachments](docs/HELPER-ATTACHMENTS.md) · [Codex connection](docs/CODEX.md) | Antigravity helper, partial reads and edits, settings and task control, MCP tools, Codex provider connection |
| [Transcript import](docs/CHAT-TRANSCRIPT.md) · [Chat backup & export](docs/CHAT-BACKUP.md) · [Native transfer](docs/NATIVE-TRANSFER.md) | Transcript JSON, portable `.chat.uimori` chat backups, Markdown/HTML/EPUB manuscript export, and `.uimori` resource bundles |
| [Workspace usage](docs/USAGE-REPORT.md) | Calls, tokens and reported/estimated costs by day, model and purpose |
| [App install and notifications](docs/PWA.md) | PWA install, a service worker without manuscript caching, explicit per-device Web Push |

### Setup and operations

| Guide | Covers |
| --- | --- |
| [Model roles](docs/GLOBAL-MODELS.md) · [Generation settings](docs/MODEL-PARAMETERS.md) · [Pricing](docs/MODEL-PRICING.md) | Writing, translation and auxiliary models, prompt caching, response tests and cost estimates |
| [Providers](docs/PROVIDERS.md) | Vertex (Interactions & Deferred) and Google AI Studio Gemini, Responses/Chat-compatible APIs, Anthropic realtime and Batch, Vercel, DeepSeek, Codex and synthetic tests |
| [Self-hosting](docs/SELF-HOST.md) · [Tailscale deploy](docs/TAILSCALE-DEPLOY.md) | Docker Compose, Nginx HTTPS or Tailscale Serve/Funnel, sign-in, persistent data, agent CLIs and updates |
| [Automatic backups](docs/AUTOMATIC-BACKUPS.md) · [Data migrations](docs/DATA-MIGRATIONS.md) · [Compatibility](docs/COMPATIBILITY.md) · [Updates](docs/UPDATES.md) | Daily KST snapshots, verified `backup:restore`, 1.x compatibility guarantees, schema upgrades, manual updates and rollback |
| [Security policy](SECURITY.md) · [Changelog](CHANGELOG.md) | Authentication, API key storage, sandbox boundaries, vulnerability reporting, and milestone summary |
| [Run inputs and retention](docs/EXECUTION.md) · [Diagnostics](docs/DIAGNOSTICS.md) | Task status, errors, retained run inputs, recovery behavior and server latency/SQL diagnostics |

### Development

| Guide | Covers |
| --- | --- |
| [Agent & development rules](AGENTS.md) · [Repository map](docs/dev/REPO-MAP.md) | Open design principles, protection boundaries, directory map, development/release rules and verification commands |

## Data and access

**Database and backups**

- The default database is `.local/uimori.sqlite`.
- Uimori opens empty databases and databases in the [current data format](docs/DATA-MIGRATIONS.md#현재-버전) (schema 34) directly, and automatically upgrades schema 30–33 databases to schema 34 after creating a `VACUUM INTO` pre-migration backup. For schemas 27–29, open a copy in `v0.67.0` first. Schemas 15–26 need `v0.61.0` before `v0.67.0`. See the [upgrade paths](docs/UPDATES.md#구형-db-이관-경로). Full SQLite workspace restores (`npm run backup:restore`) accept schema 30–34 backups, while portable `.uimori` and `.chat.uimori` imports remain compatible with files exported by v0.18.0 or later. Keep older DB backups together with the app version that created them.
- Save a SQLite backup from **Settings → Backup and restore**, and prepare verified full-workspace restores with `npm run backup:restore` ([restore guide](docs/AUTOMATIC-BACKUPS.md#새-폴더에-전체-작업실-복원하기)). Individual resources and chats can be imported as new copies. [Backups and isolated databases](docs/USAGE.md)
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
- See the [third-party notices](THIRD_PARTY_NOTICES.md) for the original terms and copyrights of third-party components, including RPack and RapidCBS.
- Rights to your own resources, chats and generated output follow their respective terms; the app's source license does not apply to them automatically.
- When serving the app to others or distributing a modified version, follow the [corresponding-source guide for the running build](docs/SELF-HOST.md#라이선스와-대응-소스).
