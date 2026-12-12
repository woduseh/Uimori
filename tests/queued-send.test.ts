import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ReaderDetail } from '../core/types.js';
import { createComposerDraft } from '../web/features/story/composer-draft.js';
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
});

function tab(initial = '예약한 문장') {
  const composerDraft = createComposerDraft();
  composerDraft.write(initial);
  const draftIdentity = { current: { text: initial, revision: 0 } };
  const editDraft = (text: string) => {
    draftIdentity.current = { text, revision: draftIdentity.current.revision + 1 };
    composerDraft.write(text);
    scheduleRequestTextWrite(draftKey, text);
  };
  let queue!: ReturnType<typeof useQueuedSend>;
  function Composer() {
    queue = useQueuedSend({
      selected: chatId,
      destination: 'story',
      viewKey: chatId,
      detail: {
        chat: { id: chatId, settingsRevision: 3 },
        profile: { revision: 2 },
      } as ReaderDetail,
      navigation: { current: { chat: chatId, source: '', destination: 'story', epoch: 0 } },
      currentDraftKey: { current: draftKey },
      draftIdentity,
      composerDraft,
      draftKey,
      editDraft,
      requestDraft: { current: { text: initial, images: [] } },
      decoding: { current: null },
      loreResetDraft: false,
      loreResetDraftRef: { current: false },
      submitLocks: { current: new Set() },
      hasPendingCommand: () => false,
      activeRun: () => ({ id: 'first' }),
      editLoreContextReset: vi.fn(),
      acceptInputTranslation: vi.fn(),
      setNotice: vi.fn(),
    });
    return null;
  }
  renderToStaticMarkup(createElement(Composer));
  return { queue, composerDraft, editDraft };
}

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
