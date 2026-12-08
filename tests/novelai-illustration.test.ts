import { afterEach, describe, expect, test, vi } from 'vitest';
import sharp from 'sharp';
import { createHash } from 'node:crypto';
import type { Connection, Content, ModelPreset } from '../core/product.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { nativeContent } from './fixtures/native-content.js';
import {
  defaultIllustrationSettings,
  IllustrationError,
  parseIllustrationPlan,
  type IllustrationSettings,
} from '../core/illustration.js';
import {
  illustrationPresetFile,
  parseIllustrationPresetFile,
  emptyIllustrationPreset,
} from '../core/illustration-presets.js';
import {
  generateWithNovelAI,
  novelAISubscription,
  NOVELAI_ORIGIN,
} from '../server/illustration/novelai-client.js';
import { runIllustrationJob } from '../server/illustration/illustration-runner.js';
import {
  recordAutoIllustrationContinuity,
  sceneAppearanceNotes,
} from '../server/illustration/illustration-continuity.js';
import {
  illustrationJob,
  projectIllustration,
  regenerateIllustration,
  reserveSelectedIllustrations,
  retryIllustration,
} from '../server/illustration/illustrations.js';
import { splitSource } from '../core/auxiliary.js';
import {
  illustrationReferences,
  illustrationSettingsView,
  NOVELAI_CREDENTIAL_ID,
  resolveIllustrationPromptModel,
  updateIllustrationReferences,
  updateIllustrationSettings,
} from '../server/illustration/illustration-settings.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { CredentialStore } from '../server/providers/credentials.js';
import { writeRisuZip } from '../server/risu/risu-export-codec.js';
import type { Store } from '../server/store.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';
import {
  chatWithSource,
  completedSource,
  fixtureIllustrationPreset,
  fixtureSettings,
  illustrationDatabases,
  PNG_BASE64,
  reserveIllustration,
} from './fixtures/illustration.js';

const databases = illustrationDatabases('uimori-novelai-');
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  databases.cleanup();
});
const PNG = Buffer.from(PNG_BASE64, 'base64');
const render = defaultIllustrationSettings().novelai;
const prompt = { prompt: '2girls, pier, river at night', negativePrompt: 'blurry' };
const characters = [
  {
    prompt: 'girl, mira, red coat, source#hug',
    negativePrompt: 'blue hair',
    position: { x: 0.33, y: 0.5 },
  },
  {
    prompt: 'girl, ara, blue hair, target#hug',
    negativePrompt: 'red coat',
    position: { x: 0.68, y: 0.5 },
  },
];
type Sent = {
  url: string;
  headers: Record<string, string>;
  body: any;
  parts?: Map<string, Buffer>;
};

function parseMultipartBody(raw: Buffer, contentType: string) {
  const match = /boundary=([^;\s]+)/u.exec(contentType);
  if (!match) throw new Error(`Missing multipart boundary in ${contentType}`);
  const delimiter = Buffer.from(`--${match[1]}`, 'utf8');
  const parts = new Map<string, Buffer>();
  let cursor = 0;
  while (cursor < raw.length) {
    const start = raw.indexOf(delimiter, cursor);
    if (start < 0) break;
    const afterBoundary = start + delimiter.length;
    if (raw.subarray(afterBoundary, afterBoundary + 2).equals(Buffer.from('--', 'utf8'))) break;
    const headerStart = afterBoundary + 2;
    const headerEnd = raw.indexOf(Buffer.from('\r\n\r\n', 'utf8'), headerStart);
    if (headerEnd < 0) break;
    const headerText = raw.subarray(headerStart, headerEnd).toString('utf8');
    const nameMatch = /name="([^"]+)"/u.exec(headerText);
    const nextBoundary = raw.indexOf(Buffer.from(`\r\n--${match[1]}`, 'utf8'), headerEnd + 4);
    if (nextBoundary < 0) break;
    if (nameMatch) parts.set(nameMatch[1], Buffer.from(raw.subarray(headerEnd + 4, nextBoundary)));
    cursor = nextBoundary + 2;
  }
  const requestJson = parts.get('request');
  return {
    body: requestJson ? JSON.parse(requestJson.toString('utf8')) : undefined,
    parts,
  };
}

function novelAI(respond: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const original = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(NOVELAI_ORIGIN)) return original(input, init);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const contentType = headers['content-type'] ?? '';
    let body: any;
    let parts: Map<string, Buffer> | undefined;
    if (init?.body !== undefined) {
      if (contentType.startsWith('multipart/form-data')) {
        const raw = Buffer.isBuffer(init.body)
          ? init.body
          : init.body instanceof Uint8Array
            ? Buffer.from(init.body)
            : Buffer.from(String(init.body), 'utf8');
        ({ body, parts } = parseMultipartBody(raw, contentType));
      } else {
        body = JSON.parse(String(init.body));
      }
    }
    const request: Sent = { url, headers, body, ...(parts ? { parts } : {}) };
    sent.push(request);
    return respond(request);
  });
  return sent;
}
const zip = () =>
  new Response(new Uint8Array(writeRisuZip(new Map([['image_0.png', PNG]]))), {
    status: 200,
    headers: { 'content-type': 'application/zip' },
  });
async function failure(promise: Promise<unknown>): Promise<IllustrationError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof IllustrationError) return error;
    throw error;
  }
  throw new Error('Expected an IllustrationError');
}
const options = () => ({
  signal: new AbortController().signal,
  token: () => 'pst-synthetic',
});

