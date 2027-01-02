import { afterEach, onTestFinished, describe, expect, test, vi } from 'vitest';
import type { Connection, Content, ModelPreset } from '../core/product.js';
import type { ProviderResult, WireRecord } from '../core/transport.js';
import type { CodexImageRequest, CodexImageResult } from '../server/providers/codex-runtime.js';
import {
  reconcileIllustrationJob,
  runIllustrationJob,
  type IllustrationRunnerHooks,
} from '../server/illustration/illustration-runner.js';
import {
  claimIllustration,
  completeIllustration,
  completeIllustrationStoryboard,
  illustrationJob,
  projectIllustration,
  regenerateIllustration,
  removeIllustration,
  requeueIllustration,
  reserveIllustrationPlan,
  reserveSelectedIllustrations,
  queuedIllustrations,
  cancelIllustration,
  failIllustration,
  illustrationsForChat,
  illustrationsForSources,
  retryIllustration,
  scheduleIllustrationPlacement,
  sourceIllustrationUsage,
  type IllustrationJobRow,
} from '../server/illustration/illustrations.js';
import {
  NOVELAI_CREDENTIAL_ID,
  frozenIllustrationReferences,
  illustrationReferences,
  illustrationSettingsView,
  updateIllustrationSettings,
  promoteIllustrationToReference,
  updateIllustrationReferences,
} from '../server/illustration/illustration-settings.js';
import { writeRisuZip } from '../server/risu/risu-export-codec.js';
import { CredentialStore } from '../server/providers/credentials.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import {
  captureIllustrationReferences,
  restoreIllustrationReferences,
} from '../server/illustration/illustration-reference-copy.js';
import { illustrationResearch } from '../server/illustration/illustration-research.js';
import { illustrationPresentation } from '../server/illustration/illustration-presentation.js';
import { assertChatIdleForDeletion } from '../server/chat/chat-deletion.js';
import { readerRuns } from '../server/chat/reader.js';
import { chatTraceCalls } from '../server/execution/task-trace.js';
import { defaultIllustrationSettings } from '../core/illustration.js';
import { fillComfyWorkflow, parseComfyWorkflow } from '../core/illustration.js';
import {
  comfyUIUrl,
  generateWithComfyUI,
  validateComfyBaseUrl,
} from '../server/illustration/comfyui-client.js';
import { splitSource } from '../core/source-blocks.js';
import type { IllustrationTarget } from '../core/illustration-storyboard.js';
import type { Store } from '../server/store.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';
import { comfyUIFixture, FIXTURE_WORKFLOW } from './fixtures/comfyui-server.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import {
  promptModel,
  referenceAsset,
  reserveIllustration,
  setIllustrationPromptModel,
  fixtureIllustrationPreset,
  fixtureSettings,
  PNG_BASE64,
} from './fixtures/illustration.js';
import { chatWithSource, completedSource, createTestStore } from './fixtures/story.js';

afterEach(() => {
  vi.restoreAllMocks();
});
const PNG = Buffer.from(PNG_BASE64, 'base64');
test.each(['fixed', 'auto'] as const)(
  'automatic %s reservations keep their 1.x prompt bounds',
  (mode) => {
    const store = createTestStore();
    const { source } = chatWithSource(store);
    const { revision, ...settings } = fixtureSettings({
      automatic: true,
      automaticCountMode: mode,
      automaticMinTargets: 3,
      automaticMaxTargets: 4,
      maxPerSource: 2,
    });
    updateIllustrationSettings(store, { ...settings, expectedRevision: revision }, true);
    expect(illustrationSettingsView(store).automaticCountMode).toBe(mode);
    const job = reserveIllustrationPlan(store, source, 'automatic', {
      testMode: true,
      maxTargets: settings.automaticMaxTargets,
    });
    const { plan } = illustrationJob(store, job.id).input;
    expect(plan?.maxTargets).toBe(2);
    if (mode === 'fixed') expect(plan).not.toHaveProperty('minTargets');
    else expect(plan?.minTargets).toBe(2);
  }
);

test.each(['TIMEOUT', 'throw'] as const)(
  'Codex %s after dispatch finishes its attempt without automatic replay',
  async (fault) => {
    const store = createTestStore();
    const { source } = chatWithSource(store);
    const model = codexModel(store);
    setIllustrationPromptModel(store, model.id);
    const job = withPreparedPrompt(
      store,
      reserveIllustration(store, source, 'manual', {
        settings: fixtureSettings({
          generator: undefined,
          maxAutoRetries: 5,
          codex: { model: { id: model.id } },
        }),
      })
    );
    const observed = hooks(store, {
      generateCodexImage: async (connection, request, options) => {
        await options.onWire({
          connectionId: connection.id,
          protocol: connection.protocol,
          role: 'illustration',
          modelId: request.modelId,
          method: 'RPC',
          url: 'codex://local',
          headers: {},
          body: { method: 'turn/start' },
          bodySha256: 'a'.repeat(64),
          stablePrefixSha256: 'b'.repeat(64),
        });
        if (fault === 'throw') throw new Error('synthetic connection lost');
        return {
          status: 'error',
          images: [],
          revisedPrompt: null,
          text: '',
          error: { code: fault },
          usage: {
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            raw: null,
            priceRevision: null,
          },
        };
      },
    });
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toMatchObject({
      status: 'failed',
    });
    expect(illustrationJob(store, job.id)).toMatchObject({ status: 'failed', attempt: 1 });
    expect(observed.wires).toHaveLength(1);
    expect(observed.finishes).toHaveLength(1);
    expect(observed.finishes[0].result).toMatchObject({
      status: 'error',
      usage: { costUsd: null },
    });
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toBeNull();
  }
);
test('a Codex job input without a prompt model fails explicitly before any dispatch', async () => {
  const store = createTestStore();
  const { source } = chatWithSource(store);
  const model = codexModel(store);
  setIllustrationPromptModel(store, model.id);
  const job = withPreparedPrompt(
    store,
    reserveIllustration(store, source, 'manual', {
      settings: fixtureSettings({
        generator: undefined,
        codex: { model: { id: model.id } },
      }),
    })
  );
  const { promptModel: _promptModel, ...codex } = job.input.codex!;
  store.db
    .prepare('UPDATE illustration_jobs SET input=? WHERE id=?')
    .run(JSON.stringify({ ...job.input, codex }), job.id);
  const generate = vi.fn<NonNullable<IllustrationRunnerHooks['generateCodexImage']>>();
  const observed = hooks(store, { generateCodexImage: generate });
  expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toMatchObject({
    status: 'failed',
    code: 'ILLUSTRATION_PROMPT_MODEL_REQUIRED',
  });
  expect(generate).not.toHaveBeenCalled();
  expect(observed.wires).toHaveLength(0);
});
function withPreparedPrompt(store: Store, job: IllustrationJobRow) {
  const [block] = splitSource(store.source(job.sourceRevision));
  const target: IllustrationTarget = {
    id: `target-${job.id}`,
    order: 0,
    startAnchor: block.anchor,
    endAnchor: block.anchor,
    focus: block.text,
    visualBrief: block.text,
    prompt: { prompt: 'A lantern above the river.', negativePrompt: '', caption: '등불' },
  };
  store.db
    .prepare('UPDATE illustration_jobs SET input=? WHERE id=?')
    .run(JSON.stringify({ ...job.input, target }), job.id);
  return illustrationJob(store, job.id);
}
function hooks(store: Store, extra: Partial<IllustrationRunnerHooks> = {}) {
  const wires: WireRecord[] = [];
  const finishes: { id: string; result: ProviderResult }[] = [];
  let progress = 0;
  const options: IllustrationRunnerHooks = {
    signal: new AbortController().signal,

    authorize: (connection) => store.product.authorize(connection),
    onAttemptStart: (wire) => {
      wires.push(structuredClone(wire));
      return `attempt-${wires.length}`;
    },
    onAttemptFinish: (id, result) => {
      finishes.push({ id, result: structuredClone(result) });
    },
    onProgress: () => {
      progress++;
    },
    allowFixture: true,
    ...extra,
  };
  return { options, wires, finishes, progress: () => progress };
}
function codexModel(store: Store) {
  const connection = store.product.connection({
    title: 'Codex',
    protocol: 'codex-app-server-v1',
    endpoint: 'codex://local',
    enabled: true,
  }) as Connection;
  return store.product.model({
    title: 'Codex image model',
    connectionId: connection.id,
    modelId: 'gpt-5.4',
    maxOutputTokens: 1024,
    temperature: null,
    reasoningEffort: 'low',
  }) as ModelPreset;
}
describe('illustration runner with the synthetic generator', () => {
  test('fails after the automatic retry budget, refuses the synthetic generator outside test mode and honors cancellation', async () => {
    const store = createTestStore();
    const { chat, source } = chatWithSource(store);
    const exhausted = reserveIllustration(store, source, 'manual', {
      settings: fixtureSettings({ maxAutoRetries: 1, maxPerSource: 4 }),
      testMode: true,
      fixture: { failures: 5 },
    });
    const observed = hooks(store);
    expect(
      (await runIllustrationJob(store, exhausted.id, 'worker', observed.options))?.status
    ).toBe('requeued');
    expect(await runIllustrationJob(store, exhausted.id, 'worker', observed.options)).toEqual({
      status: 'failed',
      code: 'FIXTURE_FAILURE',
      images: 0,
    });
    expect(illustrationJob(store, exhausted.id)).toMatchObject({
      status: 'failed',
      attempt: 2,
      error: 'FIXTURE_FAILURE',
    });
    const { source: other } = { source: store.source(source.id) };
    const denied = reserveIllustration(store, other, 'manual', {
      settings: fixtureSettings({ maxPerSource: 4 }),
      testMode: true,
    });
    expect(
      await runIllustrationJob(
        store,
        denied.id,
        'worker',
        hooks(store, { allowFixture: false }).options
      )
    ).toEqual({
      status: 'failed',
      code: 'ILLUSTRATION_GENERATOR_UNCONFIGURED',
      images: 0,
    });
    const slow = reserveIllustration(store, store.source(source.id), 'manual', {
      settings: fixtureSettings({ maxPerSource: 4 }),
      testMode: true,
      fixture: { delayMs: 2000 },
    });
    const controller = new AbortController();
    const pending = runIllustrationJob(
      store,
      slow.id,
      'worker',
      hooks(store, { signal: controller.signal, cancellationStatus: 'interrupted' }).options
    );
    await vi.waitFor(() => {
      expect(illustrationJob(store, slow.id).status).toBe('running');
    });
    controller.abort();
    expect(await pending).toEqual({
      status: 'interrupted',
      code: 'ILLUSTRATION_CANCELLED',
      images: 0,
    });
    expect(illustrationJob(store, slow.id)).toMatchObject({
      status: 'interrupted',
      error: 'ILLUSTRATION_CANCELLED',
    });
    expect(store.chat(chat.id)).toBeTruthy();
  });
});

