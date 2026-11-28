import { afterEach, expect, test, vi } from 'vitest';
import {
  applyNovelAICanonAndNegatives,
  defaultIllustrationSettings,
  effectiveCharacterAppearance,
  type IllustrationSettings,
} from '../core/illustration.js';
import type { Connection, ModelPreset } from '../core/product.js';
import {
  recordAutoIllustrationContinuity,
  sceneAppearanceNotes,
} from '../server/illustration/illustration-continuity.js';
import { sanitizeExtractedIllustrationProfiles } from '../server/illustration/illustration-profile-extractor.js';
import { runIllustrationJob } from '../server/illustration/illustration-runner.js';
import {
  illustrationJob,
  illustrationReferences,
  NOVELAI_CREDENTIAL_ID,
  updateIllustrationReferences,
} from '../server/illustration/illustrations.js';
import { NOVELAI_ORIGIN } from '../server/illustration/novelai-client.js';
import { CredentialStore } from '../server/providers/credentials.js';
import { writeRisuZip } from '../server/risu/risu-export-codec.js';
import {
  chatWithSource,
  completedSource,
  fixtureIllustrationPreset,
  fixtureSettings,
  illustrationDatabases,
  PNG_BASE64,
  reserveIllustration,
} from './fixtures/illustration.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';

const databases = illustrationDatabases('uimori-wave3-');
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  databases.cleanup();
});

const PNG = Buffer.from(PNG_BASE64, 'base64');

test('effectiveCharacterAppearance combines fixed appearance with active outfit slot', () => {
  expect(
    effectiveCharacterAppearance({
      appearance: 'silver hair, blue eyes',
      outfits: [
        { id: 'school', label: '교복', prompt: 'navy blazer, white shirt' },
        { id: 'casual', label: '사복', prompt: 'cream knit sweater' },
      ],
      activeOutfitId: 'casual',
    })
  ).toBe('silver hair, blue eyes; active outfit (사복): cream knit sweater');

  expect(
    effectiveCharacterAppearance({
      appearance: 'silver hair, blue eyes',
      outfits: [{ id: 'school', label: '교복', prompt: 'navy blazer' }],
    })
  ).toBe('silver hair, blue eyes');
});

test('applyNovelAICanonAndNegatives injects missing canon tags and cross-character hair/eye negatives without polluting base_caption', () => {
  const result = applyNovelAICanonAndNegatives(
    {
      prompt: '2girls, cafe, warm light',
      negativePrompt: 'blurry',
      caption: '두 사람이 마주 앉았다.',
      characters: [
        {
          prompt: 'girl, mira, silver hair, red eyes, smiling',
          negativePrompt: '',
          position: { x: 0.3, y: 0.5 },
        },
        {
          prompt: 'girl, ara, black hair, golden eyes, reading',
          negativePrompt: 'red eyes',
          position: { x: 0.7, y: 0.5 },
        },
      ],
    },
    [{ name: 'Mira', appearance: 'silver hair, red scarf' }]
  );

  expect(result.prompt).toBe('2girls, cafe, warm light');
  expect(result.characters?.[0].prompt).toContain('red scarf');
  expect(result.characters?.[0].negativePrompt).toContain('black hair');
  expect(result.characters?.[0].negativePrompt).toContain('golden eyes');
  expect(result.characters?.[1].negativePrompt).toBe('red eyes, silver hair');
});

test('updateIllustrationReferences persists 2-layer character outfits and activeOutfitId', () => {
  const store = databases.create();
  const { chat } = chatWithSource(store);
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
  expect(saved.characterProfiles[0].activeOutfitId).toBe('home');
  expect(saved.characterProfiles[0].outfits).toHaveLength(2);
  expect(illustrationReferences(store, chat.id).characterProfiles[0].outfits?.[1].label).toBe(
    '실내복'
  );
});

