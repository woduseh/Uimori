import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import type { Chat, ChatDetail, Run } from '../../core/types.js';
import { fixtureBotInput } from './chat.js';

export async function api<T = any>(
  url: string,
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  expected = 200
): Promise<T> {
  if (
    path === '/api/chats' &&
    method === 'POST' &&
    expected === 200 &&
    body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    !Object.hasOwn(body, 'botId')
  ) {
    const owner = await api<{ id: string }>(url, '/api/content', fixtureBotInput());
    body = { ...body, botId: owner.id };
  }
  const response = await fetch(`${url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value = await response.json();
  expect(response.status, JSON.stringify(value)).toBe(expected);
  return value as T;
}

export async function until<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeout = 5000
): Promise<T> {
  return vi.waitFor(
    async () => {
      const value = await read();
      expect(predicate(value), `Condition not met: ${JSON.stringify(value)}`).toBe(true);
      return value;
    },
    { timeout, interval: 10 }
  );
}

export const command = (chat: Chat, key = randomUUID()) => ({
  request: '작은 항구에서 장면을 이어줘.',
  expectedRevision: chat.headRevision,
  expectedSettingsRevision: chat.settingsRevision,
  idempotencyKey: key,
});
export const detail = (url: string, chat: Chat) => api<ChatDetail>(url, `/api/chats/${chat.id}`);
export const control = (url: string, body: unknown) => api(url, '/api/test/control', body);
export const completed = (url: string, id: string) =>
  until(
    () => api<Run>(url, `/api/runs/${id}`),
    (run) => run.status === 'completed'
  );
