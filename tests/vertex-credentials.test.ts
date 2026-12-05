import { afterEach, expect, test, vi } from 'vitest';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { VertexCredentialStore } from '../server/providers/vertex-credentials.js';
import { createApp, type App } from '../server/app.js';
import {
  createServiceAccountJwt,
  DEFAULT_GOOGLE_TOKEN_URI,
  GOOGLE_CLOUD_SCOPE,
  GoogleTokenClient,
  validateGoogleTokenUri,
  vertexAccessToken,
} from '../core/vertex-auth.js';
import { ProviderContractError } from '../core/provider-errors.js';

const owned: { path: string; store?: Store; app?: App }[] = [];
const keyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const account = {
  type: 'service_account' as const,
  project_id: 'synthetic-project',
  client_email: 'synthetic@synthetic-project.iam.gserviceaccount.com',
  private_key: keyPair.privateKey,
  token_uri: DEFAULT_GOOGLE_TOKEN_URI,
};
const endpoint =
  'https://aiplatform.googleapis.com/v1/projects/synthetic-project/locations/global/publishers/google/models';
const originalGacEnv = process.env.GOOGLE_APPLICATION_CREDENTIALS;

function database() {
  const path = mkdtempSync(join(tmpdir(), 'uimori-vertex-db-'));
  const store = new Store(join(path, 'app.sqlite'));
  owned.push({ path, store });
  return store;
}