describe('NovelAI image client', () => {
  test('posts the documented V4 caption body with the Bearer token and reads the zipped image', async () => {
    const sent = novelAI(() => zip());
    const result = await generateWithNovelAI(render, prompt, options());
    expect(result.images).toEqual([{ mime: 'image/png', bytes: PNG }]);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(`${NOVELAI_ORIGIN}/ai/generate-image`);
    expect(sent[0].headers.authorization).toBe('Bearer pst-synthetic');
    expect(sent[0].body).toMatchObject({
      input: prompt.prompt,
      model: 'nai-diffusion-5-full',
      action: 'generate',
      parameters: {
        params_version: 3,
        width: 832,
        height: 1216,
        steps: 28,
        scale: 5.2,
        cfg_rescale: 0.3,
        noise_schedule: 'karras',
        qualityToggle: true,
        ucPreset: 0,
        n_samples: 1,
        seed: result.seed,
        v4_prompt: { caption: { base_caption: prompt.prompt, char_captions: [] } },
        v4_negative_prompt: { caption: { base_caption: 'blurry', char_captions: [] } },
      },
    });
    expect(typeof sent[0].body.parameters.extra_noise_seed).toBe('number');
  });

  test.each([
    [401, 'NOVELAI_UNAUTHORIZED', false],
    [402, 'NOVELAI_ANLAS_INSUFFICIENT', false],
    [429, 'NOVELAI_BUSY', true],
    [400, 'NOVELAI_REQUEST_REJECTED', false],
    [503, 'NOVELAI_RESULT_UNCERTAIN', false],
  ] as const)(
    'maps HTTP %i to %s (retryable=%s) and keeps the bounded provider message',
    async (status, code, retryable) => {
      novelAI(() => Response.json({ statusCode: status, message: 'synthetic reason' }, { status }));
      const error = await failure(generateWithNovelAI(render, prompt, options()));
      expect(error).toMatchObject({ code, retryable });
      expect(error.diagnostic.novelai).toEqual({ httpStatus: status, message: 'synthetic reason' });
    }
  );

  test('separates a refused connection from a lost request and never sends without a token', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNREFUSED' },
    });
    novelAI(() => {
      throw refused;
    });
    expect(await failure(generateWithNovelAI(render, prompt, options()))).toMatchObject({
      code: 'NOVELAI_UNREACHABLE',
      retryable: true,
    });
    vi.restoreAllMocks();
    novelAI(() => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    });
    expect(await failure(generateWithNovelAI(render, prompt, options()))).toMatchObject({
      code: 'NOVELAI_RESULT_UNCERTAIN',
      retryable: false,
    });
    vi.restoreAllMocks();
    const sent = novelAI(() => zip());
    const missing = { signal: new AbortController().signal, token: () => undefined };
    expect((await failure(generateWithNovelAI(render, prompt, missing))).code).toBe(
      'NOVELAI_TOKEN_MISSING'
    );
    expect(sent).toHaveLength(0);
  });

  test('sends character boxes with coordinates snapped to the model grid', async () => {
    const sent = novelAI(() => zip());
    await generateWithNovelAI(render, { ...prompt, characters }, options());
    expect(sent[0].body.parameters.v4_prompt).toEqual({
      caption: {
        base_caption: prompt.prompt,
        char_captions: [
          { char_caption: characters[0].prompt, centers: [{ x: 0.33, y: 0.5 }] },
          { char_caption: characters[1].prompt, centers: [{ x: 0.68, y: 0.5 }] },
        ],
      },
      use_coords: true,
      use_order: true,
    });
    expect(sent[0].body.parameters.v4_negative_prompt.caption.char_captions).toEqual([
      { char_caption: 'blue hair', centers: [{ x: 0.33, y: 0.5 }] },
      { char_caption: 'red coat', centers: [{ x: 0.68, y: 0.5 }] },
    ]);
    await generateWithNovelAI(
      { ...render, model: 'nai-diffusion-4-5-full' },
      { ...prompt, characters },
      options()
    );
    expect(
      sent[1].body.parameters.v4_prompt.caption.char_captions.map(
        (caption: { centers: unknown[] }) => caption.centers[0]
      )
    ).toEqual([
      { x: 0.3, y: 0.5 },
      { x: 0.7, y: 0.5 },
    ]);
    await generateWithNovelAI(
      render,
      { ...prompt, characters: characters.map(({ position: _position, ...rest }) => rest) },
      options()
    );
    expect(sent[2].body.parameters.v4_prompt.use_coords).toBe(false);
  });

  test('parses NovelAI character boxes only for NovelAI, capped at six with mixed fixed and auto positions', () => {
    const reply = JSON.stringify({
      ...prompt,
      caption: 'c',
      characters: [
        ...Array.from({ length: 7 }, (_, index) => ({
          prompt: `girl, extra ${index}`,
          position: { x: 2, y: 0.5 },
        })),
      ],
    });
    const plan = parseIllustrationPlan(reply, false, { novelai: true });
    expect(plan.kind === 'generate' && plan.prompt.characters).toHaveLength(6);
    expect(plan.kind === 'generate' && plan.prompt.characters?.[0]).toEqual({
      prompt: 'girl, extra 0',
      negativePrompt: '',
      position: { x: 0.9, y: 0.5 },
    });
    const partial = JSON.stringify({
      ...prompt,
      characters: [{ prompt: 'girl', position: { x: 0.2, y: 0.5 } }, { prompt: 'boy' }],
    });
    const mixed = parseIllustrationPlan(partial, false, { novelai: true });
    expect(mixed.kind === 'generate' && mixed.prompt.characters).toEqual([
      { prompt: 'girl', negativePrompt: '', position: { x: 0.2, y: 0.5 } },
      { prompt: 'boy', negativePrompt: '', position: 'auto' },
    ]);
    expect(parseIllustrationPlan(partial, false)).toMatchObject({
      prompt: { prompt: prompt.prompt },
    });
    expect((parseIllustrationPlan(partial, false) as { prompt: object }).prompt).not.toHaveProperty(
      'characters'
    );
    expect(() =>
      parseIllustrationPlan(JSON.stringify({ ...prompt, characters: [{}] }), false, {
        novelai: true,
      })
    ).toThrow('ILLUSTRATION_PROMPT_INVALID');
  });

  test('sends V5 Medium Effort params_version 4, Variety+, mixed auto coords, and exact V5 reference captions', async () => {
    const sent = novelAI(() => zip());
    await generateWithNovelAI(
      {
        ...render,
        model: 'nai-diffusion-5-full',
        effort: 'medium',
        varietyPlus: true,
        cfgRescale: 0.5,
      },
      {
        ...prompt,
        characters: [
          { prompt: 'girl, mira', negativePrompt: 'blue hair', position: { x: 0.3, y: 0.5 } },
          { prompt: 'boy, sora', negativePrompt: 'red coat', position: 'auto' },
        ],
        references: [
          { image: PNG, type: 'character', preferSameOutfit: true, strength: 1.4 },
          { image: PNG, type: 'character&style', preferSameOutfit: false, strength: 0.8 },
          { image: PNG, type: 'outfit', strength: 0.9 },
          { image: PNG, type: 'style', strength: 0.7 },
        ],
      },
      options()
    );
    expect(sent[0].headers['content-type']).toMatch(/^multipart\/form-data; boundary=/u);
    expect(sent[0].body.model).toBe('nai-diffusion-5-full-medium');
    const medParams = sent[0].body.parameters;
    expect(medParams).toMatchObject({
      params_version: 4,
      steps: 14,
      sampler: 'k_euler_ancestral',
      ucPresetId: 'heavy',
      qualityPresetId: 'standard',
      tag_hint_qt: 1,
      tag_hint_uc_preset: 2,
      straight_alpha: true,
      image_format: 'png',
      negative_prompt: '',
    });
    expect(medParams.cfg_rescale).toBeUndefined();
    expect(medParams.qualityToggle).toBeUndefined();
    expect(medParams.skip_cfg_above_sigma).toBeUndefined();
    expect(medParams.v4_negative_prompt.caption.base_caption).toBe('');
    expect(medParams.v4_negative_prompt.caption.char_captions[0].char_caption).toBe('');
    expect(medParams.v4_prompt.use_coords).toBe(true);
    expect(
      medParams.v4_prompt.caption.char_captions.map((c: { centers: unknown[] }) => c.centers[0])
    ).toEqual([
      { x: 0.3, y: 0.5 },
      { x: 0, y: 0 },
    ]);
    expect(
      medParams.director_reference_descriptions.map(
        (d: { caption: { base_caption: string } }) => d.caption.base_caption
      )
    ).toEqual(['character_mainoutfit', 'character&style_anyoutfit', 'costume', 'style']);
    expect(medParams.director_reference_strength_values).toEqual([1.4, 0.8, 0.9, 0.7]);
    expect(medParams.director_reference_secondary_strength_values).toEqual([0, 0, 0, 0]);

    // High Effort V5 with Variety+, qualityToggle false, ucPreset 2, polyexponential
    await generateWithNovelAI(
      {
        ...render,
        width: 1024,
        height: 1024,
        cfgRescale: 0.6,
        qualityToggle: false,
        ucPreset: 2,
        noiseSchedule: 'polyexponential',
        varietyPlus: true,
      },
      prompt,
      options()
    );
    expect(sent[1].body.parameters).toMatchObject({
      params_version: 3,
      cfg_rescale: 0.6,
      qualityToggle: false,
      ucPreset: 2,
      noise_schedule: 'polyexponential',
      skip_cfg_above_sigma: 59.04722600415217,
    });

    // V4.5 with reference converts fidelity to secondary_strength and omits skip_cfg_above_sigma
    await generateWithNovelAI(
      { ...render, model: 'nai-diffusion-4-5-full', varietyPlus: true },
      {
        ...prompt,
        references: [{ image: PNG, type: 'character', strength: 1.8, fidelity: 0.75 }],
      },
      options()
    );
    expect(sent[2].body.parameters.skip_cfg_above_sigma).toBeUndefined();
    expect(sent[2].body.parameters.director_reference_strength_values).toEqual([1]);
    expect(sent[2].body.parameters.director_reference_secondary_strength_values).toEqual([0.25]);
  });

  test('reports tier, Anlas balances and the V5 usage bar for the connection check', async () => {
    const sent = novelAI(() =>
      Response.json({
        tier: 3,
        active: true,
        perks: {},
        trainingStepsLeft: { fixedTrainingStepsLeft: 9500, purchasedTrainingSteps: 120 },
        usage: { isNegative: false, percent: 82, purchasedPercent: 0, timeUntilNextPercent: 300 },
      })
    );
    expect(await novelAISubscription(options())).toEqual({
      tier: 'Opus',
      active: true,
      anlas: { subscription: 9500, purchased: 120 },
      usage: { percent: 82, secondsUntilNextPercent: 300 },
    });
    expect(sent[0].url).toBe(`${NOVELAI_ORIGIN}/user/subscription`);
  });
});