describe('illustration runner through the Codex image turn', () => {
  test('rerolls guard reuse before enqueueing and expose availability without the prompt body', async () => {
    const store = createTestStore();
    const { source } = chatWithSource(store);
    const model = { id: codexModel(store).id };
    setIllustrationPromptModel(store, model.id);
    const { revision, ...settings } = illustrationSettingsView(store);
    updateIllustrationSettings(store, {
      ...settings,
      expectedRevision: revision,
      codex: { ...settings.codex, model },
      comfyui: { ...settings.comfyui, baseUrl: 'http://127.0.0.1:8188' },
    });
    const preset = fixtureIllustrationPreset(store, { title: 'Watercolor' });
    const other = fixtureIllustrationPreset(store, {
      title: 'Charcoal',
      styleGuidance: 'charcoal',
    });
    const comfy = fixtureIllustrationPreset(store, {
      title: 'Comfy',
      comfyui: { workflow: FIXTURE_WORKFLOW },
    });
    const jobs = reserveSelectedIllustrations(
      store,
      source,
      splitSource(source).map(({ anchor, text }) => ({
        startAnchor: anchor,
        endAnchor: anchor,
        focus: text,
      })),
      { presetId: preset.id }
    );
    const prompt = { prompt: 'A lantern on the water.', negativePrompt: '', caption: '등불' };
    for (const [index, job] of jobs.entries()) {
      const claimed = claimIllustration(store, job.id, 'worker')!;
      completeIllustration(
        store,
        job.id,
        claimed.job.generation,
        'worker',
        [{ mime: 'image/png', bytes: PNG, caption: '등불' }],
        { stage: 'store', attempts: [], retries: [], ...(index === 0 ? { prompt } : {}) }
      );
    }
    const reader = illustrationsForSources(store, [source.id]);
    const [first, missing] = jobs;
    expect(reader.find((item) => item.id === first.id)?.hasStoredPrompt).toBe(true);
    expect(reader.find((item) => item.id === first.id)?.diagnostic?.prompt).toBeUndefined();
    expect(reader.find((item) => item.id === missing.id)?.hasStoredPrompt).toBeFalsy();
    const reuse = { presetId: preset.id, reusePrompt: true };
    for (const opts of [
      { ...reuse, presetId: comfy.id },
      { ...reuse, presetId: other.id },
      { ...reuse, directingMode: 'comic' as const },
    ]) {
      expect(() =>
        regenerateIllustration(store, first.id, false, undefined, undefined, opts)
      ).toThrow('ILLUSTRATION_PROMPT_REUSE_UNAVAILABLE');
    }
    expect(() =>
      regenerateIllustration(store, first.id, false, 'change it', undefined, reuse)
    ).toThrow('ILLUSTRATION_PROMPT_REUSE_UNAVAILABLE');
    expect(() =>
      regenerateIllustration(store, missing.id, false, undefined, undefined, reuse)
    ).toThrow('ILLUSTRATION_PROMPT_REUSE_UNAVAILABLE');
    for (const option of [
      { keepSeed: true },
      { aspectOverride: 'portrait' as const },
      { img2imgStrength: 0.5 },
    ]) {
      expect(() =>
        regenerateIllustration(store, first.id, false, undefined, undefined, {
          ...reuse,
          ...option,
        })
      ).toThrow('ILLUSTRATION_CODEX_REROLL_UNSUPPORTED');
    }
    expect(queuedIllustrations(store)).toHaveLength(0);
    const reroll = regenerateIllustration(store, first.id, false, undefined, undefined, reuse);
    const executeCodex = vi.fn<NonNullable<IllustrationRunnerHooks['executeCodex']>>();
    const observed = hooks(store, {
      executeCodex,
      generateCodexImage: async (_connection, request) => {
        expect(JSON.parse(request.text).prompt).toBe(prompt.prompt);
        return {
          status: 'completed',
          images: [{ mime: 'image/png', bytes: PNG }],
          revisedPrompt: null,
          text: '{"caption":"등불"}',
          error: null,
          usage: { inputTokens: 1, outputTokens: 1, costUsd: null, raw: null, priceRevision: null },
        };
      },
    });
    expect(await runIllustrationJob(store, reroll.id, 'worker', observed.options)).toMatchObject({
      status: 'completed',
    });
    expect(executeCodex).not.toHaveBeenCalled();
  });
  test('a separate prompt model stops Codex dispatch for invalid prompt output', async () => {
    const store = createTestStore();
    const { source } = chatWithSource(store);
    const imageModel = codexModel(store);
    const { provider, model } = await promptModel(store, () => 'invalid prompt JSON');
    setIllustrationPromptModel(store, model.id);
    const job = reserveIllustration(store, source, 'manual', {
      settings: fixtureSettings({
        generator: undefined,
        maxAutoRetries: 0,
        codex: { model: { id: imageModel.id } },
      }),
    });
    const generateCodexImage = vi.fn<NonNullable<IllustrationRunnerHooks['generateCodexImage']>>();
    const observed = hooks(store, { generateCodexImage });
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toEqual({
      status: 'failed',
      code: 'ILLUSTRATION_PROMPT_INVALID',
      images: 0,
    });
    expect(provider.requests).toHaveLength(1);
    expect(generateCodexImage).not.toHaveBeenCalled();
    expect(observed.wires).toHaveLength(1);
    expect(store.source(source.id).text).toBe(source.text);
  });

  test('usage limits fail immediately without an automatic retry', async () => {
    const store = createTestStore();
    const { source } = chatWithSource(store);
    const model = codexModel(store);
    setIllustrationPromptModel(store, model.id);
    const settings = fixtureSettings({
      generator: undefined,
      maxAutoRetries: 1,
      maxPerSource: 4,
      codex: { model: { id: model.id }, useReferences: false },
    });
    const limited = withPreparedPrompt(
      store,
      reserveIllustration(store, source, 'manual', { settings })
    );
    const failure = (
      code: string,
      usageLimit?: { limitId: string; resetsAt: number | null }
    ): CodexImageResult => ({
      status: 'error',
      images: [],
      revisedPrompt: null,
      text: '',
      usage: {
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
        raw: null,
        priceRevision: null,
      },
      error: { code, ...(usageLimit ? { usageLimit } : {}) },
    });
    expect(
      await runIllustrationJob(
        store,
        limited.id,
        'worker',
        hooks(store, {
          generateCodexImage: async () =>
            failure('CODEX_IMAGE_USAGE_LIMIT', { limitId: 'image_gen', resetsAt: 99 }),
        }).options
      )
    ).toEqual({ status: 'failed', code: 'CODEX_IMAGE_USAGE_LIMIT', images: 0 });
    expect(illustrationJob(store, limited.id).diagnostic?.codex).toEqual({
      usageLimit: { limitId: 'image_gen', resetsAt: 99 },
    });
  });
});

test('one separate Codex planning call prepares every cut and passes each prompt unchanged to image generation', async () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store);
  const reference = store.assets.create(chat.id, {
    title: 'Mira character reference',
    mime: 'image/png',
    base64: PNG_BASE64,
    description: '',
    actor: 'Mira',
    outfit: '',
    location: '',
    allowedUse: 'both',
  }) as { id: string };
  updateIllustrationReferences(store, chat.id, {
    expectedRevision: 0,
    references: [],
    characterProfiles: [
      { id: 'mira', name: 'Mira', appearance: 'Silver braid', referenceRef: reference.id },
      { id: 'sol', name: 'Sol', appearance: 'Freckles' },
    ],
  });
  const imageModel = codexModel(store);
  const prompts = [
    '  Mira holds a "blue lantern".\nKeep the silver trim.\n',
    '\tA quiet pier — before sunrise.  ',
  ];
  const { provider, model } = await promptModel(store, (body) =>
    JSON.stringify({
      heroIndex: 1,
      targets: JSON.parse(body).input.source.blocks.map(
        ([anchor, text]: [string, string], index: number) => ({
          startAnchor: anchor,
          endAnchor: anchor,
          focus: text,
          visualBrief: text,
          prompt: { prompt: prompts[index], caption: `별도 프롬프트 컷 ${index + 1}` },
        })
      ),
    })
  );
  setIllustrationPromptModel(store, model.id);
  const plan = reserveIllustrationPlan(store, source, 'manual', {
    maxTargets: 2,
    direction: '  등불을 든 미라와 고요한 부두를 각각 그려 주세요.  ',
    requestKey: 'manual-directed-plan',
    settings: fixtureSettings({
      generator: undefined,
      codex: { model: { id: imageModel.id } },
    }),
  });
  expect(
    reserveIllustrationPlan(store, source, 'manual', {
      direction: 'This later request must not replace the admitted direction.',
      requestKey: 'manual-directed-plan',
    }).input.plan?.direction
  ).toBe('등불을 든 미라와 고요한 부두를 각각 그려 주세요.');
  cancelIllustration(store, plan.id);
  retryIllustration(store, plan.id);
  const captured: CodexImageRequest[] = [];
  const observed = hooks(store, {
    generateCodexImage: async (_connection, request) => {
      captured.push(request);
      return {
        status: 'completed',
        images: [{ mime: 'image/png', bytes: PNG }],
        revisedPrompt: null,
        text: '{"caption":"생성된 그림"}',
        error: null,
        usage: { inputTokens: 20, outputTokens: 5, costUsd: null, raw: null, priceRevision: null },
      };
    },
  });
  expect((await runIllustrationJob(store, plan.id, 'worker', observed.options))?.status).toBe(
    'completed'
  );
  const cuts = queuedIllustrations(store);
  expect(cuts).toHaveLength(2);
  for (const id of cuts)
    expect((await runIllustrationJob(store, id, 'worker', observed.options))?.status).toBe(
      'completed'
    );
  expect(provider.requests).toHaveLength(1);
  const plannedSource = JSON.parse(provider.requests[0].body).input.source;
  expect(plannedSource.direction).toBe('등불을 든 미라와 고요한 부두를 각각 그려 주세요.');
  expect(cuts.every((id) => !illustrationJob(store, id).input.plan)).toBe(true);
  expect(plannedSource.characterProfiles).toEqual([
    { name: 'Mira', appearance: 'Silver braid' },
    { name: 'Sol', appearance: 'Freckles' },
  ]);
  expect(plannedSource.attachedReferences).toEqual([
    { attachment: 1, role: 'character design reference', label: 'Mira (Mira character reference)' },
  ]);
  expect(provider.requests[0].body).not.toContain(PNG_BASE64);
  expect(captured.map((request) => JSON.parse(request.text).prompt)).toEqual([
    prompts[1],
    prompts[0],
  ]);
  expect(captured.every((request) => request.modelId === imageModel.modelId)).toBe(true);
  expect(captured.map((request) => request.references)).toEqual([
    [{ mime: 'image/png', base64: PNG_BASE64 }],
    [{ mime: 'image/png', base64: PNG_BASE64 }],
  ]);
  expect(illustrationJob(store, cuts[0]).diagnostic?.prompt).toMatchObject({
    prompt: prompts[1],
    caption: '별도 프롬프트 컷 2',
  });
  expect(store.source(source.id).text).toBe(source.text);
});

