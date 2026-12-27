import { expect, test } from 'vitest';
import type { Chat } from '../core/types.js';
import { indexChatsByBot } from '../web/features/story/chat-activity-summaries.js';

test('resuming follows activity independently of sidebar order and other bots', () => {
  const first: Chat = {
    id: 'first',
    title: '봄',
    botId: 'bot',
    lastActivityAt: '2026-03-01T00:00:00Z',
    sortPosition: 1,
    settings: { maxCalls: 1 },
    settingsRevision: 1,
    headRevision: null,
  };
  const recent = {
    ...first,
    id: 'recent',
    lastActivityAt: '2026-07-01T00:00:00Z',
    sortPosition: 3,
  };
  const second = { ...first, id: 'second', sortPosition: 2 };
  const other = { ...recent, id: 'other', botId: 'elsewhere' };
  const chats = Object.freeze([second, recent, other, first]);
  const index = indexChatsByBot(chats);
  expect(index.get('bot')?.latest).toBe(recent);
  expect(index.get('bot')?.ordered).toEqual([first, second, recent]);
  expect(index.get('elsewhere')?.latest).toBe(other);
  expect(index.has('empty')).toBe(false);
});