function tokenResponse(accessToken: string, expiresIn = 3600) {
  return new Response(
    JSON.stringify({ access_token: accessToken, expires_in: expiresIn, token_type: 'Bearer' }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalGacEnv === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  else process.env.GOOGLE_APPLICATION_CREDENTIALS = originalGacEnv;
  for (const item of owned.splice(0)) {
    if (item.app) await item.app.close();
    else item.store?.close();
    rmSync(item.path, { recursive: true, force: true });
  }
});

test('saved service account lives in SQLite and survives reopening without network', async () => {
  const path = mkdtempSync(join(tmpdir(), 'uimori-vertex-http-'));
  let app = await createApp({ dbPath: join(path, 'app.sqlite'), buildId: 'test', testMode: true });
  const entry = { path, app };
  owned.push(entry);
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network'));
  const upload = await app.inject({
    method: 'POST',
    url: '/api/provider-management/vertex-credentials/validate',
    payload: { serviceAccount: account },
  });
  expect(upload.statusCode, upload.body).toBe(200);
  expect(upload.body).not.toContain('PRIVATE KEY');
  expect(upload.json()).toEqual({
    projectId: account.project_id,
    clientEmail: account.client_email,
  });
  const saved = await app.inject({
    method: 'POST',
    url: '/api/connections',
    payload: {
      title: 'Vertex',
      protocol: 'vertex-gemini-v1',
      endpoint,
      serviceAccount: account,
      enabled: true,
    },
  });
  expect(saved.statusCode, saved.body).toBe(200);
  const reference = saved.json().credentialRef;
  expect(reference).toMatch(/^UIMORI_PROVIDER_VERTEX_FILE_[A-F0-9]{32}$/);
  expect(saved.body).not.toContain('PRIVATE KEY');
  expect(JSON.parse(app.store.credentials.get(reference)!).private_key).toBe(account.private_key);
  expect((await app.inject('/api/library')).body).not.toContain('PRIVATE KEY');
  await app.close();
  app = await createApp({ dbPath: join(path, 'app.sqlite'), buildId: 'test', testMode: true });
  entry.app = app;
  const reopened = (await app.inject('/api/library'))
    .json()
    .connections.find((item: { id: string }) => item.id === saved.json().id);
  expect(reopened.credentialRef).toBe(reference);
  expect(network).not.toHaveBeenCalled();
});

test('OAuth signs RS256 JWT with registered account, validates project and respects abort', async () => {
  const db = database();
  const keys = new VertexCredentialStore(db.db);
  const ref = db.product.connection({
    title: 'Vertex',
    protocol: 'vertex-gemini-v1',
    endpoint,
    serviceAccount: account,
    enabled: true,
  }).credentialRef!;
  const connection = {
    id: 'vertex',
    protocol: 'vertex-gemini-v1' as const,
    endpoint,
    credentialRef: ref,
  };
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    capturedUrl = String(input);
    capturedInit = init;
    return tokenResponse('synthetic-token', 3600);
  });

  expect(await keys.accessToken(connection, new AbortController().signal)).toBe('synthetic-token');
  expect(capturedUrl).toBe(DEFAULT_GOOGLE_TOKEN_URI);
  expect(capturedInit?.method).toBe('POST');
  expect(capturedInit?.redirect).toBe('error');

  const params = new URLSearchParams(String(capturedInit?.body ?? ''));
  expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
  const assertion = params.get('assertion') ?? '';
  const [headerPart, payloadPart, signaturePart] = assertion.split('.');
  expect(signaturePart).toBeTruthy();
  const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
  expect(payload).toMatchObject({
    iss: account.client_email,
    scope: GOOGLE_CLOUD_SCOPE,
    aud: DEFAULT_GOOGLE_TOKEN_URI,
  });
  expect(payload.exp - payload.iat).toBe(3600);
  expect(
    createVerify('RSA-SHA256')
      .update(`${headerPart}.${payloadPart}`)
      .end()
      .verify(keyPair.publicKey, signaturePart, 'base64url')
  ).toBe(true);

  expect(await keys.accessToken(connection, new AbortController().signal)).toBe('synthetic-token');
  await expect(
    keys.resolve(
      ref,
      { ...connection, endpoint: endpoint.replace('synthetic-project', 'different') },
      new AbortController().signal
    )
  ).rejects.toThrow();
  await expect(keys.resolve(ref, connection, AbortSignal.abort())).rejects.toThrow('CANCELLED');
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

test('createServiceAccountJwt includes optional kid and verifies with ephemeral RSA keypair', () => {
  const jwt = createServiceAccountJwt(
    { ...account, private_key_id: 'key-id-42' },
    { nowSeconds: 1_700_000_000, lifetimeSeconds: 1800 }
  );
  const parts = jwt.split('.');
  expect(parts).toHaveLength(3);
  const [encodedHeader, encodedPayload, encodedSig] = parts;
  expect(JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'))).toEqual({
    alg: 'RS256',
    typ: 'JWT',
    kid: 'key-id-42',
  });
  expect(JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'))).toEqual({
    iss: account.client_email,
    scope: GOOGLE_CLOUD_SCOPE,
    aud: DEFAULT_GOOGLE_TOKEN_URI,
    iat: 1_700_000_000,
    exp: 1_700_001_800,
  });
  expect(
    createVerify('RSA-SHA256')
      .update(`${encodedHeader}.${encodedPayload}`)
      .end()
      .verify(keyPair.publicKey, encodedSig, 'base64url')
  ).toBe(true);
});