describe('illustration runner through a prompt model and remote ComfyUI', () => {
  test('reuses a successful prompt only within the same job and a recorded matching request', async () => {
    const store = createTestStore();
    const { source } = chatWithSource(store);
    const prompt = { prompt: 'a lantern', negativePrompt: 'text', caption: '강 위의 등불' };
    const { provider, model } = await promptModel(store, () => JSON.stringify(prompt));
    setIllustrationPromptModel(store, model.id);
    const comfy = await comfyUIFixture({ behavior: 'error' });
    onTestFinished(comfy.close);
    fixtureIllustrationPreset(store, { comfyui: { workflow: FIXTURE_WORKFLOW } });
    const settings = fixtureSettings({
      generator: undefined,
      maxAutoRetries: 1,
      comfyui: {
        baseUrl: comfy.origin,
        timeoutMs: 5000,
        pollIntervalMs: 20,
      },
    });
    const job = reserveIllustration(store, source, 'manual', { settings });
    const observed = hooks(store);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toMatchObject({
      status: 'requeued',
      code: 'COMFYUI_EXECUTION_FAILED',
    });
    random.mockReturnValue(0.2);
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toMatchObject({
      status: 'failed',
    });
    retryIllustration(store, job.id);
    random.mockReturnValue(0.3);
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toMatchObject({
      status: 'failed',
    });
    expect(provider.requests).toHaveLength(1);
    expect(observed.wires).toHaveLength(1);
    expect(comfy.prompts).toHaveLength(3);
    const seeds = comfy.prompts.map(
      ({ workflow }) => (workflow['3'] as { inputs: { seed: number } }).inputs.seed
    );
    expect(new Set(seeds).size).toBe(3);
    random.mockRestore();
    for (const rendered of comfy.prompts) {
      expect(rendered.workflow['6']).toMatchObject({ inputs: { text: prompt.prompt } });
      expect(rendered.workflow['7']).toMatchObject({ inputs: { text: 'blurry, text' } });
    }
    expect(illustrationJob(store, job.id).diagnostic?.prompt).toEqual(prompt);

    const legacy = illustrationJob(store, job.id).diagnostic!;
    delete legacy.promptRequestHash;
    store.db
      .prepare('UPDATE illustration_jobs SET diagnostic=? WHERE id=?')
      .run(JSON.stringify(legacy), job.id);
    retryIllustration(store, job.id);
    await runIllustrationJob(store, job.id, 'worker', observed.options);
    expect(provider.requests).toHaveLength(2);

    const next = reserveIllustration(store, source, 'manual', { settings });
    await runIllustrationJob(store, next.id, 'worker', observed.options);
    expect(provider.requests).toHaveLength(3);
  });

  test('regenerates after reconstructed character notes change and never caches an invalid plan', async () => {
    const store = createTestStore();
    const { chat, source } = chatWithSource(store);
    let reply = JSON.stringify({ prompt: 'a lantern', caption: '처음 장면' });
    const { provider, model } = await promptModel(store, () => reply);
    setIllustrationPromptModel(store, model.id);
    const comfy = await comfyUIFixture({ behavior: 'error' });
    onTestFinished(comfy.close);
    fixtureIllustrationPreset(store, { comfyui: { workflow: FIXTURE_WORKFLOW } });
    const job = reserveIllustration(store, source, 'manual', {
      settings: fixtureSettings({
        generator: undefined,
        maxAutoRetries: 2,
        comfyui: {
          baseUrl: comfy.origin,
          timeoutMs: 5000,
          pollIntervalMs: 20,
        },
      }),
    });
    const observed = hooks(store);
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toMatchObject({
      status: 'requeued',
      code: 'COMFYUI_EXECUTION_FAILED',
    });
    const bot = store.product.stored('content', chat.botId);
    store.product.content(
      { ...fixtureBotInput(bot.title, 'Mira wears a red coat.'), expectedRevision: bot.revision },
      bot.id
    );
    reply = 'not a JSON illustration plan';
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toMatchObject({
      status: 'requeued',
      code: 'ILLUSTRATION_PROMPT_INVALID',
    });
    expect(JSON.parse(provider.requests[1].body).input.source.characterNotes.bot).toBe(
      'Mira wears a red coat.'
    );
    reply = JSON.stringify({ prompt: 'Mira in a red coat', caption: '붉은 외투' });
    await runIllustrationJob(store, job.id, 'worker', observed.options);
    expect(provider.requests).toHaveLength(3);
    expect(comfy.prompts).toHaveLength(2);
    expect(comfy.prompts[1].workflow['6']).toMatchObject({
      inputs: { text: 'Mira in a red coat' },
    });
    expect(illustrationJob(store, job.id).diagnostic?.prompt?.caption).toBe('붉은 외투');
  });

  test('style guidance over the selected model budget stays intact and causes no model or render request', async () => {
    const store = createTestStore();
    const { source } = chatWithSource(store);
    const { provider, model } = await promptModel(store, () => '{"prompt":"unused"}', {
      inputTokenLimit: 8192,
    });
    setIllustrationPromptModel(store, model.id);
    const comfy = await comfyUIFixture();
    onTestFinished(comfy.close);
    const guidance = '강가의 빛과 그림자, 그림 속 인물의 외모를 보존해 주세요. '.repeat(1000);
    fixtureIllustrationPreset(store, {
      styleGuidance: guidance,
      comfyui: { workflow: FIXTURE_WORKFLOW, negativeGuidance: '' },
    });
    const job = reserveIllustration(store, source, 'manual', {
      settings: fixtureSettings({
        generator: undefined,
        maxAutoRetries: 5,
        comfyui: {
          baseUrl: comfy.origin,
        },
      }),
    });
    const observed = hooks(store);
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toEqual({
      status: 'failed',
      code: 'ILLUSTRATION_PROMPT_INPUT_CONTEXT_LIMIT_EXCEEDED',
      images: 0,
    });
    expect(provider.requests).toEqual([]);
    expect(comfy.requests).toEqual([]);
    expect(observed.wires).toEqual([]);
    const frozen = illustrationJob(store, job.id);
    expect(frozen.attempt).toBe(1);
    expect(frozen.input.styleGuidance).toBe(guidance);
  });
  test('asks the prompt model for JSON, fills the workflow and stores the rendered image with the caption', async () => {
    const store = createTestStore();
    const { source } = chatWithSource(store);
    const { provider, model } = await promptModel(store, () =>
      JSON.stringify({
        prompt: 'lantern above a river, night, watercolor',
        negativePrompt: 'lowres',
        caption: '강 위의 등불',
      })
    );
    setIllustrationPromptModel(store, model.id);
    const comfy = await comfyUIFixture();
    onTestFinished(comfy.close);
    fixtureIllustrationPreset(store, {
      styleGuidance: 'watercolor',
      comfyui: { workflow: FIXTURE_WORKFLOW, negativeGuidance: 'text' },
    });
    const job = reserveIllustration(store, source, 'manual', {
      settings: fixtureSettings({
        generator: undefined,
        comfyui: {
          baseUrl: comfy.origin,
          timeoutMs: 5000,
          pollIntervalMs: 20,
        },
      }),
    });
    expect(job.input.comfyui?.promptModel.modelId).toBe('fixture-prompt-writer');
    const observed = hooks(store, {});
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toEqual({
      status: 'completed',
      code: null,
      images: 1,
    });
    expect(provider.requests).toHaveLength(1);
    const sent = JSON.parse(provider.requests[0].body);
    expect(sent.role).toBe('illustration');
    expect(sent.input.source).toMatchObject({
      scene: source.text,
      styleGuidance: 'watercolor',
      negativeGuidance: 'text',
    });
    expect(observed.wires.map((wire) => wire.role)).toEqual(['illustration']);
    expect(comfy.prompts).toHaveLength(1);
    expect(comfy.prompts[0].workflow['6']).toMatchObject({
      inputs: { text: 'lantern above a river, night, watercolor' },
    });
    expect(comfy.prompts[0].workflow['7']).toMatchObject({ inputs: { text: 'blurry, lowres' } });
    expect(
      typeof (comfy.prompts[0].workflow['3'] as { inputs: { seed: unknown } }).inputs.seed
    ).toBe('number');
    const item = projectIllustration(store, illustrationJob(store, job.id));
    expect(item.images[0]).toMatchObject({
      mime: 'image/webp',
      caption: '강 위의 등불',
      prompt: 'lantern above a river, night, watercolor',
    });
    expect(item.diagnostic).toMatchObject({
      stage: 'store',
      attempts: ['attempt-1'],
      prompt: { caption: '강 위의 등불' },
    });
    expect(item.diagnostic?.comfyui?.promptId).toBe(comfy.prompts[0].id);
  });
  test('runs two-stage Anima+ILXL ComfyUI workflow with dynamic aspect and reference image uploads', async () => {
    const store = createTestStore();
    const { chat, source } = chatWithSource(store);
    const charRef = referenceAsset(store, chat.id, 'Mira portrait');
    const styleRef = referenceAsset(store, chat.id, 'Painterly style');
    updateIllustrationReferences(store, chat.id, {
      expectedRevision: 0,
      references: [
        { ref: charRef, role: 'character' },
        { ref: styleRef, role: 'style' },
      ],
      characterProfiles: [
        {
          id: 'char-mira',
          name: 'Mira',
          gender: 'girl',
          appearance: 'long_silver_hair, amber_eyes',
          referenceRef: charRef,
        },
      ],
    });
    const directReply = JSON.stringify({
      aspect: 'landscape',
      prompt:
        '1girl, silver hair, amber eyes, river pier, night, looking at viewer, soft smile. Lantern light shimmers across the dark river.',
      negativePrompt: 'blurry',
      caption: '강 부두의 등불 아래 미라가 미소 지었다.',
    });
    const { model } = await promptModel(store, () => directReply);
    setIllustrationPromptModel(store, model.id);
    const comfy = await comfyUIFixture({ delayPolls: 0 });
    onTestFinished(comfy.close);
    const workflow = JSON.stringify({
      '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt_anima}}' } },
      '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt_ilxl}}' } },
      '3': { class_type: 'CLIPTextEncode', inputs: { text: '{{negative_ilxl}}' } },
      '4': {
        class_type: 'EmptyLatentImage',
        inputs: { width: '{{width}}', height: '{{height}}' },
      },
      '5': { class_type: 'KSampler', inputs: { seed: '{{seed}}' } },
      '6': { class_type: 'KSampler', inputs: { seed: '{{seed_2}}' } },
      '7': { class_type: 'LoadImage', inputs: { image: '{{ref_character}}' } },
      '8': { class_type: 'LoadImage', inputs: { image: '{{ref_style}}' } },
      '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'ComfyUI' } },
    });
    fixtureIllustrationPreset(store, {
      generator: 'comfyui',
      comfyui: {
        workflow,
        fixedPositivePrefix: 'masterpiece, score_7, @anima_art',
        fixedNegative: 'worst quality, score_1',
        aspectMode: 'auto',
        allowedAspects: ['portrait', 'landscape'],
      },
    });
    const job = reserveIllustration(store, source, 'manual', {
      settings: fixtureSettings({
        generator: undefined,
        comfyui: {
          baseUrl: comfy.origin,
          timeoutMs: 5000,
          pollIntervalMs: 20,
        },
      }),
    });
    const observed = hooks(store, {});
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toEqual({
      status: 'completed',
      code: null,
      images: 1,
    });
    const uploadRequests = comfy.requests.filter((r) => r.url === '/upload/image');
    expect(uploadRequests).toHaveLength(2);
    const sentWorkflow = comfy.prompts[0].workflow as Record<
      string,
      { inputs: Record<string, unknown> }
    >;
    expect(String(sentWorkflow['1'].inputs.text)).toContain('@anima_art');
    expect(String(sentWorkflow['1'].inputs.text)).toContain('silver hair');
    expect(String(sentWorkflow['1'].inputs.text)).toContain('Lantern light shimmers');
    expect(sentWorkflow['2'].inputs.text).toBe(sentWorkflow['1'].inputs.text);
    expect(String(sentWorkflow['3'].inputs.text)).toBe('worst quality, score_1, blurry');
    expect(sentWorkflow['4'].inputs).toEqual({ width: 1216, height: 832 });
    expect(typeof sentWorkflow['5'].inputs.seed).toBe('number');
    expect(typeof sentWorkflow['6'].inputs.seed).toBe('number');
    expect(String(sentWorkflow['7'].inputs.image)).toMatch(
      /^uimori-character-.*\.(?:png|webp|jpg)$/u
    );
    expect(String(sentWorkflow['8'].inputs.image)).toMatch(/^uimori-style-.*\.(?:png|webp|jpg)$/u);
  });
  test('rejected workflows fail with node errors, unreadable prompts re-queue, and unreachable hosts stay retryable', async () => {
    const store = createTestStore();
    const { source } = chatWithSource(store);
    let reply = JSON.stringify({ prompt: 'a lantern' });
    const { model } = await promptModel(store, () => reply);
    setIllustrationPromptModel(store, model.id);
    const rejecting = await comfyUIFixture({ behavior: 'reject' });
    onTestFinished(rejecting.close);
    fixtureIllustrationPreset(store, { comfyui: { workflow: FIXTURE_WORKFLOW } });
    const base = (baseUrl: string) =>
      fixtureSettings({
        generator: undefined,
        maxAutoRetries: 1,
        maxPerSource: 6,
        comfyui: {
          baseUrl,
          timeoutMs: 5000,
          pollIntervalMs: 20,
        },
      });
    const observed = hooks(store, {});
    const rejected = reserveIllustration(store, source, 'manual', {
      settings: base(rejecting.origin),
    });
    expect(await runIllustrationJob(store, rejected.id, 'worker', observed.options)).toEqual({
      status: 'failed',
      code: 'COMFYUI_PROMPT_REJECTED',
      images: 0,
    });
    const rejectedJob = illustrationJob(store, rejected.id);
    expect(rejectedJob.attempt).toBe(1);
    expect(rejectedJob.diagnostic?.comfyui?.nodeErrors?.[0]).toMatchObject({
      nodeId: '4',
      classType: 'CheckpointLoaderSimple',
    });
    reply = 'I cannot help with that.';
    const unreadable = reserveIllustration(store, store.source(source.id), 'manual', {
      settings: base(rejecting.origin),
    });
    expect(await runIllustrationJob(store, unreadable.id, 'worker', observed.options)).toEqual({
      status: 'requeued',
      code: 'ILLUSTRATION_PROMPT_INVALID',
      images: 0,
    });
    expect(rejecting.prompts).toHaveLength(0);
    cancel(store, unreadable.id);
    reply = JSON.stringify({ prompt: 'a lantern' });
    const closed = await comfyUIFixture();
    await closed.close();
    const unreachable = reserveIllustration(store, store.source(source.id), 'manual', {
      settings: base(closed.origin),
    });
    expect(await runIllustrationJob(store, unreachable.id, 'worker', observed.options)).toEqual({
      status: 'requeued',
      code: 'COMFYUI_UNREACHABLE',
      images: 0,
    });
    expect(await runIllustrationJob(store, unreachable.id, 'worker', observed.options)).toEqual({
      status: 'failed',
      code: 'COMFYUI_UNREACHABLE',
      images: 0,
    });
    expect(illustrationJob(store, unreachable.id).diagnostic?.retries).toHaveLength(1);
  });
});
function cancel(store: Store, id: string) {
  store.db
    .prepare("UPDATE illustration_jobs SET status='cancelled',generation=generation+1 WHERE id=?")
    .run(id);
}

