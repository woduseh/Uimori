import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ReaderDetail } from '../core/types.js';
import { createTextStore } from '../web/features/story/text-store.js';
import * as suggestions from '../web/features/story/input-suggestion-settings.js';
import { scheduleRequestTextWrite } from '../web/features/story/request-image-draft.js';
import { type QueuedHandoff, useQueuedSend } from '../web/features/story/useQueuedSend.js';
import { forgetChatStorage, readPersistentDraft, storageKeys } from '../web/lib/storage-keys.js';

const chatId = 'queue-chat';
const draftKey = storageKeys.draft(chatId);
const parkedKey = storageKeys.queuedRequest(chatId);

function storage() {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
}

let options: { revision: number; workspaceRevision: number };
beforeEach(() => {
  options = { revision: 0, workspaceRevision: 1 };
  vi.stubGlobal('localStorage', storage());
  vi.stubGlobal('sessionStorage', storage());
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/runs/first')
      return Response.json({ id: 'first', status: 'completed', chatId, sourceRevision: 'src-1' });
    if (url === `/api/chats/${chatId}/options`) return Response.json({ chatId, ...options });
    throw new Error(`Unexpected request: ${url}`);
  });
});

afterEach(() => {
  forgetChatStorage(chatId);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function tab(initial = '예약한 문장') {
  const composerDraft = createTextStore();
  composerDraft.write(initial);
  const translation = { original: undefined as string | undefined };
  const pending = { current: false };
  const requestDraft = { current: { revision: 0, images: [] } };
  const acceptedSuggestion: { current: { key: string; text: string } | null } = { current: null };
  const editDraft = (text: string) => {
    requestDraft.current.revision++;
    composerDraft.write(text);
    scheduleRequestTextWrite(draftKey, text);
  };
  let queue!: ReturnType<typeof useQueuedSend>;
  function Composer() {
    queue = useQueuedSend({
      selected: chatId,
      destination: 'story',
      detail: {
        chat: { id: chatId, settingsRevision: 3 },
        profile: { revision: 2 },
      } as ReaderDetail,
      navigation: { current: { chat: chatId, source: '', destination: 'story', epoch: 0 } },
      currentDraftKey: { current: draftKey },
      requestDraft,
      composerDraft,
      draftKey,
      editDraft,
      decoding: { current: null },
      loreResetDraft: false,
      loreResetDraftRef: { current: false },
      submitLocks: { current: new Set() },
      hasPendingCommand: () => pending.current,
      activeRun: { id: 'first' },
      acceptedSuggestion,
      editLoreContextReset: vi.fn(),
      inputTranslation: {
        originalText: () => translation.original,
        restoreQueuedOriginal: (text) => {
          translation.original = text;
        },
        beginSend: () => undefined,
        accepted: () => {
          translation.original = undefined;
        },
      },
      setNotice: vi.fn(),
    });
    return null;
  }
  renderToStaticMarkup(createElement(Composer));
  return { queue, composerDraft, editDraft, acceptedSuggestion, translation, pending };
}

test('a returned queue merges both original texts independently of their translations', async () => {
  const { queue, composerDraft, editDraft, translation } = tab('First');
  translation.original = '첫 원문';
  expect(await queue.queueRequest()).toBe(true);
  expect(translation.original).toBeUndefined();
  editDraft('Second');
  translation.original = '둘째 원문';
  queue.cancelQueuedRequest();
  expect(composerDraft.read()).toBe('First\n\nSecond');
  expect(translation.original).toBe('첫 원문\n\n둘째 원문');
});

test('uncertain admission keeps the parked translation separate until explicit recovery', async () => {
  const owner = tab('First');
  owner.translation.original = '첫 원문';
  expect(await owner.queue.queueRequest()).toBe(true);
  const next = tab('둘째 원문');
  next.pending.current = true;
  next.queue.restoreParked(chatId);
  expect(next.composerDraft.read()).toBe('둘째 원문');
  expect(next.translation.original).toBeUndefined();
  expect(sessionStorage.getItem(parkedKey)).toContain('첫 원문');
  next.pending.current = false;
  next.queue.restoreParked(chatId);
  expect(next.composerDraft.read()).toBe('First\n\n둘째 원문');
  expect(next.translation.original).toBe('첫 원문\n\n둘째 원문');
  expect(sessionStorage.getItem(parkedKey)).toBeNull();
});

test.each(['sent', 'edited'] as const)(
  'queued suggestions count as %s only upon admission',
  async (event) => {
    const record = vi.spyOn(suggestions, 'recordSuggestionEvent').mockImplementation(() => {});
    const { queue, acceptedSuggestion } = tab();
    const original = { key: draftKey, text: event === 'sent' ? '예약한 문장' : '처음 제안' };
    acceptedSuggestion.current = original;
    expect(await queue.queueRequest()).toBe(true);
    expect(acceptedSuggestion.current).toBeNull();
    expect(JSON.parse(sessionStorage.getItem(parkedKey)!)).toEqual({
      text: '예약한 문장',
      loreContextReset: false,
    });
    queue.cancelQueuedRequest();
    expect(acceptedSuggestion.current).toEqual(original);
    expect(await queue.queueRequest()).toBe(true);
    expect(record).not.toHaveBeenCalled();
    await queue.sendQueuedRequest(false, async (handoff) => {
      handoff.state = 'committed';
      return true;
    });
    expect(record).toHaveBeenCalledExactlyOnceWith(event);
  }
);

test.each(['revision', 'workspaceRevision'] as const)(
  'a change to %s returns the queue ahead of new typing without dispatching',
  async (field) => {
    const { queue, composerDraft, editDraft } = tab();
    expect(await queue.queueRequest()).toBe(true);
    expect(localStorage.getItem(parkedKey)).toBeNull();
    expect(sessionStorage.getItem(parkedKey)).toBeTruthy();
    editDraft('후속 문장');
    options[field]++;
    const send = vi.fn();
    await queue.sendQueuedRequest(false, send);
    expect(send).not.toHaveBeenCalled();
    expect(composerDraft.read()).toBe('예약한 문장\n\n후속 문장');
    expect(readPersistentDraft(draftKey)).toBe(composerDraft.read());
    expect(sessionStorage.getItem(parkedKey)).toBeNull();
  }
);

test('a copied session can only recover text, while the original tab commits exactly once', async () => {
  const owner = tab();
  expect(await owner.queue.queueRequest()).toBe(true);
  const original = sessionStorage;
  const copy = storage();
  vi.stubGlobal('sessionStorage', copy);
  const other = tab('');
  other.queue.restoreParked(chatId);
  expect(other.composerDraft.read()).toBe('');
  copy.setItem(parkedKey, original.getItem(parkedKey)!);
  other.queue.restoreParked(chatId);
  expect(other.composerDraft.read()).toBe('예약한 문장');
  expect(original.getItem(parkedKey)).toBeTruthy();
  const send = vi.fn(async (handoff: QueuedHandoff) => {
    handoff.state = 'committed';
    return true;
  });
  await other.queue.sendQueuedRequest(false, send);
  expect(send).not.toHaveBeenCalled();
  vi.stubGlobal('sessionStorage', original);
  await owner.queue.sendQueuedRequest(false, send);
  await owner.queue.sendQueuedRequest(false, send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0].predecessorSource).toBe('src-1');
  expect(send.mock.calls[0]![0].revisions).toEqual({
    settingsRevision: 3,
    profileRevision: 2,
    optionsRevision: 0,
    workspaceRevision: 1,
  });
});

test('legacy local queue becomes unsent text and never a pending automatic send', async () => {
  localStorage.setItem(parkedKey, JSON.stringify({ text: '예전 예약', loreContextReset: true }));
  const { queue, composerDraft } = tab('작성 중');
  queue.restoreParked(chatId);
  expect(composerDraft.read()).toBe('예전 예약\n\n작성 중');
  expect(readPersistentDraft(draftKey)).toBe(composerDraft.read());
  expect(localStorage.getItem(parkedKey)).toBeNull();
  const send = vi.fn();
  await queue.sendQueuedRequest(false, send);
  expect(send).not.toHaveBeenCalled();
});

test('failed draft writes retain the recovery copy without prepending it again on return', async () => {
  const { queue, composerDraft, editDraft } = tab();
  expect(await queue.queueRequest()).toBe(true);
  const parked = sessionStorage.getItem(parkedKey);
  const full = () => {
    throw new DOMException('Full', 'QuotaExceededError');
  };
  localStorage.setItem = full;
  sessionStorage.setItem = full;
  editDraft('이후에 쓴 문장');
  queue.cancelQueuedRequest();
  expect(readPersistentDraft(draftKey)).toBeNull();
  expect(sessionStorage.getItem(parkedKey)).toBe(parked);
  queue.restoreParked(chatId);
  expect(composerDraft.read()).toBe('예약한 문장\n\n이후에 쓴 문장');
  editDraft('');
});

test('a delayed options read cannot clear later edits or reserve the stale draft', async () => {
  const { queue, composerDraft, editDraft } = tab();
  const pending = queue.queueRequest();
  editDraft('계속 편집한 내용');
  expect(await pending).toBe(false);
  expect(composerDraft.read()).toBe('계속 편집한 내용');
  expect(sessionStorage.getItem(parkedKey)).toBeNull();
  editDraft('');
});
