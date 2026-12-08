import { isIP } from 'node:net';

export type NetworkPolicy = { publicOrigin?: string; publicHost?: string };
const loopbackNames = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function networkPolicy(options: {
  publicOrigin?: string;
  accessToken?: string;
  testMode?: boolean;
}): NetworkPolicy {
  if (options.publicOrigin === undefined) return {};
  let url: URL;
  try {
    url = new URL(options.publicOrigin);
  } catch {
    throw new Error('UIMORI_PUBLIC_ORIGIN must be one HTTPS origin.');
  }
  if (
    !/^https:\/\/[^/?#\\\s]+\/?$/iu.test(options.publicOrigin) ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !url.hostname ||
    url.port === '0'
  ) {
    throw new Error(
      'UIMORI_PUBLIC_ORIGIN must be one HTTPS origin without credentials, path, query or fragment.'
    );
  }
  const token = options.accessToken;
  if (!token || token.length < 32 || token.length > 1000 || /\s/u.test(token)) {
    throw new Error(
      'Self-host mode requires UIMORI_ACCESS_TOKEN with 32–1000 non-whitespace characters.'
    );
  }
  if (options.testMode) throw new Error('UIMORI_TEST_MODE is unavailable in self-host mode.');
  return { publicOrigin: url.origin, publicHost: url.host };
}

export function mcpToken(value: string | undefined, accessToken?: string): string | undefined {
  if (!value) return undefined;
  if (!/^[!-~]{32,1000}$/u.test(value))
    throw new Error('UIMORI_MCP_TOKEN must contain 32–1000 visible ASCII characters.');
  if (value === accessToken)
    throw new Error('UIMORI_MCP_TOKEN must differ from UIMORI_ACCESS_TOKEN.');
  return value;
}

export function listenAddress(
  env: NodeJS.ProcessEnv,
  policy: NetworkPolicy
): { host: string; port: number } {
  const host = env.UIMORI_HOST ?? '127.0.0.1';
  if (host !== 'localhost' && !isIP(host))
    throw new Error('UIMORI_HOST must be an IP address or localhost.');
  if (!policy.publicOrigin && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error(
      'A non-loopback UIMORI_HOST requires self-host mode with UIMORI_PUBLIC_ORIGIN and UIMORI_ACCESS_TOKEN.'
    );
  }
  const raw = env.UIMORI_PORT ?? '4310';
  const port = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error('Invalid UIMORI_PORT');
  return { host, port };
}

export type BrowserRequest = {
  method: string;
  url?: string;
  route?: string;
  remoteAddress?: string;
  headers: {
    host?: string;
    origin?: string;
    cookie?: string;
    'sec-fetch-site'?: string;
    'sec-fetch-mode'?: string;
    'sec-fetch-dest'?: string;
  };
};

export const MCP_ROUTE = '/api/mcp';
export const ACP_INTERNAL_MCP_ROUTE = '/api/acp/mcp';

export function isLoopbackAddress(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function isApiPath(path: string): boolean {
  const collapsed = `/${path.replace(/^\/+/u, '')}`;
  let resolved: string;
  try {
    resolved = new URL(collapsed, 'https://uimori.invalid').pathname.toLowerCase();
  } catch {
    return true;
  }
  const normalized = collapsed.toLowerCase();
  return (
    normalized === '/api' ||
    normalized.startsWith('/api/') ||
    resolved === '/api' ||
    resolved.startsWith('/api/')
  );
}

// Android Chrome PWA (WebAPK) and external app intents tag initial top-level
// document navigations as cross-site; keep API and non-document loads isolated.
function crossSiteDocumentNavigation(request: BrowserRequest): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  if (request.headers['sec-fetch-mode'] !== 'navigate') return false;
  if (request.headers['sec-fetch-dest'] !== 'document') return false;
  if (!request.url || !request.url.startsWith('/')) return false;
  const rawPath = request.url.split('?')[0] ?? '';
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  if (isApiPath(rawPath) || isApiPath(decoded)) return false;
  if (request.route !== undefined && isApiPath(request.route)) return false;
  return true;
}

export function deniedBrowserRequest(
  policy: NetworkPolicy,
  request: BrowserRequest
): string | undefined {
  const host = request.headers.host;
  if (!host || /[\s\\/@?#%,]/u.test(host)) return 'Invalid request host';
  let url: URL;
  try {
    url = new URL(`${policy.publicOrigin ? 'https' : 'http'}://${host}`);
  } catch {
    return 'Invalid request host';
  }
  if (request.route === ACP_INTERNAL_MCP_ROUTE) {
    if (
      !loopbackNames.has(url.hostname) ||
      (request.remoteAddress !== undefined && !isLoopbackAddress(request.remoteAddress)) ||
      request.headers.origin !== undefined ||
      request.headers.cookie !== undefined ||
      request.headers['sec-fetch-site'] !== undefined
    ) {
      return 'Internal MCP access denied';
    }
    return undefined;
  }
  if (policy.publicOrigin ? url.host !== policy.publicHost : !loopbackNames.has(url.hostname)) {
    return 'Request host denied';
  }
  const origin = request.headers.origin;
  const expected = policy.publicOrigin ?? `http://${host}`;
  if (origin !== undefined && origin !== expected) return 'Cross-origin access denied';
  if (policy.publicOrigin) {
    if (request.headers['sec-fetch-site'] === 'cross-site' && !crossSiteDocumentNavigation(request))
      return 'Cross-site access denied';
    const cliCall =
      request.route === MCP_ROUTE && origin === undefined && request.headers.cookie === undefined;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && origin !== expected && !cliCall)
      return 'Request origin required';
  }
}
