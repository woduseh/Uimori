import { afterEach, expect, test } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccessSessions } from '../server/access-session.js';
import { initCredentialsSchema } from '../server/db/schema-ddl.js';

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
test('local no-token mode needs no session; invalid cookies never authenticate protected mode', () => {
  expect(fixture('').sessions.authenticated()).toBe(true);
  const f = fixture();
  for (const cookie of [undefined, '', 'uimori_session=wrong', 'uimori_session=' + '0'.repeat(64)])
    expect(f.sessions.authenticated(cookie)).toBe(false);
});
