import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { createEmptyNativeCreativeProgram } from '../core/native-creative-program.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { countTextTokens } from '../core/text-tokens.js';
import { createApp, type App } from '../server/app.js';
import { Store } from '../server/store.js';
import type { AgentActionContext } from '../server/helper/agent-action-types.js';
import { storyEditTool } from '../server/helper/actions/story-actions.js';
import { chatManageTool } from '../server/helper/actions/chat-actions.js';
import { contextNotesTool } from '../server/helper/actions/context-actions.js';
import { resourceSaveTool } from '../server/helper/actions/resource-actions.js';
import { settingsManageTool } from '../server/helper/actions/settings-actions.js';
import { illustrationManageTool } from '../server/helper/actions/illustration-actions.js';

const tempDirs: string[] = [];
const openStores: Store[] = [];
const openApps: App[] = [];

function createTestStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v2-frictionless-'));
  tempDirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  openStores.push(store);
  return store;
}

function makeCtx(store: Store, activeChatId?: string): AgentActionContext {
  return {
    store,
    mode: 'mcp',
    activeChatId,
    signal: new AbortController().signal,
    readFit: (value: unknown) => countTextTokens(JSON.stringify(value)) <= 120_000,
    requireChatId: (args: { chatId?: string }) => {
      const id = args.chatId ?? activeChatId;
      if (!id) throw new Error('chatId required');
      return id;
    },
    optionalChatId: (args: { chatId?: string }) => args.chatId ?? activeChatId,
    runMutation: (apply: () => unknown) => apply(),
    effects: {
      chatChanged: () => {},
      chatDeleted: () => {},
      sceneChanged: () => {},
      emitEvent: () => {},
    },
    assertImageInputSupported: () => {},
    deliverImage: (v: unknown) => v,
  } as unknown as AgentActionContext;
}

async function invokeMulti(
  tool: {
    schema: { parse: (v: unknown) => Record<string, unknown> };
    actions: Record<
      string,
      {
        handler: (args: never, ctx: AgentActionContext) => unknown | Promise<unknown>;
      }
    >;
  },
  ctx: AgentActionContext,
  rawArgs: Record<string, unknown>
) {
  const parsed = tool.schema.parse(rawArgs);
  const action = String(parsed.action);
  return await tool.actions[action]!.handler(parsed as never, ctx);
}

