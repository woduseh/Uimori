import { describe, expect, test } from 'vitest';
import { DEFAULT_MAIN_JUDGMENT_THRESHOLD } from '../core/main-judgment-settings.js';
import { createEmptyNativeCreativeProgram } from '../core/native-creative-program.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import { applyWorkspacePromptPreset, promptWorkspace } from '../server/library/prompt-workspace.js';
import { createTestStore, reopenTestStore } from './fixtures/story.js';

function fixture() {
  let store = createTestStore();
  const current = () => promptWorkspace(store);
  async function call(action: string, args: Record<string, unknown> = {}) {
    const response = await executeMcpTool(
      'resource_save',
      { kind: 'prompt-workspace', action, ...args },
      {
        store,
        signal: new AbortController().signal,
        chatChanged() {},
        chatDeleted() {},
        sceneChanged() {},
      }
    );
    const first = response.content[0];
    if (first?.type !== 'text') throw new Error('Missing MCP response');
    return JSON.parse(first.text);
  }
  return {
    get store() {
      return store;
    },
    reopen: () => {
      store = reopenTestStore(store);
    },
    current,
    save: (model: unknown) => call('save', { model }),
    undo: (expectedRevision?: number) => call('undo', { expectedRevision }),
    checkpoint: async (): Promise<string> =>
      (await call('checkpoint', { checkpointAction: 'create' })).checkpoint.id,
    restore: (checkpointId: string, expectedRevision?: number) =>
      call('checkpoint', { checkpointAction: 'restore', checkpointId, expectedRevision }),
  };
}

describe('prompt workspace resource restore', () => {
  test('undo and checkpoint restore include translation policy and main judgment settings', async () => {
    const f = fixture();
    const checkpoint = await f.checkpoint();
    const original = {
      translationPolicy: f.current().translationPolicy,
      mainJudgmentEnabled: false,
      mainJudgmentThreshold: DEFAULT_MAIN_JUDGMENT_THRESHOLD,
    };
    const changes = {
      translationPolicy: { ...original.translationPolicy, maxCalls: 23, maxRetries: 4 },
      mainJudgmentEnabled: true,
      mainJudgmentThreshold: 0.72,
    };
    expect(await f.save(changes)).toMatchObject({ revision: 2 });
    expect(f.current()).toMatchObject(changes);
    expect(await f.restore(checkpoint, 1)).toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(await f.undo(1)).toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(await f.undo()).toMatchObject({ revision: 3 });
    expect(f.current()).toMatchObject(original);
    await f.save(changes);
    expect(await f.restore(checkpoint)).toMatchObject({ revision: 5 });
    expect(f.current()).toMatchObject(original);
    await f.undo();
    expect(f.current()).toMatchObject(changes);
  });

  test('consecutive edits of the same preset can be undone or restored after restart', async () => {
    const f = fixture();
    const original = f.current().translation;
    const checkpoint = await f.checkpoint();
    const translation = {
      title: '번역 1',
      program: { kind: 'native-translation-v1', version: 1, constitution: {}, direction: {} },
      values: {},
    };
    expect(await f.save({ translation })).toMatchObject({ revision: 2 });
    expect(await f.save({ translation: original })).toMatchObject({ code: 'REVISION_CONFLICT' });
    await f.save({ translation: { ...f.current().translation, title: '번역 2' } });
    f.reopen();
    expect(await f.undo()).toMatchObject({ revision: 4 });
    expect(f.current().translation.title).toBe('번역 1');
    expect(await f.undo()).toMatchObject({ revision: 5 });
    expect(f.current().translation).toEqual({ ...original, presetRevision: 5 });
    await f.save({ translation });
    expect(await f.restore(checkpoint)).toMatchObject({ revision: 7 });
    expect(f.current().translation).toEqual({ ...original, presetRevision: 7 });
    expect(await f.undo()).toMatchObject({ revision: 8 });
    expect(f.current().translation.title).toBe('번역 1');
  });

  test('restores saved defaults and explicit workspace overrides after removing a control', async () => {
    const f = fixture();
    const program = createEmptyNativeCreativeProgram();
    program.controls = [
      { id: 'flag', type: 'boolean', label: '옵션', default: false, intent: 'Apply this option.' },
    ];
    const preset = f.store.product.promptPreset({
      title: '창작',
      role: 'main',
      program,
      values: { flag: true },
    });
    applyWorkspacePromptPreset(f.store, {
      role: 'main',
      presetId: preset.id,
      expectedRevision: f.current().revision,
    });
    await f.save({ main: { ...f.current().main, values: { flag: false } } });
    expect(f.current().main).toMatchObject({
      defaultValues: { flag: true },
      optionValues: { flag: false },
      values: { flag: false },
    });
    const original = f.current().main;
    await f.save({
      main: { title: '다른 창작', program: createEmptyNativeCreativeProgram(), values: {} },
    });
    expect(f.current().main.values).toEqual({});
    expect(await f.undo()).toMatchObject({ revision: 5 });
    expect(f.current().main).toEqual({ ...original, presetRevision: 3 });
    expect(f.store.product.available('prompt-preset', preset.id).values).toEqual({ flag: true });
  });

  test('independent preset saves break the restore chain even across later workspace edits', async () => {
    const f = fixture();
    const checkpoint = await f.checkpoint();
    const rename = (title: string) =>
      f.save({
        main: { ...f.current().main, title },
        translation: { ...f.current().translation, title },
      });
    await rename('작업공간 편집');
    const target = f.current().translation;
    f.store.product.promptPreset(
      {
        title: '독립 편집',
        role: 'translation',
        program: target.program,
        values: target.defaultValues,
        expectedRevision: target.presetRevision,
      },
      target.presetId
    );
    const independent = f.current();
    expect(await f.undo()).toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(await f.restore(checkpoint)).toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(f.current()).toEqual(independent);
    await rename('작업공간 재편집');
    expect(await f.undo()).toMatchObject({ revision: independent.revision + 2 });
    expect(f.current().translation.title).toBe('독립 편집');
    expect(await f.undo()).toMatchObject({ code: 'RESOURCE_UNDO_UNAVAILABLE' });
    expect(await f.restore(checkpoint)).toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(f.current().translation.title).toBe('독립 편집');
  });

  test('checkpoint restoration cannot overwrite a different preset selected at the same revision', async () => {
    const f = fixture();
    const checkpoint = await f.checkpoint();
    const replacement = f.store.product.promptPreset({
      title: '새 프리셋',
      role: 'main',
      program: createEmptyNativeCreativeProgram(),
    });
    applyWorkspacePromptPreset(f.store, {
      role: 'main',
      presetId: replacement.id,
      expectedRevision: f.current().revision,
    });
    expect(await f.restore(checkpoint)).toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(f.current().main.presetId).toBe(replacement.id);
    expect(f.current().main.title).toBe('새 프리셋');
  });
});
