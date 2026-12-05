import { createHash, ECDH } from 'node:crypto';
import { createRequire } from 'node:module';
import { providerFetch } from '../core/provider-fetch.js';
import type { PushEnvelope, PushSubscriptionData } from '../core/push.js';
import type { PushSubscriptionInput } from '#contracts/operations';
import { HttpError } from './request-validation.js';
import { AppError } from './app-errors.js';

const require = createRequire(import.meta.url);
let webPushModule: typeof import('web-push') | undefined;
export function loadWebPush(): typeof import('web-push') {
  return (webPushModule ??= require('web-push') as typeof import('web-push'));
}

export type VapidKeys = { publicKey: string; privateKey: string };
export type PushDelivery = { status: number; retryAfterSeconds?: number };
export type PushSender = (
  subscription: PushSubscriptionData,
  payload: PushEnvelope,
  keys: VapidKeys,
  origin: string,
  ttl: number,
  signal: AbortSignal
) => Promise<PushDelivery>;

export function pushEndpoint(value: unknown): URL {
  if (typeof value !== 'string' || value.length > 4096)
    throw new HttpError(400, 'Invalid push endpoint');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, 'Invalid push endpoint');
  }
  const host = url.hostname;
  const supported =
    host === 'fcm.googleapis.com' ||
    host === 'updates.push.services.mozilla.com' ||
    host.endsWith('.push.apple.com') ||
    host.endsWith('.notify.windows.com');
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !supported
  )
    throw new AppError(400, 'PUSH_ENDPOINT_UNSUPPORTED');
  return url;
}
export function validatePushSubscription({
  endpoint: requested,
  keys,
}: PushSubscriptionInput): PushSubscriptionData {
  const endpoint = pushEndpoint(requested).href;
  const decode = (value: string, size: number) => {
    if (!/^[a-z0-9_-]+={0,2}$/i.test(value) || Buffer.from(value, 'base64url').length !== size)
      throw new HttpError(400, 'Invalid push subscription key');
    return Buffer.from(value, 'base64url');
  };
  const publicKey = decode(keys.p256dh, 65);
  try {
    if (publicKey[0] !== 4) throw new Error();
    ECDH.convertKey(publicKey, 'prime256v1');
  } catch {
    throw new HttpError(400, 'Invalid push public key');
  }
  return {
    endpoint,
    keys: {
      p256dh: publicKey.toString('base64url'),
      auth: decode(keys.auth, 16).toString('base64url'),
    },
  };
}
export function encryptedPushRequest(
  subscription: PushSubscriptionData,
  payload: PushEnvelope,
  keys: VapidKeys,
  origin: string,
  ttl: number
) {
  pushEndpoint(subscription.endpoint);
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized) > 3000) throw new Error('PUSH_PAYLOAD_TOO_LARGE');
  return loadWebPush().generateRequestDetails(subscription, serialized, {
    vapidDetails: { subject: origin, ...keys },
    TTL: Math.max(1, Math.min(7200, Math.floor(ttl))),
    urgency: 'normal',
    topic: createHash('sha256').update(payload.tag).digest('base64url').slice(0, 32),
    contentEncoding: 'aes128gcm',
  });
}
export const sendWebPush: PushSender = async (subscription, payload, keys, origin, ttl, signal) => {
  signal.throwIfAborted();
  const details = encryptedPushRequest(subscription, payload, keys, origin, ttl);
  const response = await providerFetch(details.endpoint, {
    method: 'POST',
    headers: Object.fromEntries(
      Object.entries(details.headers).map(([key, value]) => [key, String(value)])
    ),
    body: details.body ? new Uint8Array(details.body) : undefined,
    redirect: 'error',
    signal,
  });
  await response.body?.cancel();
  const raw = response.headers.get('retry-after');
  const delay = raw
    ? /^\d+$/.test(raw)
      ? Number(raw)
      : (Date.parse(raw) - Date.now()) / 1000
    : NaN;
  return {
    status: response.status,
    ...(Number.isFinite(delay)
      ? { retryAfterSeconds: Math.max(1, Math.min(600, Math.ceil(delay))) }
      : {}),
  };
};