describe('NovelAI illustration settings and jobs', () => {
  async function promptModel(store: Store, extra: Record<string, unknown> = {}) {
    const provider = await loopbackProvider(async (_request, response) => {
      await writeSse(response, [
        {
          type: 'text_delta',
          delta: JSON.stringify({ ...prompt, characters, caption: '강 위의 등불', ...extra }),
        },
        { type: 'done', reason: 'stop' },
      ]);
    });
    cleanups.push(provider.close);
    const connection = store.product.connection({
      title: 'Loopback prompt model',
      protocol: 'fixture-sse-v1',
      endpoint: provider.endpoint,
      enabled: true,
    }) as Connection;
    const model = store.product.model({
      title: 'Prompt writer',
      connectionId: connection.id,
      modelId: 'fixture-prompt-writer',
      maxOutputTokens: 512,
      temperature: null,
    }) as ModelPreset;
    return { provider, model };
  }
  const novelAISettings = (promptModelId: string): IllustrationSettings => ({
    ...fixtureSettings({ maxAutoRetries: 5 }),
    generator: undefined,
    novelai: { ...render, promptModel: { id: promptModelId } },
  });

  test('stores the token only in the credential table; omission keeps it and null removes it', () => {
    const store = databases.create();
    const save = (extra: Record<string, unknown>) => {
      const { revision, ...view } = illustrationSettingsView(store);
      return updateIllustrationSettings(store, { ...view, expectedRevision: revision, ...extra });
    };
    save({ novelaiToken: 'pst-saved' });
    const stored = store.db.prepare('SELECT body FROM illustration_settings').get() as {
      body: string;
    };
    expect(stored.body).not.toContain('pst-saved');
    expect(illustrationSettingsView(store).novelaiTokenConfigured).toBe(true);
    save({});
    expect(new CredentialStore(store.db).get(NOVELAI_CREDENTIAL_ID)).toBe('pst-saved');
    save({ novelaiToken: null });
    expect(illustrationSettingsView(store).novelaiTokenConfigured).toBe(false);
  });

  test('auto-retries pre-charge 429 busy errors without re-prompting, while keeping 5xx uncertain non-retryable', async () => {
    const store = databases.create();
    const { source } = chatWithSource(store);
    const { provider, model } = await promptModel(store);
    fixtureIllustrationPreset(store, {
      generator: 'novelai',
      novelai: { negativeGuidance: 'watermark' },
    });
    const settings = novelAISettings(model.id);
    expect(() => reserveIllustration(store, source, 'manual', { settings })).toThrow(
      'NOVELAI_TOKEN_MISSING'
    );
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-saved');
    const job = reserveIllustration(store, source, 'manual', { settings });
    expect(job.input).toMatchObject({
      generator: 'novelai',
      maxAutoRetries: 5,
      novelai: { model: 'nai-diffusion-5-full', negativeGuidance: 'watermark' },
    });
    expect(JSON.stringify(job.input)).not.toContain('pst-saved');
    store.db
      .prepare('UPDATE illustration_jobs SET input=? WHERE id=?')
      .run(
        JSON.stringify({ ...job.input, visualCanon: [{ name: 'Mira', appearance: 'red coat' }] }),
        job.id
      );

    let mode: 'busy' | 'uncertain' | 'ok' = 'busy';
    const sent = novelAI(() => {
      if (mode === 'busy')
        return Response.json(
          { statusCode: 429, message: 'Concurrent generation' },
          { status: 429 }
        );
      if (mode === 'uncertain') return new Response('', { status: 502 });
      return zip();
    });
    const hooks = {
      signal: new AbortController().signal,
      authorize: (connection: Connection) => store.product.authorize(connection),
      onAttemptStart: () => 'attempt',
      onAttemptFinish: () => undefined,
      resolveNovelAIToken: () => new CredentialStore(store.db).get(NOVELAI_CREDENTIAL_ID),
    };
    expect(await runIllustrationJob(store, job.id, 'worker', hooks)).toMatchObject({
      status: 'requeued',
      code: 'NOVELAI_BUSY',
    });
    expect(illustrationJob(store, job.id)).toMatchObject({ status: 'queued', attempt: 2 });
    mode = 'uncertain';
    expect(await runIllustrationJob(store, job.id, 'worker', hooks)).toMatchObject({
      status: 'failed',
      code: 'NOVELAI_RESULT_UNCERTAIN',
    });
    retryIllustration(store, job.id);
    mode = 'ok';
    expect(await runIllustrationJob(store, job.id, 'worker', hooks)).toMatchObject({
      status: 'completed',
      images: 1,
    });
    expect(provider.requests).toHaveLength(1);
    expect(sent).toHaveLength(3);
    expect(sent[2].headers.authorization).toBe('Bearer pst-saved');
    expect(sent[2].body.parameters.v4_negative_prompt.caption.base_caption).toBe('blurry');
    expect(sent[2].body.input).toBe(prompt.prompt);
    expect(sent[2].body.parameters.v4_prompt.caption.char_captions).toHaveLength(2);
    expect(illustrationJob(store, job.id).diagnostic?.prompt?.characters).toEqual(characters);
    expect(projectIllustration(store, illustrationJob(store, job.id)).images).toMatchObject([
      { mime: 'image/webp', caption: '강 위의 등불', prompt: prompt.prompt },
    ]);
  });

  test('propagates Retry-After on HTTP 429 and gives NOVELAI_BUSY up to 5 auto-retries when auto-retry is enabled, while respecting maxAutoRetries=0', async () => {
    const store = databases.create();
    const { source } = chatWithSource(store);
    const { provider, model } = await promptModel(store);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-saved');

    const defaultRetrySettings: IllustrationSettings = {
      ...fixtureSettings({ maxAutoRetries: 1 }),
      generator: undefined,
      novelai: { ...render, promptModel: { id: model.id } },
    };
    const busyJob = reserveIllustration(store, source, 'manual', {
      settings: defaultRetrySettings,
    });
    let remainingBusy = 5;
    novelAI(() => {
      if (remainingBusy > 0) {
        remainingBusy--;
        return Response.json(
          { statusCode: 429, message: 'Concurrent generation is locked' },
          { status: 429, headers: { 'retry-after': '4' } }
        );
      }
      return zip();
    });
    const hooks = {
      signal: new AbortController().signal,
      authorize: (connection: Connection) => store.product.authorize(connection),
      onAttemptStart: () => 'attempt',
      onAttemptFinish: () => undefined,
      resolveNovelAIToken: () => new CredentialStore(store.db).get(NOVELAI_CREDENTIAL_ID),
    };
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await runIllustrationJob(store, busyJob.id, 'worker', hooks)).toMatchObject({
        status: 'requeued',
        code: 'NOVELAI_BUSY',
        retryAfterMs: 4000,
      });
    }
    expect(await runIllustrationJob(store, busyJob.id, 'worker', hooks)).toMatchObject({
      status: 'completed',
      images: 1,
    });
    expect(provider.requests).toHaveLength(1);

    const noRetrySettings: IllustrationSettings = {
      ...fixtureSettings({ maxAutoRetries: 0 }),
      generator: undefined,
      novelai: { ...render, promptModel: { id: model.id } },
    };
    const disabledJob = reserveIllustration(store, source, 'manual', { settings: noRetrySettings });
    remainingBusy = 1;
    expect(await runIllustrationJob(store, disabledJob.id, 'worker', hooks)).toMatchObject({
      status: 'failed',
      code: 'NOVELAI_BUSY',
      retryAfterMs: 4000,
    });
  });

  test('sends only the character references the prompt model chose, using JSON on V4.5 and multipart on V5', async () => {
    const store = databases.create();
    const { chat, source } = chatWithSource(store);
    const asset = (title: string) =>
      (
        store.product.createAsset(chat.id, {
          title,
          mime: 'image/png',
          base64: PNG_BASE64,
          description: '',
          actor: title,
          outfit: '',
          location: '',
          allowedUse: 'both',
        }) as { id: string }
      ).id;
    const [mira, sol] = [asset('Mira design'), asset('Sol design')];
    updateIllustrationReferences(store, chat.id, {
      expectedRevision: 0,
      references: [
        { ref: mira, role: 'character' },
        { ref: sol, role: 'character' },
      ],
      characterProfiles: [],
    });
    const { provider, model } = await promptModel(store, { references: [2, 9] });
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-saved');
    const reserve = (novelaiModel: string) =>
      reserveIllustration(store, source, 'manual', {
        settings: {
          ...novelAISettings(model.id),
          novelai: {
            ...render,
            model: novelaiModel,
            characterReference: true,
            promptModel: { id: model.id },
          },
        },
      });
    expect(reserve('nai-diffusion-4-full').input.novelai?.references).toBeUndefined();
    store.db.prepare("UPDATE illustration_jobs SET status='cancelled'").run();
    const v45Job = reserve('nai-diffusion-4-5-full');
    expect(v45Job.input.novelai?.references).toHaveLength(2);
    const sent = novelAI(() => zip());
    const workerHooks = {
      signal: new AbortController().signal,
      authorize: (connection: Connection) => store.product.authorize(connection),
      onAttemptStart: () => 'attempt',
      onAttemptFinish: () => undefined,
      resolveNovelAIToken: () => 'pst-saved',
    };
    expect(await runIllustrationJob(store, v45Job.id, 'worker', workerHooks)).toMatchObject({
      status: 'completed',
    });
    expect(JSON.stringify(provider.requests[0])).toContain('attachedReferences');
    const v45Parameters = sent[0].body.parameters;
    expect(v45Parameters.director_reference_images).toHaveLength(1);
    expect(v45Parameters.director_reference_descriptions).toEqual([
      { caption: { base_caption: 'character', char_captions: [] }, legacy_uc: false },
    ]);
    const v45Image = await sharp(
      Buffer.from(v45Parameters.director_reference_images[0], 'base64')
    ).metadata();
    expect([v45Image.format, v45Image.width, v45Image.height]).toEqual(['png', 1472, 1472]);
    expect(illustrationJob(store, v45Job.id).diagnostic?.novelai).toMatchObject({ references: 1 });

    const v5Job = reserve('nai-diffusion-5-full');
    expect(v5Job.input.novelai?.references).toHaveLength(2);
    expect(await runIllustrationJob(store, v5Job.id, 'worker', workerHooks)).toMatchObject({
      status: 'completed',
    });
    expect(sent[1].headers['content-type']).toMatch(/^multipart\/form-data; boundary=/u);
    const v5Parameters = sent[1].body.parameters;
    expect(v5Parameters.director_reference_images).toBeUndefined();
    expect(v5Parameters.director_reference_images_cached).toEqual([
      {
        cache_secret_key: expect.stringMatching(/^[0-9a-f]{64}$/u),
        data: 'director_ref_0',
      },
    ]);
    const v5RefPng = sent[1].parts?.get('director_ref_0');
    expect(v5RefPng).toBeDefined();
    const v5Image = await sharp(v5RefPng!).metadata();
    expect([v5Image.format, v5Image.width, v5Image.height]).toEqual(['png', 1024, 1024]);
    expect(illustrationJob(store, v5Job.id).diagnostic?.novelai).toMatchObject({ references: 1 });
  });

  test('preset files keep NovelAI fixed prompt slots and aspect policy, and older files default cleanly', () => {
    const file = illustrationPresetFile({
      ...emptyIllustrationPreset('NAI'),
      generator: 'novelai',
      novelai: {
        fixedPositivePrefix: 'year 2025, high complexity, artist:example',
        fixedPositiveSuffix: 'cinematic lighting',
        fixedNegative: 'monochrome, watermark',
        negativeGuidance: 'lowres',
        aspectMode: 'auto',
        allowedAspects: ['portrait', 'landscape'],
      },
    });
    expect(parseIllustrationPresetFile(JSON.parse(JSON.stringify(file)))).toMatchObject({
      generator: 'novelai',
      novelai: {
        fixedPositivePrefix: 'year 2025, high complexity, artist:example',
        fixedPositiveSuffix: 'cinematic lighting',
        fixedNegative: 'monochrome, watermark',
        negativeGuidance: 'lowres',
        aspectMode: 'auto',
        allowedAspects: ['portrait', 'landscape'],
      },
    });
    const { novelai: _novelai, ...older } = file.preset;
    expect(parseIllustrationPresetFile({ ...file, preset: older }).novelai).toEqual({
      fixedPositivePrefix: '',
      fixedPositiveSuffix: '',
      fixedNegative: '',
      negativeGuidance: '',
      aspectMode: 'fixed',
      allowedAspects: ['portrait', 'landscape', 'square'],
    });
  });

  test('compiles NovelAI V5 native 2-layer cut with suffix before prose, cross-character negatives, dynamic aspect, and continuity', async () => {
    const store = databases.create();
    const { chat, source } = chatWithSource(store);
    updateIllustrationReferences(store, chat.id, {
      expectedRevision: 0,
      references: [],
      chatCharacterProfiles: [
        {
          id: 'char-mira',
          name: 'Mira',
          gender: 'girl',
          appearance: 'silver hair, red eyes, slender',
          outfits: [
            {
              id: 'school',
              label: '교복',
              prompt: 'cream beret, navy blazer, white blouse, pleated skirt',
              parts: {
                head: 'cream beret',
                top: 'navy blazer, white blouse',
                bottom: 'pleated skirt',
              },
            },
          ],
          activeOutfitId: 'school',
        },
        {
          id: 'char-sora',
          name: 'Sora',
          gender: 'boy',
          appearance: 'black hair, blue eyes',
          outfits: [
            {
              id: 'coat',
              label: '코트',
              prompt: 'grey wool coat, dark slacks',
            },
          ],
          activeOutfitId: 'coat',
        },
      ],
    });
    fixtureIllustrationPreset(store, {
      generator: 'novelai',
      novelai: {
        fixedPositiveSuffix: 'year 2025, high complexity, 0.7::artist:sample ::, soft rim lighting',
        fixedNegative: 'watermark, signature',
        aspectMode: 'auto',
        allowedAspects: ['portrait', 'landscape', 'square'],
      },
    });
    const novelaiReply = {
      aspect: 'landscape',
      basePrompt:
        '1girl, 1boy, cafe, evening, warm lamp lighting, wooden table\nWarm pendant light spills across the rain-streaked glass.',
      characters: [
        {
          name: 'Mira',
          prompt:
            'girl, silver hair, red eyes, cream beret, navy blazer, white blouse, slightly damp hair, leaning forward, gentle smile, source#hold hands\nShe reaches gently across the table.',
          negativePrompt: '',
          position: { x: 0.32, y: 0.5 },
        },
        {
          name: 'Sora',
          prompt: 'boy, black hair, grey wool coat, sitting, facing away, target#hold hands',
          negativePrompt: '',
          position: { x: 0.68, y: 0.5 },
        },
      ],
      negativePrompt: 'crowd',
      caption: '저녁 카페에서 두 사람이 손을 맞잡았다.',
    };
    const provider = await loopbackProvider(async (_request, response) => {
      await writeSse(response, [
        { type: 'text_delta', delta: JSON.stringify(novelaiReply) },
        { type: 'done', reason: 'stop' },
      ]);
    });
    cleanups.push(provider.close);
    const connection = store.product.connection({
      title: 'V5 prompt writer',
      protocol: 'fixture-sse-v1',
      endpoint: provider.endpoint,
      enabled: true,
    }) as Connection;
    const model = store.product.model({
      title: 'V5 writer',
      connectionId: connection.id,
      modelId: 'fixture-v5',
      maxOutputTokens: 512,
      temperature: null,
    }) as ModelPreset;
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-saved');
    const job = reserveIllustration(store, source, 'manual', {
      settings: novelAISettings(model.id),
    });
    const sent = novelAI(() => zip());
    const outcome = await runIllustrationJob(store, job.id, 'worker', {
      signal: new AbortController().signal,
      authorize: (conn: Connection) => store.product.authorize(conn),
      onAttemptStart: () => 'attempt',
      onAttemptFinish: () => undefined,
      resolveNovelAIToken: () => 'pst-saved',
    });
    expect(outcome).toMatchObject({ status: 'completed', images: 1 });
    expect(sent).toHaveLength(1);
    const params = sent[0].body.parameters;
    expect(params.width).toBe(1216);
    expect(params.height).toBe(832);
    expect(params.v4_prompt.caption.base_caption).toBe(
      '1girl, 1boy, cafe, evening, warm lamp lighting, wooden table, year 2025, high complexity, 0.7::artist:sample ::, soft rim lighting\nWarm pendant light spills across the rain-streaked glass.'
    );
    expect(params.v4_negative_prompt.caption.base_caption).toBe('watermark, signature, crowd');
    const miraPrompt = params.v4_prompt.caption.char_captions[0].char_caption;
    const soraPrompt = params.v4_prompt.caption.char_captions[1].char_caption;
    expect(miraPrompt).toContain('navy blazer');
    expect(miraPrompt).not.toContain('pleated skirt');
    expect(soraPrompt).toContain('facing away');
    expect(soraPrompt).not.toContain('blue eyes');
    expect(params.v4_negative_prompt.caption.char_captions[0].char_caption).toContain('black hair');
    expect(params.v4_negative_prompt.caption.char_captions[1].char_caption).toContain(
      'silver hair'
    );
    expect(params.v4_negative_prompt.caption.char_captions[1].char_caption).toContain('red eyes');

    const nextSource = completedSource(store, chat.id, 'Rain tapped against the window.');
    const notes = sceneAppearanceNotes(store, chat.id, nextSource.id);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('저녁 카페에서 두 사람이 손을 맞잡았다.');
    expect(notes[0]).toContain('Mira:');
  });

  test('persists 2-layer character outfits and carries auto-continuity notes into subsequent scenes', () => {
    const store = databases.create();
    const { chat, source } = chatWithSource(store);
    const saved = updateIllustrationReferences(store, chat.id, {
      expectedRevision: 0,
      references: [],
      chatCharacterProfiles: [
        {
          id: 'char-mira',
          name: 'Mira',
          appearance: 'silver hair, amber eyes',
          outfits: [
            { id: 'coat', label: '코트', prompt: 'red wool coat' },
            { id: 'home', label: '실내복', prompt: 'oversized cardigan' },
          ],
          activeOutfitId: 'home',
        },
      ],
    });
    expect(saved.characterProfiles[0]!.activeOutfitId).toBe('home');
    expect(saved.characterProfiles[0]!.outfits).toHaveLength(2);
    expect(illustrationReferences(store, chat.id).characterProfiles[0]!.outfits?.[1]?.label).toBe(
      '실내복'
    );

    const nextSource = completedSource(store, chat.id, 'She stepped into the hallway.');
    recordAutoIllustrationContinuity(
      store,
      chat.id,
      source.id,
      'girl, red wool coat, warm lantern light',
      '붉은 코트를 입은 미라'
    );
    expect(sceneAppearanceNotes(store, chat.id, source.id)).toEqual([]);
    const notes = sceneAppearanceNotes(store, chat.id, nextSource.id);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('red wool coat');
  });

  test('fails cleanly with ILLUSTRATION_PROMPT_REFUSED when the prompt model refuses without invoking JEV or NovelAI', async () => {
    const store = databases.create();
    const { source } = chatWithSource(store);

    const refusedProvider = await loopbackProvider(async (_req, response) => {
      await writeSse(response, [
        { type: 'refusal', message: 'Cannot generate prompt for this passage.' },
        { type: 'done', reason: 'refusal' },
      ]);
    });
    cleanups.push(refusedProvider.close);

    const connection = store.product.connection({
      title: 'Refusing prompt model',
      protocol: 'fixture-sse-v1',
      endpoint: refusedProvider.endpoint,
      enabled: true,
    }) as Connection;
    const model = store.product.model({
      title: 'Strict writer',
      connectionId: connection.id,
      modelId: 'fixture-strict',
      maxOutputTokens: 512,
      temperature: null,
    }) as ModelPreset;

    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');
    const settings: IllustrationSettings = {
      ...fixtureSettings({ maxAutoRetries: 0 }),
      generator: undefined,
      novelai: { ...defaultIllustrationSettings().novelai, promptModel: { id: model.id } },
    };
    const job = reserveIllustration(store, source, 'manual', { settings });
    const sent = novelAI(() => zip());

    const outcome = await runIllustrationJob(store, job.id, 'worker', {
      signal: new AbortController().signal,
      authorize: (conn) => store.product.authorize(conn),
      onAttemptStart: () => 'attempt-id',
      onAttemptFinish: () => undefined,
      resolveJevCredential: () => 'ts-jev-synthetic',
      resolveNovelAIToken: () => new CredentialStore(store.db).get(NOVELAI_CREDENTIAL_ID),
    });

    expect(outcome).toMatchObject({ status: 'failed', code: 'ILLUSTRATION_PROMPT_REFUSED' });
    expect(sent).toHaveLength(0);
    const failedJob = illustrationJob(store, job.id);
    expect(projectIllustration(store, failedJob).images).toHaveLength(0);
    expect(failedJob.diagnostic?.refusalReason).toBeUndefined();

    const codeRefusedProvider = await loopbackProvider(async (_req, response) => {
      await writeSse(response, [
        { type: 'refusal', message: 'SAFETY' },
        { type: 'done', reason: 'refusal' },
      ]);
    });
    cleanups.push(codeRefusedProvider.close);
    const codeConnection = store.product.connection({
      title: 'Safety code prompt model',
      protocol: 'fixture-sse-v1',
      endpoint: codeRefusedProvider.endpoint,
      enabled: true,
    }) as Connection;
    const codeModel = store.product.model({
      title: 'Safety writer',
      connectionId: codeConnection.id,
      modelId: 'fixture-safety',
      maxOutputTokens: 512,
      temperature: null,
    }) as ModelPreset;
    const codeSettings: IllustrationSettings = {
      ...fixtureSettings({ maxAutoRetries: 0 }),
      generator: undefined,
      novelai: { ...defaultIllustrationSettings().novelai, promptModel: { id: codeModel.id } },
    };
    const codeJob = reserveIllustration(store, source, 'manual', { settings: codeSettings });
    const codeOutcome = await runIllustrationJob(store, codeJob.id, 'worker', {
      signal: new AbortController().signal,
      authorize: (conn) => store.product.authorize(conn),
      onAttemptStart: () => 'attempt-id-2',
      onAttemptFinish: () => undefined,
      resolveJevCredential: () => 'ts-jev-synthetic',
      resolveNovelAIToken: () => new CredentialStore(store.db).get(NOVELAI_CREDENTIAL_ID),
    });
    expect(codeOutcome).toMatchObject({ status: 'failed', code: 'ILLUSTRATION_PROMPT_REFUSED' });
    expect(illustrationJob(store, codeJob.id).diagnostic?.refusalReason).toBe('SAFETY');
  });

  test('applies preset render overrides and multi-character reference selection policy with style and outfit refs', async () => {
    const store = databases.create();
    const { chat, source } = chatWithSource(store);
    const makeAsset = (title: string) =>
      (
        store.product.createAsset(chat.id, {
          title,
          mime: 'image/png',
          base64: PNG_BASE64,
          description: '',
          actor: title,
          outfit: '',
          location: '',
          allowedUse: 'both',
        }) as { id: string }
      ).id;
    const [soraRef, miraRef, styleRef, outfitRef] = [
      makeAsset('Sora ref'),
      makeAsset('Mira ref'),
      makeAsset('Watercolor style'),
      makeAsset('School uniform'),
    ];
    updateIllustrationReferences(store, chat.id, {
      expectedRevision: 0,
      references: [
        { ref: styleRef, role: 'style' },
        { ref: outfitRef, role: 'outfit' },
      ],
      chatCharacterProfiles: [
        {
          id: 'char-sora',
          name: 'Sora',
          gender: 'boy',
          appearance: 'black hair, blue eyes',
          referenceRef: soraRef,
        },
        {
          id: 'char-mira',
          name: 'Mira',
          gender: 'girl',
          appearance: 'silver hair, red eyes',
          referenceRef: miraRef,
        },
      ],
    });
    fixtureIllustrationPreset(store, {
      generator: 'novelai',
      novelai: {
        fixedPositivePrefix: 'year 2025, artist:override_style',
        renderOverrides: {
          steps: 24,
          scale: 6.2,
          cfgRescale: 0.55,
          qualityToggle: false,
          ucPreset: 1,
          varietyPlus: true,
        },
      },
    });
    const novelaiReply = {
      basePrompt: '1boy, 1girl, upper body, library',
      characters: [
        {
          name: 'Sora',
          prompt: 'boy, black hair, blue eyes, standing',
          negativePrompt: '',
          position: { x: 0.3, y: 0.5 },
        },
        {
          name: 'Mira',
          prompt: 'girl, silver hair, red eyes, reading',
          negativePrompt: '',
          position: 'auto',
        },
      ],
      references: [1, 2],
      negativePrompt: '',
      caption: '도서관에서 두 사람이 책을 펼쳤다.',
    };
    const provider = await loopbackProvider(async (_request, response) => {
      await writeSse(response, [
        { type: 'text_delta', delta: JSON.stringify(novelaiReply) },
        { type: 'done', reason: 'stop' },
      ]);
    });
    cleanups.push(provider.close);
    const connection = store.product.connection({
      title: 'Override writer',
      protocol: 'fixture-sse-v1',
      endpoint: provider.endpoint,
      enabled: true,
    }) as Connection;
    const model = store.product.model({
      title: 'Override prompt model',
      connectionId: connection.id,
      modelId: 'fixture-override',
      maxOutputTokens: 512,
      temperature: null,
    }) as ModelPreset;
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-saved');
    const job = reserveIllustration(store, source, 'manual', {
      settings: {
        ...novelAISettings(model.id),
        novelai: {
          ...render,
          characterReference: true,
          referenceMode: 'character&style',
          referencePreferSameOutfit: true,
          referenceStrength: 0.85,
          referenceSelection: 'female',
          promptModel: { id: model.id },
        },
      },
    });
    const sent = novelAI(() => zip());
    const outcome = await runIllustrationJob(store, job.id, 'worker', {
      signal: new AbortController().signal,
      authorize: (conn: Connection) => store.product.authorize(conn),
      onAttemptStart: () => 'attempt',
      onAttemptFinish: () => undefined,
      resolveNovelAIToken: () => 'pst-saved',
    });
    expect(outcome).toMatchObject({ status: 'completed', images: 1 });
    const params = sent[0].body.parameters;
    expect(params).toMatchObject({
      steps: 24,
      scale: 6.2,
      cfg_rescale: 0.55,
      qualityToggle: false,
      ucPreset: 1,
    });
    expect(params.skip_cfg_above_sigma).toBeCloseTo(58, 3);
    // Female policy picked Mira's linked character ref even though Sora appeared first, plus style & outfit refs!
    expect(
      params.director_reference_descriptions.map(
        (d: { caption: { base_caption: string } }) => d.caption.base_caption
      )
    ).toEqual(['character&style', 'style', 'costume']);
    expect(params.director_reference_strength_values).toEqual([0.85, 0.85, 0.85]);
  });

  test('records compiled inspector diagnostics and supports zero-LLM partial reroll with seed lock, aspect override, and preset switch', async () => {
    const store = databases.create();
    const { source } = chatWithSource(store);
    const presetA = fixtureIllustrationPreset(store, {
      title: 'Style A',
      generator: 'novelai',
      novelai: {
        fixedPositivePrefix: 'year 2025, artist:preset_a',
        fixedNegative: 'watermark',
        aspectMode: 'auto',
        allowedAspects: ['portrait', 'landscape'],
      },
    });
    const presetB = fixtureIllustrationPreset(store, {
      title: 'Style B',
      generator: 'novelai',
      novelai: {
        fixedPositivePrefix: 'year 2025, artist:preset_b',
        fixedNegative: 'monochrome',
        aspectMode: 'fixed',
        allowedAspects: ['portrait', 'landscape'],
      },
    });
    // Select presetA back as global default
    fixtureIllustrationPreset(store, {
      title: presetA.title,
      generator: 'novelai',
      novelai: presetA.novelai,
    });
    const novelaiReply = {
      aspect: 'portrait',
      basePrompt: '1girl, upper body, pier, night',
      characters: [
        { name: 'Mira', prompt: 'girl, standing, smile', negativePrompt: '', position: 'auto' },
      ],
      negativePrompt: 'blurry',
      caption: '부두의 미라.',
    };
    const provider = await loopbackProvider(async (_request, response) => {
      await writeSse(response, [
        { type: 'text_delta', delta: JSON.stringify(novelaiReply) },
        { type: 'done', reason: 'stop' },
      ]);
    });
    cleanups.push(provider.close);
    const connection = store.product.connection({
      title: 'Reroll writer',
      protocol: 'fixture-sse-v1',
      endpoint: provider.endpoint,
      enabled: true,
    }) as Connection;
    const model = store.product.model({
      title: 'Reroll prompt model',
      connectionId: connection.id,
      modelId: 'fixture-reroll',
      maxOutputTokens: 512,
      temperature: null,
    }) as ModelPreset;
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-saved');
    const { revision: settingsRev, ...currentSettingsView } = illustrationSettingsView(store);
    const savedSettings = updateIllustrationSettings(store, {
      ...currentSettingsView,
      expectedRevision: settingsRev,
      novelai: { ...render, promptModel: { id: model.id } },
    });
    const block = splitSource(source)[0]!;
    const [firstJob] = reserveSelectedIllustrations(
      store,
      source,
      [{ startAnchor: block.anchor, endAnchor: block.anchor, focus: '등불 아래 미라' }],
      { settings: savedSettings }
    );
    const sent = novelAI(() => zip());
    const workerHooks = {
      signal: new AbortController().signal,
      authorize: (conn: Connection) => store.product.authorize(conn),
      onAttemptStart: () => 'attempt',
      onAttemptFinish: () => undefined,
      resolveNovelAIToken: () => 'pst-saved',
    };
    expect(await runIllustrationJob(store, firstJob.id, 'worker', workerHooks)).toMatchObject({
      status: 'completed',
      images: 1,
    });
    expect(provider.requests).toHaveLength(1);
    const finishedFirst = illustrationJob(store, firstJob.id);
    expect(finishedFirst.diagnostic?.compiled).toMatchObject({
      generator: 'novelai',
      directingMode: 'standard',
      model: 'nai-diffusion-5-full',
      width: 832,
      height: 1216,
      aspect: 'portrait',
    });
    const firstSeed = finishedFirst.diagnostic!.compiled!.seed!;
    expect(sent[0].body.parameters.v4_prompt.caption.base_caption).toContain('artist:preset_a');

    // Partial reroll: lock seed, switch to landscape, switch to presetB, reuse prompt -> ZERO LLM call!
    const rerolled = regenerateIllustration(store, firstJob.id, false, undefined, undefined, {
      keepSeed: true,
      aspectOverride: 'landscape',
      presetId: presetB.id,
      reusePrompt: true,
    });
    expect(await runIllustrationJob(store, rerolled.id, 'worker', workerHooks)).toMatchObject({
      status: 'completed',
      images: 1,
    });
    expect(provider.requests).toHaveLength(1);
    expect(sent).toHaveLength(2);
    expect(sent[1].body.parameters.seed).toBe(firstSeed);
    expect(sent[1].body.parameters.width).toBe(1216);
    expect(sent[1].body.parameters.height).toBe(832);
    expect(sent[1].body.parameters.v4_prompt.caption.base_caption).toContain('artist:preset_b');
    expect(sent[1].body.parameters.v4_prompt.caption.base_caption).not.toContain('artist:preset_a');
    expect(sent[1].body.parameters.v4_negative_prompt.caption.base_caption).toContain('monochrome');
    const finishedReroll = illustrationJob(store, rerolled.id);
    expect(finishedReroll.diagnostic?.compiled).toMatchObject({
      generator: 'novelai',
      width: 1216,
      height: 832,
      aspect: 'landscape',
      seed: firstSeed,
      reusedPrompt: true,
    });
  });

  test('inherits package illustrationProfiles gender, 5-part outfits, and asset-stem referenceImageId', async () => {
    const store = databases.create();
    const blobHash = createHash('sha256').update(PNG).digest('hex');
    storeImage(store.db, { hash: blobHash, mime: 'image/png', bytes: PNG });

    const botInput = fixtureBotInput('테마이아 & 살미아', '성검과 마검');
    const pkg = nativeContent(
      {
        name: '테마이아 & 살미아',
        extensions: {
          uimori: {
            illustrationProfiles: [
              {
                id: 'temaia',
                name: '테마이아',
                gender: 'girl',
                appearance: 'platinum-blonde wavy hair, amber-gold eyes',
                referenceImageId: 'Temaia_Default',
                outfits: [
                  {
                    id: 'SaintessGown',
                    label: '성검 현현 예복',
                    prompt: 'ivory halter gown, gold sandals',
                    parts: {
                      head: 'lace veil',
                      top: 'ivory halter gown',
                      feet: 'gold sandals',
                    },
                  },
                ],
                activeOutfitId: 'SaintessGown',
              },
            ],
          },
        },
      },
      {
        id: 'temaia-pkg',
        images: [
          {
            id: 'image-0',
            title: 'Temaia_Default',
            description: '',
            blobHash,
            mime: 'image/png',
            allowedUse: 'inline',
          },
        ],
      }
    );
    pkg.nativeRisu.assets = [
      {
        name: 'Temaia_Default',
        uri: 'embeded://assets/other/image/Temaia_Default.png',
        imageId: 'image-0',
      },
    ];
    botInput.package = pkg;
    const bot = store.product.content(botInput) as Content;
    const chat = store.createChat('검의 현현', { botId: bot.id });
    const source = completedSource(store, chat.id, '테마이아가 침대 끝에 앉아 미소 지었다.');

    const refs = illustrationReferences(store, chat.id);
    expect(refs.characterProfiles).toHaveLength(1);
    expect(refs.characterProfiles[0]).toMatchObject({
      name: '테마이아',
      gender: 'girl',
      appearance: 'platinum-blonde wavy hair, amber-gold eyes',
      referenceRef: `package:${bot.package.id}:bot:image-0`,
      activeOutfitId: 'SaintessGown',
    });

    const novelaiReply = {
      aspect: 'portrait',
      basePrompt: '1girl, 1boy, portrait, inn bedroom',
      characters: [
        { name: '방랑자', prompt: 'boy, sitting', negativePrompt: '', position: 'auto' },
        {
          name: '테마이아',
          prompt: 'girl, platinum-blonde wavy hair, amber-gold eyes, ivory halter gown, smiling',
          negativePrompt: '',
          position: 'auto',
        },
      ],
      negativePrompt: 'blurry',
      caption: '여관방의 테마이아.',
    };
    const provider = await loopbackProvider(async (_request, response) => {
      await writeSse(response, [
        { type: 'text_delta', delta: JSON.stringify(novelaiReply) },
        { type: 'done', reason: 'stop' },
      ]);
    });
    cleanups.push(provider.close);
    const connection = store.product.connection({
      title: 'Loopback',
      protocol: 'fixture-sse-v1',
      endpoint: provider.endpoint,
      enabled: true,
    }) as Connection;
    const model = store.product.model({
      title: 'Writer',
      connectionId: connection.id,
      modelId: 'fixture-writer',
      maxOutputTokens: 512,
      temperature: null,
    }) as ModelPreset;
    const { revision: settingsRev, ...currentSettingsView } = illustrationSettingsView(store);
    const savedSettings = updateIllustrationSettings(store, {
      ...currentSettingsView,
      expectedRevision: settingsRev,
      novelaiToken: 'pst-saved',
      novelai: {
        ...render,
        model: 'nai-diffusion-5-full',
        promptModel: { id: model.id },
        characterReference: true,
        referenceSelection: 'female',
      },
    });
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    const job = reserveIllustration(store, source, 'manual', { settings: savedSettings });
    const sent = novelAI(() => zip());
    const outcome = await runIllustrationJob(store, job.id, 'worker', {
      signal: new AbortController().signal,
      authorize: (conn: Connection) => store.product.authorize(conn),
      onAttemptStart: () => 'attempt',
      onAttemptFinish: () => undefined,
      resolveNovelAIToken: () => 'pst-saved',
    });
    expect(outcome).toMatchObject({ status: 'completed', images: 1 });
    expect(JSON.stringify(provider.requests[0])).toContain('platinum-blonde wavy hair');
    expect(JSON.stringify(provider.requests[0])).toContain('ivory halter gown');
    expect(sent[0].headers['content-type']).toMatch(/^multipart\/form-data; boundary=/u);
    expect(sent[0].parts?.get('director_ref_0')).toBeDefined();
    const temaiaPrompt = sent[0].body.parameters.v4_prompt.caption.char_captions[1].char_caption;
    expect(temaiaPrompt).toContain('platinum-blonde wavy hair');
    expect(temaiaPrompt).toContain('ivory halter gown');
    expect(temaiaPrompt).not.toContain('gold sandals');
  });

  test('inherits standalone module illustrationProfiles and asset-stem referenceImageId', () => {
    const store = databases.create();
    const blobHash = createHash('sha256').update(PNG).digest('hex');
    storeImage(store.db, { hash: blobHash, mime: 'image/png', bytes: PNG });

    const bot = store.product.content(fixtureBotInput('기본 세계관', '안내')) as Content;
    const modPkg = nativeContent(
      {},
      {
        id: 'companion-mod-pkg',
        images: [
          {
            id: 'mod-img-0',
            title: 'Salmia_Default',
            description: '',
            blobHash,
            mime: 'image/png',
            allowedUse: 'inline',
          },
        ],
      }
    );
    modPkg.nativeRisu.card = {};
    modPkg.nativeRisu.module = {
      name: '테마이아 & 살미아 동행 모듈',
      extensions: {
        uimori: {
          illustrationProfiles: [
            {
              id: 'salmia',
              name: '살미아',
              gender: 'girl',
              appearance: 'silver-white medium hair, blood-red eyes',
              referenceImageId: 'Salmia_Default',
            },
          ],
        },
      },
    };
    modPkg.nativeRisu.assets = [
      {
        name: 'Salmia_Default',
        uri: 'embeded://module-assets/mod-img-0.png',
        imageId: 'mod-img-0',
      },
    ];
    const mod = store.product.content({
      kind: 'module',
      title: '테마이아 & 살미아 동행 모듈',
      description: '동행 에고 소드 모듈',
      text: '동행 에고 소드 모듈',
      loading: 'discoverable',
      relatedIds: [],
      package: modPkg,
    }) as Content;

    const chat = store.createChat('동행 모듈 테스트', { botId: bot.id });
    const profile = store.product.profile(chat.id);
    store.product.updateProfile(chat.id, {
      ...profile,
      packageAttachments: [
        ...(profile.packageAttachments ?? []),
        { id: mod.id, revision: mod.revision, role: 'module' },
      ],
      expectedRevision: profile.revision,
    });

    const refs = illustrationReferences(store, chat.id);
    expect(refs.characterProfiles).toHaveLength(1);
    expect(refs.characterProfiles[0]).toMatchObject({
      name: '살미아',
      gender: 'girl',
      appearance: 'silver-white medium hair, blood-red eyes',
      referenceRef: `package:${mod.package.id}:module:mod-img-0`,
    });
  });

  test('unifies illustrationPromptModel in modelWorkspace with automatic legacy inheritance and explicit override/clear', () => {
    const store = databases.create();
    const connection = store.product.connection({
      title: 'Unified Prompt Conn',
      protocol: 'fixture-sse-v1',
      endpoint: 'http://127.0.0.1:9',
      enabled: true,
    }) as Connection;
    const legacyModel = store.product.model({
      title: 'Legacy NAI Prompt Model',
      connectionId: connection.id,
      modelId: 'legacy-prompt',
      maxOutputTokens: 512,
      temperature: null,
    }) as ModelPreset;
    const unifiedModel = store.product.model({
      title: 'Unified Illustration Prompt Model',
      connectionId: connection.id,
      modelId: 'unified-prompt',
      maxOutputTokens: 512,
      temperature: null,
    }) as ModelPreset;

    const { revision, ...initialSettings } = illustrationSettingsView(store);
    updateIllustrationSettings(store, {
      ...initialSettings,
      expectedRevision: revision,
      novelai: { ...initialSettings.novelai, promptModel: { id: legacyModel.id } },
    });

    expect(modelWorkspace(store).illustrationPromptModel).toEqual({ id: legacyModel.id });
    expect(illustrationSettingsView(store).promptModel).toEqual({ id: legacyModel.id });
    expect(resolveIllustrationPromptModel(store, undefined, 'codex')).toEqual({
      id: legacyModel.id,
    });
    expect(resolveIllustrationPromptModel(store, undefined, 'comfyui')).toEqual({
      id: legacyModel.id,
    });
    expect(resolveIllustrationPromptModel(store, undefined, 'novelai')).toEqual({
      id: legacyModel.id,
    });

    const mw = modelWorkspace(store);
    const updated = updateModelWorkspace(store, {
      expectedRevision: mw.revision,
      routes: mw.routes,
      translationPolicy: mw.translationPolicy,
      illustrationPromptModel: { id: unifiedModel.id },
    });
    expect(updated.illustrationPromptModel).toEqual({ id: unifiedModel.id });
    const afterSettings = illustrationSettingsView(store);
    expect(afterSettings.promptModel).toEqual({ id: unifiedModel.id });
    expect(afterSettings.novelai.promptModel).toBeNull();
    expect(afterSettings.comfyui.promptModel).toBeNull();
    expect(afterSettings.codex.promptModel).toBeNull();
    expect(resolveIllustrationPromptModel(store, undefined, 'codex')).toEqual({
      id: unifiedModel.id,
    });

    const cleared = updateModelWorkspace(store, {
      expectedRevision: updated.revision,
      routes: updated.routes,
      translationPolicy: updated.translationPolicy,
      illustrationPromptModel: null,
    });
    expect(cleared.illustrationPromptModel).toBeNull();
    expect(illustrationSettingsView(store).promptModel).toBeNull();
    expect(resolveIllustrationPromptModel(store, undefined, 'novelai')).toBeNull();
  });
});
