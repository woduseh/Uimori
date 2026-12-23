import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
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

test('status() returns immediately while probing Antigravity models in background and clamps idle thought updates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-agy-models-'));
  const probed = parseAgyModelsOutput(SAMPLE_AGY_MODELS_STDOUT);
  let authRequired = false;
  let calls = 0;
  let releaseFirstProbe!: () => void;
  const firstProbeGate = new Promise<void>((resolve) => {
    releaseFirstProbe = resolve;
  });
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'agy-models-test',
    testMode: true,
    acp: {
      executable: process.execPath,
      modelsProbe: async () => {
        calls += 1;
        if (calls === 1) await firstProbeGate;
        return authRequired
          ? { authRequired: true, configOptions: [] }
          : { authRequired: false, configOptions: probed };
      },
    },
  });
  const invalidated = vi.spyOn(app.store, 'invalidated');
  try {
    // First GET /api/acp/status must not block on slow agy models probe.
    const initial = (await app.inject('/api/acp/status')).json() as AcpStatus;
    expect(initial.state).toBe('idle');
    expect(initial.configOptions).toEqual([]);
    expect(initial.modelsPending).toBe(true);
    expect(calls).toBe(1);

    releaseFirstProbe();
    await vi.waitFor(() => {
      expect(invalidated).toHaveBeenCalledWith('acp-status');
    });

    const status = (await app.inject('/api/acp/status')).json() as AcpStatus;
    expect(status.state).toBe('idle');
    expect(status.modelsPending).toBeUndefined();
    expect(status.configOptions.find((item) => item.id === 'model')?.options).toHaveLength(4);
    expect(calls).toBe(1);

    // Insert an idle agy session directly to verify idle updateSession thought clamping
    const now = new Date().toISOString();
    app.store.db
      .prepare(
        `INSERT INTO acp_sessions(id, scope_key, chat_id, scope, title, model_id, thought_level, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        now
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
    expect(signedOut.configOptions).toEqual([]);
  } finally {
    invalidated.mockRestore();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failed or empty background modelsProbe observes retry cooldown instead of looping SSE invalidations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-agy-models-cooldown-'));
  let calls = 0;
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'agy-models-cooldown-test',
    testMode: true,
    acp: {
      executable: process.execPath,
      modelsProbe: async () => {
        calls += 1;
        return { authRequired: false, configOptions: [] };
      },
    },
  });
  const invalidated = vi.spyOn(app.store, 'invalidated');
  try {
    const first = (await app.inject('/api/acp/status')).json() as AcpStatus;
    expect(first.modelsPending).toBe(true);
    await vi.waitFor(() => {
      expect(invalidated).toHaveBeenCalledWith('acp-status');
    });
    expect(calls).toBe(1);

    // Follow-up GET triggered by SSE does not immediately re-probe during cooldown.
    const second = (await app.inject('/api/acp/status')).json() as AcpStatus;
    expect(second.modelsPending).toBeUndefined();
    expect(second.configOptions).toEqual([]);
    expect(calls).toBe(1);
  } finally {
    invalidated.mockRestore();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
