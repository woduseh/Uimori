import { describe, expect, test } from 'vitest';
import type { ModelWorkspace } from '../core/product.js';
import { translationPolicy } from '../core/translation-settings.js';
import { modelWorkspaceUpdate } from '../web/features/providers/model-workspace-update.js';

const base: ModelWorkspace = {
  revision: 3,
  routes: { main: { id: 'original' }, translation: null },
  translationPolicy: translationPolicy(),
  helperModel: { id: 'helper' },
  illustrationPromptModel: { id: 'inherited' },
  judgment: { provider: 'typesafe' },
  judgmentPricing: [],
};
const draft = { ...base, routes: { ...base.routes, main: { id: 'chosen' } } };

describe('role model updates', () => {
  test('carries only local edits over unrelated policy and route changes', () => {
    const latest = {
      ...base,
      revision: 5,
      routes: { ...base.routes, translation: { id: 'translator' } },
      translationPolicy: { ...base.translationPolicy, contextMode: 'source-only' as const },
      mainJudgmentEnabled: true,
      helperModel: null,
    };
    expect(modelWorkspaceUpdate(base, draft, latest)).toEqual({
      expectedRevision: 5,
      routes: { main: { id: 'chosen' }, translation: { id: 'translator' } },
    });
  });
  test('retains an explicit clear, rejects overlapping changes and accepts matching edits', () => {
    const latest = { ...base, revision: 4, routes: { ...base.routes, main: { id: 'other' } } };
    expect(modelWorkspaceUpdate(base, draft, latest)).toBeNull();
    expect(modelWorkspaceUpdate(base, { ...base, helperModel: null }, latest)).toEqual({
      expectedRevision: 4,
      routes: latest.routes,
      helperModel: null,
    });
    expect(
      modelWorkspaceUpdate(
        base,
        { ...base, helperModel: null },
        {
          ...latest,
          helperModel: { id: 'remote' },
        }
      )
    ).toBeNull();
    expect(modelWorkspaceUpdate(base, draft, { ...draft, revision: 4 })).toEqual({
      expectedRevision: 4,
      routes: draft.routes,
    });
  });
  test('does not replace a concurrently selected judgment provider', () => {
    const selection = {
      provider: 'openai' as const,
      connectionId: 'one',
      modelId: 'choice',
      images: false,
    };
    const remote = { ...base, revision: 4, judgment: { ...selection, images: true } };
    expect(modelWorkspaceUpdate(base, { ...base, judgment: selection }, remote)).toBeNull();
    expect(modelWorkspaceUpdate(base, draft, remote)).not.toHaveProperty('judgment');
  });
});