test('GoogleTokenClient caches tokens, refreshes at expiry buffer, deduplicates concurrent calls and handles aborts', async () => {
  let currentTime = 1_700_000_000_000;
  let calls = 0;
  const mockFetch: typeof globalThis.fetch = async () => {
    calls++;
    return tokenResponse(`token-${calls}`, 3600);
  };
  const client = new GoogleTokenClient(account, {
    now: () => currentTime,
    fetch: mockFetch,
  });

  expect(await client.getAccessToken()).toBe('token-1');
  currentTime += 54 * 60 * 1000;
  expect(await client.getAccessToken()).toBe('token-1');
  expect(calls).toBe(1);

  currentTime += 60 * 1000;
  expect(await client.getAccessToken()).toBe('token-2');
  expect(calls).toBe(2);

  let releaseInFlight!: () => void;
  let observedSignal: AbortSignal | undefined;
  let concurrentCalls = 0;
  const slowClient = new GoogleTokenClient(account, {
    now: () => currentTime,
    fetch: async (_url, init) => {
      concurrentCalls++;
      observedSignal = init?.signal ?? undefined;
      await new Promise<void>((resolve, reject) => {
        releaseInFlight = resolve;
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      return tokenResponse('shared-token', 3600);
    },
  });

  const abortA = new AbortController();
  const abortB = new AbortController();
  const promiseA = slowClient.getAccessToken(abortA.signal);
  const promiseB = slowClient.getAccessToken(abortB.signal);
  expect(concurrentCalls).toBe(1);
  abortA.abort();
  await expect(promiseA).rejects.toThrow('CANCELLED');
  expect(observedSignal?.aborted).toBe(false);
  releaseInFlight();
  expect(await promiseB).toBe('shared-token');
  expect(concurrentCalls).toBe(1);

  let soleSignal: AbortSignal | undefined;
  const abortableClient = new GoogleTokenClient(account, {
    fetch: async (_url, init) => {
      soleSignal = init?.signal ?? undefined;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  });
  const soleAbort = new AbortController();
  const pendingSole = abortableClient.getAccessToken(soleAbort.signal);
  soleAbort.abort();
  await expect(pendingSole).rejects.toThrow('CANCELLED');
  expect(soleSignal?.aborted).toBe(true);

  let attempt = 0;
  const recoveryClient = new GoogleTokenClient(account, {
    fetch: async (_url, init) => {
      attempt++;
      if (attempt === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }
      return tokenResponse('recovered-token', 3600);
    },
  });
  const firstAbort = new AbortController();
  const firstCall = recoveryClient.getAccessToken(firstAbort.signal);
  firstAbort.abort();
  const immediateNextCall = recoveryClient.getAccessToken(new AbortController().signal);
  await expect(firstCall).rejects.toThrow('CANCELLED');
  expect(await immediateNextCall).toBe('recovered-token');
  expect(attempt).toBe(2);
});

test('error paths sanitize failures and never leak private key, assertion or secret tokens', async () => {
  const secretMarker = 'SUPER_SECRET_KEY_MATERIAL_98765';
  const brokenKeyClient = new GoogleTokenClient({
    ...account,
    private_key: `-----BEGIN PRIVATE KEY-----\n${secretMarker}\n-----END PRIVATE KEY-----`,
  });
  const signError = await brokenKeyClient.getAccessToken().catch((err: unknown) => err);
  expect(signError).toBeInstanceOf(ProviderContractError);
  expect((signError as ProviderContractError).code).toBe('CREDENTIAL_UNAVAILABLE');
  expect(`${String(signError)} ${(signError as Error).stack ?? ''}`).not.toContain(secretMarker);

  const leakBodyClient = new GoogleTokenClient(account, {
    fetch: async (_url, init) =>
      new Response(
        JSON.stringify({
          error: 'invalid_grant',
          echoedAssertion: String(init?.body ?? ''),
          secret: secretMarker,
        }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      ),
  });
  const httpError = await leakBodyClient.getAccessToken().catch((err: unknown) => err);
  expect(httpError).toBeInstanceOf(ProviderContractError);
  expect((httpError as ProviderContractError).code).toBe('CREDENTIAL_UNAVAILABLE');
  const httpErrorText = `${String(httpError)} ${(httpError as Error).stack ?? ''}`;
  expect(httpErrorText).not.toContain(secretMarker);
  expect(httpErrorText).not.toContain('invalid_grant');
  expect(httpErrorText).not.toContain('PRIVATE KEY');

  const networkErrorClient = new GoogleTokenClient(account, {
    fetch: async () => {
      throw new Error(`socket failed with ${secretMarker}`);
    },
  });
  const netErr = await networkErrorClient.getAccessToken().catch((err: unknown) => err);
  expect(netErr).toBeInstanceOf(ProviderContractError);
  expect((netErr as ProviderContractError).code).toBe('CREDENTIAL_UNAVAILABLE');
  expect(String(netErr)).not.toContain(secretMarker);

  for (const badResponse of [
    () => new Response(JSON.stringify({ access_token: 'bad\r\nheader', expires_in: 3600 })),
    () => new Response(JSON.stringify({ access_token: '' })),
    () => new Response('not json', { status: 200 }),
    () => new Response('x'.repeat(65 * 1024), { status: 200 }),
  ]) {
    const client = new GoogleTokenClient(account, { fetch: async () => badResponse() });
    await expect(client.getAccessToken()).rejects.toThrow('CREDENTIAL_UNAVAILABLE');
  }
});

test('strict token_uri validation blocks SSRF URLs across core auth and upload API', async () => {
  expect(validateGoogleTokenUri(undefined)).toBe('https://oauth2.googleapis.com/token');
  expect(validateGoogleTokenUri('https://oauth2.googleapis.com/token')).toBe(
    'https://oauth2.googleapis.com/token'
  );
  expect(validateGoogleTokenUri('https://accounts.google.com/o/oauth2/token')).toBe(
    'https://accounts.google.com/o/oauth2/token'
  );

  const maliciousUris = [
    '',
    'http://oauth2.googleapis.com/token',
    'https://169.254.169.254/latest/meta-data/',
    'https://127.0.0.1/token',
    'https://localhost/token',
    'https://oauth2.googleapis.com.evil.example/token',
    'https://user:pass@oauth2.googleapis.com/token',
    'https://oauth2.googleapis.com:8443/token',
    'https://oauth2.googleapis.com/token?foo=bar',
    'https://oauth2.googleapis.com/token#frag',
    'https://oauth2.googleapis.com/other',
    'file:///etc/passwd',
  ];

  for (const uri of maliciousUris) {
    expect(() => validateGoogleTokenUri(uri)).toThrow('CREDENTIAL_UNAVAILABLE');
    expect(() => new GoogleTokenClient({ ...account, token_uri: uri })).toThrow(
      'CREDENTIAL_UNAVAILABLE'
    );
    expect(() => createServiceAccountJwt({ ...account, token_uri: uri })).toThrow(
      'CREDENTIAL_UNAVAILABLE'
    );
  }

  const path = mkdtempSync(join(tmpdir(), 'uimori-vertex-ssrf-'));
  const app = await createApp({
    dbPath: join(path, 'app.sqlite'),
    buildId: 'test',
    testMode: true,
  });
  owned.push({ path, app });
  for (const uri of [
    'http://oauth2.googleapis.com/token',
    'https://169.254.169.254/latest/meta-data/',
    'https://evil.example/token',
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/provider-management/vertex-credentials/validate',
      payload: { serviceAccount: { ...account, token_uri: uri } },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('VERTEX_SERVICE_ACCOUNT_INVALID');
  }
});

test('GOOGLE_APPLICATION_CREDENTIALS supports service_account, authorized_user and file rotation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-vertex-adc-'));
  owned.push({ path: dir });
  const credPath = join(dir, 'adc.json');

  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  await expect(vertexAccessToken(new AbortController().signal)).rejects.toThrow(
    'CREDENTIAL_UNAVAILABLE'
  );

  writeFileSync(credPath, JSON.stringify(account), 'utf8');
  process.env.GOOGLE_APPLICATION_CREDENTIALS = credPath;

  let calls = 0;
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    calls++;
    expect(String(url)).toBe(DEFAULT_GOOGLE_TOKEN_URI);
    const body = new URLSearchParams(String(init?.body ?? ''));
    if (body.get('grant_type') === 'refresh_token') {
      expect(body.get('client_id')).toBe('adc-client-id');
      expect(body.get('client_secret')).toBe('adc-client-secret');
      expect(body.get('refresh_token')).toBe('adc-refresh-token');
      return tokenResponse('authorized-user-token', 3600);
    }
    expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    return tokenResponse(`sa-token-${calls}`, 3600);
  });

  expect(await vertexAccessToken(new AbortController().signal)).toBe('sa-token-1');
  expect(await vertexAccessToken(new AbortController().signal)).toBe('sa-token-1');
  expect(fetchSpy).toHaveBeenCalledTimes(1);

  writeFileSync(
    credPath,
    JSON.stringify({
      type: 'authorized_user',
      client_id: 'adc-client-id',
      client_secret: 'adc-client-secret',
      refresh_token: 'adc-refresh-token',
    }),
    'utf8'
  );
  const bumped = new Date(Date.now() + 5_000);
  utimesSync(credPath, bumped, bumped);

  expect(await vertexAccessToken(new AbortController().signal)).toBe('authorized-user-token');
  expect(fetchSpy).toHaveBeenCalledTimes(2);

  writeFileSync(
    credPath,
    JSON.stringify({ ...account, token_uri: 'https://evil.example/token' }),
    'utf8'
  );
  const bumpedAgain = new Date(Date.now() + 10_000);
  utimesSync(credPath, bumpedAgain, bumpedAgain);
  await expect(vertexAccessToken(new AbortController().signal)).rejects.toThrow(
    'CREDENTIAL_UNAVAILABLE'
  );
  expect(fetchSpy).toHaveBeenCalledTimes(2);
});