describe('skip decisions and reconcile of accepted remote prompts', () => {
  test('accepted history HTTP 401 never requeues and reconciles the same authenticated remote job', async () => {
    const httpStatus = 401;
    const store = createTestStore();
    const { source } = chatWithSource(store);
    const { provider, model } = await promptModel(store, () =>
      JSON.stringify({ prompt: 'one render', caption: '한 번' })
    );
    setIllustrationPromptModel(store, model.id);
    const comfy = await comfyUIFixture({
      fault: { path: 'history', kind: 'http-error', httpStatus },
      authorization: 'Bearer callback-only',
    });
    onTestFinished(comfy.close);
    fixtureIllustrationPreset(store, { comfyui: { workflow: FIXTURE_WORKFLOW } });
    const job = reserveIllustration(store, source, 'manual', {
      settings: fixtureSettings({
        generator: undefined,
        maxAutoRetries: 3,
        comfyui: {
          baseUrl: comfy.origin,
          authorizationEnv: 'COMFYUI_CALLBACK_ONLY',
          timeoutMs: 1000,
          pollIntervalMs: 10,
        },
      }),
    });
    const observed = hooks(store, {
      resolveCredential: () => 'Bearer callback-only',
      resolveComfyCredential: () => 'Bearer callback-only',
    });
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toEqual({
      status: 'failed',
      code: 'COMFYUI_RESULT_UNAVAILABLE',
      images: 0,
    });
    expect(illustrationJob(store, job.id).diagnostic?.comfyui).toMatchObject({
      promptId: comfy.prompts[0].id,
      httpStatus,
      submission: 'accepted',
    });
    expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toBeNull();
    comfy.clearFault();
    const recovered = await reconcileIllustrationJob(store, job.id, 'worker', {
      signal: new AbortController().signal,
      resolveCredential: () => 'Bearer callback-only',
    });
    expect(recovered.status).toBe('completed');
    expect(provider.requests).toHaveLength(1);
    expect(comfy.prompts).toHaveLength(1);
  });

  test('automatic runs may skip through the prompt model without touching ComfyUI; manual runs must draw', async () => {
    const store = createTestStore();
    const { chat, source } = chatWithSource(store);
    let reply = JSON.stringify({ decision: 'skip', reason: '대화만 이어지는 장면' });
    const { provider, model } = await promptModel(store, () => reply);
    setIllustrationPromptModel(store, model.id);
    const comfy = await comfyUIFixture();
    onTestFinished(comfy.close);
    fixtureIllustrationPreset(store, { comfyui: { workflow: FIXTURE_WORKFLOW } });
    const settings = fixtureSettings({
      generator: undefined,
      automatic: true,
      maxPerSource: 2,
      comfyui: {
        baseUrl: comfy.origin,
        timeoutMs: 5000,
        pollIntervalMs: 20,
      },
    });
    const automatic = reserveIllustration(store, source, 'automatic', { settings });
    const observed = hooks(store, {});
    expect(await runIllustrationJob(store, automatic.id, 'worker', observed.options)).toEqual({
      status: 'skipped',
      code: null,
      images: 0,
    });
    const skipped = illustrationJob(store, automatic.id);
    expect(skipped).toMatchObject({ status: 'completed', error: null });
    expect(skipped.diagnostic?.skipped).toBe('대화만 이어지는 장면');
    expect(comfy.prompts).toHaveLength(0);
    expect(JSON.parse(provider.requests[0].body).input.source.allowSkip).toBe(true);
    const manual = reserveIllustration(store, store.source(source.id), 'manual', { settings });
    expect(await runIllustrationJob(store, manual.id, 'worker', observed.options)).toEqual({
      status: 'requeued',
      code: 'ILLUSTRATION_PROMPT_INVALID',
      images: 0,
    });
    expect(JSON.parse(provider.requests[1].body).input.source.allowSkip).toBe(false);
    reply = JSON.stringify({ prompt: 'a lantern', caption: '등불' });
    expect(await runIllustrationJob(store, manual.id, 'worker', observed.options)).toEqual({
      status: 'completed',
      code: null,
      images: 1,
    });
    expect(illustrationsForSources(store, [source.id]).map((item) => item.images.length)).toEqual([
      0, 1,
    ]);
    expect(store.chat(chat.id)).toBeTruthy();
  });
  test('a ComfyUI timeout keeps the prompt_id, never re-renders, and reconcile stores the late result', async () => {
    const store = createTestStore();
    const { source } = chatWithSource(store);
    const { model } = await promptModel(store, () =>
      JSON.stringify({ prompt: 'slow lantern', caption: '늦게 도착한 등불' })
    );
    setIllustrationPromptModel(store, model.id);
    const comfy = await comfyUIFixture({ delayPolls: 1 });
    onTestFinished(comfy.close);
    fixtureIllustrationPreset(store, { comfyui: { workflow: FIXTURE_WORKFLOW } });
    const timeoutMs = 5000;
    const deadline = new AbortController();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((milliseconds) =>
        milliseconds === timeoutMs ? deadline.signal : realTimeout(milliseconds)
      );
    const job = reserveIllustration(store, source, 'manual', {
      settings: fixtureSettings({
        generator: undefined,
        maxAutoRetries: 2,
        comfyui: {
          baseUrl: comfy.origin,
          timeoutMs,
          pollIntervalMs: 20,
        },
      }),
    });
    const observed = hooks(store, {
      onProgress: () => {
        if (illustrationJob(store, job.id).diagnostic?.comfyui?.submission === 'accepted')
          deadline.abort(new DOMException('Synthetic deadline expired', 'TimeoutError'));
      },
    });
    try {
      expect(await runIllustrationJob(store, job.id, 'worker', observed.options)).toEqual({
        status: 'failed',
        code: 'COMFYUI_TIMEOUT',
        images: 0,
      });
    } finally {
      timeout.mockRestore();
    }
    const failed = illustrationJob(store, job.id);
    expect(comfy.prompts).toHaveLength(1);
    expect(failed.diagnostic?.comfyui).toMatchObject({
      promptId: comfy.prompts[0].id,
      submission: 'accepted',
    });
    expect(comfy.requests.some((request) => request.url === '/interrupt')).toBe(false);
    const reconcileHooks = { signal: new AbortController().signal };
    expect(await reconcileIllustrationJob(store, job.id, 'worker', reconcileHooks)).toMatchObject({
      status: 'failed',
      error: 'COMFYUI_TIMEOUT',
    });
    const result = await reconcileIllustrationJob(store, job.id, 'worker', reconcileHooks);
    expect(result.status).toBe('completed');
    expect(result.images[0]).toMatchObject({ caption: '늦게 도착한 등불', prompt: 'slow lantern' });
    expect(comfy.prompts).toHaveLength(1);
    expect(
      comfy.requests.filter((request) => request.url.startsWith('/history/')).map(({ url }) => url)
    ).toEqual([`/history/${comfy.prompts[0].id}`, `/history/${comfy.prompts[0].id}`]);
    expect(illustrationJob(store, job.id).diagnostic?.stage).toBe('store');
    await expect(reconcileIllustrationJob(store, job.id, 'worker', reconcileHooks)).rejects.toThrow(
      'ILLUSTRATION_NOT_RECONCILABLE'
    );
  });
});

