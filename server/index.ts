import { assertSupportedNode } from '../core/node-runtime.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from './app.js';
import { reportUnexpectedFailure } from './unexpected-failure.js';
import { listenAddress, networkPolicy } from './network-policy.js';

try {
  assertSupportedNode();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

const build = JSON.parse(readFileSync(resolve('dist/build-identity.json'), 'utf8')) as {
  buildId: string;
};
const dbPath = resolve(process.env.UIMORI_DB ?? '.local/uimori.sqlite');
const instanceId = process.env.UIMORI_INSTANCE ?? randomUUID();
const buildId = process.env.UIMORI_BUILD_ID ?? build.buildId;
const access = {
  publicOrigin: process.env.UIMORI_PUBLIC_ORIGIN,
  accessToken: process.env.UIMORI_ACCESS_TOKEN,
  testMode: process.env.UIMORI_TEST_MODE === '1',
};
const network = networkPolicy(access);
const address = listenAddress(process.env, network);

if (
  process.env.UIMORI_CODEX_ENABLED !== undefined &&
  !['0', '1'].includes(process.env.UIMORI_CODEX_ENABLED)
)
  throw new Error('UIMORI_CODEX_ENABLED must be 0 or 1');
if (
  process.env.UIMORI_MAINTENANCE !== undefined &&
  !['0', '1'].includes(process.env.UIMORI_MAINTENANCE)
)
  throw new Error('UIMORI_MAINTENANCE must be 0 or 1');
if (
  process.env.UIMORI_UPDATE_CHECK !== undefined &&
  !['0', '1'].includes(process.env.UIMORI_UPDATE_CHECK)
)
  throw new Error('UIMORI_UPDATE_CHECK must be 0 or 1');
if (
  process.env.UIMORI_CLI_AUTO_UPDATE !== undefined &&
  !['0', '1'].includes(process.env.UIMORI_CLI_AUTO_UPDATE)
)
  throw new Error('UIMORI_CLI_AUTO_UPDATE must be 0 or 1');
const codex = {
  enabled: process.env.UIMORI_CODEX_ENABLED === '1',
  executable: process.env.UIMORI_CODEX_EXECUTABLE,
};
const app = await createApp({
  dbPath,
  backupDirectory: process.env.UIMORI_BACKUP_DIR,
  buildId,
  instanceId,
  ...access,
  mcpToken: process.env.UIMORI_MCP_TOKEN,
  webRoot: resolve('dist/web'),
  codex,
  acp: {
    executable: process.env.UIMORI_AGY_EXECUTABLE,
    claude: { executable: process.env.UIMORI_CLAUDE_EXECUTABLE },
    homeDir: process.env.UIMORI_ACP_HOME,
    workDir: process.env.UIMORI_ACP_WORK,
  },
  maintenance: process.env.UIMORI_MAINTENANCE === '1',
  updateCheck: process.env.UIMORI_UPDATE_CHECK !== '0',
  cliAutoUpdate: process.env.UIMORI_CLI_AUTO_UPDATE !== '0',
});
let closing = false;
const SHUTDOWN_TIMEOUT_MS = 25_000;
const close = async () => {
  if (closing) return;
  closing = true;
  const watchdog = setTimeout(() => {
    reportUnexpectedFailure('server-shutdown-timeout', new Error('Graceful shutdown timed out'));
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  watchdog.unref();
  try {
    await app.close();
    clearTimeout(watchdog);
    process.exit(0);
  } catch (error) {
    clearTimeout(watchdog);
    reportUnexpectedFailure('server-shutdown', error);
    process.exit(1);
  }
};
process.on('SIGINT', () => {
  void close();
});
process.on('SIGTERM', () => {
  void close();
});
try {
  const url = await app.listen(address);
  process.stdout.write(
    `${JSON.stringify({ event: 'ready', url, buildId, instanceId, dbPath, ...(network.publicOrigin ? { publicOrigin: network.publicOrigin } : {}) })}\n`
  );
} catch (error) {
  await app.close();
  reportUnexpectedFailure('server-startup', error);
  process.exitCode = 1;
}
