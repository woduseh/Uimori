import metadata from '../package.json' with { type: 'json' };

export const requiredNode = metadata.engines.node;
const range = /^>=(\d+)\.(\d+)\.(\d+) <(\d+)$/u.exec(requiredNode);
if (!range) throw new Error(`Unsupported package.json Node range: ${requiredNode}`);
const [minimumMajor, minimumMinor, minimumPatch, maximumMajor] = range.slice(1).map(Number);

export function supportedNode(version = process.versions.node) {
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

export function unsupportedNodeMessage(version = process.versions.node) {
  const normalized = version.startsWith('v') ? version : `v${version}`;
  return [
    `Uimori는 Node.js ${requiredNode} 버전이 필요해요. 현재 실행 버전: ${normalized}`,
    '지원하지 않는 Node.js 버전에서는 내장 fetch/undici 및 SQLite 런타임 불일치로 프로바이더 연결 오류(TRANSPORT_ERROR) 등이 발생할 수 있어요.',
    'Node.js 26.13.0 이상(26.x)을 설치한 뒤 `npm ci` 후 다시 실행해 주세요.',
  ].join('\n');
}

export function assertSupportedNode(version = process.versions.node) {
  if (!supportedNode(version)) {
    throw new Error(unsupportedNodeMessage(version));
  }
}
