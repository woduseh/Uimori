import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ACP_APP_DATA_DIR = 'antigravity-cli';
export const DEFAULT_ACP_IDLE_SHUTDOWN_MS = 15 * 60 * 1000;
const UIMORI_MCP_DIR_RE = /^uimori(?:_[0-9a-f]{6,16})?$/u;
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,120}$/u;

export type AcpPaths = {
  homeDir: string;
  geminiDir: string;
  brainDir: string;
  mcpDir: string;
  workDir: string;
  stagedImagesDir: string;
  hookConfigPath: string;
  hookScriptPath: string;
};

function resolveSiblingScript(baseName: string): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const jsPath = join(currentDir, `${baseName}.js`);
  if (existsSync(jsPath)) return jsPath;
  const tsPath = join(currentDir, `${baseName}.ts`);
  if (existsSync(tsPath)) return tsPath;
  return jsPath;
}

export function resolveAcpPaths(
  dbPath: string,
  overrides?: { homeDir?: string; workDir?: string }
): AcpPaths {
  const baseDir =
    dbPath && dbPath !== ':memory:' ? dirname(resolve(dbPath)) : resolve('.local', 'acp-memory');
  const homeDir = resolve(overrides?.homeDir ?? join(baseDir, 'acp-home'));
  const workDir = resolve(overrides?.workDir ?? join(baseDir, 'acp-work'));
  const geminiDir = join(homeDir, '.gemini');
  const brainDir = join(geminiDir, ACP_APP_DATA_DIR, 'brain');
  const mcpDir = join(geminiDir, ACP_APP_DATA_DIR, 'mcp');
  const stagedImagesDir = join(workDir, 'staged-images');
  return {
    homeDir,
    geminiDir,
    brainDir,
    mcpDir,
    workDir,
    stagedImagesDir,
    hookConfigPath: join(workDir, '.agents', 'hooks.json'),
    hookScriptPath: resolveSiblingScript('pretool-allowlist-hook'),
  };
}

export function cleanupStaleAcpMcpDirs(paths: AcpPaths): void {
  if (!existsSync(paths.mcpDir)) return;
  try {
    for (const entry of readdirSync(paths.mcpDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !UIMORI_MCP_DIR_RE.test(entry.name)) continue;
      rmSync(join(paths.mcpDir, entry.name), { recursive: true, force: true });
    }
  } catch {
    // Non-fatal: stale MCP schema caches should not block ACP startup.
  }
}

export function cleanupSessionBrainDir(paths: AcpPaths, sessionId: string): void {
  if (!SAFE_SESSION_ID.test(sessionId)) return;
  try {
    rmSync(join(paths.brainDir, sessionId), { recursive: true, force: true });
  } catch {
    // Non-fatal: brain scratch cleanup should not block session deletion.
  }
}

export function ensureAcpWorkspace(paths: AcpPaths): void {
  mkdirSync(paths.homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.geminiDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.brainDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.workDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.stagedImagesDir, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(paths.hookConfigPath), { recursive: true, mode: 0o700 });
  const command = `"${process.execPath}" "${paths.hookScriptPath}" "${paths.stagedImagesDir}" "${paths.brainDir}" "${paths.mcpDir}"`;
  const config = {
    'uimori-acp-policy': {
      PreToolUse: [
        {
          matcher: '.*',
          hooks: [
            {
              type: 'command',
              command,
            },
          ],
        },
      ],
    },
  };
  writeFileSync(paths.hookConfigPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

const FORWARDED_ENV_KEYS = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'WINDIR',
];

export function buildAcpEnvironment(
  paths: AcpPaths,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of FORWARDED_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined) env[key] = value;
  }
  env.HOME = paths.homeDir;
  env.USERPROFILE = paths.homeDir;
  env.TMPDIR = paths.workDir;
  env.TEMP = paths.workDir;
  env.TMP = paths.workDir;
  env.XDG_CONFIG_HOME = join(paths.homeDir, '.config');
  env.XDG_DATA_HOME = join(paths.homeDir, '.local', 'share');
  env.XDG_CACHE_HOME = join(paths.homeDir, '.cache');
  return env;
}

export function buildAcpSpawnArgs(
  paths: AcpPaths,
  options?: { processPerSession?: boolean }
): string[] {
  return [
    'acp',
    ...(options?.processPerSession ? ['--process-per-session'] : []),
    '--gemini-dir',
    paths.geminiDir,
    '--app-data-dir',
    ACP_APP_DATA_DIR,
    '--include-default-customizations=false',
    '--disable-telemetry',
  ];
}

export function formatAcpLoginCommand(paths: AcpPaths, executable = 'agy'): string {
  const isContainerDataPath = paths.homeDir.startsWith('/data/');
  if (isContainerDataPath) {
    return `docker exec -it -e HOME=${paths.homeDir} uimori-app-1 ${executable} acp --login --gemini-dir ${paths.geminiDir} --app-data-dir ${ACP_APP_DATA_DIR}`;
  }
  return `${executable} acp --login --gemini-dir "${paths.geminiDir}" --app-data-dir ${ACP_APP_DATA_DIR}`;
}
