import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearDirectingAuthorNoteDraft,
  clearDirectingMemoryNotesDraft,
  clearDirectingNarrativeDraft,
  clearDirectingWorkControlsDraft,
  directingDraftKey,
  firstRestoredDirectingSection,
  readDirectingAuthorNoteDraft,
  readDirectingMemoryNotesDraft,
  readDirectingNarrativeDraft,
  readDirectingWorkControlsDraft,
  writeDirectingAuthorNoteDraft,
  writeDirectingMemoryNotesDraft,
  writeDirectingNarrativeDraft,
  writeDirectingWorkControlsDraft,
} from '../web/features/story/directing-draft.js';
import {
  forgetChatStorage,
  forgetMissingChats,
  writePersistentDraft,
} from '../web/lib/storage-keys.js';

const root = fileURLToPath(new URL('../', import.meta.url));

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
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
    this.map.set(key, value);
  }
}

describe('directing panel draft persistence', () => {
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

  it('persists, restores, and clears drafts for all four directing editors per chat', () => {
    writeDirectingAuthorNoteDraft('chat-1', { text: '문체를 더 건조하게', baseText: '기존 노트' });
    writeDirectingMemoryNotesDraft('chat-1', {
      draft: {
        originalId: null,
        revision: 2,
        headRevision: 'src-2',
        initialText: '',
        text: '새 기억 메모 초안',
        author: '사용자',
        kind: 'author-note',
      },
      retiring: null,
    });
    writeDirectingWorkControlsDraft('chat-1', {
      values: { genre: 'noir', tension: 8 },
      baseValues: { genre: 'open', tension: 5 },
    });
    writeDirectingNarrativeDraft('chat-1', {
      fact: { claimId: 'fact-1', text: '항구 창고에서 열쇠를 주웠다.' },
      epistemic: {
        key: 'ep-1:ent-1',
        originalState: 'unaware',
        state: 'suspects',
        perceived: '누군가 서랍을 뒤졌다고 의심한다.',
        perceivedTouched: true,
      },
      thread: { claimId: 'thread-1', resolutionText: '편지 발신인이 밝혀졌다.' },
    });

    // Isolated per chatId
    expect(readDirectingAuthorNoteDraft('chat-2')).toBeNull();
    expect(readDirectingMemoryNotesDraft('chat-2')).toBeNull();
    expect(readDirectingWorkControlsDraft('chat-2')).toBeNull();
    expect(readDirectingNarrativeDraft('chat-2')).toBeNull();

    // Restores exact payloads for chat-1
    expect(readDirectingAuthorNoteDraft('chat-1')).toEqual({
      text: '문체를 더 건조하게',
      baseText: '기존 노트',
    });
    expect(readDirectingMemoryNotesDraft('chat-1')?.draft?.text).toBe('새 기억 메모 초안');
    expect(readDirectingWorkControlsDraft('chat-1')).toEqual({
      values: { genre: 'noir', tension: 8 },
      baseValues: { genre: 'open', tension: 5 },
    });
    expect(readDirectingNarrativeDraft('chat-1')).toEqual({
      fact: { claimId: 'fact-1', text: '항구 창고에서 열쇠를 주웠다.' },
      epistemic: {
        key: 'ep-1:ent-1',
        originalState: 'unaware',
        state: 'suspects',
        perceived: '누군가 서랍을 뒤졌다고 의심한다.',
        perceivedTouched: true,
      },
      thread: { claimId: 'thread-1', resolutionText: '편지 발신인이 밝혀졌다.' },
    });

    // Section priority follows notes -> work -> narrative
    expect(firstRestoredDirectingSection('chat-1', true)).toBe('notes');
    clearDirectingAuthorNoteDraft('chat-1');
    expect(firstRestoredDirectingSection('chat-1', true)).toBe('notes');
    clearDirectingMemoryNotesDraft('chat-1');
    expect(firstRestoredDirectingSection('chat-1', true)).toBe('work');
    expect(firstRestoredDirectingSection('chat-1', false)).toBe('narrative');
    clearDirectingWorkControlsDraft('chat-1');
    expect(firstRestoredDirectingSection('chat-1', true)).toBe('narrative');
    clearDirectingNarrativeDraft('chat-1');
    expect(firstRestoredDirectingSection('chat-1', true)).toBeNull();
  });

  it('ignores malformed or mismatched-chat payloads safely', () => {
    writePersistentDraft(directingDraftKey('chat-1', 'author-note'), '{not-json');
    writePersistentDraft(
      directingDraftKey('chat-1', 'work-controls'),
      JSON.stringify({ chatId: 'chat-other', values: {}, baseValues: {} })
    );
    writePersistentDraft(
      directingDraftKey('chat-1', 'narrative'),
      JSON.stringify({
        chatId: 'chat-1',
        fact: { claimId: '', text: 'ignored' },
        epistemic: {
          key: 'ep',
          originalState: 'invalid',
          state: 'knows',
          perceived: '',
          perceivedTouched: false,
        },
        thread: null,
      })
    );
    writePersistentDraft(
      directingDraftKey('chat-1', 'memory-notes'),
      JSON.stringify({ chatId: 'chat-1', draft: { invalid: true }, retiring: null })
    );

    expect(readDirectingAuthorNoteDraft('chat-1')).toBeNull();
    expect(readDirectingWorkControlsDraft('chat-1')).toBeNull();
    expect(readDirectingNarrativeDraft('chat-1')).toBeNull();
    expect(readDirectingMemoryNotesDraft('chat-1')).toBeNull();

    forgetChatStorage('chat-1');
  });

  it('keeps narrative and notes tabs mounted with hidden in DirectingPanel', () => {
    const source = readFileSync(join(root, 'web/features/story/DirectingPanel.tsx'), 'utf8');
    expect(source).toContain("hidden={section !== 'work'}");
    expect(source).toContain("hidden={section !== 'narrative'}");
    expect(source).toContain("hidden={section !== 'notes'}");
    expect(source).not.toContain("{section === 'narrative' &&");
    expect(source).not.toContain("{section === 'notes' &&");
    expect(source).toContain('noteDirty || workDirty || storyNotesDirty || narrativeDirty');
  });
});