test('recordAutoIllustrationContinuity carries previous cut summary into subsequent scene notes', () => {
  const store = databases.create();
  const { chat, source } = chatWithSource(store);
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

test('sanitizeExtractedIllustrationProfiles parses fenced JSON with fixed appearance and outfit slots', () => {
  const profiles = sanitizeExtractedIllustrationProfiles(
    '```json\n{"profiles":[{"name":"Vela","appearance":"long white hair, violet eyes","outfits":[{"label":"기본","prompt":"dark coat"},{"label":"실내","prompt":"white sweater"}]}]}\n```'
  );
  expect(profiles).toHaveLength(1);
  expect(profiles[0].name).toBe('Vela');
  expect(profiles[0].outfits).toHaveLength(2);
  expect(profiles[0].activeOutfitId).toBe(profiles[0].outfits?.[0].id);
});

test('NovelAI illustration job automatically falls back to built-in JEV when prompt model refuses', async () => {
  const store = databases.create();
  const { chat, source } = chatWithSource(store);
  updateIllustrationReferences(store, chat.id, {
    expectedRevision: 0,
    references: [],
    chatCharacterProfiles: [
      {
        id: 'mira',
        name: 'Mira',
        appearance: 'silver hair, red eyes',
        outfits: [{ id: 'coat', label: '코트', prompt: 'red coat' }],
        activeOutfitId: 'coat',
      },
    ],
  });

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

  const choiceAnswer = (keys: string[], chosen: string) => ({
    type: 'choice',
    choice: chosen,
    confidence: 0.9,
    probabilities: Object.fromEntries(
      keys.map((key) => [key, key === chosen ? 0.9 : Number((0.1 / (keys.length - 1)).toFixed(6))])
    ),
  });

  const originalFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://api.typesafe.ai/')) {
      return Response.json({
        model: 'jev-latest',
        answers: {
          framing: choiceAnswer(
            ['closeup', 'upper_body', 'cowboy_shot', 'full_body', 'wide_shot'],
            'upper_body'
          ),
          mood: choiceAnswer(
            ['romantic', 'intimate', 'dramatic', 'melancholic', 'cheerful', 'serene'],
            'romantic'
          ),
          lighting: choiceAnswer(
            ['golden_hour', 'indoor_warm', 'moonlight', 'overcast_rain', 'bright_day', 'rim_light'],
            'moonlight'
          ),
          setting: choiceAnswer(
            [
              'bedroom',
              'indoor_room',
              'school',
              'street_city',
              'waterfront',
              'cafe',
              'nature',
              'unspecified',
            ],
            'waterfront'
          ),
          expression: choiceAnswer(
            ['gentle_smile', 'blushing', 'emotional', 'intense', 'calm', 'surprised'],
            'gentle_smile'
          ),
          pose: choiceAnswer(
            ['facing', 'sitting_close', 'embracing', 'leaning_in', 'looking_back', 'reclining'],
            'facing'
          ),
          attire: choiceAnswer(['normal', 'casual_loosened', 'nightwear', 'wet_rain'], 'normal'),
          char_0: { type: 'noul', noul: 0.92 },
        },
        usage: { input_tokens: 120, output_tokens: 20 },
      });
    }
    if (url.startsWith(NOVELAI_ORIGIN)) {
      return new Response(new Uint8Array(writeRisuZip(new Map([['image_0.png', PNG]]))), {
        status: 200,
        headers: { 'content-type': 'application/zip' },
      });
    }
    return originalFetch(input, init);
  });

  const outcome = await runIllustrationJob(store, job.id, 'worker', {
    signal: new AbortController().signal,
    authorize: (conn) => store.product.authorize(conn),
    onAttemptStart: () => 'attempt-id',
    onAttemptFinish: () => undefined,
    resolveJevCredential: () => 'ts-jev-synthetic',
    resolveNovelAIToken: () => new CredentialStore(store.db).get(NOVELAI_CREDENTIAL_ID),
  });

  expect(outcome).toMatchObject({ status: 'completed', images: 1 });
  const finished = illustrationJob(store, job.id);
  expect(finished.diagnostic?.promptFallback).toBe('jev');
  expect(finished.diagnostic?.prompt?.prompt).toContain('waterfront');
  expect(finished.diagnostic?.prompt?.characters?.[0].prompt).toContain('Mira');
  expect(finished.diagnostic?.prompt?.characters?.[0].prompt).toContain('red coat');
});
