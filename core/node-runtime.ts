import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function readRequiredNodeRange(): string {
  const candidates = [
    new URL('../package.json', import.meta.url),
    new URL('../../package.json', import.meta.url),
    resolve('package.json'),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as {
      name?: unknown;
      engines?: { node?: unknown };
    };
    if (parsed.name === 'uimori' && typeof parsed.engines?.node === 'string') {
      return parsed.engines.node;
    }
  }
  throw new Error('Could not locate uimori package.json engines.node');
}

export const requiredNode = readRequiredNodeRange();

const RANGE_PATTERN = /^>=(\d+)\.(\d+)\.(\d+) <(\d+)$/u;

export function supportedNode(
  version: string = process.versions.node,
  range: string = requiredNode
): boolean {
  const parsedRange = RANGE_PATTERN.exec(range);
  if (!parsedRange) throw new Error(`Unsupported package.json Node range: ${range}`);
  const [minimumMajor, minimumMinor, minimumPatch, maximumMajor] = parsedRange.slice(1).map(Number);
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/u.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return (
    major < maximumMajor &&
    (major > minimumMajor ||
      (major === minimumMajor &&
        (minor > minimumMinor || (minor === minimumMinor && patch >= minimumPatch))))
  );
}

export function unsupportedNodeMessage(
  version: string = process.versions.node,
  range: string = requiredNode
): string {
  const normalized = version.startsWith('v') ? version : `v${version}`;
  return [
    `Uimori는 Node.js ${range} 버전이 필요해요. 현재 실행 버전: ${normalized}`,
    '지원하지 않는 Node.js 버전에서는 내장 fetch/undici 및 SQLite 런타임 불일치로 프로바이더 연결 오류(TRANSPORT_ERROR) 등이 발생할 수 있어요.',
    'Node.js 26.13.0 이상(26.x)을 설치한 뒤 `npm ci` 후 다시 실행해 주세요.',
  ].join('\n');
}

export function assertSupportedNode(
  version: string = process.versions.node,
  range: string = requiredNode
): void {
  if (!supportedNode(version, range)) {
    throw new Error(unsupportedNodeMessage(version, range));
  }
}
