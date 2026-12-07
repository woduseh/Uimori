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
  route?: string;
  url?: string;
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

function matchesApiPathname(pathname: string): boolean {
  const lower = pathname.replace(/\/+/gu, '/').toLowerCase();
  return lower === '/api' || lower.startsWith('/api/');
}

function isApiPath(route?: string, rawUrl?: string): boolean {
  if (route !== undefined && matchesApiPathname(route)) return true;
  if (!rawUrl || !rawUrl.startsWith('/')) return true;
  let pathname: string;
  try {
    pathname = new URL(rawUrl.replace(/^\/+/u, '/'), 'http://localhost').pathname;
  } catch {
    return true;
  }
  if (matchesApiPathname(pathname)) return true;
  try {
    const decoded = decodeURIComponent(pathname).replace(/^\/+/u, '/');
    const resolved = new URL(decoded, 'http://localhost').pathname;
    if (matchesApiPathname(resolved)) return true;
  } catch {
    return true;
  }
  return false;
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
  if (policy.publicOrigin ? url.host !== policy.publicHost : !loopbackNames.has(url.hostname)) {
    return 'Request host denied';
  }
  const origin = request.headers.origin;
  const expected = policy.publicOrigin ?? `http://${host}`;
  if (origin !== undefined && origin !== expected) return 'Cross-origin access denied';
  if (policy.publicOrigin) {
    // Allow safe cross-site top-level document navigations to the SPA shell (e.g. Android Chrome
    // WebAPK/PWA launches from the OS launcher send Sec-Fetch-Site: cross-site with navigate/document).
    // API endpoints, subresources, iframes, and mutations remain blocked.
    const topLevelDocumentNavigation =
      (request.method === 'GET' || request.method === 'HEAD') &&
      request.headers['sec-fetch-mode'] === 'navigate' &&
      request.headers['sec-fetch-dest'] === 'document' &&
      request.url !== undefined &&
      !isApiPath(request.route, request.url);
    if (request.headers['sec-fetch-site'] === 'cross-site' && !topLevelDocumentNavigation)
      return 'Cross-site access denied';
    const cliCall =
      request.route === MCP_ROUTE && origin === undefined && request.headers.cookie === undefined;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && origin !== expected && !cliCall)
      return 'Request origin required';
  }
}
