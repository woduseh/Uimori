import { afterEach, expect, test } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AccessSessionRateLimitError,
  AccessSessions,
  DEFAULT_MAX_ACCESS_SESSIONS,
  SESSION_TOUCH_INTERVAL_MS,
} from '../server/access-session.js';
import { createApp } from '../server/app.js';
import { createCanonicalSchema, initCredentialsSchema } from '../server/db/schema-ddl.js';
import { runOracleSmoke } from '../scripts/oracle-smoke.mjs';
import { controlMaintenance } from '../scripts/oracle-host-control.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const databases: DatabaseSync[] = [];
function fixture(accessToken = 'test-only-key'.repeat(4)) {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  initCredentialsSchema(db);
  let now = 1_700_000_000_000;
  const options = { accessToken, publicOrigin: 'https://workspace.example', now: () => now };
  return {
    db,
    options,
    sessions: new AccessSessions(db, options),
    time(value: number) {
      now = value;
    },
  };
}
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

test('active devices slide their 400-day expiry and expire after 400 idle days', () => {
  const f = fixture();
  const cookie = f.sessions.login(f.options.accessToken).cookie;
  expect(cookie).toContain('HttpOnly; SameSite=Strict');
  expect(cookie).toContain('Secure');
  const start = f.options.now();
  f.time(start + 200 * DAY_MS);
  expect(f.sessions.authenticated(cookie)).toBe(true);
  expect(f.sessions.renew(cookie)).toContain('Max-Age=34560000');
  expect(f.db.prepare('SELECT count(*) AS n FROM access_sessions').get()!.n).toBe(1);
  f.time(start + 500 * DAY_MS);
  expect(f.sessions.authenticated(cookie)).toBe(true);
  f.time(start + 901 * DAY_MS);
  expect(f.sessions.authenticated(cookie)).toBe(false);
  expect(f.db.prepare('SELECT count(*) AS n FROM access_sessions').get()!.n).toBe(0);
});
test('logout affects only the selected device; changing the access token revokes all old devices', () => {
  const f = fixture();
  const a = f.sessions.login(f.options.accessToken).cookie;
  const b = f.sessions.login(f.options.accessToken).cookie;
  f.sessions.logout(a);
  expect(f.sessions.authenticated(a)).toBe(false);
  expect(f.sessions.authenticated(b)).toBe(true);
  expect(
    new AccessSessions(f.db, { ...f.options, accessToken: 'new-test-only-key' }).authenticated(b)
  ).toBe(false);
});
test('a logged-in device survives database reopen within 400 days and can still be revoked', () => {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-access-reopen-'));
  const path = join(directory, 'sessions.sqlite');
  let db = new DatabaseSync(path);
  try {
    initCredentialsSchema(db);
    const options = {
      accessToken: 'local-only-test-access-token'.repeat(2),
      publicOrigin: 'https://workspace.example',
      now: () => 1_700_000_000_000,
    };
    const cookie = new AccessSessions(db, options).login(options.accessToken).cookie;
    db.close();
    db = new DatabaseSync(path);
    const reopened = new AccessSessions(db, {
      ...options,
      now: () => 1_700_000_000_000 + 30 * DAY_MS,
    });
    expect(reopened.authenticated(cookie)).toBe(true);
    reopened.logout(cookie);
    expect(reopened.authenticated(cookie)).toBe(false);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
test('wrong credentials never create a session and repeated attempts briefly back off', () => {
  const f = fixture();
  for (let i = 0; i < 10; i++) expect(() => f.sessions.login('wrong')).toThrow();
  expect(() => f.sessions.login(f.options.accessToken)).toThrow();
  expect(f.db.prepare('SELECT count(*) AS n FROM access_sessions').get()!.n).toBe(0);
  f.time(f.options.now() + 60_001);
  expect(f.sessions.authenticated(f.sessions.login(f.options.accessToken).cookie)).toBe(true);
});

test('auth rate limiting is isolated per client key and endpoint surface', () => {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  initCredentialsSchema(db);
  let now = 1_700_000_000_000;
  const accessToken = 'access-token-isolation-'.repeat(2);
  const mcpToken = 'mcp-token-isolation-'.repeat(2);
  const sessions = new AccessSessions(db, {
    accessToken,
    mcpToken,
    publicOrigin: 'https://workspace.example',
    now: () => now,
  });

  // 10 MCP failures from client A block only client A on MCP
  for (let i = 0; i < 10; i++) {
    expect(() => sessions.authorizeMcp('Bearer wrong', '198.51.100.10')).toThrow(
      'MCP token rejected'
    );
  }
  expect(() => sessions.authorizeMcp(`Bearer ${mcpToken}`, '198.51.100.10')).toThrow(
    AccessSessionRateLimitError
  );
  // Client B on MCP and both clients on session remain unblocked
  expect(() => sessions.authorizeMcp(`Bearer ${mcpToken}`, '198.51.100.11')).not.toThrow();
  expect(() => sessions.checkLoginAllowed('198.51.100.10')).not.toThrow();
  expect(
    sessions.authenticated(sessions.login(accessToken, undefined, '198.51.100.10').cookie)
  ).toBe(true);
  expect(
    sessions.authenticated(sessions.login(accessToken, undefined, '198.51.100.11').cookie)
  ).toBe(true);

  // 10 session failures from client C block only client C on session
  for (let i = 0; i < 10; i++) {
    expect(() => sessions.login('wrong', undefined, '198.51.100.20')).toThrow(
      'Access token rejected'
    );
  }
  expect(() => sessions.login(accessToken, undefined, '198.51.100.20')).toThrow(
    AccessSessionRateLimitError
  );
  expect(() => sessions.authorizeMcp(`Bearer ${mcpToken}`, '198.51.100.20')).not.toThrow();
  expect(
    sessions.authenticated(sessions.login(accessToken, undefined, '198.51.100.21').cookie)
  ).toBe(true);

  // After backoff expires, client A MCP and client C session recover
  now += 60_001;
  expect(() => sessions.authorizeMcp(`Bearer ${mcpToken}`, '198.51.100.10')).not.toThrow();
  expect(
    sessions.authenticated(sessions.login(accessToken, undefined, '198.51.100.20').cookie)
  ).toBe(true);
});

test('rate limit bucket map prunes expired buckets and stays bounded under rotating keys', () => {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  initCredentialsSchema(db);
  let now = 1_700_000_000_000;
  const accessToken = 'bounded-bucket-access-'.repeat(2);
  const mcpToken = 'bounded-bucket-mcp-'.repeat(2);
  const sessions = new AccessSessions(db, {
    accessToken,
    mcpToken,
    publicOrigin: 'https://workspace.example',
    now: () => now,
    maxRateLimitBuckets: 4,
  });

  for (let i = 0; i < 20; i++) {
    expect(() => sessions.authorizeMcp('Bearer wrong', `198.51.100.${i}`)).toThrow();
    expect(sessions.rateLimitBucketCount).toBeLessThanOrEqual(4);
  }
  expect(sessions.rateLimitBucketCount).toBe(4);

  // Stale partial failure buckets are pruned after TTL
  now += 10 * 60_000 + 1;
  expect(() => sessions.login('wrong', undefined, '203.0.113.1')).toThrow();
  expect(sessions.rateLimitBucketCount).toBe(1);

  // Trigger a full block, then confirm expired block is pruned on check
  for (let i = 0; i < 9; i++) {
    expect(() => sessions.login('wrong', undefined, '203.0.113.1')).toThrow();
  }
  expect(() => sessions.checkLoginAllowed('203.0.113.1')).toThrow(AccessSessionRateLimitError);
  now += 60_001;
  expect(() => sessions.checkLoginAllowed('203.0.113.1')).not.toThrow();
  expect(sessions.rateLimitBucketCount).toBe(0);
});

test('HTTP auth rate limiting isolates clients and endpoints and ignores spoofed X-Forwarded-For by default', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-rate-limit-http-'));
  const origin = 'https://workspace.example';
  const host = 'workspace.example';
  const accessToken = 'a'.repeat(40);
  const mcpToken = 'm'.repeat(40);
  const app = await createApp({
    dbPath: join(directory, 'uimori.sqlite'),
    buildId: 'test-build',
    publicOrigin: origin,
    accessToken,
    mcpToken,
  });
  try {
    const mcpBody = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    // Client A sends 10 invalid MCP requests while rotating spoofed X-Forwarded-For headers
    for (let i = 0; i < 10; i++) {
      const failed = await app.inject({
        method: 'POST',
        url: '/api/mcp',
        remoteAddress: '198.51.100.10',
        headers: {
          host,
          authorization: 'Bearer invalid-marker-token',
          'x-forwarded-for': `203.0.113.${i + 1}`,
        },
        payload: mcpBody,
      });
      expect(failed.statusCode).toBe(401);
    }

    // Client A is rate-limited on /api/mcp even with valid token and a fresh spoofed X-Forwarded-For
    const blockedMcp = await app.inject({
      method: 'POST',
      url: '/api/mcp',
      remoteAddress: '198.51.100.10',
      headers: {
        host,
        authorization: `Bearer ${mcpToken}`,
        'x-forwarded-for': '203.0.113.200',
      },
      payload: mcpBody,
    });
    expect(blockedMcp.statusCode).toBe(429);
    expect(Number(blockedMcp.headers['retry-after'])).toBeGreaterThan(0);

    // Client A can still log in via /api/session (separate surface)
    const clientALogin = await app.inject({
      method: 'POST',
      url: '/api/session',
      remoteAddress: '198.51.100.10',
      headers: { host, origin },
      payload: { token: accessToken },
    });
    expect(clientALogin.statusCode).toBe(200);

    // Client B is completely unaffected on both /api/mcp and /api/session
    const clientBMcp = await app.inject({
      method: 'POST',
      url: '/api/mcp',
      remoteAddress: '198.51.100.11',
      headers: { host, authorization: `Bearer ${mcpToken}` },
      payload: mcpBody,
    });
    expect(clientBMcp.statusCode).toBe(200);

    const clientBLogin = await app.inject({
      method: 'POST',
      url: '/api/session',
      remoteAddress: '198.51.100.11',
      headers: { host, origin },
      payload: { token: accessToken },
    });
    expect(clientBLogin.statusCode).toBe(200);
  } finally {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
test('local no-token mode needs no session; invalid cookies never authenticate protected mode', () => {
  expect(fixture('').sessions.authenticated()).toBe(true);
  const f = fixture();
  for (const cookie of [undefined, '', 'uimori_session=wrong', 'uimori_session=' + '0'.repeat(64)])
    expect(f.sessions.authenticated(cookie)).toBe(false);
});

test('re-login with an existing cookie replaces the prior session without revoking on bad credentials', () => {
  const f = fixture();
  const first = f.sessions.login(f.options.accessToken).cookie;
  expect(f.db.prepare('SELECT count(*) AS n FROM access_sessions').get()!.n).toBe(1);

  expect(() => f.sessions.login('wrong-token', first)).toThrow();
  expect(f.sessions.authenticated(first)).toBe(true);
  expect(f.db.prepare('SELECT count(*) AS n FROM access_sessions').get()!.n).toBe(1);

  const second = f.sessions.login(f.options.accessToken, first).cookie;
  expect(second).not.toBe(first);
  expect(f.sessions.authenticated(first)).toBe(false);
  expect(f.sessions.authenticated(second)).toBe(true);
  expect(f.db.prepare('SELECT count(*) AS n FROM access_sessions').get()!.n).toBe(1);
});

test('caps active sessions to the configured limit, evicting oldest idle rows while prioritizing push subscriptions and fresh logins', () => {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  createCanonicalSchema(db);
  let now = 1_700_000_000_000;
  const accessToken = 'cap-test-token-'.repeat(3);
  const sessions = new AccessSessions(db, {
    accessToken,
    publicOrigin: 'https://workspace.example',
    now: () => now,
    maxSessions: 3,
  });

  const pushCookie = sessions.login(accessToken).cookie;
  const pushHash = sessions.sessionHash(pushCookie)!;
  db.prepare(
    `INSERT INTO push_subscriptions(id,client_id,session_hash,endpoint,keys,preferences,origin,revision,created_at,updated_at)
     VALUES('sub-1','client-1',?,'https://push.example/1','{}','{}','https://workspace.example',1,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`
  ).run(pushHash);

  now += 1000;
  const idleOld = sessions.login(accessToken).cookie;
  now += 1000;
  const recentA = sessions.login(accessToken).cookie;
  now += 1000;
  const recentB = sessions.login(accessToken).cookie;

  expect(db.prepare('SELECT count(*) AS n FROM access_sessions').get()!.n).toBe(3);
  expect(sessions.authenticated(pushCookie)).toBe(true);
  expect(sessions.authenticated(idleOld)).toBe(false);
  expect(sessions.authenticated(recentA)).toBe(true);
  expect(sessions.authenticated(recentB)).toBe(true);

  const capOne = new AccessSessions(db, {
    accessToken,
    publicOrigin: 'https://workspace.example',
    now: () => now + 2000,
    maxSessions: 1,
  });
  expect(db.prepare('SELECT count(*) AS n FROM access_sessions').get()!.n).toBe(1);
  expect(capOne.authenticated(pushCookie)).toBe(true);

  const brandNew = capOne.login(accessToken).cookie;
  expect(db.prepare('SELECT count(*) AS n FROM access_sessions').get()!.n).toBe(1);
  expect(capOne.authenticated(brandNew)).toBe(true);
});

test('startup pruning trims legacy backfilled session bloat to DEFAULT_MAX_ACCESS_SESSIONS while preserving active sessions', () => {
  const f = fixture();
  const activeCookie = f.sessions.login(f.options.accessToken).cookie;
  const authorityHex = String(
    f.db.prepare('SELECT authority_hash FROM access_sessions LIMIT 1').get()!.authority_hash
  );
  const legacyTimestamp = f.options.now() - 2 * DAY_MS;
  const insert = f.db.prepare(
    'INSERT INTO access_sessions(token_hash,authority_hash,last_seen_at) VALUES(?,?,?)'
  );
  for (let i = 0; i < 100; i++) {
    insert.run(i.toString(16).padStart(64, 'a'), authorityHex, legacyTimestamp);
  }
  expect(f.db.prepare('SELECT count(*) AS n FROM access_sessions').get()!.n).toBe(101);

  const reopened = new AccessSessions(f.db, f.options);
  expect(f.db.prepare('SELECT count(*) AS n FROM access_sessions').get()!.n).toBe(
    DEFAULT_MAX_ACCESS_SESSIONS
  );
  expect(reopened.authenticated(activeCookie)).toBe(true);
});

test('active sessions refresh last_seen_at after SESSION_TOUCH_INTERVAL_MS and survive eviction behind newer logins', () => {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  initCredentialsSchema(db);
  let now = 1_700_000_000_000;
  const accessToken = 'touch-test-token-'.repeat(3);
  const sessions = new AccessSessions(db, {
    accessToken,
    publicOrigin: 'https://workspace.example',
    now: () => now,
    maxSessions: 3,
  });

  const browser = sessions.login(accessToken).cookie;
  const browserHash = sessions.sessionHash(browser)!;
  const loginAt = now;

  now += 60_000;
  const churnA = sessions.login(accessToken).cookie;
  now += 60_000;
  const churnB = sessions.login(accessToken).cookie;

  now = loginAt + SESSION_TOUCH_INTERVAL_MS - 1;
  expect(sessions.authenticated(browser)).toBe(true);
  expect(
    db.prepare('SELECT last_seen_at FROM access_sessions WHERE token_hash=?').get(browserHash)!
      .last_seen_at
  ).toBe(loginAt);

  now = loginAt + SESSION_TOUCH_INTERVAL_MS;
  expect(sessions.authenticated(browser)).toBe(true);
  expect(
    db.prepare('SELECT last_seen_at FROM access_sessions WHERE token_hash=?').get(browserHash)!
      .last_seen_at
  ).toBe(now);

  now += 60_000;
  const churnC = sessions.login(accessToken).cookie;

  expect(sessions.authenticated(browser)).toBe(true);
  expect(sessions.authenticated(churnA)).toBe(false);
  expect(sessions.authenticated(churnB)).toBe(true);
  expect(sessions.authenticated(churnC)).toBe(true);
});

test('oracle smoke and host-control scripts retry transient logout failure and revoke temporary sessions', async () => {
  const origin = 'https://workspace.example';
  const token = 's'.repeat(40);
  const buildId = 'a'.repeat(64);
  const sessionToken = 'b'.repeat(64);

  let smokeDeleteAttempts = 0;
  const smokeSummary = await runOracleSmoke({
    origin,
    token,
    buildId,
    outputFile: undefined,
    request: async ({ url, method, headers }) => {
      const requestHeaders = (headers ?? {}) as Record<string, string | undefined>;
      const pathname = url.pathname + url.search;
      if (method === 'GET' && !requestHeaders.Cookie && pathname.startsWith('/api/')) {
        return { status: 401, headers: new Headers(), body: '{}' };
      }
      if (method === 'POST' && pathname === '/api/session') {
        return {
          status: 200,
          headers: new Headers({
            'set-cookie': `uimori_session=${sessionToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=34560000; Secure`,
          }),
          body: JSON.stringify({ required: true, authenticated: true }),
        };
      }
      if (method === 'GET' && pathname === '/api/health') {
        return {
          status: 200,
          headers: new Headers(),
          body: JSON.stringify({ ready: true, testMode: false, mode: 'self-host', buildId }),
        };
      }
      if (method === 'GET' && pathname === '/api/library?view=summary') {
        return {
          status: 200,
          headers: new Headers(),
          body: JSON.stringify({
            contents: [],
            connections: [],
            models: [],
            promptPresets: [],
            promptCombinations: [],
            assets: [],
            contentBodiesOmitted: true,
            assetsOmitted: true,
            organization: {},
          }),
        };
      }
      if (method === 'GET' && pathname === '/api/prompt-workspace') {
        return {
          status: 200,
          headers: new Headers(),
          body: JSON.stringify({
            revision: 1,
            main: { program: { version: 1 } },
            translation: { program: { version: 1 } },
            translationPolicy: { maxRetries: 1 },
          }),
        };
      }
      if (method === 'GET' && pathname === '/') {
        return {
          status: 200,
          headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          body: '<html><script src="/assets/app.js"></script></html>',
        };
      }
      if (method === 'GET' && pathname === '/assets/app.js') {
        return {
          status: 200,
          headers: new Headers({ 'content-type': 'application/javascript' }),
          body: 'console.log("ok");'.repeat(20),
        };
      }
      if (method === 'DELETE' && pathname === '/api/session') {
        smokeDeleteAttempts++;
        if (smokeDeleteAttempts === 1) throw new Error('transient reset');
        return {
          status: 200,
          headers: new Headers(),
          body: JSON.stringify({ required: true, authenticated: false }),
        };
      }
      throw new Error(`Unexpected request: ${method} ${pathname}`);
    },
  });
  expect(smokeSummary.status).toBe('PASS');
  expect(smokeSummary.sessionCleanup).toEqual({ status: 'PASS' });
  expect(smokeDeleteAttempts).toBe(2);

  let controlDeleteAttempts = 0;
  const controlResult = await controlMaintenance({
    action: 'status',
    origin,
    token,
    owner: 'test-owner',
    request: async ({ pathname, method = 'GET' }) => {
      if (method === 'POST' && pathname === '/api/session') {
        return {
          status: 200,
          headers: { 'set-cookie': `uimori_session=${sessionToken}; Path=/; HttpOnly` },
          body: { required: true, authenticated: true },
        };
      }
      if (method === 'GET' && pathname === '/api/maintenance') {
        return { status: 200, headers: {}, body: { status: 'open', activeWork: 0 } };
      }
      if (method === 'DELETE' && pathname === '/api/session') {
        controlDeleteAttempts++;
        if (controlDeleteAttempts === 1) return { status: 502, headers: {}, body: {} };
        return { status: 200, headers: {}, body: { required: true, authenticated: false } };
      }
      throw new Error(`Unexpected host control request: ${method} ${pathname}`);
    },
  });
  expect(controlResult.sessionCleanup).toEqual({ status: 'PASS' });
  expect(controlDeleteAttempts).toBe(2);
});