test('direct connection saves reject missing or mismatched saved Vertex accounts', () => {
  const store = database();
  const input = { title: 'Vertex', protocol: 'vertex-gemini-v1', endpoint, enabled: true };
  const missing = 'UIMORI_PROVIDER_VERTEX_FILE_' + 'A'.repeat(32);
  expect(() => store.product.connection({ ...input, credentialRef: missing })).toThrow(
    'VERTEX_SERVICE_ACCOUNT_MISSING'
  );
  expect(store.product.all('connection')).toEqual([]);

  const saved = store.product.connection({ ...input, serviceAccount: account });
  expect(() =>
    store.product.connection(
      {
        ...input,
        endpoint: endpoint.replace('synthetic-project', 'different'),
        credentialRef: saved.credentialRef,
        expectedRevision: saved.revision,
      },
      saved.id
    )
  ).toThrow('VERTEX_PROJECT_MISMATCH');
  expect(store.product.stored('connection', saved.id)).toEqual(saved);
  expect(JSON.parse(store.credentials.get(saved.credentialRef!)!).private_key).toBe(
    account.private_key
  );
});

test('validating a draft and failing to save never persists its service account', async () => {
  const path = mkdtempSync(join(tmpdir(), 'uimori-vertex-draft-'));
  const app = await createApp({
    dbPath: join(path, 'app.sqlite'),
    buildId: 'test',
    testMode: true,
  });
  owned.push({ path, app });
  const vertexRows = () =>
    app.store.db
      .prepare("SELECT id FROM credentials WHERE id LIKE 'UIMORI_PROVIDER_VERTEX_FILE_%'")
      .all();
  const validate = await app.inject({
    method: 'POST',
    url: '/api/provider-management/vertex-credentials/validate',
    payload: { serviceAccount: account },
  });
  expect(validate.statusCode, validate.body).toBe(200);
  expect(validate.json()).toEqual({
    projectId: account.project_id,
    clientEmail: account.client_email,
  });
  expect(vertexRows()).toEqual([]);
  const failed = await app.inject({
    method: 'POST',
    url: '/api/connections',
    payload: {
      title: 'Vertex',
      protocol: 'vertex-gemini-v1',
      endpoint: endpoint.replace('synthetic-project', 'different'),
      serviceAccount: account,
      enabled: true,
    },
  });
  expect(failed.statusCode).toBe(400);
  expect(vertexRows()).toEqual([]);
  expect(app.store.product.all('connection')).toEqual([]);

  for (const invalid of [
    {
      title: 'Other provider',
      protocol: 'openai-chat-v1',
      endpoint: 'https://example.invalid/v1',
      serviceAccount: account,
    },
    {
      title: 'Vertex',
      protocol: 'vertex-gemini-v1',
      endpoint,
      serviceAccount: { ...account, private_key: account.private_key + 'X'.repeat(64 * 1024) },
    },
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/connections',
      payload: invalid,
    });
    expect(response.statusCode).toBe(400);
    expect(vertexRows()).toEqual([]);
    expect(app.store.product.all('connection')).toEqual([]);
  }

  app.store.db.exec(`CREATE TEMP TRIGGER fail_vertex_write BEFORE INSERT ON credentials
    WHEN NEW.id GLOB 'UIMORI_PROVIDER_VERTEX_FILE_*'
    BEGIN SELECT RAISE(ABORT, 'simulated credential write failure'); END`);
  const writeFailure = await app.inject({
    method: 'POST',
    url: '/api/connections',
    payload: {
      title: 'Vertex',
      protocol: 'vertex-gemini-v1',
      endpoint,
      serviceAccount: account,
      enabled: true,
    },
  });
  expect(writeFailure.statusCode).toBe(500);
  expect(vertexRows()).toEqual([]);
  expect(app.store.product.all('connection')).toEqual([]);
});

