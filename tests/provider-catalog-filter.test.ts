import { expect, test } from 'vitest';
import type { LibraryConnection, ModelPreset } from '../core/product.js';
import { filterProviderCatalog } from '../web/features/providers/provider-editor-state.js';

const connection = (id: string, title: string): LibraryConnection => ({
  id,
  title,
  revision: 1,
  endpoint: `https://${id}.example`,
  protocol: 'openai-responses-v1',
  enabled: true,
  catalogError: null,
});

const model = (id: string, connectionId: string, displayOrder: number): ModelPreset => ({
  id,
  connectionId,
  revision: 1,
  title: id,
  modelId: `model-${id}`,
  displayOrder,
  maxOutputTokens: 4096,
  temperature: null,
});

const connections = [connection('north', '창작'), connection('south', '번역')];
const models = [model('Draft', 'north', 2), model('Review', 'north', 1), model('Lost', 'gone', 1)];

test('model searches keep the matching provider and report its full saved preset count', () => {
  const result = filterProviderCatalog(connections, models, 'model-draft');
  expect(result.connections).toEqual([connections[0]]);
  expect(result.modelCounts.get('north')).toBe(2);
  expect(result.filteredModelsCount).toBe(1);
  expect(result.modelGroups[0].models).toEqual([models[0]]);
});

test('provider searches include their presets in display order and preserve empty connections', () => {
  const result = filterProviderCatalog(connections, models, 'north.example');
  expect(result.connections).toEqual([connections[0]]);
  expect(result.modelGroups[0].models).toEqual([models[1], models[0]]);
  const empty = filterProviderCatalog(connections, models, '번역');
  expect(empty.connections).toEqual([connections[1]]);
  expect(empty.modelGroups).toEqual([]);
});

test('orphaned presets stay visible independently of the provider matches', () => {
  const result = filterProviderCatalog(connections, models, 'lost');
  expect(result.connections).toEqual([]);
  expect(result.modelGroups).toEqual([{ models: [models[2]] }]);
});
