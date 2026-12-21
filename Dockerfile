# Oracle host uses Docker's legacy builder without Buildx (see docs/dev/ORACLE-RELEASE.md); do not use BuildKit-only syntax like `RUN --mount`.
FROM node:26.13.0-bookworm-slim AS base
# Mark intermediate stages so old untagged Uimori layers can be safely identified.
LABEL io.uimori.build-layer="true"
WORKDIR /app
RUN node -e "const [major, minor] = process.versions.node.split('.').map(Number); if (major !== 26 || minor < 13) process.exit(1)"

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build \
  && cp -a third_party .runtime-third-party \
  && find .runtime-third-party/risuai -type f ! -name 'LICENSE*' -delete \
  && find .runtime-third-party/tokenizers -type f \( -name 'convert.py' -o -name 'PARITY.json' -o -name 'reference-vectors.json' -o -name 'SOURCE.json' \) -delete

FROM base AS production-dependencies
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM base AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
# Keep the source revision out of all expensive cache keys.
# Only a Codex version change should invalidate the Codex installation.
ARG UIMORI_CODEX_VERSION=""
RUN if [ -n "$UIMORI_CODEX_VERSION" ]; then npm install --global "@openai/codex@$UIMORI_CODEX_VERSION" --no-audit --no-fund && npm cache clean --force; fi
# Only an Antigravity CLI version or installer change should invalidate the agy installation.
COPY scripts/install-agy.mjs /tmp/install-agy.mjs
ARG UIMORI_AGY_VERSION=""
RUN if [ -n "$UIMORI_AGY_VERSION" ]; then node /tmp/install-agy.mjs "$UIMORI_AGY_VERSION" /usr/local/bin && rm -f /tmp/install-agy.mjs && agy --version; else rm -f /tmp/install-agy.mjs; fi
ENV NODE_ENV=production UIMORI_HOST=0.0.0.0 UIMORI_PORT=4310 UIMORI_DB=/data/uimori.sqlite
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/LICENSE /app/THIRD_PARTY_NOTICES.md ./
COPY --from=build /app/.runtime-third-party ./third_party
COPY --from=build /app/dist ./dist
# An empty named volume receives this directory's initial content and ownership.
RUN mkdir -p /data /data/acp-home /data/acp-work /backups \
  && touch /data/.uimori-data /backups/.uimori-backups \
  && chmod 700 /data/acp-home /data/acp-work \
  && chown -R node:node /data /backups
USER node
EXPOSE 4310
CMD ["node", "dist/server/index.js"]
# Apply immutable release metadata last: a new SHA must not rerun installs.
ARG UIMORI_REVISION=""
LABEL io.uimori.managed="true" org.opencontainers.image.revision=$UIMORI_REVISION io.uimori.codex-version=$UIMORI_CODEX_VERSION io.uimori.agy-version=$UIMORI_AGY_VERSION
