import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  forgetChatStorage,
  forgetMissingChats,
  PERSISTENT_DRAFT_MAX_CHARS,
  PERSISTENT_SCENE_DRAFT_MAX_CHARS,
  readPersistentDraft,
  removePersistentDraft,
  storageFamily,
  storageKeys,
  writePersistentDraft,
} from '../web/lib/storage-keys.js';
import {
  hasUnsavedSceneTextDraft,
  readSceneTextDraft,
} from '../web/features/reader/SceneTextEditor.js';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  maxKeys: number | null = null;

  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    if (this.maxKeys !== null && !this.map.has(key) && this.map.size >= this.maxKeys) {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    }
    this.map.set(key, value);
  }
}

describe('persistent draft storage', () => {
  let local: MemoryStorage;
  let session: MemoryStorage;
  const originalLocal = globalThis.localStorage;
  const originalSession = globalThis.sessionStorage;

  beforeEach(() => {
    local = new MemoryStorage();
    session = new MemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: originalLocal, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: originalSession,
      configurable: true,
    });
  });

  it('persists chat and scene drafts in localStorage, migrates legacy session drafts, and enforces LRU caps', () => {
    const legacyKey = storageKeys.draft('chat-legacy');
    session.setItem(legacyKey, 'legacy session draft');
    expect(readPersistentDraft(legacyKey)).toBe('legacy session draft');

    expect(writePersistentDraft(legacyKey, 'promoted draft')).toBe(true);
    expect(local.getItem(legacyKey)).toBe('promoted draft');
    expect(session.getItem(legacyKey)).toBeNull();

    const draftCap = storageFamily('local', storageKeys.draft('x'))?.cap ?? 0;
    expect(draftCap).toBe(30);
    for (let i = 0; i < draftCap + 5; i++) {
      expect(writePersistentDraft(storageKeys.draft(`chat-${i}`), `draft-${i}`)).toBe(true);
    }
    expect(readPersistentDraft(storageKeys.draft('chat-0'))).toBeNull();
    expect(readPersistentDraft(storageKeys.draft(`chat-${draftCap + 4}`))).toBe(
      `draft-${draftCap + 4}`
    );

    const textDraftCap = storageFamily('local', storageKeys.textDraft('s', 'original'))?.cap ?? 0;
    expect(textDraftCap).toBe(20);
    for (let i = 0; i < textDraftCap + 3; i++) {
      const key = storageKeys.textDraft(`src-${i}`, 'original');
      expect(
        writePersistentDraft(
          key,
          JSON.stringify({
            text: `edited-${i}`,
            expectedRevision: 0,
            expectedSourceHash: 'h',
            chatId: 'chat-a',
          }),
          PERSISTENT_SCENE_DRAFT_MAX_CHARS
        )
      ).toBe(true);
    }
    expect(readPersistentDraft(storageKeys.textDraft('src-0', 'original'))).toBeNull();
    expect(readSceneTextDraft('src-22', 'original')?.text).toBe('edited-22');
  });

  it('evicts oldest draft in family on QuotaExceededError and rejects over-limit payloads from localStorage', () => {
    expect(writePersistentDraft(storageKeys.draft('chat-old'), 'old-body')).toBe(true);
    expect(writePersistentDraft(storageKeys.draft('chat-mid'), 'mid-body')).toBe(true);

    // Fill quota so adding another key fails until oldest draft is evicted.
    local.maxKeys = local.length;
    expect(writePersistentDraft(storageKeys.draft('chat-new'), 'new-body')).toBe(true);
    expect(local.getItem(storageKeys.draft('chat-old'))).toBeNull();
    expect(local.getItem(storageKeys.draft('chat-new'))).toBe('new-body');

    // Over-limit payload drops stale local copy, keeps session fallback, and reports false.
    const huge = 'x'.repeat(PERSISTENT_DRAFT_MAX_CHARS + 1);
    expect(writePersistentDraft(storageKeys.draft('chat-new'), huge)).toBe(false);
    expect(local.getItem(storageKeys.draft('chat-new'))).toBeNull();
    expect(session.getItem(storageKeys.draft('chat-new'))).toBe(huge);
    expect(readPersistentDraft(storageKeys.draft('chat-new'))).toBe(huge);

    // When localStorage cannot persist even after evicting the whole family, fall back to sessionStorage and report false.
    local.maxKeys = 0;
    const blockedKey = storageKeys.textDraft('src-blocked', 'original');
    const blockedPayload = JSON.stringify({
      text: 'session-only draft',
      expectedRevision: 0,
      expectedSourceHash: 'h0',
      chatId: 'chat-session-only',
    });
    expect(writePersistentDraft(blockedKey, blockedPayload)).toBe(false);
    expect(local.getItem(blockedKey)).toBeNull();
    expect(session.getItem(blockedKey)).toBe(blockedPayload);
    expect(readPersistentDraft(blockedKey)).toBe(blockedPayload);

    // forgetChatStorage also clears session-only scene text drafts for that chat.
    forgetChatStorage('chat-session-only');
    expect(session.getItem(blockedKey)).toBeNull();
  });

  it('cleans up persisted chat and scene text drafts when a chat is forgotten', () => {
    const draftA = storageKeys.draft('chat-a');
    const draftB = storageKeys.draft('chat-b');
    const sceneA = storageKeys.textDraft('src-a', 'original');
    const sceneB = storageKeys.textDraft('src-b', 'translation');

    writePersistentDraft(draftA, 'hello a');
    writePersistentDraft(draftB, 'hello b');
    writePersistentDraft(
      sceneA,
      JSON.stringify({
        text: 'unsaved scene a',
        expectedRevision: 1,
        expectedSourceHash: 'ha',
        chatId: 'chat-a',
      })
    );
    writePersistentDraft(
      sceneB,
      JSON.stringify({
        text: 'unsaved scene b',
        expectedRevision: 1,
        expectedSourceHash: 'hb',
        chatId: 'chat-b',
      })
    );

    expect(hasUnsavedSceneTextDraft('src-a', 'original', 'saved scene a')).toBe(true);
    expect(hasUnsavedSceneTextDraft('src-a', 'original', 'unsaved scene a')).toBe(false);

    forgetChatStorage('chat-a');
    expect(readPersistentDraft(draftA)).toBeNull();
    expect(readPersistentDraft(sceneA)).toBeNull();
    expect(readPersistentDraft(draftB)).toBe('hello b');
    expect(readPersistentDraft(sceneB)).not.toBeNull();

    forgetMissingChats(new Set(['chat-other']));
    expect(readPersistentDraft(draftB)).toBeNull();
    expect(readPersistentDraft(sceneB)).toBeNull();

    removePersistentDraft(draftB);
  });
});