test('illustration research reads a prior illustration as a frozen document', () => {
  const store = createTestStore();
  const { source } = chatWithSource(store);
  const job = reserveIllustration(store, source, 'manual', {
    settings: fixtureSettings(),
    testMode: true,
  });
  const prior = { id: 'first', sourceHash: 'hash', caption: 'Lantern', prompt: 'A silver lantern' };
  const research = illustrationResearch(store.run(source.runId).snapshot, {
    ...job.input,
    research: { prior: [prior] },
  });
  const id = 'illustration:first';
  expect(research.execute('illustration.sources.read', { id })).toMatchObject({
    kind: 'document',
    title: prior.caption,
    readyPaths: expect.arrayContaining(['/prompt']),
  });
  expect(research.execute('illustration.sources.read', { id, path: '/prompt' })).toMatchObject({
    kind: 'document',
    inputOrigin: 'frozen-illustration-source',
    text: prior.prompt,
  });
});

test.each(['complete', 'context-limit', 'budget'] as const)(
  'illustration research uses frozen native sources over bounded read-only rounds: %s',
  async (mode) => {
    const store = createTestStore();
    const description =
      'Unrelated archive material. '.repeat(6000) + '\nMira has emerald eyes and a silver braid.';
    const bot = store.product.content(fixtureBotInput('Frozen Mira', description)) as Content;
    const chat = createFixtureChat(store, 'Research scene', { botId: bot.id });
    const source = completedSource(store, chat.id, 'Mira raises the lantern beside the river.');
    let readPath = '';
    let handlerError: unknown;
    const provider = await loopbackProvider(async (captured, response) => {
      try {
        const body = JSON.parse(captured.body);
        const results = body.input.results ?? [];
        const round = results.length;
        expect(body.stable.tools.map((tool: { name: string }) => tool.name)).toEqual([
          'illustration.sources.search',
          'illustration.sources.read',
        ]);
        expect(captured.body).not.toContain('LIVE REPLACEMENT');
        if (!round) expect(captured.body.length).toBeLessThan(description.length / 2);
        else {
          expect(body.opaqueState).toBe(`research-${round - 1}`);
          expect(results.at(-1).denied, JSON.stringify(results.at(-1))).toBe(false);
        }
        if (round === 1) {
          const match = results[0].result.matches.find((item: { path: string }) =>
            item.path.includes('description')
          );
          expect(match.excerpt).toContain('emerald eyes');
          readPath = match.path;
        }
        if (mode === 'complete' && round === 2) {
          expect(JSON.stringify(results)).toContain('emerald eyes');
          const anchor = body.input.source.blocks[0][0];
          await writeSse(response, [
            {
              type: 'text_delta',
              delta: JSON.stringify({
                heroIndex: 0,
                targets: [
                  {
                    startAnchor: anchor,
                    endAnchor: anchor,
                    focus: 'Mira raises the lantern',
                    visualBrief: 'Emerald eyes and a silver braid',
                    prompt: {
                      prompt: 'Mira with emerald eyes and a silver braid raises a lantern.',
                      caption: 'Mira',
                    },
                  },
                ],
              }),
            },
            { type: 'done', reason: 'stop' },
          ]);
          return;
        }
        await writeSse(response, [
          {
            type: 'tool_delta',
            index: 0,
            id: `read-${round}`,
            name: round ? 'illustration.sources.read' : 'illustration.sources.search',
            argumentsDelta: JSON.stringify(
              round
                ? {
                    id: 'resource:0',
                    path: readPath,
                    textOffset: mode === 'context-limit' ? 0 : description.length - 45,
                    textLimit: mode === 'context-limit' ? 10000 : 100,
                  }
                : { query: 'emerald eyes' }
            ),
          },
          { type: 'opaque_state', state: `research-${round}` },
          { type: 'done', reason: 'tool_calls' },
        ]);
      } catch (error) {
        handlerError = error;
        throw error;
      }
    });
    onTestFinished(provider.close);
    const connection = store.product.connection({
      title: 'Research fixture',
      protocol: 'fixture-sse-v1',
      endpoint: provider.endpoint,
      enabled: true,
    }) as Connection;
    const model = store.product.model({
      title: 'Research model',
      connectionId: connection.id,
      modelId: 'fixture-research',
      maxOutputTokens: 512,
      temperature: null,
      inputTokenLimit: mode === 'context-limit' ? 8192 : 32768,
    }) as ModelPreset;
    const imageModel = codexModel(store);
    setIllustrationPromptModel(store, model.id);
    const plan = reserveIllustrationPlan(store, source, 'manual', {
      maxTargets: 1,
      settings: fixtureSettings({
        generator: undefined,
        maxAutoRetries: 0,
        codex: { model: { id: imageModel.id } },
      }),
    });
    store.product.content(
      {
        ...fixtureBotInput(bot.title, 'LIVE REPLACEMENT: Mira has brown eyes.'),
        expectedRevision: bot.revision,
      },
      bot.id
    );
    if (mode === 'complete') {
      cancelIllustration(store, plan.id);
      retryIllustration(store, plan.id);
    }
    const observed = hooks(store);
    const result = await runIllustrationJob(store, plan.id, 'worker', observed.options);
    if (handlerError) throw handlerError;
    const recorded = store.db
      .prepare(
        'SELECT data FROM execution_tool_diagnostics WHERE illustration_job_id=? ORDER BY seq'
      )
      .all(plan.id)
      .map((row) => JSON.parse(String(row.data)));
    expect(recorded.length).toBeGreaterThan(0);
    expect(recorded[0]).toMatchObject({
      name: 'illustration.sources.search',
      state: 'finished',
      elapsedMs: expect.any(Number),
    });
    expect(JSON.stringify(recorded)).not.toContain(description);
    if (mode === 'complete') {
      expect(result, JSON.stringify(observed.finishes)).toMatchObject({ status: 'completed' });
      expect(provider.requests).toHaveLength(3);
      expect(recorded).toHaveLength(2);
      expect(
        illustrationJob(store, queuedIllustrations(store)[0]).input.target?.prompt?.prompt
      ).toContain('emerald eyes');
    } else if (mode === 'budget') {
      expect(result).toMatchObject({
        status: 'failed',
        code: 'ILLUSTRATION_PROMPT_CALL_BUDGET_EXHAUSTED',
      });
      expect(provider.requests).toHaveLength(store.chat(chat.id).settings.maxCalls);
      expect(recorded).toHaveLength(store.chat(chat.id).settings.maxCalls - 1);
      expect(queuedIllustrations(store)).toEqual([]);
    } else {
      expect(result).toMatchObject({
        status: 'failed',
        code: 'ILLUSTRATION_PROMPT_INPUT_CONTEXT_LIMIT_EXCEEDED',
      });
      expect(provider.requests.length).toBeGreaterThan(1);
      expect(provider.requests.length).toBeLessThan(13);
      expect(queuedIllustrations(store)).toEqual([]);
    }
  }
);

