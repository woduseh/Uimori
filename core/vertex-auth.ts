import { createSign } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { ProviderContractError } from './provider-errors.js';
import { providerFetch, readProviderBody, transportCauseCode } from './provider-fetch.js';

export const GOOGLE_CLOUD_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
export const DEFAULT_GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';
export const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
export const TOKEN_REQUEST_TIMEOUT_MS = 30_000;

const MAX_CREDENTIAL_FILE_BYTES = 64 * 1024;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_ACCESS_TOKEN_LENGTH = 16_384;
const MAX_TOKEN_TTL_SECONDS = 86_400;
const MAX_JWT_LIFETIME_SECONDS = 3600;
const MAX_FILE_CLIENTS = 32;

const ALLOWED_GOOGLE_TOKEN_URIS = new Set([
  'https://oauth2.googleapis.com/token',
  'https://accounts.google.com/o/oauth2/token',
]);

export type GoogleServiceAccountCredentials = {
  type: 'service_account';
  client_email: string;
  private_key: string;
  private_key_id?: string;
  token_uri?: string;
  project_id?: string;
};

export type GoogleAuthorizedUserCredentials = {
  type: 'authorized_user';
  client_id: string;
  client_secret: string;
  refresh_token: string;
  token_uri?: string;
};

export type GoogleCredentials = GoogleServiceAccountCredentials | GoogleAuthorizedUserCredentials;

export type GoogleTokenClientOptions = {
  scope?: string;
  timeoutMs?: number;
  refreshBufferMs?: number;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
};

export function validateGoogleTokenUri(uri: unknown): string {
  if (uri === undefined) return DEFAULT_GOOGLE_TOKEN_URI;
  if (typeof uri !== 'string' || !uri) throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
  }
  const normalized = `${parsed.origin}${parsed.pathname}`;
  if (!ALLOWED_GOOGLE_TOKEN_URIS.has(normalized)) {
    throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
  }
  return normalized;
}

