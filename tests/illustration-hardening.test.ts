import { afterEach, describe, expect, test } from 'vitest';
import { splitSource } from '../core/auxiliary.js';
import {
  codexIllustrationPromptRequest,
  finalizeIllustrationPrompt,
  parseIllustrationPlan,
} from '../core/illustration.js';
import { storyboardRequest } from '../core/illustration-storyboard.js';
import type { Connection, ModelPreset, ModelSnapshot } from '../core/product.js';
import {
  recordAutoIllustrationContinuity,
  removeDeletedContinuityScenes,
  saveIllustrationContinuity,
  sceneAppearanceNotes,
} from '../server/illustration/illustration-continuity.js';
import { runIllustrationJob } from '../server/illustration/illustration-runner.js';
import {
  illustrationSettingsView,
  NOVELAI_CREDENTIAL_ID,
  updateIllustrationSettings,
} from '../server/illustration/illustration-settings.js';
import {
  deleteIllustrationPreset,
  effectiveIllustrationPresetOrNull,
  illustrationPresetCatalog,
  illustrationPresetPreferences,
  selectIllustrationPreset,
  updateIllustrationPresetOrganization,
} from '../server/illustration/illustration-presets.js';
import { DEFAULT_ILLUSTRATION_PRESET_ID } from '../core/illustration-presets.js';
import {
  illustrationJob,
  illustrationsForSources,
  regenerateIllustration,
  reserveSelectedIllustrations,
  scheduleAutomaticIllustration,
} from '../server/illustration/illustrations.js';
import { CredentialStore } from '../server/providers/credentials.js';
import { comfyUIFixture } from './fixtures/comfyui-server.js';
import {
  chatWithSource,
  completedSource,
  fixtureIllustrationPreset,
  fixtureSettings,
  illustrationDatabases,
} from './fixtures/illustration.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';

const databases = illustrationDatabases('uimori-illustration-hardening-');
const cleanups: (() => Promise<void> | void)[] = [];
const originalFetch = globalThis.fetch;

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
  'base64'
);

afterEach(async () => {
  globalThis.fetch = originalFetch;
  while (cleanups.length) await cleanups.pop()!();
  databases.cleanup();
});

const stubModel: ModelSnapshot = {
  id: 'm1',
  revision: 1,
  title: 'Stub',
  connectionId: 'c1',
  connection: {
    id: 'c1',
    revision: 1,
    title: 'Conn',
    protocol: 'openai-responses-v1',
    endpoint: 'https://api.example.test',
    enabled: true,
    catalog: [],
    catalogError: null,
  },
  modelId: 'gpt-5',
  maxOutputTokens: 1024,
  temperature: null,
};