test('replacement is atomic and preserves the previous shared service account', async () => {
  const path = mkdtempSync(join(tmpdir(), 'uimori-vertex-replace-'));
  const app = await createApp({
    dbPath: join(path, 'app.sqlite'),
    buildId: 'test',
    testMode: true,
  });
  owned.push({ path, app });
  const input = { title: 'Vertex', protocol: 'vertex-gemini-v1', endpoint, enabled: true };
  const first = await app.inject({
    method: 'POST',
    url: '/api/connections',
    payload: { ...input, serviceAccount: account },
  });
  expect(first.statusCode, first.body).toBe(200);
  const original = first.json();
  const shared = await app.inject({
    method: 'POST',
    url: '/api/connections',
    payload: { ...input, credentialRef: original.credentialRef },
  });
  expect(shared.statusCode, shared.body).toBe(200);
  const replacement = {
    ...account,
    client_email: 'replacement@synthetic-project.iam.gserviceaccount.com',
  };
  const update = { ...input, serviceAccount: replacement, expectedRevision: original.revision };
  const conflict = await app.inject({
    method: 'PUT',
    url: `/api/connections/${original.id}`,
    payload: { ...update, expectedRevision: original.revision + 1 },
  });
  expect(conflict.statusCode).toBe(409);
  expect(
    app.store.db
      .prepare("SELECT id FROM credentials WHERE id LIKE 'UIMORI_PROVIDER_VERTEX_FILE_%'")
      .all()
  ).toHaveLength(1);
  const saved = await app.inject({
    method: 'PUT',
    url: `/api/connections/${original.id}`,
    payload: update,
  });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json().credentialRef).not.toBe(original.credentialRef);
  expect(JSON.parse(app.store.credentials.get(saved.json().credentialRef)!).client_email).toBe(
    replacement.client_email
  );
  expect(JSON.parse(app.store.credentials.get(original.credentialRef)!).client_email).toBe(
    account.client_email
  );
  expect(app.store.product.stored('connection', shared.json().id)).toMatchObject({
    credentialRef: original.credentialRef,
  });
});

test('logs secret-free PROVIDER_AUTH_FAILED reasons on Vertex token exchange errors', async () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const client = new GoogleTokenClient(
    {
      type: 'service_account',
      client_email: 'secret-sa@demo-project.iam.gserviceaccount.com',
      private_key: keyPair.privateKey,
    },
    {
      fetch: async () => new Response('{"error":"invalid_grant"}', { status: 400 }),
    }
  );
  await expect(client.getAccessToken()).rejects.toMatchObject({ code: 'CREDENTIAL_UNAVAILABLE' });
  const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
  expect(logged).toContain('PROVIDER_AUTH_FAILED vertex-gemini-v1 HTTP_400');
  expect(logged).not.toContain('secret-sa@');
  expect(logged).not.toContain('PRIVATE KEY');
});
