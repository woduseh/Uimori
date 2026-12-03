import { describe, expect, test } from 'vitest';
import { resolveChatBranchFamily } from '../core/chat-branch-family.js';

type StubChat = {
  id: string;
  title: string;
  forkedFromChatId?: string;
};

describe('resolveChatBranchFamily', () => {
  test('returns a single non-origin entry for an unbranched chat', () => {
    const solo: StubChat = { id: 'a', title: '단독 채팅' };
    expect(resolveChatBranchFamily([solo], solo)).toEqual([
      { chat: solo, depth: 0, isOrigin: false },
    ]);
  });

  test('returns the full multi-level branch tree consistently from any node', () => {
    const a: StubChat = { id: 'a', title: '원본 이야기' };
    const b: StubChat = { id: 'b', title: '원본 이야기 (사본 1)', forkedFromChatId: 'a' };
    const c: StubChat = { id: 'c', title: '원본 이야기 (사본 2)', forkedFromChatId: 'b' };
    const d: StubChat = { id: 'd', title: '원본 이야기 (사본 3)', forkedFromChatId: 'a' };
    const unrelated: StubChat = { id: 'x', title: '다른 이야기' };
    const chats = [d, c, unrelated, b, a];

    const expected = [
      { chat: a, depth: 0, isOrigin: true },
      { chat: d, depth: 1, isOrigin: false, parentTitle: '원본 이야기' },
      { chat: b, depth: 1, isOrigin: false, parentTitle: '원본 이야기' },
      { chat: c, depth: 2, isOrigin: false, parentTitle: '원본 이야기 (사본 1)' },
    ];

    expect(resolveChatBranchFamily(chats, a)).toEqual(expected);
    expect(resolveChatBranchFamily(chats, b)).toEqual(expected);
    expect(resolveChatBranchFamily(chats, c)).toEqual(expected);
    expect(resolveChatBranchFamily(chats, d)).toEqual(expected);
  });

  test('keeps surviving sibling forks connected when their original root chat was deleted', () => {
    const b: StubChat = { id: 'b', title: '이야기 (사본 1)', forkedFromChatId: 'deleted-root' };
    const c: StubChat = { id: 'c', title: '이야기 (사본 2)', forkedFromChatId: 'deleted-root' };
    const d: StubChat = { id: 'd', title: '이야기 (사본 3)', forkedFromChatId: 'b' };

    const expected = [
      { chat: b, depth: 0, isOrigin: false },
      { chat: d, depth: 1, isOrigin: false, parentTitle: '이야기 (사본 1)' },
      { chat: c, depth: 0, isOrigin: false },
    ];

    expect(resolveChatBranchFamily([b, c, d], b)).toEqual(expected);
    expect(resolveChatBranchFamily([b, c, d], c)).toEqual(expected);
    expect(resolveChatBranchFamily([b, c, d], d)).toEqual(expected);
  });

  test('terminates cleanly on cyclic fork metadata without marking an origin', () => {
    const a: StubChat = { id: 'a', title: 'A', forkedFromChatId: 'b' };
    const b: StubChat = { id: 'b', title: 'B', forkedFromChatId: 'a' };

    const family = resolveChatBranchFamily([a, b], a);
    expect(family.map((entry) => entry.chat.id)).toEqual(['b', 'a']);
    expect(family.every((entry) => !entry.isOrigin)).toBe(true);
  });
});
