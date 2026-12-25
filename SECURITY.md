# Security Policy

## Supported Versions

Uimori is currently maintained on the latest release line (`main` and the latest published GitHub Release). Security fixes are released as new patch or minor versions rather than backported to older `0.x` tags.

## Security Model & Trust Boundaries

Uimori is designed as a **single-user personal self-hosted workspace**, not a multi-tenant public service.

- **Authentication & Network Exposure**:
  - Local mode binds to loopback (`127.0.0.1` / `localhost`). Non-loopback listening (`UIMORI_HOST=0.0.0.0`, etc.) is rejected unless self-host mode is explicitly configured with a single HTTPS `UIMORI_PUBLIC_ORIGIN` and a random `UIMORI_ACCESS_TOKEN` (32–1000 non-whitespace characters).
  - Browser sessions use `HttpOnly`, `Secure` (over HTTPS), `SameSite=Strict` cookies with 400-day sliding expiry (`last_seen_at`) and rate-limiting after 10 consecutive failed sign-in attempts (60-second cooldown).
  - The server validates the original `Host` and `Origin` headers against `UIMORI_PUBLIC_ORIGIN` and never trusts `X-Forwarded-*` headers as proof of HTTPS or authentication.
  - Optional external MCP access (`/api/mcp`) requires a dedicated `UIMORI_MCP_TOKEN` distinct from `UIMORI_ACCESS_TOKEN`.
- **API Keys & Backups**:
  - Model provider API keys, judgment provider keys, and Vertex service-account JSON entered in the app are stored in the SQLite database (`credentials` table) rather than a split keystore ([docs/PROVIDERS.md](docs/PROVIDERS.md)).
  - **Treat full SQLite workspace backups (`uimori.sqlite` and server backup folders) as secrets**: they contain your manuscripts, images, and provider API keys. Portable resource (`.uimori`) and chat (`.chat.uimori`) exports never include API keys or session credentials.
- **Content & Script Isolation**:
  - Native Work scripts execute inside a QuickJS-NG WebAssembly sandbox with memory/stack/timeout caps and no host filesystem or network access ([docs/NATIVE-WORK-SCRIPTS.md](docs/NATIVE-WORK-SCRIPTS.md)).
  - Legacy Risu Lua triggers and CBS templates execute inside isolated server worker threads via WebAssembly runtimes (**Wasmoon** for Lua and **RapidCBS** for CBS) with per-call timeout, allocation/depth, and output-size limits rather than host JavaScript `eval` ([docs/RISU-RUNTIME-INTEROP.md](docs/RISU-RUNTIME-INTEROP.md)).
  - Custom views, Story UI, and Risu HTML/CSS are sanitized and isolated inside Shadow DOM; arbitrary `<script>`, `<iframe>`, external HTTP requests, and remote asset auto-downloads are blocked.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

1. Use [GitHub Private Vulnerability Reporting (Security Advisories)](https://github.com/woduseh/Uimori/security/advisories/new) on `woduseh/Uimori`.
2. Include the affected Uimori version/commit, deployment mode (local / Docker / reverse proxy / Tailscale), reproduction steps, and potential impact.
3. Never attach real API keys, access tokens, or private user databases to reports.

Reports will be reviewed as promptly as possible, and confirmed fixes will be published in a new release with clear upgrade notes.