describe('illustration hardening regressions', () => {
  test('storyboardRequest and codexIllustrationPromptRequest forward directingMode into contract and source', () => {
    const store = databases.create();
    const { source } = chatWithSource(store, '세라가 웃으며 말했다. "정말 오랜만이야!"');

    const povBoard = storyboardRequest(
      stubModel,
      {
        text: source.text,
        styleGuidance: '',
        negativeGuidance: '',
        directingMode: 'pov',
        bot: null,
        persona: null,
        allowSkip: false,
      },
      source,
      { maxTargets: 1, existingTargets: [], generator: 'novelai', promptMode: 'novelai' },
      { maxOutputTokens: 1024, temperature: null }
    );
    expect(povBoard.stable.contract).toContain('DIRECTING MODE — POV');
    expect(povBoard.stable.contract).toContain('|"auto"');
    expect((povBoard.input.source as Record<string, unknown>).directingMode).toBe('pov');

    const comicBoard = storyboardRequest(
      stubModel,
      {
        text: source.text,
        styleGuidance: '',
        negativeGuidance: '',
        directingMode: 'comic',
        bot: null,
        persona: null,
        allowSkip: false,
      },
      source,
      { maxTargets: 1, existingTargets: [], generator: 'novelai', promptMode: 'novelai' },
      { maxOutputTokens: 1024, temperature: null }
    );
    expect(comicBoard.stable.contract).toContain('DIRECTING MODE — Comic');
    expect(comicBoard.stable.contract).not.toContain('speech bubbles out of the illustration');

    const codexPov = codexIllustrationPromptRequest(
      stubModel,
      {
        text: source.text,
        styleGuidance: '',
        negativeGuidance: '',
        directingMode: 'pov',
        bot: null,
        persona: null,
        allowSkip: false,
      },
      { maxOutputTokens: 1024, temperature: null }
    );
    expect(codexPov.stable.contract).toContain('DIRECTING MODE — POV');
  });

  test('NovelAI keepSeed locks extra_noise_seed, preset switch drops prior fixedNegative, aspectOverride wins with changeRequest, and list endpoint trims compiled bodies', async () => {
    const store = databases.create();
    const { source } = chatWithSource(store, '미라가 부두 끝에서 등불을 들었다.');
    const presetA = fixtureIllustrationPreset(store, {
      title: 'Preset A',
      generator: 'novelai',
      novelai: {
        fixedPositivePrefix: 'artist:alpha',
        fixedNegative: 'legacy_neg_a',
        aspectMode: 'auto',
        allowedAspects: ['portrait', 'landscape'],
      },
    });
    const presetB = fixtureIllustrationPreset(store, {
      title: 'Preset B',
      generator: 'novelai',
      directingMode: 'comic',
      novelai: {
        fixedPositivePrefix: 'artist:beta',
        fixedNegative: 'clean_neg_b',
        aspectMode: 'fixed',
        allowedAspects: ['portrait'],
      },
    });
    const novelaiReply = {
      aspect: 'portrait',
      basePrompt: '1girl, pier, upper body',
      characters: [
        { name: 'Mira', prompt: 'girl, silver hair', negativePrompt: '', position: 'auto' },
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
      title: 'Writer',
      protocol: 'fixture-sse-v1',
      endpoint: provider.endpoint,
      enabled: true,
    }) as Connection;
    const model = store.product.model({
      title: 'Writer model',
      connectionId: connection.id,
      modelId: 'fixture-writer',
      maxOutputTokens: 512,
      temperature: null,
    }) as ModelPreset;
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-test');
    const { revision, ...view } = illustrationSettingsView(store);
    const settings = updateIllustrationSettings(store, {
      ...view,
      expectedRevision: revision,
      novelai: { ...view.novelai, promptModel: { id: model.id } },
    });

    const sent: Array<{
      seed: number;
      extra_noise_seed: number;
      width: number;
      height: number;
      base: string;
      neg: string;
    }> = [];
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://image.novelai.net/')) {
        const body = JSON.parse(String(init?.body)) as {
          parameters: {
            seed: number;
            extra_noise_seed: number;
            width: number;
            height: number;
            v4_prompt: { caption: { base_caption: string } };
            v4_negative_prompt: { caption: { base_caption: string } };
          };
        };
        sent.push({
          seed: body.parameters.seed,
          extra_noise_seed: body.parameters.extra_noise_seed,
          width: body.parameters.width,
          height: body.parameters.height,
          base: body.parameters.v4_prompt.caption.base_caption,
          neg: body.parameters.v4_negative_prompt.caption.base_caption,
        });
        return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const workerHooks = {
      signal: new AbortController().signal,
      authorize: (conn: Connection) => store.product.authorize(conn),
      onAttemptStart: () => 'attempt',
      onAttemptFinish: () => undefined,
      resolveNovelAIToken: () => 'pst-test',
    };

    const block = splitSource(source)[0]!;
    const [firstJob] = reserveSelectedIllustrations(
      store,
      source,
      [{ startAnchor: block.anchor, endAnchor: block.anchor, focus: '등불' }],
      { settings, presetId: presetA.id }
    );
    expect(await runIllustrationJob(store, firstJob.id, 'worker', workerHooks)).toMatchObject({
      status: 'completed',
      images: 1,
    });
    expect(sent[0]!.extra_noise_seed).toBe(sent[0]!.seed);
    expect(sent[0]!.neg).toContain('legacy_neg_a');

    // List endpoint strips heavy compiled prompt bodies while keeping scalar seed
    const listed = illustrationsForSources(store, [source.id]);
    expect(listed[0]?.diagnostic?.compiled?.seed).toBe(sent[0]!.seed);
    expect(listed[0]?.diagnostic?.compiled?.prompt).toBeUndefined();
    expect(listed[0]?.diagnostic?.compiled?.characters).toBeUndefined();

    // Reroll with reusePrompt + keepSeed + switch to presetB:
    // - exact same seed & extra_noise_seed
    // - presetA's fixedNegative does NOT leak into presetB
    // - presetB's default directingMode ('comic') is adopted instead of stale job mode
    const rerollA = regenerateIllustration(store, firstJob.id, false, undefined, undefined, {
      keepSeed: true,
      presetId: presetB.id,
      reusePrompt: true,
    });
    expect(await runIllustrationJob(store, rerollA.id, 'worker', workerHooks)).toMatchObject({
      status: 'completed',
      images: 1,
    });
    expect(sent[1]!.seed).toBe(sent[0]!.seed);
    expect(sent[1]!.extra_noise_seed).toBe(sent[0]!.seed);
    expect(sent[1]!.base).toContain('artist:beta');
    expect(sent[1]!.base).toContain('comic');
    expect(sent[1]!.neg).toContain('clean_neg_b');
    expect(sent[1]!.neg).toContain('blurry');
    expect(sent[1]!.neg).not.toContain('legacy_neg_a');

    // Reroll with changeRequest + aspectOverride (LLM returns portrait, override forces landscape!)
    const rerollB = regenerateIllustration(store, firstJob.id, false, '넓은 배경으로', undefined, {
      aspectOverride: 'landscape',
    });
    expect(await runIllustrationJob(store, rerollB.id, 'worker', workerHooks)).toMatchObject({
      status: 'completed',
      images: 1,
    });
    expect(sent[2]!.width).toBe(1216);
    expect(sent[2]!.height).toBe(832);
  });

  test('ComfyUI fills numeric fallback for {{width}}/{{height}} even in fixed mode and keeps diagnostic.prompt raw fields', async () => {
    const store = databases.create();
    const { source } = chatWithSource(store, '미라가 서재 창가에 서 있었다.');
    const comfy = await comfyUIFixture({ delayPolls: 0 });
    cleanups.push(comfy.close);
    const provider = await loopbackProvider(async (_request, response) => {
      await writeSse(response, [
        {
          type: 'text_delta',
          delta: JSON.stringify({
            prompt: '1girl, upper body, library, silver hair',
            negativePrompt: 'blurry',
            caption: '서재의 미라.',
          }),
        },
        { type: 'done', reason: 'stop' },
      ]);
    });
    cleanups.push(provider.close);
    const connection = store.product.connection({
      title: 'Writer',
      protocol: 'fixture-sse-v1',
      endpoint: provider.endpoint,
      enabled: true,
    }) as Connection;
    const model = store.product.model({
      title: 'Writer model',
      connectionId: connection.id,
      modelId: 'fixture-writer',
      maxOutputTokens: 512,
      temperature: null,
    }) as ModelPreset;
    fixtureIllustrationPreset(store, {
      title: 'Anima Fixed Size',
      generator: 'comfyui',
      comfyui: {
        workflow: JSON.stringify({
          '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{risu_prompt}}' } },
          '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{risu_neg}}' } },
          '3': {
            class_type: 'EmptyLatentImage',
            inputs: { width: '{{width}}', height: '{{height}}' },
          },
          '4': { class_type: 'KSampler', inputs: { seed: '{{seed}}' } },
          '5': { class_type: 'SaveImage', inputs: { filename_prefix: 'ComfyUI' } },
        }),
        fixedPositivePrefix: '(@mx2j:1.1), masterpiece',
        fixedPositiveSuffix: 'soft lighting',
        fixedNegative: 'worst quality',
        aspectMode: 'fixed',
        allowedAspects: ['portrait'],
      },
    });
    const block = splitSource(source)[0]!;
    const [job] = reserveSelectedIllustrations(
      store,
      source,
      [{ startAnchor: block.anchor, endAnchor: block.anchor, focus: '서재' }],
      {
        settings: fixtureSettings({
          generator: undefined,
          comfyui: {
            baseUrl: comfy.origin,
            promptModel: { id: model.id },
            timeoutMs: 5000,
            pollIntervalMs: 20,
          },
        }),
      }
    );
    const outcome = await runIllustrationJob(store, job.id, 'worker', {
      signal: new AbortController().signal,
      authorize: (conn: Connection) => store.product.authorize(conn),
      onAttemptStart: () => 'attempt',
      onAttemptFinish: () => undefined,
    });
    expect(outcome).toMatchObject({ status: 'completed', images: 1 });
    const sentWorkflow = comfy.prompts[0]!.workflow as Record<
      string,
      { inputs: Record<string, unknown> }
    >;
    expect(sentWorkflow['3']!.inputs).toEqual({ width: 832, height: 1216 });
    expect(String(sentWorkflow['1']!.inputs.text)).toContain('(@mx2j:1.1)');
    expect(String(sentWorkflow['1']!.inputs.text).match(/soft lighting/gu)).toHaveLength(1);
    const doneJob = illustrationJob(store, job.id);
    expect(doneJob.diagnostic?.prompt?.rawNegativePrompt).toBe('blurry');
    expect(doneJob.diagnostic?.compiled?.width).toBe(832);
    expect(doneJob.diagnostic?.compiled?.height).toBe(1216);
  });

  test('saveIllustrationContinuity and removeDeletedContinuityScenes preserve autoState unless its source is deleted', () => {
    const store = databases.create();
    const { chat, source: firstSource } = chatWithSource(store, '비가 내리는 항구였다.');
    const secondSource = completedSource(store, chat.id, '둘은 선실 안으로 들어갔다.');

    const parsed = parseIllustrationPlan(
      JSON.stringify({
        basePrompt: '1girl, rainy pier, lantern light',
        characters: [
          { name: 'Mira', prompt: 'girl, wet hair', negativePrompt: '', position: 'auto' },
        ],
        negativePrompt: '',
        caption: '비 오는 항구.',
      }),
      false,
      { novelai: true }
    );
    if (parsed.kind !== 'generate') throw new Error('expected generate');
    const finalized = finalizeIllustrationPrompt(parsed.prompt, { mode: 'novelai' });
    recordAutoIllustrationContinuity(
      store,
      chat.id,
      firstSource.id,
      finalized.prompt,
      finalized.caption,
      finalized.characters
    );

    const saved = saveIllustrationContinuity(store, chat.id, {
      expectedRevision: 0,
      edits: [
        { fromSourceId: firstSource.id, toSourceId: secondSource.id, text: '붉은 코트 착용' },
      ],
    });
    expect(saved.changed).toBe(true);
    const notesAfterManualSave = sceneAppearanceNotes(store, chat.id, secondSource.id);
    expect(notesAfterManualSave.some((note) => note.includes('rainy pier'))).toBe(true);
    expect(notesAfterManualSave).toContain('붉은 코트 착용');

    // Deleting an unrelated scene preserves autoState
    removeDeletedContinuityScenes(store, chat.id, new Set([secondSource.id]));
    expect(
      sceneAppearanceNotes(store, chat.id, secondSource.id).some((note) =>
        note.includes('rainy pier')
      )
    ).toBe(true);

    // Deleting the autoState's own source clears autoState cleanly
    removeDeletedContinuityScenes(store, chat.id, new Set([firstSource.id]));
    expect(
      sceneAppearanceNotes(store, chat.id, secondSource.id).some((note) =>
        note.includes('rainy pier')
      )
    ).toBe(false);
  });

  test('preset organization persists custom order, folders, pins, builtin removal, and global default clearing safely', () => {
    const store = databases.create();
    const { chat, source } = chatWithSource(store, '강가의 등불이 흔들렸다.');
    const nai = fixtureIllustrationPreset(store, { title: 'NAI 수채화', generator: 'novelai' });
    const comfy = fixtureIllustrationPreset(store, { title: 'Comfy Anima', generator: 'comfyui' });
    const codex = fixtureIllustrationPreset(store, { title: 'GPT 시네마틱', generator: 'codex' });

    // Create & rename & reorder folders, move presets into folders
    const folderA = updateIllustrationPresetOrganization(store, {
      action: 'create-folder',
      title: '애니메 화풍',
    }).folder!;
    const folderB = updateIllustrationPresetOrganization(store, {
      action: 'create-folder',
      title: '실사 화풍',
    }).folder!;
    updateIllustrationPresetOrganization(store, {
      action: 'rename-folder',
      folderId: folderA.id,
      title: '주력 애니메',
    });
    updateIllustrationPresetOrganization(store, {
      action: 'reorder-folders',
      folderIds: [folderB.id, folderA.id],
    });
    updateIllustrationPresetOrganization(store, {
      action: 'move-preset',
      presetId: nai.id,
      folderId: folderA.id,
    });
    updateIllustrationPresetOrganization(store, {
      action: 'move-preset',
      presetId: comfy.id,
      folderId: folderA.id,
    });
    updateIllustrationPresetOrganization(store, {
      action: 'reorder-presets',
      presetOrder: [codex.id, nai.id, comfy.id],
    });
    updateIllustrationPresetOrganization(store, {
      action: 'toggle-pin',
      presetId: nai.id,
      pinned: true,
    });

    const organized = illustrationPresetCatalog(store);
    expect(organized.preferences.folders.map((f) => f.title)).toEqual(['실사 화풍', '주력 애니메']);
    expect(organized.presets.slice(0, 3).map((p) => p.id)).toEqual([codex.id, nai.id, comfy.id]);
    expect(organized.preferences.presetFolders[nai.id]).toBe(folderA.id);
    expect(organized.preferences.pinnedPresetIds).toEqual([nai.id]);

    // Deleting a folder never deletes presets inside — they move to uncategorized
    updateIllustrationPresetOrganization(store, {
      action: 'delete-folder',
      folderId: folderA.id,
    });
    const afterFolderDelete = illustrationPresetCatalog(store);
    expect(afterFolderDelete.presets.some((p) => p.id === nai.id)).toBe(true);
    expect(afterFolderDelete.presets.some((p) => p.id === comfy.id)).toBe(true);
    expect(afterFolderDelete.preferences.presetFolders[nai.id]).toBeUndefined();

    // Hiding built-in '기본' removes it from catalog and clears builtin references
    updateIllustrationPresetOrganization(store, {
      action: 'set-builtin-hidden',
      hidden: true,
    });
    const hiddenCatalog = illustrationPresetCatalog(store);
    expect(hiddenCatalog.presets.some((p) => p.id.startsWith('builtin:'))).toBe(false);
    expect(hiddenCatalog.preferences.hideBuiltinDefault).toBe(true);

    // Clearing global default leaves no effective preset and refuses silent Codex generation
    const prefsBeforeClear = illustrationPresetPreferences(store);
    selectIllustrationPreset(store, {
      scope: 'global',
      presetId: null,
      expectedRevision: prefsBeforeClear.revision,
    });
    expect(illustrationPresetPreferences(store).defaultPresetId).toBe('');
    expect(effectiveIllustrationPresetOrNull(store, chat.id)).toBeNull();
    const block = splitSource(source)[0]!;
    expect(() =>
      reserveSelectedIllustrations(
        store,
        source,
        [{ startAnchor: block.anchor, endAnchor: block.anchor, focus: '등불' }],
        { settings: fixtureSettings({ generator: undefined }), testMode: false }
      )
    ).toThrow('ILLUSTRATION_GENERATOR_UNCONFIGURED');

    // Explicit hidden builtin presetId is also refused (no silent paid Codex execution)
    expect(() =>
      reserveSelectedIllustrations(
        store,
        source,
        [{ startAnchor: block.anchor, endAnchor: block.anchor, focus: '등불' }],
        {
          settings: fixtureSettings({ generator: undefined }),
          presetId: DEFAULT_ILLUSTRATION_PRESET_ID,
          testMode: false,
        }
      )
    ).toThrow('ILLUSTRATION_GENERATOR_UNCONFIGURED');

    // Automatic illustration failure with cleared default & hidden builtin must NOT stamp removed '기본' preset
    const { revision: settingsRevision, ...settingsView } = illustrationSettingsView(store);
    const autoSettings = updateIllustrationSettings(store, {
      ...settingsView,
      generator: undefined,
      automatic: true,
      expectedRevision: settingsRevision,
    });
    expect(autoSettings.automatic).toBe(true);
    scheduleAutomaticIllustration(store, source);
    const failedAuto = illustrationsForSources(store, [source.id]).find(
      (item) => item.origin === 'automatic' && item.status === 'failed'
    );
    expect(failedAuto?.error).toBe('ILLUSTRATION_GENERATOR_UNCONFIGURED');
    expect(failedAuto?.preset).toBeUndefined();

    // Deleting a selected custom preset while builtin is hidden clears defaultPresetId instead of snapping to builtin
    const prefsBeforeSelect = illustrationPresetPreferences(store);
    selectIllustrationPreset(store, {
      scope: 'global',
      presetId: nai.id,
      expectedRevision: prefsBeforeSelect.revision,
    });
    deleteIllustrationPreset(store, nai.id, nai.revision);
    const afterPresetDelete = illustrationPresetPreferences(store);
    expect(afterPresetDelete.defaultPresetId).toBe('');
    expect(afterPresetDelete.pinnedPresetIds).not.toContain(nai.id);
    expect(afterPresetDelete.presetOrder).not.toContain(nai.id);

    // Restoring built-in '기본' brings it back cleanly
    updateIllustrationPresetOrganization(store, {
      action: 'set-builtin-hidden',
      hidden: false,
    });
    expect(illustrationPresetCatalog(store).presets.some((p) => p.id.startsWith('builtin:'))).toBe(
      true
    );
  });
});
