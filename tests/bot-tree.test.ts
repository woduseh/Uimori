import { expect, test } from 'vitest';
import type { LibraryFolder, LibraryPlacement } from '../core/library-organization.js';
import type { Content } from '../core/product.js';
import type { Chat } from '../core/types.js';
import { indexChatsByBot } from '../web/features/story/chat-activity-summaries.js';
import { filterBotTree, indexBotTree } from '../web/features/workspace/bot-tree.js';
import { fixtureBotInput } from './fixtures/chat.js';

const template = fixtureBotInput();
const bot = (id: string, title = id): Content => ({ ...template, id, title, revision: 1 });
const folder = (id: string, sortPosition: number): LibraryFolder => ({
  id,
  title: id,
  sortPosition,
  category: 'bot',
  coverImageHash: null,
});
const placement = (id: string, folderId: string | null): LibraryPlacement => ({
  id,
  kind: 'content',
  category: 'bot',
  folderId,
});
const chat = (botId: string, title: string, lastActivityAt: string): Chat => ({
  id: title,
  title,
  lastActivityAt,
  botId,
  headRevision: null,
  settingsRevision: 1,
  settings: { maxCalls: 1 },
});

test('bot tree preserves owners, duplicate titles and folder order while filtering chats', () => {
  const library = {
    contents: [bot('a', 'Alpha'), bot('b', 'Beta'), bot('c', 'Alpha'), bot('d'), bot('e')],
    organization: {
      revision: 1,
      folders: [folder('Harbor', 1), folder('Empty', 0)],
      items: [
        { ...placement('a', null), kind: 'prompt-preset' as const, category: 'prompts' as const },
        placement('a', 'Harbor'),
        placement('b', 'Harbor'),
        { ...placement('c', null), category: 'module' as const },
        { ...placement('d', null), category: 'module' as const },
        placement('e', 'removed'),
      ],
    },
  };
  const chats = indexChatsByBot([
    chat('a', '첫 항해', '2026-01-01'),
    chat('a', '두 번째 항해', '2026-01-02'),
    chat('b', '구름', '2026-01-03'),
    chat('c', '주인이 옮겨진 채팅', '2026-01-04'),
  ]);
  const tree = indexBotTree(library, chats, 'recent', []);
  expect(tree.botCount).toBe(4);
  expect(tree.duplicateTitles).toEqual(new Set(['Alpha']));
  expect(tree.folderByBot.get('a')?.title).toBe('Harbor');
  expect(tree.roots.map((row) => row.key)).toEqual([
    'folder:Empty',
    'folder:Harbor',
    'bot:c',
    'bot:e',
  ]);
  expect(filterBotTree(tree.roots, 'empty')).toEqual([tree.roots[0]]);
  expect(filterBotTree(tree.roots, 'harbor')).toMatchObject([
    { children: [{ key: 'bot:b' }, { key: 'bot:a' }] },
  ]);
  expect(filterBotTree(tree.roots, 'alpha har')).toMatchObject([
    { children: [{ key: 'bot:a', chats: [{ title: '첫 항해' }, { title: '두 번째 항해' }] }] },
  ]);
  expect(filterBotTree(tree.roots, '두 번째')).toMatchObject([
    { children: [{ key: 'bot:a', chats: [{ title: '두 번째 항해' }] }] },
  ]);
  expect(filterBotTree(tree.roots, '')).toBe(tree.roots);
  expect(tree.roots[1]).toMatchObject({
    children: [{ key: 'bot:b' }, { chats: chats.get('a')?.ordered }],
  });
});

test('manual order changes neither folder cover order nor unlisted title sorting', () => {
  const contents = ['a', 'b', 'd', 'c'].map((id) => ({
    ...bot(id),
    package: {
      ...template.package,
      portraitImageId: id,
      images: [
        {
          id,
          title: id,
          description: '',
          allowedUse: 'both' as const,
          mime: 'image/png' as const,
          blobHash: id.repeat(64),
        },
      ],
    },
  }));
  const organization = {
    revision: 1,
    folders: [folder('Sails', 0)],
    items: contents.map((item) => placement(item.id, 'Sails')),
  };
  const tree = indexBotTree({ contents, organization }, new Map(), 'manual', [
    'bot:b',
    'bot:a',
    'bot:b',
  ]);
  expect(tree.roots[0]).toMatchObject({
    children: ['b', 'a', 'c', 'd'].map((id) => ({ key: `bot:${id}` })),
  });
  expect(tree.covers.Sails).toEqual(
    contents.map(({ id }) => `/api/package-image-blobs/${id.repeat(64)}`)
  );
});

test('filtering a 300-bot tree never rescans the placement list', () => {
  const contents = Array.from({ length: 300 }, (_, i) => bot(`bot-${i}`));
  const folders = Array.from({ length: 30 }, (_, i) => folder(`folder-${i}`, i));
  const items = contents.map(({ id }, i) => placement(id, folders[i % folders.length].id));
  let reads = 0;
  const counted = new Proxy(items, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/u.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const tree = indexBotTree(
    { contents, organization: { revision: 1, folders, items: counted } },
    new Map(),
    'recent',
    []
  );
  expect(reads).toBeLessThanOrEqual(items.length);
  const initialReads = reads;
  expect(filterBotTree(tree.roots, 'missing')).toEqual([]);
  expect(filterBotTree(tree.roots, 'bot-')).toHaveLength(30);
  expect(filterBotTree(tree.roots, 'bot-299')).toMatchObject([
    { key: 'folder:folder-29', children: [{ key: 'bot:bot-299' }] },
  ]);
  expect(reads).toBe(initialReads);
});
