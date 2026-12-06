import { HttpError, isSha256Hex } from './request-validation.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const digest = (value: string) => createHash('sha256').update(value).digest();
const COOKIE_AGE_SECONDS = 400 * 24 * 60 * 60;
const SESSION_MAX_IDLE_MS = COOKIE_AGE_SECONDS * 1000;
export const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_ACCESS_SESSIONS = 64;
export class AccessSessionRateLimitError extends HttpError {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super(429, 'Too many login attempts');
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class AccessSessions {
  readonly required: boolean;
  private readonly authority: Buffer;
  private readonly mcpAuthority: Buffer | undefined;
  private readonly secure: boolean;
  private readonly maxSessions: number;
  private failures = 0;
  private blockedUntil = 0;
  private readonly now: () => number;

  private readonly db: DatabaseSync;
  constructor(
    db: DatabaseSync,
    options: {
      accessToken?: string;
      mcpToken?: string;
      publicOrigin?: string;
      now?: () => number;
      maxSessions?: number;
    }
  ) {
    this.db = db;
    this.required = !!options.accessToken;
    this.authority = digest(options.accessToken ?? '');
    this.mcpAuthority = options.mcpToken ? digest(options.mcpToken) : undefined;
    this.secure = !!options.publicOrigin;
    this.maxSessions =
      options.maxSessions !== undefined &&
      Number.isSafeInteger(options.maxSessions) &&
      options.maxSessions >= 1
        ? options.maxSessions
        : DEFAULT_MAX_ACCESS_SESSIONS;
    this.now = options.now ?? Date.now;
    this.db
      .prepare('DELETE FROM access_sessions WHERE authority_hash!=?')
      .run(this.authority.toString('hex'));
    this.pruneExpired();
  }

  private hasPushSubscriptionsTable(): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='push_subscriptions'")
        .get()
    );
  }

  pruneExpired(preserveTokenHash?: string): number {
    const cutoff = this.now() - SESSION_MAX_IDLE_MS;
    const expired = Number(
      this.db
        .prepare('DELETE FROM access_sessions WHERE last_seen_at>0 AND last_seen_at<?')
        .run(cutoff).changes
    );
    const authorityHex = this.authority.toString('hex');
    const pushOrder = this.hasPushSubscriptionsTable()
      ? 'EXISTS(SELECT 1 FROM push_subscriptions p WHERE p.session_hash=access_sessions.token_hash) DESC, '
      : '';
    const excess = preserveTokenHash
      ? Number(
          this.db
            .prepare(
              `DELETE FROM access_sessions
               WHERE authority_hash=?
                 AND token_hash NOT IN (
                   SELECT token_hash FROM access_sessions
                   WHERE authority_hash=?
                   ORDER BY (token_hash=?) DESC, ${pushOrder}last_seen_at DESC, rowid DESC
                   LIMIT ?
                 )`
            )
            .run(authorityHex, authorityHex, preserveTokenHash, this.maxSessions).changes
        )
      : Number(
          this.db
            .prepare(
              `DELETE FROM access_sessions
               WHERE authority_hash=?
                 AND token_hash NOT IN (
                   SELECT token_hash FROM access_sessions
                   WHERE authority_hash=?
                   ORDER BY ${pushOrder}last_seen_at DESC, rowid DESC
                   LIMIT ?
                 )`
            )
            .run(authorityHex, authorityHex, this.maxSessions).changes
        );
    return expired + excess;
  }

  private token(cookie?: string): string | undefined {
    const value = cookie
      ?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('uimori_session='))
      ?.slice('uimori_session='.length);
    return value && isSha256Hex(value) ? value : undefined;
  }

  sessionHash(cookie?: string): string | null {
    const token = this.token(cookie);
    if (!token) return null;
    const hash = digest(token).toString('hex');
    const row = this.db
      .prepare(
        'SELECT last_seen_at AS lastSeenAt FROM access_sessions WHERE token_hash=? AND authority_hash=?'
      )
      .get(hash, this.authority.toString('hex')) as { lastSeenAt: number } | undefined;
    if (!row) return null;
    const now = this.now();
    const lastSeenAt = Number(row.lastSeenAt ?? 0);
    if (lastSeenAt > 0 && now - lastSeenAt > SESSION_MAX_IDLE_MS) {
      this.db.prepare('DELETE FROM access_sessions WHERE token_hash=?').run(hash);
      return null;
    }
    if (lastSeenAt === 0 || now - lastSeenAt >= SESSION_TOUCH_INTERVAL_MS) {
      this.db
        .prepare('UPDATE access_sessions SET last_seen_at=? WHERE token_hash=?')
        .run(now, hash);
    }
    return hash;
  }
  authenticated(cookie?: string): boolean {
    return !this.required || this.sessionHash(cookie) !== null;
  }

  checkLoginAllowed(): void {
    if (this.now() < this.blockedUntil)
      throw new AccessSessionRateLimitError(Math.ceil((this.blockedUntil - this.now()) / 1000));
  }

  private cookie(value: string, age = COOKIE_AGE_SECONDS): string {
    return `uimori_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${this.secure ? '; Secure' : ''}`;
  }

  renew(cookie?: string): string | undefined {
    const token = this.token(cookie);
    return token && this.authenticated(cookie) ? this.cookie(token) : undefined;
  }

  private reject(message: string): never {
    if (++this.failures >= 10) {
      this.blockedUntil = this.now() + 60_000;
      this.failures = 0;
    }
    throw new HttpError(401, message);
  }

  authorizeMcp(authorization?: string): void {
    this.checkLoginAllowed();
    const bearer = /^Bearer (\S+)$/iu.exec(authorization ?? '')?.[1];
    if (!bearer || !this.mcpAuthority) throw new HttpError(401, 'MCP token required');
    if (!timingSafeEqual(digest(bearer), this.mcpAuthority)) this.reject('MCP token rejected');
  }

  login(value: string, existingCookie?: string): { cookie: string } {
    this.checkLoginAllowed();
    if (this.required && !timingSafeEqual(digest(value), this.authority))
      this.reject('Access token rejected');
    this.failures = 0;
    const authorityHex = this.authority.toString('hex');
    const previousToken = this.token(existingCookie);
    if (previousToken) {
      this.db
        .prepare('DELETE FROM access_sessions WHERE token_hash=? AND authority_hash=?')
        .run(digest(previousToken).toString('hex'), authorityHex);
    }
    const token = randomBytes(32).toString('hex');
    const tokenHash = digest(token).toString('hex');
    this.db
      .prepare('INSERT INTO access_sessions(token_hash,authority_hash,last_seen_at) VALUES(?,?,?)')
      .run(tokenHash, authorityHex, this.now());
    this.pruneExpired(tokenHash);
    return { cookie: this.cookie(token) };
  }

  logout(cookie?: string): string {
    const token = this.token(cookie);
    if (token)
      this.db
        .prepare('DELETE FROM access_sessions WHERE token_hash=?')
        .run(digest(token).toString('hex'));
    return this.cookie('', 0);
  }
}