export function createServiceAccountJwt(
  credentials: GoogleServiceAccountCredentials,
  options?: { scope?: string; nowSeconds?: number; lifetimeSeconds?: number }
): string {
  if (
    credentials.type !== 'service_account' ||
    typeof credentials.client_email !== 'string' ||
    !credentials.client_email.includes('@') ||
    typeof credentials.private_key !== 'string' ||
    !credentials.private_key.includes('PRIVATE KEY')
  ) {
    throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
  }
  const tokenUri = validateGoogleTokenUri(credentials.token_uri);
  const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  const lifetimeSeconds = options?.lifetimeSeconds ?? MAX_JWT_LIFETIME_SECONDS;
  if (
    !Number.isSafeInteger(nowSeconds) ||
    nowSeconds < 0 ||
    !Number.isSafeInteger(lifetimeSeconds) ||
    lifetimeSeconds < 1 ||
    lifetimeSeconds > MAX_JWT_LIFETIME_SECONDS
  ) {
    throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
  }
  const header: Record<string, string> = { alg: 'RS256', typ: 'JWT' };
  if (typeof credentials.private_key_id === 'string' && credentials.private_key_id.trim()) {
    header.kid = credentials.private_key_id.trim();
  }
  const payload = {
    iss: credentials.client_email,
    scope: options?.scope ?? GOOGLE_CLOUD_SCOPE,
    aud: tokenUri,
    iat: nowSeconds,
    exp: nowSeconds + lifetimeSeconds,
  };
  const signingInput = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(
    JSON.stringify(payload)
  ).toString('base64url')}`;
  try {
    const signer = createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    const signature = signer.sign(credentials.private_key).toString('base64url');
    return `${signingInput}.${signature}`;
  } catch {
    throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
  }
}

function normalizeCredentials(value: unknown): {
  credentials: GoogleCredentials;
  tokenUri: string;
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
  }
  const candidate = value as Record<string, unknown>;
  const tokenUri = validateGoogleTokenUri(candidate.token_uri);
  if (candidate.type === 'service_account') {
    if (
      typeof candidate.client_email !== 'string' ||
      !candidate.client_email.includes('@') ||
      typeof candidate.private_key !== 'string' ||
      !candidate.private_key.includes('PRIVATE KEY')
    ) {
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    }
    const privateKeyId =
      typeof candidate.private_key_id === 'string' && candidate.private_key_id.trim()
        ? candidate.private_key_id.trim()
        : undefined;
    return {
      credentials: {
        type: 'service_account',
        client_email: candidate.client_email,
        private_key: candidate.private_key,
        ...(privateKeyId ? { private_key_id: privateKeyId } : {}),
        token_uri: tokenUri,
      },
      tokenUri,
    };
  }
  if (candidate.type === 'authorized_user') {
    if (
      typeof candidate.client_id !== 'string' ||
      !candidate.client_id.trim() ||
      typeof candidate.client_secret !== 'string' ||
      !candidate.client_secret.trim() ||
      typeof candidate.refresh_token !== 'string' ||
      !candidate.refresh_token.trim()
    ) {
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    }
    return {
      credentials: {
        type: 'authorized_user',
        client_id: candidate.client_id,
        client_secret: candidate.client_secret,
        refresh_token: candidate.refresh_token,
        token_uri: tokenUri,
      },
      tokenUri,
    };
  }
  throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
}

type PendingExchange = {
  promise: Promise<string>;
  controller: AbortController;
  waiters: number;
};

export class GoogleTokenClient {
  private readonly credentials: GoogleCredentials;
  private readonly tokenUri: string;
  private readonly scope: string;
  private readonly timeoutMs: number;
  private readonly refreshBufferMs: number;
  private readonly now: () => number;
  private readonly fetchOverride?: typeof globalThis.fetch;
  private cached: { token: string; refreshAt: number } | undefined;
  private pending: PendingExchange | undefined;

  constructor(credentials: GoogleCredentials, options?: GoogleTokenClientOptions) {
    const normalized = normalizeCredentials(credentials);
    this.credentials = normalized.credentials;
    this.tokenUri = normalized.tokenUri;
    this.scope = options?.scope ?? GOOGLE_CLOUD_SCOPE;
    this.timeoutMs = options?.timeoutMs ?? TOKEN_REQUEST_TIMEOUT_MS;
    this.refreshBufferMs = options?.refreshBufferMs ?? TOKEN_REFRESH_BUFFER_MS;
    this.now = options?.now ?? (() => Date.now());
    this.fetchOverride = options?.fetch;
  }

  async getAccessToken(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw new ProviderContractError('CANCELLED');
    if (this.cached && this.now() < this.cached.refreshAt) {
      return this.cached.token;
    }
    let entry = this.pending;
    if (!entry) {
      const controller = new AbortController();
      const created: PendingExchange = {
        controller,
        waiters: 0,
        promise: Promise.resolve(''),
      };
      created.promise = this.exchangeToken(controller.signal).finally(() => {
        if (this.pending === created) this.pending = undefined;
      });
      created.promise.catch(() => undefined);
      this.pending = created;
      entry = created;
    }
    entry.waiters++;
    let settled = false;
    const release = (aborted: boolean) => {
      if (settled) return;
      settled = true;
      entry.waiters--;
      if (aborted && entry.waiters === 0) {
        if (this.pending === entry) this.pending = undefined;
        entry.controller.abort();
      }
    };
    const token = await new Promise<string>((resolve, reject) => {
      const onAbort = () => {
        release(true);
        reject(new ProviderContractError('CANCELLED'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (value) => {
          signal?.removeEventListener('abort', onAbort);
          release(false);
          resolve(value);
        },
        (error) => {
          signal?.removeEventListener('abort', onAbort);
          release(false);
          reject(error);
        }
      );
    });
    if (signal?.aborted) throw new ProviderContractError('CANCELLED');
    return token;
  }

  private async exchangeToken(abortSignal: AbortSignal): Promise<string> {
    const startedAt = this.now();
    const form =
      this.credentials.type === 'service_account'
        ? new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: createServiceAccountJwt(this.credentials, {
              scope: this.scope,
              nowSeconds: Math.floor(startedAt / 1000),
            }),
          })
        : new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: this.credentials.client_id,
            client_secret: this.credentials.client_secret,
            refresh_token: this.credentials.refresh_token,
          });
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = AbortSignal.any([abortSignal, timeout]);
    const fetchFn = this.fetchOverride ?? providerFetch;
    let response: Response;
    try {
      response = await fetchFn(this.tokenUri, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
        signal: requestSignal,
        redirect: 'error',
      });
    } catch (error) {
      if (!abortSignal.aborted) {
        const reason = timeout.aborted
          ? 'TIMEOUT'
          : (transportCauseCode(error) ?? 'TRANSPORT_ERROR');
        process.stderr.write(`PROVIDER_AUTH_FAILED vertex-gemini-v1 ${reason}\n`);
      }
      throw new ProviderContractError(abortSignal.aborted ? 'CANCELLED' : 'CREDENTIAL_UNAVAILABLE');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      process.stderr.write(`PROVIDER_AUTH_FAILED vertex-gemini-v1 HTTP_${response.status}\n`);
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    }
    let raw: Buffer;
    try {
      raw = await readProviderBody(response, requestSignal, MAX_TOKEN_RESPONSE_BYTES);
    } catch {
      throw new ProviderContractError(abortSignal.aborted ? 'CANCELLED' : 'CREDENTIAL_UNAVAILABLE');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    }
    const { access_token: token, expires_in: expiresIn } = parsed as {
      access_token?: unknown;
      expires_in?: unknown;
    };
    if (
      typeof token !== 'string' ||
      !token ||
      token.length > MAX_ACCESS_TOKEN_LENGTH ||
      /[\r\n\p{Cc}\s]/u.test(token)
    ) {
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    }
    if (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0) {
      const ttlMs = Math.min(expiresIn, MAX_TOKEN_TTL_SECONDS) * 1000;
      const refreshAt = startedAt + ttlMs - this.refreshBufferMs;
      this.cached = refreshAt > this.now() ? { token, refreshAt } : undefined;
    } else {
      this.cached = undefined;
    }
    return token;
  }
}

type FileClientEntry = {
  mtimeMs: number;
  size: number;
  client: GoogleTokenClient;
};

const fileClients = new Map<string, FileClientEntry>();

export async function vertexAccessToken(signal: AbortSignal): Promise<string> {
  const keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (!keyFile) throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
  if (signal.aborted) throw new ProviderContractError('CANCELLED');
  let stats: Awaited<ReturnType<typeof stat>>;
  try {
    stats = await stat(keyFile);
  } catch {
    fileClients.delete(keyFile);
    throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
  }
  if (signal.aborted) throw new ProviderContractError('CANCELLED');
  if (!stats.isFile() || stats.size > MAX_CREDENTIAL_FILE_BYTES) {
    fileClients.delete(keyFile);
    throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
  }
  let entry = fileClients.get(keyFile);
  if (!entry || entry.mtimeMs !== stats.mtimeMs || entry.size !== stats.size) {
    let raw: Buffer;
    try {
      raw = await readFile(keyFile);
    } catch {
      fileClients.delete(keyFile);
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    }
    if (signal.aborted) throw new ProviderContractError('CANCELLED');
    if (raw.byteLength > MAX_CREDENTIAL_FILE_BYTES) {
      fileClients.delete(keyFile);
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    }
    let credentials: GoogleCredentials;
    try {
      credentials = normalizeCredentials(JSON.parse(raw.toString('utf8'))).credentials;
    } catch {
      fileClients.delete(keyFile);
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    }
    const client = new GoogleTokenClient(credentials);
    if (fileClients.size >= MAX_FILE_CLIENTS) fileClients.clear();
    entry = { mtimeMs: stats.mtimeMs, size: stats.size, client };
    fileClients.set(keyFile, entry);
  }
  const token = await entry.client.getAccessToken(signal);
  if (signal.aborted) throw new ProviderContractError('CANCELLED');
  return token;
}
