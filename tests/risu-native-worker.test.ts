import { afterEach, expect, test } from 'vitest';
import { trackNativeRisuEntropy } from '../server/risu/risu-native-entropy.js';
import {
  createNativeRisuWorkerSession,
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

test('createNativeRisuWorkerSession shares the warm pool across concurrent sessions and cleanly terminates on abort', async () => {
  const s1 = createNativeRisuWorkerSession<
    ReturnType<typeof cbsInput>,
    { fields: Record<string, string> }
  >(CBS_MODULE, 'evaluateNativeRisuFieldsInWorker', 5000);
  const s2 = createNativeRisuWorkerSession<
    ReturnType<typeof cbsInput>,
    { fields: Record<string, string> }
  >(CBS_MODULE, 'evaluateNativeRisuFieldsInWorker', 5000);
  try {
    const [r1, r2] = await Promise.all([
      s1.run(cbsInput('세션1 {{char}}')),
      s2.run(cbsInput('세션2 {{user}}')),
    ]);
    expect(r1.fields.text).toBe('세션1 우이');
    expect(r2.fields.text).toBe('세션2 재연');
    const r3 = await s1.run(cbsInput('재사용 {{getvar::mood}}'));
    expect(r3.fields.text).toBe('재사용 평온');
  } finally {
    await Promise.all([s1.close(), s2.close()]);
  }

  const reused = await runNativeRisuWorker<{ fields: Record<string, string> }>(
    CBS_MODULE,
    'evaluateNativeRisuFieldsInWorker',
    cbsInput('풀공유 {{char}}')
  );
  expect(reused.fields.text).toBe('풀공유 우이');
});