afterEach(async () => {
  for (const app of openApps.splice(0)) await app.close();
  for (const store of openStores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('v2 frictionless agent mutations with optional CAS protection', () => {
  test('story_edit patch, co-edit translation, patch_many, restore, context_toggle, and bulk_replace_apply succeed without CAS ceremony while rejecting explicit stale guards', async () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '무제약 편집 테스트',
      description: '',
      work: createEmptyNativeWork(),
    }) as NativeWorkContent;
    const chat = store.createChat('원고 편집방', { botId: work.id });
    const ctx = makeCtx(store, chat.id);

    const s1 = (await invokeMulti(storyEditTool, ctx, {
      action: 'append',
      text: '유진은 주인공의 여동생이었다.',
      translationText: 'Yujin was the protagonist younger sister.',
    })) as { sourceId: string; sourceHash: string };

    const s2 = (await invokeMulti(storyEditTool, ctx, {
      action: 'append',
      text: '여동생 유진이 창문을 열었다.',
    })) as { sourceId: string };

    // 1. Direct guard-free literal patch + translation co-edit in one call!
    const patched = (await invokeMulti(storyEditTool, ctx, {
      action: 'patch',
      sourceId: s1.sourceId,
      changes: [{ oldText: '여동생', newText: '소꿉친구' }],
      translation: {
        sourceId: s1.sourceId,
        target: 'translation',
        changes: [{ oldText: 'younger sister', newText: 'childhood friend' }],
      },
    })) as { changed: boolean; revision: number };
    expect(patched.changed).toBe(true);
    expect(patched.revision).toBe(1);
    expect(store.source(s1.sourceId).text).toBe('유진은 주인공의 소꿉친구이었다.');

    // Explicit stale expectedRevision MUST still throw 409!
    await expect(
      invokeMulti(storyEditTool, ctx, {
        action: 'patch',
        sourceId: s1.sourceId,
        expectedRevision: 0,
        changes: [{ oldText: '소꿉친구', newText: '동료' }],
      })
    ).rejects.toThrow(/Scene changed/u);

    // 2. Guard-free bulk_replace_apply across the whole chat without targets or expectedHeadRevision
    const bulkApplied = (await invokeMulti(storyEditTool, ctx, {
      action: 'bulk_replace_apply',
      find: '여동생',
      replace: '소꿉친구',
    })) as { updatedCount: number };
    expect(bulkApplied.updatedCount).toBe(1);
    expect(store.source(s2.sourceId).text).toBe('소꿉친구 유진이 창문을 열었다.');

    // 3. Guard-free restore and context_toggle
    const restored = (await invokeMulti(storyEditTool, ctx, {
      action: 'restore',
      sourceId: s2.sourceId,
      versionRevision: 0,
    })) as { changed: boolean };
    expect(restored.changed).toBe(true);
    expect(store.source(s2.sourceId).text).toBe('여동생 유진이 창문을 열었다.');

    const toggled = (await invokeMulti(storyEditTool, ctx, {
      action: 'context_toggle',
      sourceId: s2.sourceId,
      sceneEnabled: false,
    })) as { changed: boolean; contextRevision: number };
    expect(toggled.changed).toBe(true);
    expect(toggled.contextRevision).toBe(1);

    // Explicit stale expectedRevision on context_toggle MUST still throw 409!
    await expect(
      invokeMulti(storyEditTool, ctx, {
        action: 'context_toggle',
        sourceId: s2.sourceId,
        expectedRevision: 0,
        sceneEnabled: true,
      })
    ).rejects.toThrow(/REVISION_CONFLICT/u);
  });

  test('chat_manage, context_notes, resource_save, settings_manage, and illustration_manage work without mandatory expectedRevision while honoring explicit CAS', async () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '설정 테스트 작품',
      description: '',
      work: createEmptyNativeWork(),
    }) as NativeWorkContent;

    const presetProgram = createEmptyNativeCreativeProgram('novel');
    presetProgram.controls = [
      {
        id: 'tone',
        type: 'select',
        label: '어조',
        default: 'calm',
        options: [
          { id: 'calm', label: '차분함', intent: '차분한 어조로 서술한다.' },
          { id: 'warm', label: '다정함', intent: '다정한 어조로 서술한다.' },
        ],
      },
    ];
    const preset = store.product.promptPreset({
      title: '테스트 프리셋',
      role: 'main',
      program: presetProgram,
      values: { tone: 'calm' },
    });

    const conn = store.product.connection({
      title: '테스트 연결',
      protocol: 'google-gemini-v1',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/models',
      enabled: true,
    });
    const model = store.product.model({
      title: '테스트 모델',
      connectionId: conn.id,
      modelId: 'gemini-2.5-pro',
      maxOutputTokens: 8192,
      temperature: null,
      enabled: true,
    });

    const chat = store.createChat('원래 제목', { botId: work.id });
    const ctx = makeCtx(store, chat.id);

    // 1. chat_manage rename + profile_update without expectedRevision
    const renamed = (await invokeMulti(chatManageTool, ctx, {
      action: 'rename',
      title: '새 제목',
    })) as { title: string; titleRevision: number };
    expect(renamed.title).toBe('새 제목');
    expect(renamed.titleRevision).toBe(1);

    await expect(
      invokeMulti(chatManageTool, ctx, {
        action: 'rename',
        title: '충돌 제목',
        expectedRevision: 0,
      })
    ).rejects.toThrow(/REVISION_CONFLICT/u);

    const updatedProfile = (await invokeMulti(chatManageTool, ctx, {
      action: 'profile_update',
      authorNote: '작가 메모 업데이트',
    })) as { changed: boolean; authorNote: string };
    expect(updatedProfile.changed).toBe(true);
    expect(updatedProfile.authorNote).toBe('작가 메모 업데이트');

    // 2. context_notes notes_write without expectedRevision
    const noteRes = (await invokeMulti(contextNotesTool, ctx, {
      action: 'notes_write',
      text: '작가 메모 추가',
    })) as { revision: number; note: { text: string } };
    expect(noteRes.revision).toBe(1);
    expect(noteRes.note.text).toBe('작가 메모 추가');

    // 3. settings_manage batch updates[] + combinations + options + model params/pricing without expectedRevision
    const batchSettings = (await invokeMulti(settingsManageTool, ctx, {
      action: 'update',
      updates: [
        { setting: 'global.mainPromptPreset', value: preset.id },
        { setting: 'global.mainModel', value: model.id },
        { setting: 'chat.maxCalls', value: 4 },
      ],
    })) as { updates: { setting: string; revision: number }[] };
    expect(batchSettings.updates).toHaveLength(3);

    const fixedOpts = (await invokeMulti(settingsManageTool, ctx, {
      action: 'options_fix',
      set: { tone: 'warm' },
    })) as { fixedValues: Record<string, unknown> };
    expect(fixedOpts.fixedValues.tone).toBe('warm');

    const combSaved = (await invokeMulti(settingsManageTool, ctx, {
      action: 'combination_save',
      title: '따뜻한 어조',
      values: { tone: 'warm' },
    })) as { id: string };
    const combUpdated = (await invokeMulti(settingsManageTool, ctx, {
      action: 'combination_update',
      id: combSaved.id,
      title: '차분한 어조',
      values: { tone: 'calm' },
    })) as { title: string };
    expect(combUpdated.title).toBe('차분한 어조');
    await invokeMulti(settingsManageTool, ctx, {
      action: 'combination_apply',
      id: combSaved.id,
    });
    const combDeleted = (await invokeMulti(settingsManageTool, ctx, {
      action: 'combination_delete',
      id: combSaved.id,
    })) as { deleted: boolean };
    expect(combDeleted.deleted).toBe(true);

    const paramRes = (await invokeMulti(settingsManageTool, ctx, {
      action: 'model_parameters_update',
      modelId: model.id,
      changes: { maxOutputTokens: 16384 },
    })) as { changed: boolean };
    expect(paramRes.changed).toBe(true);

    // 4. resource_save clone, save, undo, delete without expectedRevision / expectedSourceRevision
    const cloned = (await invokeMulti(resourceSaveTool, ctx, {
      action: 'clone',
      kind: 'content',
      sourceId: work.id,
      title: '복제된 작품',
    })) as { id: string; revision: number };
    expect(cloned.id).toBeTruthy();

    await invokeMulti(resourceSaveTool, ctx, {
      action: 'save',
      kind: 'content',
      id: cloned.id,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '수정된 복제 작품',
        description: '설명 추가',
        work: createEmptyNativeWork(),
      },
    });
    const undone = (await invokeMulti(resourceSaveTool, ctx, {
      action: 'undo',
      kind: 'content',
      id: cloned.id,
    })) as { title: string };
    expect(undone.title).toBe('복제된 작품');

    const deleted = (await invokeMulti(resourceSaveTool, ctx, {
      action: 'delete',
      kind: 'content',
      id: cloned.id,
    })) as { deleted: boolean };
    expect(deleted.deleted).toBe(true);

    // 5. illustration_manage profiles_save without expectedRevision
    const s1 = (await invokeMulti(storyEditTool, ctx, {
      action: 'append',
      text: '첫 장면 본문.',
    })) as { sourceId: string };

    const profRes = (await invokeMulti(illustrationManageTool, ctx, {
      action: 'profiles_save',
      profiles: [{ name: '유진', gender: 'girl', appearance: '단발머리, 남색 코트' }],
    })) as { changed: boolean; revision: number };
    expect(profRes.changed).toBe(true);
    expect(profRes.revision).toBe(1);

    // 6. chat_manage bookmark update/delete supports both frictionless call and explicit expectedRevision CAS
    const bmAdded = (await invokeMulti(chatManageTool, ctx, {
      action: 'bookmark',
      bookmarkAction: 'create',
      sourceId: s1.sourceId,
      title: '기억할 장면',
    })) as { bookmark: { id: string; revision: number } };
    const bmUpdated = (await invokeMulti(chatManageTool, ctx, {
      action: 'bookmark',
      bookmarkAction: 'update',
      bookmarkId: bmAdded.bookmark.id,
      title: '수정한 책갈피',
      expectedRevision: bmAdded.bookmark.revision,
    })) as { bookmark: { id: string; revision: number; title: string } };
    expect(bmUpdated.bookmark.title).toBe('수정한 책갈피');
    await expect(
      invokeMulti(chatManageTool, ctx, {
        action: 'bookmark',
        bookmarkAction: 'update',
        bookmarkId: bmAdded.bookmark.id,
        title: '구버전 충돌',
        expectedRevision: bmAdded.bookmark.revision,
      })
    ).rejects.toThrow(/REVISION_CONFLICT/u);
  });

  test('library, graph, appearance and chat writes accept omitted guards and return 409 for stale ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-crud-'));
    tempDirs.push(dir);
    const app = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'crud',
      testMode: true,
    });
    openApps.push(app);
    const store = app.store;
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '등대',
      description: '',
      work: createEmptyNativeWork(),
    });
    const chat = store.createChat('기록', { botId: work.id });
    const base = '/api/content/' + work.id;
    const edit = async (
      method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
      url: string,
      payload: Record<string, unknown>,
      guard = 'expectedRevision'
    ) => {
      const saved = await app.inject({ method, url, payload });
      expect(saved.statusCode, saved.body).toBe(200);
      const conflict = await app.inject({ method, url, payload: { ...payload, [guard]: 0 } });
      expect(conflict.statusCode, conflict.body).toBe(409);
      expect(conflict.json().code).toBe('REVISION_CONFLICT');
      return saved.json();
    };
    await edit('PATCH', '/api/bots/' + work.id + '/defaults', { persona: { mode: 'none' } });
    await edit(
      'PATCH',
      '/api/chats/' + chat.id + '/settings',
      { maxCalls: 3 },
      'expectedSettingsRevision'
    );
    await edit(
      'PUT',
      '/api/chats/' + chat.id + '/profile',
      { authorNote: '밤' },
      'expectedProfileRevision'
    );
    await edit('POST', '/api/themes/background', { scope: 'global', background: null });
    await edit('POST', '/api/themes/selection', {
      scope: 'global',
      dimension: 'palette',
      paletteId: null,
    });
    const folders = await edit('POST', '/api/library/folders', {
      category: 'bot',
      title: '첫 번째',
    });
    await edit('PATCH', '/api/library/folders/' + folders.folders[0].id, { title: '항구' });
    const first = await edit('POST', base + '/narrative-entities', {
      slug: 'keeper',
      name: '지기',
      kind: 'character',
    });
    const second = await edit('POST', base + '/narrative-entities', {
      slug: 'visitor',
      name: '손님',
      kind: 'character',
    });
    const relation = await edit('POST', base + '/narrative-relations', {
      fromEntityId: first.entity.id,
      toEntityId: second.entity.id,
      relationKind: 'friend',
    });
    const secret = await edit('POST', base + '/narrative-epistemics', {
      slug: 'fog',
      title: '안개',
      truthMd: '섬이 보여요.',
    });
    const staleDelete = await app.inject({
      method: 'DELETE',
      url: base + '/narrative-relations/' + relation.relation.id,
      payload: { expectedRevision: relation.contentRevision },
    });
    expect(staleDelete.statusCode).toBe(409);
    expect(store.product.stored('content', work.id).revision).toBe(secret.contentRevision);
    expect(
      (await app.inject({ method: 'GET', url: base + '/narrative-graph' })).json().relations
    ).toHaveLength(1);
    store.credentials.set('test-credential', 'synthetic-value');
    expect(() => store.credentials.set('test-credential', null, 0)).toThrow('REVISION_CONFLICT');
    expect(store.credentials.status('test-credential')).toEqual({ revision: 1, configured: true });
  });

  test('general CRUD HTTP endpoints accept omitted expectedRevision while still enforcing explicit stale guards', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-wave1a-http-'));
    tempDirs.push(dir);
    const app = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'test-wave1a',
      testMode: true,
    });
    openApps.push(app);
    const store = app.store;

    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'HTTP 경량화 작품',
      description: '',
      work: createEmptyNativeWork(),
    }) as NativeWorkContent;
    const chat = store.createChat('처음 제목', { botId: work.id });
    const src = store.transaction(() =>
      store.sources.createStandaloneInTransaction(chat.id, {
        text: '장면 본문입니다.',
        parentRevision: null,
      })
    );

    // 1. Chat rename, settings, profile, note, scene title, scene context without expected* tokens
    const renameOk = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/title`,
      payload: { title: '바꾼 제목' },
    });
    expect(renameOk.statusCode).toBe(200);
    expect(renameOk.json().title).toBe('바꾼 제목');

    const renameStale = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/title`,
      payload: { title: '충돌 제목', expectedTitleRevision: 0 },
    });
    expect(renameStale.statusCode).toBe(409);

    const settingsOk = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/settings`,
      payload: { maxCalls: 5 },
    });
    expect(settingsOk.statusCode).toBe(200);
    expect(settingsOk.json().settings.maxCalls).toBe(5);

    const profileOk = await app.inject({
      method: 'PUT',
      url: `/api/chats/${chat.id}/profile`,
      payload: { authorNote: '리비전 없이 저장' },
    });
    expect(profileOk.statusCode).toBe(200);
    expect(profileOk.json().authorNote).toBe('리비전 없이 저장');

    const titleOk = await app.inject({
      method: 'PATCH',
      url: `/api/sources/${src.id}/title`,
      payload: { title: '1장. 시작' },
    });
    expect(titleOk.statusCode).toBe(200);
    expect(titleOk.json().title).toBe('1장. 시작');

    const titleStale = await app.inject({
      method: 'PATCH',
      url: `/api/sources/${src.id}/title`,
      payload: { title: '다른 제목', expectedTitle: '옛 제목' },
    });
    expect(titleStale.statusCode).toBe(409);

    const ctxOk = await app.inject({
      method: 'PATCH',
      url: `/api/sources/${src.id}/scene-context`,
      payload: { sceneEnabled: false },
    });
    expect(ctxOk.statusCode).toBe(200);
    expect(ctxOk.json().sceneEnabled).toBe(false);

    const noteOk = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/notes`,
      payload: { author: '작가', text: '메모 본문' },
    });
    expect(noteOk.statusCode).toBe(200);
    expect(noteOk.json().revision).toBe(1);

    // 2. Resource clone, undo, library delete, prompt preset apply, provider connection/model update without expectedRevision
    const cloneOk = await app.inject({
      method: 'POST',
      url: '/api/resources/clone',
      payload: { kind: 'content', sourceId: work.id, title: '복제본' },
    });
    expect(cloneOk.statusCode).toBe(200);
    const clonedId = cloneOk.json().saved.id as string;

    const saveOk = await app.inject({
      method: 'POST',
      url: '/api/resources/save',
      payload: {
        kind: 'content',
        id: clonedId,
        model: {
          format: NATIVE_WORK_FORMAT,
          kind: 'bot',
          title: '수정된 복제본',
          description: '',
          work: createEmptyNativeWork(),
        },
      },
    });
    expect(saveOk.statusCode).toBe(200);

    const undoOk = await app.inject({
      method: 'POST',
      url: `/api/resources/content/${clonedId}/undo`,
      payload: {},
    });
    expect(undoOk.statusCode).toBe(200);
    expect(undoOk.json().saved.title).toBe('복제본');

    const deleteOk = await app.inject({
      method: 'DELETE',
      url: `/api/content/${clonedId}`,
      payload: {},
    });
    expect(deleteOk.statusCode).toBe(200);

    const preset = store.product.promptPreset({
      title: '새 프리셋',
      role: 'main',
      program: createEmptyNativeCreativeProgram('novel'),
      values: {},
    });
    const applyPresetOk = await app.inject({
      method: 'POST',
      url: '/api/prompt-workspace/apply',
      payload: { role: 'main', presetId: preset.id },
    });
    expect(applyPresetOk.statusCode).toBe(200);

    const conn = store.product.connection({
      title: '초기 연결',
      protocol: 'google-gemini-v1',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/models',
      enabled: true,
    });
    const updateConnOk = await app.inject({
      method: 'PUT',
      url: `/api/connections/${conn.id}`,
      payload: {
        title: '수정한 연결',
        protocol: 'google-gemini-v1',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/models',
        enabled: true,
      },
    });
    expect(updateConnOk.statusCode).toBe(200);
    expect(updateConnOk.json().title).toBe('수정한 연결');

    const selectIllPresetOk = await app.inject({
      method: 'POST',
      url: '/api/illustration-presets/selection',
      payload: { scope: 'global', presetId: null },
    });
    expect(selectIllPresetOk.statusCode).toBe(200);

    // 3. Wave 1-C: forkChat without idempotencyKey leaves no import_operations receipt clutter,
    // and selection revision accepts omitted hash/revision tokens (reaches the missing model check).
    const forkOk = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/fork`,
      payload: { fromRevision: src.id, title: '가벼운 사본' },
    });
    expect(forkOk.statusCode).toBe(200);
    expect(forkOk.json().title).toBe('가벼운 사본');
    expect(
      (store.db.prepare('SELECT count(*) AS n FROM import_operations').get() as { n: number }).n
    ).toBe(0);

    const reviseNoGuards = await app.inject({
      method: 'POST',
      url: `/api/sources/${src.id}/selection-revision`,
      payload: {
        target: 'source',
        draft: '장면 본문입니다.',
        start: 0,
        end: 2,
        instruction: '더 자연스럽게 다듬어 주세요',
      },
    });
    // Without a selection revision model configured, reaches MODEL_REQUIRED (409) instead of 400 validation or stale-hash 409
    expect(reviseNoGuards.statusCode).toBe(409);
    expect(reviseNoGuards.json()).toMatchObject({
      code: 'MODEL_REQUIRED',
      params: { role: 'selectionRevision' },
    });
  });
});