const firstTranslation = '강 위로 등불이 흔들렸다.\n\n미라는 부두에서 기다렸다.';
const secondTranslation = '등불이 꺼지고 부두가 비었다.\n\n강물만 남았다.';
const jevKey = () => 'synthetic-test-key';
const placementAnswers = async () =>
  Response.json({
    model: 'jev-latest',
    answers: Object.fromEntries(
      [0, 1].map((index) => [
        `i${index}`,
        {
          type: 'choice',
          choice: `t${index}`,
          confidence: 0.9,
          probabilities: { none: 0.05, t0: index ? 0.05 : 0.9, t1: index ? 0.9 : 0.05 },
        },
      ])
    ),
    usage: { input_tokens: 30, output_tokens: 2 },
  });
const unspent = { status: 'cancelled', code: 'ILLUSTRATION_SUPERSEDED', images: 0 };
function held() {
  let reached!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    waiting,
    release,
    hold: async () => {
      reached();
      await released;
    },
  };
}
async function placementScene(store: Store, generator: 'codex' | 'comfyui' = 'codex') {
  const { chat, source } = chatWithSource(store);
  const { provider, model } = await promptModel(
    store,
    () => '{"afterByTarget":{"i0":"t0","i1":"t1"}}'
  );
  setIllustrationPromptModel(store, model.id);
  if (generator === 'comfyui')
    fixtureIllustrationPreset(store, { comfyui: { workflow: FIXTURE_WORKFLOW } });
  const plan = reserveIllustrationPlan(store, source, 'manual', {
    maxTargets: 2,
    settings: fixtureSettings({
      generator: undefined,
      maxAutoRetries: 2,
      ...(generator === 'comfyui'
        ? { comfyui: { baseUrl: 'http://127.0.0.1:8188' } }
        : { codex: { model: { id: codexModel(store).id } } }),
    }),
  });
  completeIllustrationStoryboard(
    store,
    claimIllustration(store, plan.id, 'setup')!.job,
    'setup',
    {
      heroIndex: 0,
      targets: splitSource(source)
        .slice(0, 2)
        .map((block, index) => ({
          startAnchor: block.anchor,
          endAnchor: block.anchor,
          focus: `Moment ${index + 1}`,
          visualBrief: block.text,
          prompt: { prompt: `Scene ${index + 1}`, negativePrompt: '', caption: `컷 ${index + 1}` },
        })),
    },
    { stage: 'planning', attempts: [], retries: [] }
  );
  const cuts = queuedIllustrations(store).map((id) => {
    const { job } = claimIllustration(store, id, 'setup')!;
    completeIllustration(
      store,
      id,
      job.generation,
      'setup',
      [{ mime: 'image/png', bytes: PNG, caption: '컷' }],
      { stage: 'store', attempts: [], retries: [] }
    );
    return illustrationJob(store, id);
  });
  const retranslate = (expectedRevision: number, text: string) =>
    store.editTranslation(source.id, { expectedRevision, expectedSourceHash: source.hash, text });
  const translation = retranslate(0, firstTranslation);
  const placement = illustrationJob(store, queuedIllustrations(store)[0]);
  const placements = () =>
    illustrationsForSources(store, [source.id]).filter((item) => item.task === 'placement');
  const unjudged = (id: string) => {
    const job = illustrationJob(store, id);
    return job.status === 'completed' && job.diagnostic?.afterByTarget === undefined;
  };
  return {
    chat,
    source,
    provider,
    cuts,
    translation,
    placement,
    retranslate,
    placements,
    unjudged,
  };
}

