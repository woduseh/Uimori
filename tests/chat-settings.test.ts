import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Fastify from 'fastify';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, onTestFinished, test } from 'vitest';
import { DEFAULT_CHAT_GENERATION_DEFAULTS } from '../core/chat-settings.js';
import type { Chat } from '../core/types.js';
import {
  chatOptionRoutes,
  ChatOptionsStore,
  readHelperOptions,
} from '../server/chat/chat-options.js';
import { chatVariableRoutes } from '../server/chat/chat-variable-routes.js';
import { ChatGenerationSettings } from '../web/features/settings/ChatGenerationSettings.js';
import { reviewOptionDraft } from '../web/features/story/chat-option-draft.js';
import { JobActions } from '../web/features/reader/SceneJobWidgets.js';
import type { ChatOptionState } from '../core/chat-options.js';
import type { Job } from '../core/types.js';
import { queryKeys } from '../web/lib/query-client.js';
import { createFixtureChat } from './fixtures/chat.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { createTestStore } from './fixtures/story.js';

test('chat options store only binding and values and read current definitions over legacy rows', async () => {
  const store = createTestStore();
  const { id: chatId } = createFixtureChat(store, 'Options');
  const preset = (label: string) => ({
    title: 'Pinned prompt',
    role: 'main',
    program: nativePrompt('Write', { customPromptTemplateToggle: `tone=${label}=text` }),
  });
  const prompt = store.product.promptPreset(preset('Tone'));
  store.profiles.update(chatId, {
    expectedRevision: store.profiles.get(chatId).revision,
    pinned: { mainPromptPresetId: prompt.id },
  });
  const service = new ChatOptionsStore(store);
  const initial = service.get(chatId);
  const saved = () =>
    JSON.parse(
      String(
        store.db.prepare('SELECT body FROM chat_prompt_options WHERE chat_id=?').get(chatId)!.body
      )
    );
  const app = Fastify();
  onTestFinished(() => app.close());
  chatOptionRoutes(app, store);
  const post = (path: string, payload: object) =>
    app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/options/${path}`,
      payload,
    });
  const values = { tone: 'bold' };
  const command = { binding: initial.binding, values, expectedRevision: 0 };
  expect((await post('fixed', command)).statusCode).toBe(200);
  expect(saved()).toEqual({ binding: initial.binding, values });
  expect((await post('fixed', { ...command, operationId: 'old' })).statusCode).toBe(409);

  store.db
    .prepare('UPDATE chat_prompt_options SET body=? WHERE chat_id=?')
    .run(JSON.stringify({ ...saved(), definitions: initial.controls }), chatId);
  store.product.promptPreset(
    { ...preset('New tone'), expectedRevision: prompt.revision },
    prompt.id
  );
  const current = service.get(chatId);
  expect(current.fixedValues).toEqual(values);
  expect(current.binding.definitionHash).not.toBe(initial.binding.definitionHash);
  expect(current.controls).toContainEqual(
    expect.objectContaining({ id: 'tone', label: 'New tone' })
  );
  expect(readHelperOptions(store, chatId, {})).toMatchObject({
    binding: current.binding,
    definitions: current.controls,
    fixedValues: values,
  });
  expect(saved().definitions).toEqual(initial.controls);
  expect((await post('fixed', { ...command, expectedRevision: 1 })).statusCode).toBe(409);

  const staged = await post('oneoff', {
    binding: current.binding,
    expectedRevision: 1,
    values: { tone: 'soft' },
    operationId: 'legacy',
  });
  expect(staged.statusCode).toBe(200);
  expect(saved()).toEqual({ binding: initial.binding, values });
  const cancelled = await post(`pending/${staged.json().pending[0].id}/cancel`, {
    expectedRevision: 2,
  });
  expect(cancelled.json()).toMatchObject({ revision: 3, pending: [], fixedValues: values });
  expect(
    (await post('fixed', { binding: current.binding, values, operationId: 'legacy' })).statusCode
  ).toBe(200);
  expect(saved()).toEqual({ binding: current.binding, values });
});

test('variable replacements and patches accept legacy keys without bypassing revision or source checks', async () => {
  const store = createTestStore();
  const { id } = createFixtureChat(store, 'Variables');
  const app = Fastify();
  onTestFinished(() => app.close());
  chatVariableRoutes(app, store, () => {});
  const put = (payload: object) =>
    app.inject({
      method: 'PUT',
      url: `/api/chats/${id}/variables`,
      payload,
    });
  const values = { name: 'Mira' };
  expect(
    (await put({ values, expectedRevision: 0, expectedSourceHash: null })).json()
  ).toMatchObject({ revision: 1, values });
  const legacy = { idempotencyKey: 'legacy', expectedRevision: 1 };
  expect((await put({ ...legacy, set: { mood: 'happy' } })).json()).toMatchObject({ revision: 2 });
  expect((await put({ ...legacy, values })).statusCode).toBe(409);
  expect((await put({ values, expectedSourceHash: 'a'.repeat(64) })).statusCode).toBe(409);
  expect((await put({ unset: ['mood'], expectedRevision: 2 })).json()).toMatchObject({
    revision: 3,
    values,
  });
  expect((await put({ ...legacy, expectedRevision: 3, values: {} })).json()).toMatchObject({
    revision: 4,
    values: {},
  });
});

function renderGenerationSettings(chat: Chat, hasWorkScripts: boolean, client = new QueryClient()) {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ChatGenerationSettings, {
        chat,
        hasWorkScripts,
        onSaved: async () => {},
        onError: () => {},
        onDirtyChange: () => {},
        onSaveHandlerChange: () => {},
        onDiscardHandlerChange: () => {},
        onSaveRequest: () => {},
        disabled: false,
      })
    )
  );
}

test.each([true, false, undefined])(
  'a saved retry count inherits the global switch (%s) without selecting an override',
  (enabled) => {
    const chat = createFixtureChat(createTestStore(), 'Partial inheritance');
    const client = new QueryClient();
    if (enabled !== undefined)
      client.setQueryData(queryKeys.generationPolicy, {
        chat: { ...DEFAULT_CHAT_GENERATION_DEFAULTS, autoRefusalRetryEnabled: enabled },
        translation: { autoTranslate: false },
      });
    const html = renderGenerationSettings(
      {
        ...chat,
        settings: {
          ...chat.settings,
          autoRefusalRetryEnabled: undefined,
          autoRefusalMaxRetries: 5,
        },
      },
      false,
      client
    );
    expect(html).toMatch(/<option[^>]*value="partial"[^>]*selected[^>]*>부분 상속/);
    expect(html).toContain('이 채팅의 재생성 한도는 5회');
    expect(html.includes('현재 최대 5회 재생성해요.')).toBe(enabled === true);
    expect(html.includes('현재 꺼져 있어요.')).toBe(enabled === false);
  }
);

test('aux controls appear for work scripts and explicit chat overrides, including false', () => {
  const chat = createFixtureChat(createTestStore(), 'Generation settings');
  const render = (hasWorkScripts: boolean, workScriptAuxEnabled?: boolean) =>
    renderGenerationSettings(
      { ...chat, settings: { ...chat.settings, workScriptAuxEnabled } },
      hasWorkScripts
    );
  const label = '작품 스크립트 보조 모델 호출';
  expect(render(false)).not.toContain(label);
  expect(render(true)).toContain(label);
  expect(render(false, false)).toContain(label);
  expect(render(false, true)).toContain(label);
});

test('reviewOptionDraft drops edits already matching the latest saved fixed values', () => {
  const control = {
    id: 'tone',
    label: '톤',
    type: 'select' as const,
    default: 'calm',
    options: [
      { value: 'calm', label: '차분함' },
      { value: 'vivid', label: '생생함' },
    ],
  };
  const makeState = (revision: number, fixedValues: Record<string, string>): ChatOptionState => ({
    chatId: 'chat-1',
    revision,
    workspaceRevision: 1,
    binding: { owner: 'preset:1', definitionHash: 'hash-1' },
    program: {
      kind: 'native-semantic',
      controls: [control],
    } as unknown as ChatOptionState['program'],
    controls: [control],
    globalValues: { tone: 'calm' },
    fixedValues,
    pending: [],
    conflicts: [],
  });
  const base = makeState(1, {});
  const savedSame = makeState(2, { tone: 'vivid' });
  expect(reviewOptionDraft(base, { tone: { value: 'vivid' } }, savedSame)).toEqual({});
  const savedDifferent = makeState(2, { tone: 'calm' });
  expect(reviewOptionDraft(base, { tone: { value: 'vivid' } }, savedDifferent)).toEqual({
    tone: { value: 'vivid' },
  });
});

test('JobActions disables retry controls while translation task list is placeholder data', () => {
  const failedJob: Job = {
    id: 'job-1',
    chatId: 'chat-1',
    sourceRevision: 'src-1',
    sourceHash: 'hash-1',
    kind: 'translation',
    status: 'failed',
    attempt: 1,
    result: null,
    error: 'PROVIDER_ERROR',
    createdAt: '2027-01-02T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:00.000Z',
  };
  const html = renderToStaticMarkup(
    createElement(JobActions, {
      job: failedJob,
      refresh: async () => {},
      onError: () => {},
      disabled: true,
    })
  );
  expect(html).toContain('현재 설정으로 번역 다시 시도');
  expect(html).toMatch(/disabled=""[^>]*>현재 설정으로 번역 다시 시도/);
});
