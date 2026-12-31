import { expect, test } from 'vitest';
import { buildTranslationContinuationInstruction } from '../core/translation-continuation.js';
import type { ProviderRequest } from '../core/transport.js';
import { applyTranslationPartialContinuation } from '../server/execution/translation-job-helpers.js';

test.each(['prompt', 'json'] as const)(
  'a %s continuation keeps the selected translation language',
  (mode) => {
    const contract = 'Translate the source into Japanese.';
    const text = '風が吹いた。';
    const request: ProviderRequest = {
      role: 'translation',
      modelId: 'synthetic',
      stable: { contract, tools: [] },
      input: { task: contract, controls: {}, source: { text: 'The wind blew. Rain fell.' } },
    };
    if (mode === 'prompt') {
      request.prompt = {
        compilerVersion: 'risu-native-prompt-2',
        messages: [
          {
            id: 'original',
            role: 'system',
            content: [{ type: 'text', text: contract }],
            completion: 'complete',
            provenance: { blockId: 'original', origin: 'prompt' },
          },
        ],
        cachePlan: [],
        values: {},
      };
    }
    const continued = applyTranslationPartialContinuation(request, {
      text,
      instruction: buildTranslationContinuationInstruction(),
      jsonInstruction: buildTranslationContinuationInstruction(undefined, 'json'),
    });
    const instruction =
      mode === 'prompt' ? JSON.stringify(continued.prompt?.messages.at(-1)) : continued.input.task;
    expect(continued.stable.contract).toBe(contract);
    expect(JSON.stringify(continued)).toContain(text);
    expect(instruction).toContain('target language');
    expect(instruction).not.toMatch(/Korean/i);
  }
);
