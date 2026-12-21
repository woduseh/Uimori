import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forgetChatStorage,
  forgetMissingChats,
  readPersistentDraft,
  removePersistentDraft,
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
    forgetMissingChats(new Set());
    Object.defineProperty(globalThis, 'localStorage', { value: originalLocal, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: originalSession,
      configurable: true,
    });
  });

  it('falls back to this tab without IndexedDB and keeps unsaved chat and scene drafts beyond the old caps', () => {
    const legacyKey = storageKeys.draft('chat-legacy');
    session.setItem(legacyKey, 'legacy session draft');
    expect(readPersistentDraft(legacyKey)).toBe('legacy session draft');

    expect(writePersistentDraft(legacyKey, 'edited draft')).toBe('session');
    expect(session.getItem(legacyKey)).toBe('edited draft');

    const draftCap = 30;
    for (let i = 0; i < draftCap + 5; i++) {
      expect(writePersistentDraft(storageKeys.draft(`chat-${i}`), `draft-${i}`)).toBe('session');
    }
    expect(readPersistentDraft(storageKeys.draft('chat-0'))).toBe('draft-0');
    expect(readPersistentDraft(storageKeys.draft(`chat-${draftCap + 4}`))).toBe(
      `draft-${draftCap + 4}`
    );

    const textDraftCap = 20;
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
          })
        )
      ).toBe('session');
    }
    expect(readSceneTextDraft('src-0', 'original')?.text).toBe('edited-0');
    expect(readSceneTextDraft('src-22', 'original')?.text).toBe('edited-22');
  });

  it('keeps legacy copies when localStorage is full and accepts a long draft in sessionStorage', () => {
    local.setItem(storageKeys.draft('chat-old'), 'old-body');
    local.setItem(storageKeys.draft('chat-mid'), 'mid-body');

    local.maxKeys = local.length;
    expect(writePersistentDraft(storageKeys.draft('chat-new'), 'new-body')).toBe('session');
    expect(local.getItem(storageKeys.draft('chat-old'))).toBe('old-body');
    expect(session.getItem(storageKeys.draft('chat-new'))).toBe('new-body');

    const huge = 'x'.repeat(200_001);
    expect(writePersistentDraft(storageKeys.draft('chat-new'), huge)).toBe('session');
    expect(local.getItem(storageKeys.draft('chat-new'))).toBeNull();
    expect(session.getItem(storageKeys.draft('chat-new'))).toBe(huge);
    expect(readPersistentDraft(storageKeys.draft('chat-new'))).toBe(huge);

    local.maxKeys = 0;
    const blockedKey = storageKeys.textDraft('src-blocked', 'original');
    const blockedPayload = JSON.stringify({
      text: 'session-only draft',
      expectedRevision: 0,
      expectedSourceHash: 'h0',
      chatId: 'chat-session-only',
    });
    expect(writePersistentDraft(blockedKey, blockedPayload)).toBe('session');
    expect(local.getItem(blockedKey)).toBeNull();
    expect(session.getItem(blockedKey)).toBe(blockedPayload);
    expect(readPersistentDraft(blockedKey)).toBe(blockedPayload);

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

  it('cleans up directing drafts for deleted or missing chats via forgetChatStorage and forgetMissingChats', () => {
    const aNote = storageKeys.directingDraft('chat-a', 'author-note');
    const aWork = storageKeys.directingDraft('chat-a', 'work-controls');
    const aNarrative = storageKeys.directingDraft('chat-a', 'narrative');
    const aMemory = storageKeys.directingDraft('chat-a', 'memory-notes');
    const bNote = storageKeys.directingDraft('chat-b', 'author-note');
    const cNote = storageKeys.directingDraft('chat-c', 'author-note');

    writePersistentDraft(aNote, JSON.stringify({ chatId: 'chat-a', text: 'a', baseText: '' }));
    writePersistentDraft(
      aWork,
      JSON.stringify({ chatId: 'chat-a', values: { genre: 'noir' }, baseValues: { genre: 'open' } })
    );
    writePersistentDraft(
      aNarrative,
      JSON.stringify({
        chatId: 'chat-a',
        fact: { claimId: 'f1', text: 'x' },
        epistemic: null,
        thread: null,
      })
    );
    writePersistentDraft(
      aMemory,
      JSON.stringify({ chatId: 'chat-a', draft: null, retiring: null })
    );
    writePersistentDraft(bNote, JSON.stringify({ chatId: 'chat-b', text: 'b', baseText: '' }));
    session.setItem(cNote, JSON.stringify({ chatId: 'chat-c', text: 'c', baseText: '' }));

    forgetChatStorage('chat-a');
    expect(readPersistentDraft(aNote)).toBeNull();
    expect(readPersistentDraft(aWork)).toBeNull();
    expect(readPersistentDraft(aNarrative)).toBeNull();
    expect(readPersistentDraft(aMemory)).toBeNull();
    expect(readPersistentDraft(bNote)).not.toBeNull();
    expect(session.getItem(cNote)).not.toBeNull();

    forgetMissingChats(new Set(['chat-b']));
    expect(readPersistentDraft(bNote)).not.toBeNull();
    expect(session.getItem(cNote)).toBeNull();

    forgetMissingChats(new Set());
    expect(readPersistentDraft(bNote)).toBeNull();
  });

  it('still clears local and in-memory drafts when IndexedDB throws during discard', async () => {
    const originalIndexedDb = globalThis.indexedDB;
    const originalKeyRange = globalThis.IDBKeyRange;
    let closed = false;
    const fakeDb = {
      transaction() {
        if (closed)
          throw new DOMException('The database connection is closing.', 'InvalidStateError');
        return {
          objectStore() {
            return {
              getAll() {
                const req = {
                  result: [],
                  onsuccess: null as null | (() => void),
                  onerror: null as null | (() => void),
                };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
              put() {},
              delete() {},
            };
          },
          onabort: null as null | (() => void),
          oncomplete: null as null | (() => void),
        };
      },
    };
    Object.defineProperty(globalThis, 'IDBKeyRange', {
      value: { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'indexedDB', {
      value: {
        open() {
          const req = {
            result: fakeDb,
            onsuccess: null as null | (() => void),
            onerror: null as null | (() => void),
            onblocked: null as null | (() => void),
            onupgradeneeded: null as null | (() => void),
          };
          queueMicrotask(() => req.onsuccess?.());
          return req;
        },
      },
      configurable: true,
    });
    try {
      vi.resetModules();
      const keys = await import('../web/lib/storage-keys.js');
      await keys.initializeDraftStorage();
      const draftKey = keys.storageKeys.draft('chat-closed-idb');
      const forgottenKey = keys.storageKeys.draft('chat-closed-idb-2');
      keys.writePersistentDraft(draftKey, 'unsaved line');
      keys.writePersistentDraft(forgottenKey, 'unsaved line 2');
      closed = true;
      expect(() => keys.removePersistentDraft(draftKey)).not.toThrow();
      expect(keys.readPersistentDraft(draftKey)).toBeNull();
      expect(() => keys.forgetChatStorage('chat-closed-idb-2')).not.toThrow();
      expect(keys.readPersistentDraft(forgottenKey)).toBeNull();
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', {
        value: originalIndexedDb,
        configurable: true,
      });
      Object.defineProperty(globalThis, 'IDBKeyRange', {
        value: originalKeyRange,
        configurable: true,
      });
      vi.resetModules();
    }
  });
});