test.each(['cut-deleted', 'translation-edited', 'source-edited'] as const)(
  'a placement that stopped being current before its request ends without a model call (%s)',
  async (change) => {
    const store = createTestStore();
    const { chat, source, cuts, translation, placement, retranslate, unjudged } =
      await placementScene(store);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(placementAnswers);
    const gate = held();
    const observed = hooks(store, {
      gate: gate.hold,
      ...(change === 'source-edited'
        ? {
            resolveJevCredential: () => undefined,
            authorize: () => Promise.reject(new Error('unauthorised')),
          }
        : { resolveJevCredential: jevKey }),
    });
    const pending = runIllustrationJob(store, placement.id, 'worker', observed.options);
    await gate.waiting;
    const edited = 'The lantern went out over the dark river.';
    if (change === 'cut-deleted')
      removeIllustration(store, cuts[0].id, { schedulePlacement: false });
    else if (change === 'translation-edited') retranslate(translation.revision!, secondTranslation);
    else store.editSource(source.id, { expectedRevision: 0, text: edited });
    gate.release();
    expect(await pending).toEqual(unspent);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(observed.wires).toEqual([]);
    expect(unjudged(placement.id)).toBe(true);
    if (change === 'translation-edited') {
      const [successor] = queuedIllustrations(store);
      expect(await runIllustrationJob(store, successor, 'worker', observed.options)).toMatchObject({
        status: 'completed',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    }
    expect(queuedIllustrations(store)).toEqual([]);
    expect(() => assertChatIdleForDeletion(store, chat.id)).not.toThrow();
    expect(store.source(source.id).text).toBe(change === 'source-edited' ? edited : source.text);
  }
);

test('a current placement is judged once and stored, and deleting a cut keeps the other position', async () => {
  const store = createTestStore();
  const { chat, source, provider, cuts, translation, placement } = await placementScene(store);
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(placementAnswers);
  const observed = hooks(store, { resolveJevCredential: jevKey });
  expect(await runIllustrationJob(store, placement.id, 'worker', observed.options)).toEqual({
    status: 'completed',
    code: null,
    images: 0,
  });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(provider.requests).toEqual([]);
  expect(observed.wires.map((wire) => wire.judgment?.kind)).toEqual(['illustration-placement']);
  const blocks = translation.translationLayout!.blocks;
  const placed = Object.fromEntries(
    placement.input.placement!.targets.map((target, index) => [target.id, blocks[index].anchor])
  );
  expect(illustrationPresentation(store, source.id)?.translation?.afterByTarget).toEqual(placed);
  removeIllustration(store, cuts[0].id, { schedulePlacement: false });
  const kept = cuts[1].input.target!.id;
  expect(illustrationPresentation(store, source.id)?.translation?.afterByTarget).toEqual({
    [kept]: placed[kept],
  });
  expect(scheduleIllustrationPlacement(store, source.id)).toBeNull();
  expect(() => assertChatIdleForDeletion(store, chat.id)).not.toThrow();
});

test.each(['judgment', 'prompt-model'] as const)(
  'a cut deleted while the %s request is being authorised sends no placement request',
  async (path) => {
    const store = createTestStore();
    const { provider, cuts, placement, unjudged } = await placementScene(
      store,
      path === 'judgment' ? 'codex' : 'comfyui'
    );
    const fetchSpy =
      path === 'judgment'
        ? vi.spyOn(globalThis, 'fetch').mockImplementation(placementAnswers)
        : undefined;
    const authorising = held();
    const observed = hooks(
      store,
      path === 'judgment'
        ? {
            resolveJevCredential: async () => {
              await authorising.hold();
              return jevKey();
            },
          }
        : {
            resolveJevCredential: () => undefined,
            authorize: async (connection) => {
              await authorising.hold();
              return store.product.authorize(connection);
            },
          }
    );
    const pending = runIllustrationJob(store, placement.id, 'worker', observed.options);
    await authorising.waiting;
    removeIllustration(store, cuts[0].id, { schedulePlacement: false });
    authorising.release();
    expect(await pending).toEqual(unspent);
    if (fetchSpy) expect(fetchSpy).not.toHaveBeenCalled();
    expect(provider.requests).toEqual([]);
    expect(observed.wires).toEqual([]);
    expect(unjudged(placement.id)).toBe(true);
  }
);

test('a retried placement that goes stale and is current again before it runs keeps its row and attempt', async () => {
  const store = createTestStore();
  const { source, translation, placement, retranslate } = await placementScene(store);
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(placementAnswers);
  requeueIllustration(
    store,
    placement.id,
    claimIllustration(store, placement.id, 'worker')!.job.generation,
    'worker',
    'JEV_EXECUTION_FAILED',
    { stage: 'placement', attempts: [], retries: [] }
  );
  retranslate(retranslate(translation.revision!, secondTranslation).revision!, firstTranslation);
  const [first, second] = queuedIllustrations(store);
  expect(first).toBe(placement.id);
  const observed = hooks(store, { resolveJevCredential: jevKey });
  expect(await runIllustrationJob(store, second, 'worker', observed.options)).toEqual(unspent);
  expect(await runIllustrationJob(store, first, 'worker', observed.options)).toMatchObject({
    status: 'completed',
  });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(illustrationJob(store, first)).toMatchObject({ status: 'completed', attempt: 2 });
  expect(illustrationPresentation(store, source.id)?.translation?.target.textHash).toBe(
    placement.input.placement!.target.textHash
  );
  expect(queuedIllustrations(store)).toEqual([]);
});

test('deleting a cut without scheduling ends the queued placements that include it', async () => {
  const store = createTestStore();
  const { chat, cuts, placement, unjudged } = await placementScene(store);
  expect(() => assertChatIdleForDeletion(store, chat.id)).toThrow('CHAT_DELETE_WORK_ACTIVE');
  removeIllustration(store, cuts[0].id, { schedulePlacement: false });
  expect(queuedIllustrations(store)).toEqual([]);
  expect(unjudged(placement.id)).toBe(true);
  expect(() => assertChatIdleForDeletion(store, chat.id)).not.toThrow();
});

test('a placement that ends unjudged keeps its paid attempt in the scene and chat usage, and a return queues a fresh job', async () => {
  const store = createTestStore();
  const { chat, source, translation, placement, retranslate } = await placementScene(store);
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementationOnce(async () =>
      Response.json({
        model: 'jev-latest',
        answers: {},
        usage: { input_tokens: 30, output_tokens: 2 },
      })
    )
    .mockImplementation(placementAnswers);
  const { options } = hooks(store, {
    resolveJevCredential: jevKey,
    onAttemptStart: (wire) => store.attempts.start(chat.id, null, null, wire),
    onAttemptFinish: (id, result) => store.attempts.finish(id, result),
  });
  expect(await runIllustrationJob(store, placement.id, 'worker', options)).toMatchObject({
    status: 'failed',
  });
  retryIllustration(store, placement.id);
  const usage = () => ({
    scene: sourceIllustrationUsage(store, source.id).stages.placement,
    chat: chatTraceCalls(store, chat.id).map((call) => call.inputTokens),
  });
  const paid = usage();
  expect(paid).toMatchObject({ scene: { modelCalls: 1, inputTokens: 30 }, chat: [30] });
  const edited = retranslate(translation.revision!, secondTranslation);
  expect(await runIllustrationJob(store, placement.id, 'worker', options)).toEqual(unspent);
  expect(usage()).toEqual(paid);
  retranslate(edited.revision!, firstTranslation);
  const textHash = placement.input.placement!.target.textHash;
  const fresh = queuedIllustrations(store)
    .map((id) => illustrationJob(store, id))
    .find((job) => job.input.placement?.target.textHash === textHash)!;
  expect(fresh).toMatchObject({ attempt: 1 });
  expect(fresh.id).not.toBe(placement.id);
  expect(await runIllustrationJob(store, fresh.id, 'worker', options)).toMatchObject({
    status: 'completed',
  });
  expect(fetchSpy).toHaveBeenCalledTimes(2);
  expect(illustrationPresentation(store, source.id)?.translation?.target.textHash).toBe(textHash);
  const visible = () => readerRuns(store, chat.id, [source.runId])[0]!.hasCurrentIllustrations;
  expect(visible()).toBe(true);
  expect(usage().scene.modelCalls).toBeGreaterThan(0);
  const calls = usage().chat;
  store.editSource(source.id, { expectedRevision: 0, text: 'The lantern went out.' });
  expect(visible()).toBe(false);
  expect(usage()).toMatchObject({ scene: { modelCalls: 0 }, chat: calls });
  store.editSource(source.id, { expectedRevision: 1, text: source.text });
  expect(visible()).toBe(true);
  expect(usage().scene.modelCalls).toBeGreaterThan(0);
});

test('a newer placement that ends unjudged still hides an older failed one from the reader', async () => {
  const store = createTestStore();
  const { cuts, translation, placement, retranslate, placements } = await placementScene(store);
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(placementAnswers);
  failIllustration(
    store,
    placement.id,
    claimIllustration(store, placement.id, 'worker')!.job.generation,
    'worker',
    'failed',
    'JEV_EXECUTION_FAILED',
    { stage: 'placement', attempts: [], retries: [] }
  );
  retranslate(translation.revision!, secondTranslation);
  const [newer] = queuedIllustrations(store);
  const gate = held();
  const pending = runIllustrationJob(
    store,
    newer,
    'worker',
    hooks(store, { resolveJevCredential: jevKey, gate: gate.hold }).options
  );
  await gate.waiting;
  removeIllustration(store, cuts[0].id, { schedulePlacement: false });
  gate.release();
  expect(await pending).toEqual(unspent);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(placements().at(-1)).toMatchObject({ id: newer, status: 'completed' });
  expect(() => retryIllustration(store, newer)).toThrow('ILLUSTRATION_NOT_RETRYABLE');
});

test('promoteIllustrationToReference binds generated cut with crop to outfit slot and survives backup restore', () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store);
  const job = reserveIllustration(store, source, 'manual', {
    testMode: true,
    settings: fixtureSettings({ generator: 'fixture', maxPerSource: 3 }),
  });
  const claimed = claimIllustration(store, job.id, 'worker')!;
  completeIllustration(
    store,
    job.id,
    claimed.job.generation,
    'worker',
    [{ mime: 'image/png', bytes: PNG, caption: '교복 차림의 미라' }],
    { stage: 'store', attempts: [], retries: [] }
  );

  const initial = updateIllustrationReferences(store, chat.id, {
    expectedRevision: 0,
    references: [],
    characterProfiles: [
      {
        id: 'mira',
        name: 'Mira',
        appearance: 'silver hair, emerald eyes',
        outfits: [
          { id: 'uniform', label: '교복', prompt: 'navy blazer, pleated skirt' },
          { id: 'casual', label: '사복', prompt: 'cream cardigan' },
        ],
        activeOutfitId: 'uniform',
      },
    ],
  });
  expect(initial.revision).toBe(1);

  const crop = { x: 0.15, y: 0.2, w: 0.7, h: 0.65 };
  const promoted = promoteIllustrationToReference(store, job.id, {
    role: 'outfit',
    profileId: 'mira',
    outfitId: 'uniform',
    crop,
  });
  expect(promoted.asset.chatId).toBe(chat.id);
  expect(promoted.references.characterProfiles[0]?.outfits?.[0]).toMatchObject({
    id: 'uniform',
    referenceRef: promoted.asset.id,
    referenceCrop: crop,
  });

  const frozen = frozenIllustrationReferences(store, chat.id);
  expect(frozen).toEqual([
    expect.objectContaining({
      ref: promoted.asset.id,
      role: 'outfit',
      crop,
    }),
  ]);

  const backup = captureIllustrationReferences(store, chat.id, false);
  expect(backup?.images).toHaveLength(1);
  expect(backup?.images[0]?.ref).toBe(promoted.asset.id);

  const restoredChat = createFixtureChat(store, 'Restored chat');
  restoreIllustrationReferences(store, restoredChat.id, backup);
  const restored = illustrationReferences(store, restoredChat.id);
  const restoredRef = restored.characterProfiles[0]?.outfits?.[0]?.referenceRef;
  expect(restoredRef).toBeTruthy();
  expect(restoredRef).not.toBe(promoted.asset.id);
  expect(restored.characterProfiles[0]?.outfits?.[0]?.referenceCrop).toEqual(crop);
  expect(frozenIllustrationReferences(store, restoredChat.id)).toEqual([
    expect.objectContaining({ ref: restoredRef, role: 'outfit', crop }),
  ]);
});

test('MCP cut_redraw applies the HTTP reroll options to the selected variant behind the paid gate', async () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store);
  const model = { id: codexModel(store).id };
  setIllustrationPromptModel(store, model.id);
  const { revision, ...settings } = illustrationSettingsView(store);
  updateIllustrationSettings(store, {
    ...settings,
    expectedRevision: revision,
    novelaiToken: 'synthetic-token',
    novelai: { ...settings.novelai },
  });
  const preset = fixtureIllustrationPreset(store, { generator: 'novelai' });
  const { anchor } = splitSource(source)[0]!;
  const [job] = reserveSelectedIllustrations(store, source, [
    { startAnchor: anchor, endAnchor: anchor, focus: 'The pier' },
  ]);
  const claimed = claimIllustration(store, job.id, 'worker')!;
  completeIllustration(
    store,
    job.id,
    claimed.job.generation,
    'worker',
    [{ mime: 'image/png', bytes: PNG, caption: 'Pier' }],
    {
      stage: 'store',
      attempts: [],
      retries: [],
      prompt: { prompt: 'watercolor, pier', negativePrompt: 'blurry', caption: 'Pier' },
      compiled: { generator: 'novelai', directingMode: 'standard', seed: 42 },
    }
  );
  const picture = projectIllustration(store, illustrationJob(store, job.id));
  const image = picture.images[0]!;
  const call = async (args: Record<string, unknown>) => {
    const result = await executeMcpTool(
      'illustration_manage',
      {
        chatId: chat.id,
        imageId: image.id,
        ...args,
      },
      {
        store,
        signal: new AbortController().signal,
        chatChanged: vi.fn(),
        sceneChanged: vi.fn(),
        chatDeleted: vi.fn(),
      }
    );
    const first = result.content[0]!;
    if (first.type !== 'text') throw new Error('Expected MCP text result');
    return JSON.parse(first.text);
  };
  const read = await call({ action: 'cut_read', includeImage: false });
  expect(read).toMatchObject({ hasStoredPrompt: true, seed: 42, directingMode: 'standard' });
  const args = {
    action: 'cut_redraw',
    expectedSourceHash: read.currentSourceHash,
    expectedPresentationRevision: read.presentationRevision,
    expectedLatestJobId: read.latestJobId,
    presetId: preset.id,
    keepSeed: true,
    reusePrompt: true,
    img2imgStrength: 0.55,
    aspectOverride: 'landscape',
    directingMode: 'comic',
  };
  expect(await call(args)).toMatchObject({ code: 'MCP_PAID_GENERATION_DISABLED' });
  updateAgentPermissions(store, { mcpAllowPaidGeneration: true });
  expect(await call({ ...args, changeRequest: 'new request' })).toMatchObject({
    code: 'ILLUSTRATION_PROMPT_REUSE_UNAVAILABLE',
  });
  expect(queuedIllustrations(store)).toHaveLength(0);
  const redraw = await call(args);
  expect(redraw).toMatchObject({ status: 'queued' });
  expect(illustrationJob(store, redraw.jobId).input).toMatchObject({
    directingMode: 'comic',
    preset: { id: preset.id },
    target: { prompt: { prompt: 'watercolor, pier', aspect: 'landscape' } },
    reroll: {
      seed: 42,
      reusePrompt: true,
      aspectOverride: 'landscape',
      img2img: { imageHash: image.hash, strength: 0.55 },
    },
  });
});

