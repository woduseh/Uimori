import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { defaultCreativePolicy } from '../core/creative-policy.js';
import {
  createEmptyNativeWork,
  pruneNativeWorkEntityId,
  pruneNativeWorkEpistemicId,
} from '../core/native-work.js';
import type { ContentEditModel, ResourceSaveResult } from '../core/resource-editing.js';
import { endpointRequest } from '#contracts';
import { ApiError } from '../web/lib/api.js';
import {
  readRecovery,
  writeRecovery,
  deleteRecoveryIfToken,
  type RecoveryBuffer,
} from '../web/features/library/editor-recovery.js';
import { ResourceEditorSession } from '../web/features/library/resource-editor-session.js';
import { nativeContentDraft } from '../web/features/library/native-content-draft.js';
import { shownRejection } from './shown-error.js';

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock('../web/lib/api.js', async (original) => ({
  ...(await original<typeof import('../web/lib/api.js')>()),
  callEndpoint: (...[endpoint, input]: Parameters<typeof endpointRequest>) => {
    const { path, body } = endpointRequest(endpoint, input);
    return body === undefined ? api(path) : api(path, body);
  },
}));
vi.mock('../web/features/library/editor-recovery.js', () => ({
  readRecovery: vi.fn(),
  writeRecovery: vi.fn(),
  deleteRecoveryIfToken: vi.fn(),
}));

