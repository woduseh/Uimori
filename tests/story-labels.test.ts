import { describe, expect, it } from 'vitest';
import type { Library, LibraryConnection, ModelPreset } from '../core/product.js';
import { modelOptionLabel, promptPresetOptionLabel } from '../web/features/story/storyLabels.js';

function makeLibrary(): Library {
  return {
    contents: [],
    assets: [],
    connections: [
      {
        id: 'conn-gemini',
        title: 'Gemini',
        protocol: 'google-gemini-v1',
        endpoint: '',
        enabled: true,
      },
      {
        id: 'conn-vertex',
        title: 'Vertex',
        protocol: 'vertex-gemini-v1',
        endpoint: '',
        enabled: true,
      },
      {
        id: 'conn-openai',
        title: 'OpenAI',
        protocol: 'openai-responses-v1',
        endpoint: '',
        enabled: true,
      },
    ] as LibraryConnection[],
    models: [
      {
        id: 'm1',
        title: 'Pro',
        connectionId: 'conn-gemini',
        modelId: 'gemini-3-pro',
        executionMode: 'batch',
        enabled: true,
      },
      {
        id: 'm2',
        title: 'Pro',
        connectionId: 'conn-gemini',
        modelId: 'gemini-3.5-pro',
        executionMode: 'realtime',
        enabled: true,
      },
      {
        id: 'm3',
        title: 'Flash',
        connectionId: 'conn-vertex',
        modelId: 'gemini-3-flash',
        executionMode: 'batch',
        enabled: true,
      },
      {
        id: 'm4',
        title: 'GPT',
        connectionId: 'conn-openai',
        modelId: 'gpt-5',
        executionMode: 'realtime',
        enabled: false,
      },
    ] as ModelPreset[],
  };
}

describe('storyLabels option formatters', () => {
  it('shows async badge only when includeAsync is true and disambiguates duplicate title+connection', () => {
    const library = makeLibrary();
    const [m1, m2, m3, m4] = library.models;

    expect(modelOptionLabel(m1!, library, { includeAsync: true })).toBe(
      'Pro (Gemini, Batch, gemini-3-pro)'
    );
    expect(modelOptionLabel(m1!, library, { includeAsync: false })).toBe(
      'Pro (Gemini, gemini-3-pro)'
    );
    expect(modelOptionLabel(m2!, library, { includeAsync: true })).toBe(
      'Pro (Gemini, gemini-3.5-pro)'
    );
    expect(modelOptionLabel(m3!, library, { includeAsync: true })).toBe('Flash (Vertex, Deferred)');
    expect(modelOptionLabel(m3!, library, { includeAsync: false })).toBe('Flash (Vertex)');
    expect(modelOptionLabel(m4!, library, { unavailable: true })).toBe(
      'GPT (모델 또는 프로바이더 비활성)'
    );
  });

  it('appends prompt format badges when programKind is present', () => {
    expect(
      promptPresetOptionLabel({ title: '네이티브 프롬', programKind: 'native-semantic' })
    ).toBe('네이티브 프롬 [네이티브]');
    expect(
      promptPresetOptionLabel({ title: '번역 프롬', programKind: 'native-translation-v1' })
    ).toBe('번역 프롬 [네이티브]');
    expect(promptPresetOptionLabel({ title: '리수 프롬', programKind: 'risu' })).toBe(
      '리수 프롬 [.risup]'
    );
    expect(promptPresetOptionLabel({ title: '기본' })).toBe('기본');
  });
});
