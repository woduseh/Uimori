import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { acpThoughtOption, type AcpStatus } from '../core/acp.js';
import {
  extractAgyAccountTier,
  mergeAgyConfigOptions,
  parseAgyModelsOutput,
} from '../server/acp/agy-models.js';
import { createApp } from '../server/app.js';

const SAMPLE_AGY_MODELS_STDOUT = [
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
  'gemini-4-carbon-high\tGemini 4 Carbon (High)',
  'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
].join('\n');

test('parseAgyModelsOutput groups effort variants per model and omits thoughts for effort-less models', () => {
  const options = parseAgyModelsOutput(SAMPLE_AGY_MODELS_STDOUT);
  const modelOpt = options.find((item) => item.id === 'model');
  expect(modelOpt?.currentValue).toBe('gemini-4-neon');
  expect(modelOpt?.options).toEqual([
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  ]);

  const neonThought = acpThoughtOption(options, 'gemini-4-neon');
  expect(neonThought?.currentValue).toBe('high');
  expect(neonThought?.options).toEqual([
    { value: 'low', name: '낮음' },
    { value: 'medium', name: '중간' },
    { value: 'high', name: '높음' },
    { value: 'xhigh', name: '매우 높음' },
  ]);

  const carbonThought = acpThoughtOption(options, 'gemini-4-carbon');
  expect(carbonThought?.currentValue).toBe('medium');
  expect(carbonThought?.options.map((o) => o.value)).toEqual(['low', 'medium', 'high']);

  expect(acpThoughtOption(options, 'gemini-pro-orchestrator-neon')).toBeUndefined();
  expect(acpThoughtOption(options, 'claude-opus-5-5')?.options.map((o) => o.value)).toEqual([
    'low',
    'medium',
    'high',
  ]);
});

test('mergeAgyConfigOptions preserves per-model thoughts and updates active model capabilities', () => {
  const base = parseAgyModelsOutput(SAMPLE_AGY_MODELS_STDOUT);
  const switchedToOrchestrator = mergeAgyConfigOptions(base, [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: 'gemini-pro-orchestrator-neon',
      options: base[0]!.options,
    },
  ]);
  expect(acpThoughtOption(switchedToOrchestrator, 'gemini-pro-orchestrator-neon')).toBeUndefined();
  expect(acpThoughtOption(switchedToOrchestrator, 'gemini-4-neon')?.options).toHaveLength(4);
});

test('extractAgyAccountTier reads both legacy string and Antigravity 1.5 object tier shapes', () => {
  expect(extractAgyAccountTier({ antigravity: { accountTier: 'AI Ultra' } })).toBe('AI Ultra');
  expect(extractAgyAccountTier({ antigravity: { tier: true } })).toBeNull();
  expect(
    extractAgyAccountTier({
      antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier' } },
    })
  ).toBe('Google AI Ultra');
});

test('status() populates Antigravity models before any session exists and clamps idle thought updates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-agy-models-'));
  const probed = parseAgyModelsOutput(SAMPLE_AGY_MODELS_STDOUT);
  let authRequired = false;
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'agy-models-test',
    testMode: true,
    acp: {
      executable: process.execPath,
      modelsProbe: async () =>
        authRequired
          ? { authRequired: true, configOptions: [] }
          : { authRequired: false, configOptions: probed },
    },
  });
  try {
    const status = (await app.inject('/api/acp/status')).json() as AcpStatus;
    const agy = status.harnesses.find((item) => item.harness === 'agy');
    expect(agy?.state).toBe('idle');
    expect(agy?.configOptions.find((item) => item.id === 'model')?.options).toHaveLength(4);
    expect(status.configOptions.find((item) => item.id === 'model')?.options).toHaveLength(4);

    // Insert an idle agy session directly to verify idle updateSession thought clamping
    const now = new Date().toISOString();
    app.store.db
      .prepare(
        `INSERT INTO acp_sessions(id, scope_key, chat_id, scope, title, model_id, thought_level, created_at, updated_at, harness)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'idle-agy-session',
        'library:work',
        null,
        JSON.stringify({ kind: 'library', workId: 'work' }),
        '유휴 대화',
        'gemini-4-neon',
        'xhigh',
        now,
        now,
        'agy'
      );

    const switchedCarbon = await app.inject({
      method: 'PATCH',
      url: '/api/acp/sessions/idle-agy-session',
      payload: { modelId: 'gemini-4-carbon' },
    });
    expect(switchedCarbon.statusCode).toBe(200);
    expect(switchedCarbon.json()).toMatchObject({
      modelId: 'gemini-4-carbon',
      thoughtLevel: 'medium',
    });

    const switchedOrch = await app.inject({
      method: 'PATCH',
      url: '/api/acp/sessions/idle-agy-session',
      payload: { modelId: 'gemini-pro-orchestrator-neon' },
    });
    expect(switchedOrch.statusCode).toBe(200);
    expect(switchedOrch.json()).toMatchObject({
      modelId: 'gemini-pro-orchestrator-neon',
      thoughtLevel: null,
    });

    // When quota/models probe reports auth required on refresh, models are cleared
    authRequired = true;
    const signedOut = (
      await app.inject({ method: 'POST', url: '/api/acp/quota/refresh' })
    ).json() as AcpStatus;
    expect(signedOut.state).toBe('login_required');
    expect(signedOut.harnesses.find((item) => item.harness === 'agy')?.configOptions).toEqual([]);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