const model: ContentEditModel = {
  kind: 'bot',
  title: 'Original',
  description: '',
  text: 'Body',
  loading: 'pinned',
  relatedIds: [],
  package: nativeContentDraft('bot'),
};
const saved = (value = model, revision = 1, id = 'one') => ({ ...value, id, revision });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const sessions: ResourceEditorSession[] = [];
const disk = new Map<string, RecoveryBuffer<unknown>>();
function editor(targetId: string | null = 'one', initialRevision?: number) {
  const session = new ResourceEditorSession({
    editorKey: targetId ? `content:${targetId}` : 'new:content:bot',
    kind: 'content',
    targetId,
    initialModel: model,
    initialRevision,
  });
  sessions.push(session);
  return session;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(api).mockReset().mockResolvedValue(saved());
  disk.clear();
  vi.mocked(readRecovery)
    .mockReset()
    .mockImplementation(async (key) => structuredClone(disk.get(key)));
  vi.mocked(writeRecovery)
    .mockReset()
    .mockImplementation(async (key, value, expectedToken) => {
      if (expectedToken && disk.get(key)?.token !== expectedToken) throw new Error('Another draft');
      if (value) disk.set(key, structuredClone(value));
      else disk.delete(key);
    });
  vi.mocked(deleteRecoveryIfToken)
    .mockReset()
    .mockImplementation(async (key, token) => {
      if (disk.get(key)?.token === token) disk.delete(key);
      return structuredClone(disk.get(key));
    });
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('localStorage', { setItem: vi.fn() });
  const storage = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  });
});
afterEach(async () => {
  for (const session of sessions.splice(0)) session.dispose();
  await vi.runAllTimersAsync();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('one owner applies consecutive updates and recognizes both form and raw-input reverts', async () => {
  const session = editor();
  await session.open();
  session.setModel((current) => ({ ...current, title: 'Edited' }));
  session.setModel((current) => ({ ...current, description: 'Latest' }));
  expect(session.snapshot().local.model).toMatchObject({ title: 'Edited', description: 'Latest' });
  expect(session.snapshot()).toMatchObject({ dirty: true, autosavePending: true });
  await session.flush();
  const token = disk.get('content:one')?.token;
  expect(token).toEqual(expect.any(String));
  session.setModel(model);
  expect(session.snapshot().dirty).toBe(false);
  session.setField('raw', '[unfinished');
  expect(session.snapshot().dirty).toBe(true);
  session.setField('raw', undefined);
  expect(session.snapshot()).toMatchObject({ dirty: false, autosavePending: false });
  await session.flush();
  expect(deleteRecoveryIfToken).toHaveBeenLastCalledWith('content:one', token);
  expect(disk.has('content:one')).toBe(false);
});

test('save acknowledges only sent input and preserves later edits with the accepted revision', async () => {
  const session = editor();
  await session.open();
  const first = { ...model, title: 'First' };
  const later = { ...first, description: 'Typed while saving' };
  session.setModel(first);
  const response = deferred<ResourceSaveResult>();
  const started = deferred<void>();
  vi.mocked(api).mockImplementationOnce(() => {
    started.resolve();
    return response.promise as ReturnType<typeof api>;
  });
  const saving = session.save();
  await started.promise;
  session.setModel(later);
  response.resolve({ saved: saved(first, 2), created: false });
  await saving;
  expect(session.snapshot()).toMatchObject({
    local: { model: later },
    document: { baseRevision: 2, baseModel: first },
    dirty: true,
    saving: false,
    autosavePending: true,
  });
  expect(writeRecovery).toHaveBeenLastCalledWith('content:one', {
    token: expect.any(String),
    revision: 2,
    model: later,
    rawFields: {},
  });
  vi.mocked(api).mockResolvedValueOnce({ saved: saved(later, 3), created: false });
  await session.save();
  expect(api).toHaveBeenLastCalledWith(
    '/resources/save',
    expect.objectContaining({
      id: 'one',
      expectedRevision: 2,
      model: later,
    })
  );
  expect(session.snapshot()).toMatchObject({ dirty: false, autosavePending: false });
});

test('new resources migrate ordered recovery writes to their saved ID without losing later input', async () => {
  const session = editor(null);
  await session.open();
  const first = { ...model, title: 'New card' };
  const later = { ...first, text: 'Still writing' };
  session.setModel(first);
  const stored = deferred<void>();
  vi.mocked(writeRecovery).mockReturnValueOnce(stored.promise);
  const oldWrite = session.flush();
  await Promise.resolve();
  await Promise.resolve();
  const response = deferred<ResourceSaveResult>();
  const started = deferred<void>();
  vi.mocked(api).mockImplementationOnce(() => {
    started.resolve();
    return response.promise as ReturnType<typeof api>;
  });
  const saving = session.save();
  await started.promise;
  session.setModel(later);
  response.resolve({ saved: saved(first, 1, 'created'), created: true });
  await Promise.resolve();
  expect(
    vi.mocked(writeRecovery).mock.calls.filter(([key]) => key === 'new:content:bot')
  ).toHaveLength(1);
  stored.resolve();
  await oldWrite;
  await saving;
  expect(session.editorKey).toBe('content:created');
  expect(
    vi.mocked(writeRecovery).mock.calls.filter(([key]) => !key.startsWith('resource-creation:'))
  ).toEqual([
    ['new:content:bot', { token: expect.any(String), revision: null, model: first, rawFields: {} }],
    ['content:created', { token: expect.any(String), revision: 1, model: later, rawFields: {} }],
  ]);
  expect(deleteRecoveryIfToken).toHaveBeenCalledWith(
    'new:content:bot',
    vi.mocked(writeRecovery).mock.calls[0][1]?.token
  );
});

test.each([false, true])(
  'old native drafts upgrade before editing and retry their frozen creation without losing later edits (%s)',
  async (edited) => {
    const session = editor(null);
    const work = { ...createEmptyNativeWork(), premiseMd: '첫 장면 원고' };
    const defaultPolicy = defaultCreativePolicy('roleplay');
    defaultPolicy.context.epistemicMode = 'strict';
    defaultPolicy.perspective.person = 'first';
    const submitted = {
      kind: 'bot',
      format: 'native-work-v1',
      title: '은빛 서점',
      description: '',
      work: { ...work, defaultPolicy, policyInheritance: { perspective: true } },
    };
    const current = {
      ...submitted,
      work: { ...work, policy: { context: { epistemicMode: 'strict' } } },
    };
    const draft = edited ? { ...submitted, title: '수정 중인 은빛 서점' } : submitted;
    const rawFields: Record<string, string> = edited ? { code: '작성 중인 스크립트' } : {};
    disk.set('new:content:bot', { token: 'draft', revision: null, model: draft, rawFields });
    disk.set(
      'resource-creation:new:content:bot:' + sessionStorage.getItem('uimori:editor-tab-scope'),
      {
        token: 'frozen',
        revision: null,
        model: { key: 'frozen', copy: false, model: submitted },
        rawFields: {},
      }
    );
    await session.open();
    expect(session.snapshot().local.model).toEqual({ ...current, title: draft.title });
    expect(session.snapshot().local.rawFields).toEqual(rawFields);
    api.mockResolvedValueOnce({
      saved: { ...current, id: 'new', revision: 2, title: '서버에서 수정된 제목' },
      created: false,
    });
    await session.save();
    expect(api).toHaveBeenCalledWith(
      '/resources/save',
      expect.objectContaining({ model: submitted, idempotencyKey: 'frozen' })
    );
    expect(session.snapshot()).toMatchObject({
      dirty: edited,
      conflict: edited,
      creationPending: false,
    });
    if (edited) {
      expect(session.snapshot().document.baseModel).toEqual(current);
      expect(session.snapshot().local.rawFields).toEqual(rawFields);
    } else {
      expect(session.snapshot().local.model).toMatchObject({ title: '서버에서 수정된 제목' });
    }
  }
);

test('invalid recovered input stays local, waits for explicit save, and blocks helper capture', async () => {
  vi.mocked(readRecovery).mockResolvedValueOnce({
    token: 'recovered',
    revision: 1,
    model,
    rawFields: { raw: '[unfinished' },
  });
  const session = editor();
  await session.open();
  expect(session.snapshot()).toMatchObject({
    dirty: true,
    autosavePending: false,
    recovery: 'saved',
  });
  session.pendingField('raw', true);
  session.prepareOnSave('raw', () => {
    throw new Error('Invalid JSON');
  });
  expect(() => session.captureForHelper()).toThrow('Invalid JSON');
  await expect(session.save()).rejects.toThrow('Invalid JSON');
  expect(api).toHaveBeenCalledTimes(1);
  expect(session.snapshot().local.rawFields.raw).toBe('[unfinished');
  expect(session.snapshot().saving).toBe(false);
});

test('helper capture is detached from later edits and clean resources send only their revision', async () => {
  const session = editor();
  await session.open();
  expect(session.captureForHelper()).toMatchObject({
    source: 'saved',
    targetId: 'one',
    revision: 1,
  });
  expect(session.captureForHelper()).not.toHaveProperty('model');
  session.setModel({ ...model, title: 'Captured' });
  session.prepareOnSave('raw', (current) => ({ ...current, text: 'Prepared input' }));
  const capture = session.captureForHelper();
  session.setModel({ ...model, title: 'Later' });
  expect(capture).toMatchObject({
    source: 'unsaved',
    model: { title: 'Captured', text: 'Prepared input' },
  });
});

test('an untitled resource is named in Korean in the helper capture', async () => {
  const { title: _, ...untitled } = model;
  const untitledModel =
    untitled as unknown as import('../core/resource-editing.js').LegacyRisuContentEditModel;
  vi.mocked(api).mockResolvedValue(saved(untitledModel));
  const session = new ResourceEditorSession({
    editorKey: 'default-prompt:one',
    kind: 'content',
    targetId: 'one',
    initialModel: untitledModel,
  });
  sessions.push(session);
  await session.open();
  expect(session.captureForHelper()?.title).toBe('기본 프롬프트');
  session.setModel({ ...untitledModel, text: 'Edited' });
  expect(session.captureForHelper()?.title).toBe('기본 프롬프트');
});

test('a freshly loaded baseline still recovers an older draft and checks later server edits', async () => {
  const draft = { ...model, title: '남겨 둔 원고' };
  disk.set('content:one', {
    token: 'draft-1',
    revision: 1,
    model: draft,
    rawFields: { source: '아직 적용하지 않은 원문' },
  });
  const session = editor('one', 2);
  await session.open();
  expect(api).not.toHaveBeenCalled();
  expect(session.snapshot()).toMatchObject({
    document: { baseRevision: 2, baseModel: model },
    local: { model: draft, rawFields: { source: '아직 적용하지 않은 원문' } },
    dirty: true,
    conflict: true,
  });
  api.mockResolvedValue(saved({ ...model, title: '도우미가 저장한 제목' }, 3));
  await session.refresh();
  expect(api).toHaveBeenCalledTimes(1);
  expect(session.snapshot()).toMatchObject({
    local: { model: draft },
    dirty: true,
    conflict: true,
  });
  await session.discard();
  expect(api).toHaveBeenCalledTimes(2);
  expect(session.snapshot()).toMatchObject({
    document: { baseRevision: 3 },
    local: { model: { title: '도우미가 저장한 제목' } },
    dirty: false,
    conflict: false,
  });
});

test('closing during initial recovery loading never deletes the unread buffer', async () => {
  const recovery = deferred<RecoveryBuffer<ContentEditModel> | undefined>();
  vi.mocked(readRecovery).mockReturnValueOnce(recovery.promise);
  const session = editor();
  const opening = session.open();
  await Promise.resolve();
  expect(readRecovery).toHaveBeenCalled();
  expect(session.snapshot().ready).toBe(false);
  session.dispose();
  recovery.resolve({ revision: 1, model: { ...model, title: 'Recovered' }, rawFields: {} });
  await opening;
  expect(writeRecovery).not.toHaveBeenCalled();
  expect(session.snapshot().ready).toBe(false);
});

test('late refreshes cannot replace a newer save, and external revisions preserve dirty input', async () => {
  const session = editor();
  await session.open();
  const response = deferred<ReturnType<typeof saved>>();
  const started = deferred<void>();
  vi.mocked(api).mockImplementationOnce(() => {
    started.resolve();
    return response.promise as ReturnType<typeof api>;
  });
  const refreshing = session.refresh();
  await started.promise;
  const local = { ...model, title: 'Local' };
  session.setModel(local);
  vi.mocked(api).mockResolvedValueOnce({ saved: saved(local, 3), created: false });
  await session.save();
  response.resolve(saved({ ...model, title: 'Old response' }, 2));
  await refreshing;
  expect(session.snapshot()).toMatchObject({
    local: { model: local },
    document: { baseRevision: 3 },
  });
  session.setModel({ ...local, text: 'Unsaved' });
  vi.mocked(api).mockResolvedValueOnce(saved({ ...model, title: 'External' }, 4));
  await session.refresh();
  expect(session.snapshot()).toMatchObject({
    conflict: true,
    local: { model: { text: 'Unsaved' } },
  });
  expect(await shownRejection(session.save())).toContain('저장된 자료가 바뀌었어요');
});

test('discard reports a superseded reload so other drafts stay intact', async () => {
  const session = editor();
  await session.open();
  session.setModel({ ...model, title: 'First edit' });
  const read = deferred<ReturnType<typeof saved>>();
  vi.mocked(api).mockImplementationOnce(() => read.promise as ReturnType<typeof api>);
  const discarding = session.discard();
  await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
  session.setModel({ ...model, title: 'Newer edit' });
  read.resolve(saved());
  expect(await discarding).toBe(false);
  expect(session.snapshot()).toMatchObject({
    dirty: true,
    local: { model: { title: 'Newer edit' } },
  });
  expect(await session.discard()).toBe(true);
  expect(session.snapshot().dirty).toBe(false);
});

test('a save made elsewhere during discard still clears the discarded recovery copy', async () => {
  const session = editor();
  await session.open();
  session.setModel({ ...model, title: 'Discard me' });
  await session.flush();
  expect(disk.get('content:one')).toMatchObject({ model: { title: 'Discard me' } });
  const discardRead = deferred<ReturnType<typeof saved>>();
  vi.mocked(api).mockImplementationOnce(() => discardRead.promise as ReturnType<typeof api>);
  const discarding = session.discard();
  await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
  const external = { ...model, title: 'External' };
  vi.mocked(api).mockResolvedValueOnce(saved(external, 2));
  await session.refresh();
  discardRead.resolve(saved(external, 2));
  await discarding;
  expect(disk.has('content:one')).toBe(false);
  expect(session.snapshot()).toMatchObject({
    dirty: false,
    conflict: false,
    local: { model: external },
  });
  const reopened = editor();
  await reopened.open();
  expect(reopened.snapshot()).toMatchObject({ dirty: false, recovery: 'none' });
});

test('a refresh during undo waits for it, so the restored revision is kept and later edits raise no conflict', async () => {
  const session = editor();
  await session.open();
  const restored = { ...model, title: 'Restored' };
  const response = deferred<ResourceSaveResult>();
  vi.mocked(api).mockImplementationOnce(() => response.promise as ReturnType<typeof api>);
  const undoing = session.undo();
  vi.mocked(api).mockResolvedValueOnce(saved(restored, 2));
  const refreshing = session.refresh();
  response.resolve({ saved: saved(restored, 2), created: false } as ResourceSaveResult);
  expect(await undoing).toBe(2);
  await refreshing;
  expect(session.snapshot()).toMatchObject({
    dirty: false,
    local: { model: restored },
    document: { baseRevision: 2 },
  });
  session.setModel({ ...restored, text: 'Typed after restore' });
  vi.mocked(api).mockResolvedValueOnce(saved(restored, 2));
  await session.refresh();
  expect(session.snapshot()).toMatchObject({ dirty: true, conflict: false });
});

test('a save made elsewhere while this editor saves is read once the save settles', async () => {
  const session = editor();
  await session.open();
  const local = { ...model, title: 'Mine' };
  session.setModel(local);
  const response = deferred<ResourceSaveResult>();
  vi.mocked(api).mockImplementationOnce(() => response.promise as ReturnType<typeof api>);
  const saving = session.save();
  const external = { ...model, title: 'Elsewhere' };
  vi.mocked(api).mockResolvedValueOnce(saved(external, 3));
  const refreshing = session.refresh();
  response.resolve({ saved: saved(local, 2), created: false } as ResourceSaveResult);
  await saving;
  await refreshing;
  expect(session.snapshot()).toMatchObject({
    dirty: false,
    local: { model: external },
    document: { baseRevision: 3 },
  });
});

test('save conflicts preserve local input and clean reload restores the latest baseline', async () => {
  const session = editor();
  await session.open();
  session.setModel({ ...model, title: 'Keep me' });
  vi.mocked(api).mockRejectedValueOnce(new ApiError('Revision changed', 409));
  await expect(session.save()).rejects.toThrow('Revision changed');
  expect(session.snapshot()).toMatchObject({
    dirty: true,
    conflict: true,
    local: { model: { title: 'Keep me' } },
  });
  const latest = { ...model, title: 'External' };
  vi.mocked(api).mockResolvedValueOnce(saved(latest, 2));
  await session.reloadSaved();
  expect(session.snapshot()).toMatchObject({
    dirty: false,
    conflict: false,
    local: { model: latest },
    document: { baseRevision: 2 },
  });
});

test.each(['save', 'discard', 'copy'] as const)(
  '%s only clears its own recovery write, preserving another tab across reopen',
  async (action) => {
    const a = editor();
    const b = editor();
    await a.open();
    await b.open();
    const own = { ...model, title: 'B saved input' };
    const newer = { ...model, title: 'A newer unsaved input' };
    b.setModel(own);
    await b.flush();
    const ownToken = disk.get('content:one')?.token;
    a.setModel(newer);
    await a.flush();
    const newerToken = disk.get('content:one')?.token;
    expect(newerToken).not.toBe(ownToken);
    if (action === 'save' || action === 'copy') {
      vi.mocked(api).mockResolvedValueOnce({
        saved: saved(own, 2, action === 'copy' ? 'copy' : 'one'),
        created: action === 'copy',
      });
      await b.save(undefined, { copy: action === 'copy' });
    } else await b.discard();
    expect(deleteRecoveryIfToken).toHaveBeenCalledWith('content:one', ownToken);
    expect(disk.get('content:one')).toMatchObject({ token: newerToken, model: newer });
    const reopened = editor();
    await reopened.open();
    expect(reopened.snapshot()).toMatchObject({ local: { model: newer }, recovery: 'saved' });
  }
);

test('a clean session with no loaded buffer cannot clear another tab recovery', async () => {
  const clean = editor();
  const dirty = editor();
  await clean.open();
  await dirty.open();
  dirty.setModel({ ...model, title: 'Other tab' });
  await dirty.flush();
  await clean.flush();
  expect(deleteRecoveryIfToken).not.toHaveBeenCalled();
  expect(disk.get('content:one')?.model).toMatchObject({ title: 'Other tab' });
});

test('a failed copy does not clear a pre-existing conflict or silently discard a pending admission', async () => {
  const session = editor();
  await session.open();
  session.setModel({ ...model, title: 'Local changes' });
  vi.mocked(api).mockRejectedValueOnce(new ApiError('Revision changed', 409));
  await expect(session.save()).rejects.toThrow('Revision changed');
  expect(session.snapshot().conflict).toBe(true);

  vi.mocked(api).mockRejectedValueOnce(new Error('Connection lost'));
  await expect(session.save(undefined, { copy: true })).rejects.toThrow('Connection lost');
  expect(session.snapshot()).toMatchObject({ conflict: true, dirty: true, saving: false });
  const pending = disk.get(
    'resource-creation:content:one:' + sessionStorage.getItem('uimori:editor-tab-scope')
  )?.model as { key: string; model: ContentEditModel } | undefined;
  expect(pending).toMatchObject({
    key: expect.any(String),
    copy: true,
    model: { title: 'Local changes' },
  });
  expect(await shownRejection(session.discard())).toContain('먼저 저장을 다시 시도');

  vi.mocked(api).mockResolvedValueOnce({
    saved: saved({ ...model, title: 'Local changes' }, 1, 'copy'),
    created: false,
  });
  await session.save();
  expect(api).toHaveBeenLastCalledWith(
    '/resources/save',
    expect.objectContaining({
      id: null,
      idempotencyKey: pending?.key,
      model: pending?.model,
    })
  );
  expect(session.snapshot()).toMatchObject({
    conflict: false,
    dirty: false,
    document: { targetId: 'copy' },
  });
});

test('an uncertain new-resource save survives reopening and replays the exact frozen model', async () => {
  const first = editor(null);
  await first.open();
  const submitted = { ...model, title: 'Sent draft' };
  const later = { ...submitted, text: 'Typed after a lost response' };
  first.setModel(submitted);
  vi.mocked(api).mockRejectedValueOnce(new Error('Connection lost'));
  await expect(first.save()).rejects.toThrow('Connection lost');
  expect(first.snapshot().creationPending).toBe(true);
  const pending = disk.get(
    'resource-creation:new:content:bot:' + sessionStorage.getItem('uimori:editor-tab-scope')
  )?.model as { key: string; model: ContentEditModel } | undefined;
  expect(pending).toMatchObject({ key: expect.any(String), model: submitted });
  first.setModel(later);
  await first.flush();
  first.dispose();
  await vi.runAllTimersAsync();

  const reopened = editor(null);
  await reopened.open();
  expect(reopened.snapshot().creationPending).toBe(true);
  expect(reopened.snapshot().local.model).toMatchObject(later);
  vi.mocked(api).mockResolvedValueOnce({
    saved: saved(submitted, 1, 'created-once'),
    created: false,
  });
  await reopened.save();
  expect(api).toHaveBeenLastCalledWith(
    '/resources/save',
    expect.objectContaining({
      id: null,
      idempotencyKey: pending?.key,
      model: submitted,
    })
  );
  expect(reopened.snapshot()).toMatchObject({
    document: { targetId: 'created-once', baseModel: submitted },
    local: { model: later },
    dirty: true,
    creationPending: false,
  });
  expect(disk.get('content:created-once')).toMatchObject({ model: later });
  expect(disk.get('new:content:bot')).toBeUndefined();
});

test('a rejected create releases its frozen key and retries the edited draft as a new intent', async () => {
  const session = editor(null);
  await session.open();
  session.setModel({ ...model, title: 'Invalid' });
  vi.mocked(api).mockRejectedValueOnce(new ApiError('Validation failed', 400));
  await expect(session.save()).rejects.toThrow('Validation failed');
  expect(
    disk.get(
      'resource-creation:new:content:bot:' + sessionStorage.getItem('uimori:editor-tab-scope')
    )
  ).toBeUndefined();

  session.setModel({ ...model, title: 'Corrected' });
  vi.mocked(api).mockResolvedValueOnce({
    saved: saved({ ...model, title: 'Corrected' }, 1, 'new'),
    created: true,
  });
  await session.save();
  expect(api).toHaveBeenLastCalledWith(
    '/resources/save',
    expect.objectContaining({
      model: expect.objectContaining({ title: 'Corrected' }),
      idempotencyKey: expect.any(String),
    })
  );
});

test('a temporary outbox write failure never sends a new resource request', async () => {
  const session = editor(null);
  await session.open();
  session.setModel({ ...model, title: 'Waiting' });
  vi.mocked(writeRecovery).mockRejectedValueOnce(new Error('Disk unavailable'));
  await expect(session.save()).rejects.toThrow('Disk unavailable');
  expect(api).not.toHaveBeenCalled();
  vi.mocked(api).mockResolvedValueOnce({
    saved: saved({ ...model, title: 'Waiting' }, 1, 'created'),
    created: true,
  });
  await session.save();
  expect(session.snapshot().document.targetId).toBe('created');
});

test('confirming a created resource preserves a later draft and detects another writer', async () => {
  const session = editor(null);
  await session.open();
  const submitted = { ...model, title: 'Sent draft' };
  const later = { ...submitted, text: 'Later local text' };
  const external = { ...submitted, description: 'Another window edited this' };
  session.setModel(submitted);
  vi.mocked(api).mockRejectedValueOnce(new Error('Connection lost'));
  await expect(session.save()).rejects.toThrow('Connection lost');
  session.setModel(later);
  vi.mocked(api).mockResolvedValueOnce({ saved: saved(external, 2, 'created'), created: false });
  const result = await session.save();

  expect(session.snapshot()).toMatchObject({
    document: { targetId: 'created', baseRevision: 1 },
    local: { model: later },
    dirty: true,
    conflict: true,
  });
  expect(result).toMatchObject({ creationIntent: true });
  expect(disk.get('content:created')).toMatchObject({ revision: 1, model: later });
  expect(await shownRejection(session.save())).toContain('저장된 자료가 바뀌었어요');

  vi.mocked(api).mockResolvedValueOnce(saved(external, 2, 'created'));
  const reopened = editor('created');
  await reopened.open();
  expect(reopened.snapshot()).toMatchObject({
    local: { model: later },
    dirty: true,
    conflict: true,
  });
});

test.each([400, 429])(
  'a %s on a replay cannot discard an earlier uncertain creation identity',
  async (status) => {
    const session = editor(null);
    await session.open();
    const submitted = { ...model, title: 'Maybe created' };
    session.setModel(submitted);
    vi.mocked(api).mockRejectedValueOnce(new Error('Connection lost'));
    await expect(session.save()).rejects.toThrow('Connection lost');
    const key = `resource-creation:new:content:bot:${sessionStorage.getItem('uimori:editor-tab-scope')}`;
    const pending = disk.get(key);
    expect(pending).toBeDefined();

    vi.mocked(api).mockRejectedValueOnce(new ApiError('Replay rejected', status));
    await expect(session.save()).rejects.toThrow('Replay rejected');
    expect(disk.get(key)).toEqual(pending);
    vi.mocked(api).mockResolvedValueOnce({ saved: saved(submitted, 1, 'created'), created: false });
    await session.save();
    expect(api).toHaveBeenLastCalledWith(
      '/resources/save',
      expect.objectContaining({ idempotencyKey: pending?.token, model: submitted })
    );
  }
);

test('syncExternalRevision advances baseRevision and prunes deleted native-work entity refs while preserving unsaved prose', async () => {
  const baseWork = createEmptyNativeWork();
  baseWork.premiseMd = '비 오는 골목 끝의 서점.';
  baseWork.policy = {
    perspective: {
      person: 'third',
      distance: 'limited',
      focalEntityId: 'ent-seoha',
      unreliableNarrator: false,
    },
  };
  baseWork.openings = [
    {
      id: 'open-1',
      title: '첫 장면',
      textMd: '서점의 종이 울렸다.',
      staging: {
        presentIds: ['ent-seoha', 'ent-yujin'],
        focalEntityId: 'ent-seoha',
      },
    },
  ];
  baseWork.defaultCastIds = ['ent-seoha', 'ent-yujin'];
  baseWork.protagonistIds = ['ent-seoha'];
  const nativeModel: Extract<ContentEditModel, { format: 'native-work-v1' }> = {
    kind: 'bot',
    format: 'native-work-v1',
    title: '안개 낀 서점',
    description: '출발점',
    work: baseWork,
  };
  vi.mocked(api).mockResolvedValueOnce({ ...nativeModel, id: 'work-1', revision: 1 });
  const session = new ResourceEditorSession({
    editorKey: 'content:work-1',
    kind: 'content',
    targetId: 'work-1',
    initialModel: nativeModel,
  });
  sessions.push(session);
  await session.open();

  session.setModel({
    ...nativeModel,
    title: '수정 중인 제목',
    work: { ...nativeModel.work, premiseMd: '아직 저장하지 않은 출발점 초안' },
  });
  expect(session.snapshot().dirty).toBe(true);

  const serverPrunedWork = pruneNativeWorkEntityId(baseWork, 'ent-seoha').work;
  vi.mocked(api).mockResolvedValueOnce({
    ...nativeModel,
    work: serverPrunedWork,
    id: 'work-1',
    revision: 3,
  });
  await session.syncExternalRevision(3, { deletedEntityId: 'ent-seoha' });
  const snap = session.snapshot();
  expect(snap).toMatchObject({
    dirty: true,
    conflict: false,
    document: { baseRevision: 3 },
  });
  const localContent = snap.local.model as Extract<ContentEditModel, { format: 'native-work-v1' }>;
  const localWork = localContent.work;
  expect(localContent.title).toBe('수정 중인 제목');
  expect(localWork.premiseMd).toBe('아직 저장하지 않은 출발점 초안');
  expect(localWork.policy?.perspective).toEqual({
    person: 'third',
    distance: 'limited',
    unreliableNarrator: false,
  });
  expect(localWork.defaultCastIds).toEqual(['ent-yujin']);
  expect(localWork.protagonistIds).toEqual([]);
  expect(localWork.openings[0]?.staging?.presentIds).toEqual(['ent-yujin']);
  expect(localWork.openings[0]?.staging?.focalEntityId).toBeUndefined();

  vi.mocked(api).mockResolvedValueOnce({
    saved: { ...(snap.local.model as ContentEditModel), id: 'work-1', revision: 4 },
    created: false,
  });
  await session.save();
  expect(api).toHaveBeenLastCalledWith(
    '/resources/save',
    expect.objectContaining({ expectedRevision: 3 })
  );
});

test('syncExternalRevision advances baseRevision and prunes deleted native-work epistemic refs while preserving unsaved prose', async () => {
  const blobHash = 'a'.repeat(64);
  const baseWork = createEmptyNativeWork();
  baseWork.premiseMd = '성당 지하 서고의 비밀.';
  baseWork.images = [
    {
      id: 'cg_secret',
      title: '비밀 문서 CG',
      description: '',
      blobHash,
      mime: 'image/png',
      allowedUse: 'inline',
    },
  ];
  baseWork.visuals = {
    assets: {
      cg_secret: {
        role: 'cg',
        use: 'explicit',
        visibility: { kind: 'requires-secret', secretId: 'epi-secret-1' },
      },
    },
  };
  const nativeModel: Extract<ContentEditModel, { format: 'native-work-v1' }> = {
    kind: 'bot',
    format: 'native-work-v1',
    title: '레만 연대기',
    description: '출발점',
    work: baseWork,
  };
  vi.mocked(api).mockResolvedValueOnce({ ...nativeModel, id: 'work-epi', revision: 2 });
  const session = new ResourceEditorSession({
    editorKey: 'content:work-epi',
    kind: 'content',
    targetId: 'work-epi',
    initialModel: nativeModel,
  });
  sessions.push(session);
  await session.open();

  session.setModel({
    ...nativeModel,
    work: { ...nativeModel.work, premiseMd: '아직 저장하지 않은 원고 초안' },
  });
  expect(session.snapshot().dirty).toBe(true);

  const serverPrunedWork = pruneNativeWorkEpistemicId(baseWork, 'epi-secret-1').work;
  vi.mocked(api).mockResolvedValueOnce({
    ...nativeModel,
    work: serverPrunedWork,
    id: 'work-epi',
    revision: 3,
  });
  await session.syncExternalRevision(3, { deletedEpistemicId: 'epi-secret-1' });
  const snap = session.snapshot();
  expect(snap).toMatchObject({
    dirty: true,
    conflict: false,
    document: { baseRevision: 3 },
  });
  const localContent = snap.local.model as Extract<ContentEditModel, { format: 'native-work-v1' }>;
  expect(localContent.work.premiseMd).toBe('아직 저장하지 않은 원고 초안');
  expect(localContent.work.visuals?.assets?.cg_secret?.visibility).toEqual({
    kind: 'author-only',
  });

  vi.mocked(api).mockResolvedValueOnce({
    saved: { ...(snap.local.model as ContentEditModel), id: 'work-epi', revision: 4 },
    created: false,
  });
  await session.save();
  expect(api).toHaveBeenLastCalledWith(
    '/resources/save',
    expect.objectContaining({ expectedRevision: 3 })
  );
});

test('syncExternalRevision preserves conflict and refuses to overwrite when another tab edited the manuscript', async () => {
  const baseWork = createEmptyNativeWork();
  baseWork.premiseMd = '초기 출발점';
  const nativeModel: Extract<ContentEditModel, { format: 'native-work-v1' }> = {
    kind: 'bot',
    format: 'native-work-v1',
    title: '안개 낀 서점',
    description: '출발점',
    work: baseWork,
  };
  vi.mocked(api).mockResolvedValueOnce({ ...nativeModel, id: 'work-2', revision: 1 });
  const session = new ResourceEditorSession({
    editorKey: 'content:work-2',
    kind: 'content',
    targetId: 'work-2',
    initialModel: nativeModel,
  });
  sessions.push(session);
  await session.open();

  // User starts editing premise locally
  session.setModel({
    ...nativeModel,
    work: { ...baseWork, premiseMd: '내 로컬 초안' },
  });
  // Remote tab edited premise on server (rev 2), then a graph entity was saved (rev 3)
  vi.mocked(api).mockResolvedValueOnce({
    ...nativeModel,
    work: { ...baseWork, premiseMd: '다른 탭에서 저장한 원격 원고' },
    id: 'work-2',
    revision: 3,
  });
  await session.syncExternalRevision(3);
  expect(session.snapshot()).toMatchObject({
    dirty: true,
    conflict: true,
    document: { baseRevision: 1 },
    local: { model: { work: { premiseMd: '내 로컬 초안' } } },
  });
  expect(await shownRejection(session.save())).toContain('저장된 자료가 바뀌었어요');
});

test('graph-only refresh bumps baseRevision silently without raising a conflict on dirty local edits', async () => {
  const session = editor();
  await session.open();
  session.setModel({ ...model, title: 'Unsaved local draft' });
  vi.mocked(api).mockResolvedValueOnce(saved(model, 5));
  await session.refresh();
  expect(session.snapshot()).toMatchObject({
    dirty: true,
    conflict: false,
    document: { baseRevision: 5 },
    local: { model: { title: 'Unsaved local draft' } },
  });
});

test('a graph-only save advances the recovery baseline for an already persisted draft', async () => {
  const session = editor();
  await session.open();
  session.setModel({ ...model, title: '원고 초안' });
  await session.flush();
  const firstToken = disk.get('content:one')?.token;
  vi.mocked(api).mockResolvedValueOnce(saved(model, 5));
  await session.syncExternalRevision(5);
  expect(writeRecovery).toHaveBeenLastCalledWith(
    'content:one',
    expect.objectContaining({ revision: 5 }),
    firstToken
  );
  const reopened = editor('one', 5);
  await reopened.open();
  expect(reopened.snapshot()).toMatchObject({
    dirty: true,
    conflict: false,
    local: { model: { title: '원고 초안' } },
  });
});

test('a background graph refresh cannot overwrite a newer recovery copy from another tab', async () => {
  const session = editor();
  await session.open();
  session.setModel({ ...model, title: '이 탭' });
  await session.flush();
  disk.set('content:one', {
    token: 'remote',
    revision: 1,
    model: { ...model, title: '다른 탭' },
    rawFields: {},
  });
  vi.mocked(api).mockResolvedValueOnce(saved(model, 5));
  await session.refresh();
  expect(disk.get('content:one')).toMatchObject({ token: 'remote', model: { title: '다른 탭' } });
  expect(session.snapshot()).toMatchObject({
    dirty: true,
    recovery: 'failed',
    local: { model: { title: '이 탭' } },
  });
});

test('a graph refresh cannot clear a real manuscript conflict after recovery', async () => {
  disk.set('content:one', {
    token: 'old',
    revision: 1,
    model: { ...model, title: '구버전 초안' },
    rawFields: {},
  });
  const session = editor('one', 3);
  await session.open();
  vi.mocked(api).mockResolvedValueOnce(saved(model, 5));
  await session.refresh();
  expect(session.snapshot()).toMatchObject({ conflict: true, dirty: true });
  await session.flush();
  expect(disk.get('content:one')).toMatchObject({ revision: 1 });
  expect(await shownRejection(session.save())).toContain('저장된 자료가 바뀌었어요');
  const reopened = editor('one', 5);
  await reopened.open();
  expect(reopened.snapshot()).toMatchObject({ conflict: true, dirty: true });
});

test('a revision race with a known unchanged manuscript can still resolve after a refresh', async () => {
  const session = editor();
  await session.open();
  session.setModel({ ...model, title: '이어 쓰기' });
  vi.mocked(api).mockRejectedValueOnce(new ApiError('Revision changed', 409));
  await expect(session.save()).rejects.toThrow('Revision changed');
  vi.mocked(api).mockResolvedValueOnce(saved(model, 5));
  await session.refresh();
  expect(session.snapshot()).toMatchObject({
    dirty: true,
    conflict: false,
    document: { baseRevision: 5 },
  });
  expect(disk.get('content:one')).toMatchObject({ revision: 5 });
});

test('undo records graphNotUndone flag while preserving numeric revision return value', async () => {
  const session = editor();
  await session.open();
  const restored = { ...model, title: 'Restored' };
  vi.mocked(api).mockResolvedValueOnce({
    saved: saved(restored, 2),
    created: false,
    graphNotUndone: true,
  } as ResourceSaveResult);
  expect(await session.undo()).toBe(2);
  expect(session.lastUndoGraphNotUndone).toBe(true);
});
