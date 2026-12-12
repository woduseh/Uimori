import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function defaultClaudeExecutable(home: string): string {
  const local = join(home, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  return existsSync(local) ? local : 'claude';
}

export function parseClaudeVersion(output: string): string | null {
  return /^(\d+\.\d+\.\d+) \(Claude Code\)$/u.exec(output.trim())?.[1] ?? null;
}

export const CLAUDE_MINIMUM_VERSION = '2.1.268';

// https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing
export const CLAUDE_RELEASES = 'https://downloads.claude.ai/claude-code-releases';

const isMusl =
  process.platform === 'linux' &&
  !('glibcVersionRuntime' in (process.report.getReport() as { header: object }).header);

export function claudePlatform(platform: NodeJS.Platform, arch: string): string | null {
  if (!['linux', 'darwin', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch))
    return null;
  const musl = platform === 'linux' && isMusl;
  return `${platform}-${arch}${musl ? '-musl' : ''}`;
}