test('NovelAI img2img redraw sends action img2img with source image and records img2imgStrength', async () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store);
  const { model } = await promptModel(store, () =>
    JSON.stringify({
      basePrompt: '1girl, cafe, warm light',
      negativePrompt: 'blurry',
      characters: [{ name: 'Mira', prompt: 'girl, silver hair, smiling', negativePrompt: '' }],
      caption: '미라가 미소 짓고 있다.',
    })
  );
  new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'nai-secret-token');
  const preset = fixtureIllustrationPreset(store, {
    title: 'NAI V5 Img2Img',
    generator: 'novelai',
    novelai: { aspectMode: 'auto', allowedAspects: ['portrait', 'landscape'] },
  });
  setIllustrationPromptModel(store, model.id);
  store.db.prepare('UPDATE illustration_settings SET body=? WHERE id=1').run(
    JSON.stringify(
      fixtureSettings({
        generator: undefined,
        novelai: {
          ...defaultIllustrationSettings().novelai,
          model: 'nai-diffusion-5-full',
          characterReference: false,
        },
      })
    )
  );
  const first = withPreparedPrompt(
    store,
    reserveIllustration(store, source, 'manual', { presetId: preset.id })
  );
  const claimedFirst = claimIllustration(store, first.id, 'worker')!;
  completeIllustration(
    store,
    first.id,
    claimedFirst.job.generation,
    'worker',
    [{ mime: 'image/png', bytes: PNG, caption: '원본 컷', prompt: '1girl, cafe' }],
    {
      stage: 'store',
      attempts: [],
      retries: [],
      prompt: {
        prompt: '1girl, cafe',
        negativePrompt: 'blurry',
        caption: '원본 컷',
        aspect: 'portrait',
      },
      compiled: {
        generator: 'novelai',
        directingMode: 'standard',
        model: 'nai-diffusion-5-full',
        width: 832,
        height: 1216,
        aspect: 'portrait',
        seed: 777,
      },
    }
  );

  let capturedNaiBody: Record<string, any> | undefined;
  const zipBuffer = writeRisuZip(new Map([['image_0.png', PNG]]));
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).includes('image.novelai.net')) {
      capturedNaiBody = JSON.parse(String(init?.body));
      return new Response(new Uint8Array(zipBuffer), {
        status: 200,
        headers: { 'content-type': 'application/zip' },
      });
    }
    return realFetch(url, init);
  });

  const redrawn = regenerateIllustration(
    store,
    first.id,
    true,
    '표정을 활짝 웃는 얼굴로 바꿔 줘',
    undefined,
    { presetId: preset.id, img2imgStrength: 0.55 }
  );
  expect(redrawn.input.reroll?.img2img).toMatchObject({ strength: 0.55 });
  expect(redrawn.input.reroll?.aspectOverride).toBe('portrait');

  const outcome = await runIllustrationJob(
    store,
    redrawn.id,
    'worker',
    hooks(store, { resolveNovelAIToken: () => 'nai-secret-token' }).options
  );
  expect(outcome).toMatchObject({ status: 'completed', images: 1 });
  expect(capturedNaiBody?.action).toBe('img2img');
  expect(capturedNaiBody?.parameters?.strength).toBe(0.55);
  expect(typeof capturedNaiBody?.parameters?.image).toBe('string');
  expect(capturedNaiBody?.parameters?.image.length).toBeGreaterThan(20);
  const finished = illustrationJob(store, redrawn.id);
  expect(finished.diagnostic?.compiled?.img2imgStrength).toBe(0.55);
  expect(finished.chatId).toBe(chat.id);
});

test('ComfyUI client validates remote base URLs and server shutdown leaves accepted remote prompts uncancelled', async () => {
  expect(validateComfyBaseUrl('http://192.168.0.10:8188/')).toBe('http://192.168.0.10:8188');
  expect(validateComfyBaseUrl('https://comfy.example.test/api/')).toBe(
    'https://comfy.example.test/api'
  );
  expect(comfyUIUrl('http://h:1/base/', 'history/x y', { type: 'output' })).toBe(
    'http://h:1/base/history/x%20y?type=output'
  );
  for (const bad of ['ws://h:1', 'http://user:pw@h:1', 'http://h:1/?x=1', 'not a url', ''])
    expect(() => validateComfyBaseUrl(bad)).toThrow('COMFYUI_BASE_URL_INVALID');

  const server = await comfyUIFixture({ behavior: 'hang' });
  try {
    const controller = new AbortController();
    const workflow = fillComfyWorkflow(parseComfyWorkflow(FIXTURE_WORKFLOW), {
      prompt: 'lantern over a river',
      negativePrompt: 'lowres',
      seed: 7,
    });
    const pending = generateWithComfyUI(
      { baseUrl: server.origin, authorizationEnv: '' },
      workflow,
      {
        signal: controller.signal,
        timeoutMs: 1000,
        pollIntervalMs: 10,
        cancelRemoteOnAbort: () => false,
      }
    );
    await server.waitForRequest('/history');
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'ILLUSTRATION_CANCELLED' });
    expect(
      server.requests.some(
        (request) =>
          ['/queue', '/interrupt'].includes(request.url) || request.url.endsWith('/cancel')
      )
    ).toBe(false);
  } finally {
    await server.close();
  }
});

describe('illustrationsForChat batch loading', () => {
  test('throws 404 for missing chats and returns [] in at most 2 queries for empty chats', () => {
    const store = createTestStore();
    expect(() => illustrationsForChat(store, 'missing-chat-id')).toThrow();
    try {
      illustrationsForChat(store, 'missing-chat-id');
    } catch (error) {
      expect(error).toMatchObject({ statusCode: 404 });
    }

    const { chat } = chatWithSource(store);
    const prepareSpy = vi.spyOn(store.db, 'prepare');
    expect(illustrationsForChat(store, chat.id)).toEqual([]);
    expect(prepareSpy.mock.calls.length).toBeLessThanOrEqual(2);
  });

  test('matches projectIllustration payloads while preserving diagnostic and image prompts and running at most 4 queries', () => {
    const store = createTestStore();
    const { chat, source: firstSource } = chatWithSource(store);
    const secondSource = completedSource(
      store,
      chat.id,
      'Rain tapped against the window.\n\nSol folded the map.\n\nA bell rang in the harbor.'
    );
    const settings = fixtureSettings({ maxPerSource: 10 });
    const firstBlocks = splitSource(firstSource);
    const secondBlocks = splitSource(secondSource);

    const jobsFirst = reserveSelectedIllustrations(
      store,
      firstSource,
      firstBlocks.map(({ anchor, text }) => ({
        startAnchor: anchor,
        endAnchor: anchor,
        focus: text,
      })),
      { settings, testMode: true }
    );
    const jobsSecond = reserveSelectedIllustrations(
      store,
      secondSource,
      secondBlocks.map(({ anchor, text }) => ({
        startAnchor: anchor,
        endAnchor: anchor,
        focus: text,
      })),
      { settings, testMode: true }
    );

    const allJobs = [...jobsFirst, ...jobsSecond];
    for (const [index, job] of allJobs.entries()) {
      // Attach a large input.research blob to verify $.research stripping does not alter projected output
      const current = illustrationJob(store, job.id);
      store.db.prepare('UPDATE illustration_jobs SET input=? WHERE id=?').run(
        JSON.stringify({
          ...current.input,
          research: {
            prior: [
              {
                id: `prior-${index}`,
                sourceHash: current.sourceHash,
                caption: `Prior ${index}`,
                prompt: 'verbose research prompt '.repeat(50),
              },
            ],
          },
        }),
        job.id
      );
      const claimed = claimIllustration(store, job.id, 'worker')!;
      completeIllustration(
        store,
        job.id,
        claimed.job.generation,
        'worker',
        [
          {
            mime: 'image/png',
            bytes: PNG,
            caption: `캡션 ${index}`,
            prompt: `prompt-${index}`,
            revisedPrompt: `revised-${index}`,
          },
        ],
        {
          stage: 'store',
          attempts: [],
          retries: [],
          prompt: {
            prompt: `prompt-${index}`,
            negativePrompt: 'blurry',
            caption: `캡션 ${index}`,
          },
        }
      );
    }

    const expected = allJobs.map((job) =>
      projectIllustration(store, illustrationJob(store, job.id))
    );

    const prepareSpy = vi.spyOn(store.db, 'prepare');
    const actual = illustrationsForChat(store, chat.id);
    const queries = prepareSpy.mock.calls.length;

    expect(actual).toEqual(expected);
    expect(actual[0].diagnostic?.prompt).toEqual({
      prompt: 'prompt-0',
      negativePrompt: 'blurry',
      caption: '캡션 0',
    });
    expect(actual[0].images[0]).toMatchObject({
      prompt: 'prompt-0',
      revisedPrompt: 'revised-0',
    });
    expect(queries).toBeLessThanOrEqual(4);

    // Add more jobs on an additional source and verify query count remains <= 4
    const thirdSource = completedSource(
      store,
      chat.id,
      'Dawn broke over the ridge.\n\nLanterns faded one by one.'
    );
    const jobsThird = reserveSelectedIllustrations(
      store,
      thirdSource,
      splitSource(thirdSource).map(({ anchor, text }) => ({
        startAnchor: anchor,
        endAnchor: anchor,
        focus: text,
      })),
      { settings, testMode: true }
    );
    for (const job of jobsThird) {
      const claimed = claimIllustration(store, job.id, 'worker')!;
      completeIllustration(
        store,
        job.id,
        claimed.job.generation,
        'worker',
        [{ mime: 'image/png', bytes: PNG, caption: '새벽' }],
        { stage: 'store', attempts: [], retries: [] }
      );
    }

    prepareSpy.mockClear();
    const grown = illustrationsForChat(store, chat.id);
    expect(grown).toHaveLength(allJobs.length + jobsThird.length);
    expect(prepareSpy.mock.calls.length).toBeLessThanOrEqual(4);
  });

  test('falls back to null presentation when illustration_presentations.body is malformed JSON', () => {
    const store = createTestStore();
    const { chat, source } = chatWithSource(store);
    const [block] = splitSource(source);
    const [job] = reserveSelectedIllustrations(
      store,
      source,
      [{ startAnchor: block.anchor, endAnchor: block.anchor, focus: block.text }],
      { settings: fixtureSettings(), testMode: true }
    );
    store.db
      .prepare('UPDATE illustration_presentations SET body=? WHERE source_id=?')
      .run('{malformed-json', source.id);

    const items = illustrationsForChat(store, chat.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual(projectIllustration(store, illustrationJob(store, job.id), null));
    expect(items[0].display).toBeUndefined();
  });
});
