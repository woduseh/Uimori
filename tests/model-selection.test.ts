import { expect, test } from 'vitest';
import { modelOptionLabel } from '../web/features/story/storyLabels.js';
import {
  isModelSelectable,
  mainModelSetup,
  useModelSelection,
} from '../web/features/providers/model-selection.js';
import { createTestStore } from './fixtures/story.js';

test('setup goes to the missing step without assigning a model', () => {
  const store = createTestStore();
  const connection = store.product.connection({
    title: 'Local fixture',
    protocol: 'fixture-sse-v1',
    endpoint: 'http://127.0.0.1:9',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Writing',
    connectionId: connection.id,
    modelId: 'local-model',
    maxOutputTokens: 512,
    temperature: null,
  });
  const connections = [connection];
  expect(mainModelSetup({ connections: [], models: [] })).toMatchObject({
    tab: 'connections',
    message: expect.stringContaining('추가'),
  });
  expect(mainModelSetup({ connections, models: [] })).toMatchObject({
    tab: 'connections',
    message: expect.stringContaining('등록'),
  });
  expect(
    mainModelSetup({ connections: [{ ...connection, enabled: false }], models: [model] })
  ).toMatchObject({ tab: 'connections', message: expect.stringContaining('켜 주세요') });
  expect(mainModelSetup({ connections, models: [model] }).tab).toBe('models');

  const disabled = { ...model, enabled: false };
  const models = [disabled];
  expect(mainModelSetup({ connections, models }).tab).toBe('connections');
  expect(isModelSelectable(model, models, connections)).toBe(false);
  const selection = useModelSelection(models, connections);
  expect(selection.choices).toEqual([]);
  expect(selection.canSelect(model)).toBe(false);
});

test('an existing OpenAI Batch model is unavailable on a custom address until explicitly saved for realtime', () => {
  const store = createTestStore();
  const input = {
    title: 'Responses',
    protocol: 'openai-responses-v1',
    endpoint: 'https://api.openai.com/v1',
    enabled: true,
  };
  const official = store.product.connection(input);
  const preset = {
    title: '본문',
    connectionId: official.id,
    modelId: 'test',
    maxOutputTokens: 512,
    temperature: null,
  };
  const batch = store.product.model({ ...preset, executionMode: 'batch' });
  expect(isModelSelectable(batch, [batch], [official])).toBe(true);
  const custom = store.product.connection(
    { ...input, endpoint: 'https://compatible.invalid/v1' },
    official.id
  );
  expect(isModelSelectable(batch, [batch], [custom])).toBe(false);
  expect(useModelSelection([batch], [custom]).choices).toHaveLength(0);
  expect(modelOptionLabel(batch, store.product.library(), { unavailable: true })).toBe(
    '본문 (실행 방식 확인 필요)'
  );
  expect(() => store.product.modelSnapshot(batch.id)).toThrow(/official OpenAI Responses/);
  const realtime = store.product.model(preset, batch.id);
  expect(isModelSelectable(realtime, [realtime], [custom])).toBe(true);
  expect(store.product.modelSnapshot(batch.id).executionMode).toBeUndefined();
});
