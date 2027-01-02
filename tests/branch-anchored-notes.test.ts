import { expect, test, vi } from 'vitest';
import { forkChat } from '../server/chat/chat-fork.js';
import { exportChatTranscript } from '../server/chat/chat-transcript.js';
import { rewindChatBranch, selectChatBranch } from '../server/chat/scene-tree.js';
import { readHelperUserNotes } from '../server/helper/helper-user-notes-tools.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestStore } from './fixtures/story.js';

function branches() {
  const store = createTestStore();
  const { id: chatId } = createFixtureChat(store, '갈래별 사용자 메모');
  const append = (text: string, parentRevision: string | null, advanceHead = true) =>
    store.transaction(() =>
      store.sources.createStandaloneInTransaction(chatId, { text, parentRevision, advanceHead })
    ).id;
  const start = append('갈림길', null);
  const a = append('왼쪽', start);
  const b = append('오른쪽', start, false);
  const leaf = append('오른쪽 끝', b, false);
  const write = async (args: Record<string, unknown>) => {
    const result = await executeMcpTool(
      'context_notes',
      { action: 'notes_write', chatId, ...args },
      {
        store,
        signal: new AbortController().signal,
        chatChanged() {},
        chatDeleted() {},
        sceneChanged() {},
      }
    );
    const block = result.content[0]!;
    if (block.type !== 'text' || result.isError) throw new Error(JSON.stringify(block));
    return JSON.parse(block.text).note.id as string;
  };
  const preview = (atSourceId: string | null) =>
    readHelperUserNotes(store, chatId, { atSourceId }).notes.map((note) => note.text);
  const current = () => store.userNotes.detail(chatId).notes.map((note) => note.text);
  const select = (targetHeadRevision: string) =>
    selectChatBranch(store, chatId, { targetHeadRevision });
  return { store, chatId, a, b, leaf, start, append, write, preview, current, select };
}

test('an empty head skips history but keeps its notes revision and off-branch checkpoints', async () => {
  const { store, chatId, b, write, preview } = branches();
  const history = vi.spyOn(store, 'history');
  expect(store.userNotes.detail(chatId)).toEqual({ notes: [], notesRevision: 0 });
  expect(history).not.toHaveBeenCalled();
  await write({ text: '오른쪽 비밀', atRevision: b });
  history.mockClear();
  expect(store.userNotes.detail(chatId)).toEqual({ notes: [], notesRevision: 1 });
  expect(readHelperUserNotes(store, chatId)).toMatchObject({ notes: [], notesRevision: 1 });
  expect(history).not.toHaveBeenCalled();
  expect(preview(b)).toEqual(['오른쪽 비밀']);
});

test('explicit root and off-branch notes survive switching, rewinding and copying that branch', async () => {
  const { store, chatId, a, b, leaf, start, append, write, preview, current, select } = branches();
  await write({ text: '왼쪽 비밀' });
  await write({ text: '공통', atRevision: null });
  await write({ text: '오른쪽 비밀', atRevision: b });
  expect(current()).toEqual(['왼쪽 비밀', '공통']);
  expect(preview(b)).toEqual(['공통', '오른쪽 비밀']);
  expect(preview(leaf)).toEqual(preview(b));
  expect(exportChatTranscript(store, chatId, leaf).notes.map((n) => n.text)).toEqual(preview(b));
  const copy = forkChat(store, chatId, { fromRevision: leaf, idempotencyKey: 'fork-b' });
  expect(store.userNotes.detail(copy.id).notes.map((n) => n.text)).toEqual(preview(b));
  select(leaf);
  expect(current()).toEqual(['공통', '오른쪽 비밀']);
  expect(preview(a)).toEqual(['왼쪽 비밀', '공통']);
  select(a);
  expect(current()).toEqual(['왼쪽 비밀', '공통']);
  select(b);
  expect(current()).toEqual(['공통', '오른쪽 비밀']);
  append('오른쪽 새 결말', b);
  expect(current()).toEqual(['공통', '오른쪽 비밀']);
  rewindChatBranch(store, chatId, { toSourceId: start });
  expect(current()).toEqual(['공통']);
  rewindChatBranch(store, chatId, { toSourceId: null });
  expect(current()).toEqual(['공통']);
});

test('anchored edits only update matching versions, while ordinary edits stay local to the head', async () => {
  const { b, leaf, write, preview, current, select } = branches();
  const common = await write({ text: '처음', atRevision: null });
  await write({ text: '왼쪽 수정', replacesId: common });
  expect(preview(b)).toEqual(['처음']);
  const right = await write({ text: '오른쪽 수정', replacesId: common, atRevision: b });
  expect(preview(leaf)).toEqual(['오른쪽 수정']);
  expect(current()).toEqual(['왼쪽 수정']);
  const corrected = await write({ replacesId: right, text: '오른쪽 정정' });
  expect(preview(leaf)).toEqual(['오른쪽 정정']);
  await write({ replacesId: corrected, retired: true, atRevision: b });
  expect(preview(leaf)).toEqual([]);
  expect(current()).toEqual(['왼쪽 수정']);
  select(b);
  expect(current()).toEqual([]);
  expect(preview(null)).toEqual(['처음']);
});
