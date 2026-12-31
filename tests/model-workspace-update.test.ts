import { describe, expect, test } from 'vitest';
import type { ModelWorkspace } from '../core/product.js';
import { translationPolicy } from '../core/translation-settings.js';
import { modelWorkspacePatch } from '../web/features/providers/model-workspace-update.js';

const base: ModelWorkspace = {
  revision: 3,
  routes: { main: { id: 'original' }, translation: null },
  translationPolicy: translationPolicy(),
  selectionRevisionModel: { id: 'selectionRevision' },
  illustrationPromptModel: { id: 'inherited' },
  judgment: { provider: 'typesafe' },
  judgmentPricing: [],
};
const draft = { ...base, routes: { ...base.routes, main: { id: 'chosen' } } };

describe('role model updates', () => {
  test('emits only changed fields without expectedRevision', () => {
    expect(modelWorkspacePatch(base, draft)).toEqual({
      routes: { main: { id: 'chosen' } },
    });
    expect(modelWorkspacePatch(base, base)).toEqual({});
  });

  test('retains explicit clears and omits untouched roles and judgment settings', () => {
    expect(modelWorkspacePatch(base, { ...base, selectionRevisionModel: null })).toEqual({
      selectionRevisionModel: null,
    });
    const selection = {
      provider: 'openai' as const,
      connectionId: 'one',
      modelId: 'choice',
      images: false,
    };
    expect(modelWorkspacePatch(base, { ...base, judgment: selection })).toEqual({
      judgment: selection,
    });
    expect(modelWorkspacePatch(base, draft)).not.toHaveProperty('judgment');
    expect(modelWorkspacePatch(base, draft)).not.toHaveProperty('expectedRevision');
  });
});
