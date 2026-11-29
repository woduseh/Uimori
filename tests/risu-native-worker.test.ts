import { afterEach, expect, test } from 'vitest';
import { trackNativeRisuEntropy } from '../server/risu/risu-native-entropy.js';
import {
  disposeIdleNativeRisuWorkers,
  runNativeRisuWorker,
} from '../server/risu/risu-native-worker.js';

const CBS_MODULE = new URL('../server/risu/risu-native-cbs.js', import.meta.url);

function cbsInput(template: string) {
  return {
    native: {
      version: 1 as const,
      card: { name: '우이' },
      assets: [],
      sourceHash: '0'.repeat(64),
    },
    fields: { text: template },
    context: {
      native: {
        version: 1 as const,
        card: { name: '우이' },
        assets: [],
        sourceHash: '0'.repeat(64),
      },
      variables: { mood: '평온' },
      charName: '우이',
      userName: '재연',
    },
  };
}

afterEach(async () => {
  await disposeIdleNativeRisuWorkers();
});

test('runNativeRisuWorker reuses idle warm worker while isolating entropy tracking per run', async () => {
  const first = await trackNativeRisuEntropy(() =>
    runNativeRisuWorker<{ fields: Record<string, string> }>(
      CBS_MODULE,
      'evaluateNativeRisuFieldsInWorker',
      cbsInput('{{random::A::B}}')
    )
  );
  expect(['A', 'B']).toContain(first.value.fields.text);
  expect(first.entropyUsed).toBe(true);

  const second = await trackNativeRisuEntropy(() =>
    runNativeRisuWorker<{ fields: Record<string, string> }>(
      CBS_MODULE,
      'evaluateNativeRisuFieldsInWorker',
      cbsInput('{{char}}와 {{user}} ({{getvar::mood}})')
    )
  );
  expect(second.value.fields.text).toBe('우이와 재연 (평온)');
  expect(second.entropyUsed).toBe(false);
});

test('runNativeRisuWorker terminates aborted or concurrent workers cleanly and recovers on next run', async () => {
  const controller = new AbortController();
  const aborted = runNativeRisuWorker<{ fields: Record<string, string> }>(
    CBS_MODULE,
    'evaluateNativeRisuFieldsInWorker',
    cbsInput('{{char}}'),
    3000,
    controller.signal
  );
  controller.abort();
  await expect(aborted).rejects.toThrow('CANCELLED');

  const [a, b] = await Promise.all([
    runNativeRisuWorker<{ fields: Record<string, string> }>(
      CBS_MODULE,
      'evaluateNativeRisuFieldsInWorker',
      cbsInput('첫째 {{char}}')
    ),
    runNativeRisuWorker<{ fields: Record<string, string> }>(
      CBS_MODULE,
      'evaluateNativeRisuFieldsInWorker',
      cbsInput('둘째 {{user}}')
    ),
  ]);
  expect(a.fields.text).toBe('첫째 우이');
  expect(b.fields.text).toBe('둘째 재연');

  await disposeIdleNativeRisuWorkers();
  const afterDispose = await runNativeRisuWorker<{ fields: Record<string, string> }>(
    CBS_MODULE,
    'evaluateNativeRisuFieldsInWorker',
    cbsInput('복구 {{char}}')
  );
  expect(afterDispose.fields.text).toBe('복구 우이');
});
