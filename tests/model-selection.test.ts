import { expect, test } from 'vitest';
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
