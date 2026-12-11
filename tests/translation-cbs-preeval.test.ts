import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { AuxiliaryInput } from '../core/auxiliary.js';
import type { Content } from '../core/product.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import type { WireRecord } from '../core/transport.js';
import { ChatOptionsStore } from '../server/chat/chat-options.js';
import { readChatVariables, writeChatVariables } from '../server/chat/chat-variables.js';
import { Controls } from '../server/controls.js';
import { auxiliaryBridge } from '../server/execution/auxiliary-bridge.js';
import { validateTranslationJudgmentWire } from '../server/execution/jev-attribution.js';
import { readJudgmentRequest } from '../server/execution/judgment.js';
import { createPackageStart } from '../server/library/package-start.js';
import { runAuxiliaryJob } from '../server/library/product-auxiliary.js';
import {
  modelWorkspace,
  promptWorkspace,
  updateModelWorkspace,
  updatePromptWorkspace,
} from '../server/library/prompt-workspace.js';
import { Store } from '../server/store.js';
import { nativeContent } from './fixtures/native-content.js';

const owned: { store?: Store; dir: string }[] = [];

function createTestStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-trans-cbs-'));
  const store = new Store(join(dir, 'test.sqlite'));
  owned.push({ store, dir });
  return store;
}

afterEach(() => {
  for (const { store, dir } of owned.splice(0)) {
    store?.close();
    const rel = relative(resolve(tmpdir()), resolve(dir));
    if (isAbsolute(rel) || rel.startsWith('..') || !rel.startsWith('uimori-trans-cbs-'))
      throw new Error('Unsafe cleanup');
    rmSync(dir, { recursive: true, force: true });
  }
});

function createNativeBotChat(
  store: Store,
  options: {
    firstMes: string;
    altGreeting?: string;
    toggles?: string;
    defaultVariables?: string;
    editDisplayRegex?: { in: string; out: string; flag?: string }[];
    storyUi?: boolean;
  }
) {
  const pkg = nativeContent(
    {
      name: 'Mira',
      description: 'Harbor guide',
      first_mes: options.firstMes,
      ...(options.altGreeting ? { alternate_greetings: [options.altGreeting] } : {}),
      extensions: {
        risuai: {
          defaultVariables: options.defaultVariables ?? 'mood=calm',
          customScripts: (options.editDisplayRegex ?? []).map((script, index) => ({
            comment: `display-${index}`,
            type: 'editdisplay',
            in: script.in,
            out: script.out,
            flag: script.flag ?? 'g',
            ableFlag: true,
          })),
        },
      },
    },
    { id: 'cbs-trans-bot' }
  );
  if (options.toggles) {
    pkg.nativeRisu!.module = {
      ...(pkg.nativeRisu!.module ?? {}),
      customModuleToggle: options.toggles,
    };
  }
  const bot = store.product.content({
    kind: 'bot',
    title: pkg.title,
    description: 'CBS translation test bot',
    text: pkg.body ?? '',
    loading: 'pinned',
    relatedIds: [],
    package: pkg,
  }) as Content;
  const chat = store.createChat('CBS translation chat', { botId: bot.id });
  if (options.storyUi) {
    store.settings(chat.id, chat.settingsRevision, {
      ...chat.settings,
      storyUi: true,
    });
  }
  const refreshed = store.chat(chat.id);
  const profile = store.product.profile(chat.id);
  const started = createPackageStart(store, chat.id, {
    packageId: bot.id,
    packageRevision: bot.revision,
    startId: 'start-0',
    expectedSettingsRevision: refreshed.settingsRevision,
    expectedProfileRevision: profile.revision,
    idempotencyKey: randomUUID(),
  });
  const openingSource = store.source(started.run.sourceRevision!);
  return { chat: store.chat(chat.id), bot, openingSource };
}

function appendNormalScene(store: Store, chatId: string, request: string, text: string) {
  const chat = store.chat(chatId);
  const profile = store.product.snapshot(chatId, 'inspect', chat.headRevision);
  const run = store.createRun(
    chatId,
    {
      request,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    },
    (current) => ({
      chatId,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request,
      history: store.history(current.headRevision),
      resources: [],
      profile,
    })
  ).run;
  store.startRun(run.id);
  const source = store.completeRun(run.id, text, {
    modelCalls: 0,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
  });
  return store.source(source.id);
}

async function runScriptedTranslation(store: Store, sourceId: string) {
  const job = store.requestTranslation(sourceId);
  const inputs: AuxiliaryInput[] = [];
  await runAuxiliaryJob(
    auxiliaryBridge(store, new Controls(), new AbortController().signal),
    job.id,
    'cbs-preeval-test',
    {
      signal: new AbortController().signal,
      onScriptedInput: (input) => {
        inputs.push(structuredClone(input));
      },
      authorize: (c) => c,
      onAttemptStart: () => {
        throw new Error('Live forbidden');
      },
      onAttemptFinish: () => {},
    }
  );
  return { job: store.job(job.id), inputs };
}

describe('translation CBS pre-evaluation', () => {
  test('strips inactive CBS branches and comments using live chat variables and fixed toggles without mutating vars or running editdisplay', async () => {
    const store = createTestStore();
    const firstMes = [
      '{{// hidden developer comment}}',
      '{{setvar::mutated::yes}}',
      'Hello {{user}}, I am {{char}}.',
      '{{#if {{equal::{{getglobalvar::toggle_route}}::1}}}}Route A secret text.{{/if}}',
      '{{#when::route::tis::2}}Route B active text.{{/when}}',
      '{{#when::mood::vis::happy}}Mood is happy.{{/when}}',
      '{{#if {{equal::{{getvar::mood}}::calm}}}}Mood is calm.{{/if}}',
      '{{#when::{{isfirstmsg}}}}Opening marker.{{/when}}',
      '{{img::mira_smile}} DISPLAY_TOKEN',
    ].join('\n');

    const { chat, openingSource } = createNativeBotChat(store, {
      firstMes,
      toggles: 'route=Route=select=Off,Route A,Route B',
      defaultVariables: 'mood=calm',
      editDisplayRegex: [{ in: 'DISPLAY_TOKEN', out: '<b>HTML_REPLACED</b>' }],
    });

    const optionsStore = new ChatOptionsStore(store);
    const optionState = optionsStore.get(chat.id);
    optionsStore.fixed(
      chat.id,
      {
        operationId: 'op-toggle',
        expectedRevision: optionState.revision,
        binding: optionState.binding,
        values: { route: '2' },
      },
      'req-toggle'
    );
    writeChatVariables(store, chat.id, {
      expectedRevision: readChatVariables(store, chat.id).revision,
      expectedSourceHash: openingSource.hash,
      idempotencyKey: 'req-vars',
      values: { mood: 'happy' },
    });

    const { job, inputs } = await runScriptedTranslation(store, openingSource.id);
    expect(job.status).toBe('completed');
    expect(inputs).toHaveLength(1);
    const sent = inputs[0]!.sourceText!;

    expect(sent).toContain('Hello User, I am Mira.');
    expect(sent).toContain('Route B active text.');
    expect(sent).toContain('Mood is happy.');
    expect(sent).toContain('Opening marker.');
    expect(sent).toContain('{{img::mira_smile}} DISPLAY_TOKEN');

    expect(sent).not.toContain('hidden developer comment');
    expect(sent).not.toContain('Route A secret text.');
    expect(sent).not.toContain('Mood is calm.');
    expect(sent).not.toContain('setvar');
    expect(sent).not.toContain('HTML_REPLACED');

    expect(readChatVariables(store, chat.id).values.mutated).toBeUndefined();
    expect(store.source(openingSource.id).text).toBe(firstMes);
    expect(job.sourceHash).toBe(openingSource.hash);
  });

  test('pre-evaluates CBS even when translation contextMode is source-only', async () => {
    const store = createTestStore();
    const workspace = promptWorkspace(store);
    updatePromptWorkspace(store, {
      expectedRevision: workspace.revision,
      translation: {
        title: 'Source-only prompt',
        program: createDefaultRisuPrompt('Translate.', 'translation'),
        values: {},
      },
      translationPolicy: {
        ...workspace.translationPolicy,
        contextMode: 'source-only',
      },
    });

    const { chat, openingSource } = createNativeBotChat(store, {
      firstMes:
        '{{#when::toggle::branch}}ACTIVE_ONLY{{/when}}{{#when::not::toggle::branch}}INACTIVE_HIDDEN{{/when}}',
      toggles: 'branch=Branch=bool',
    });

    const optionsStore = new ChatOptionsStore(store);
    const state = optionsStore.get(chat.id);
    optionsStore.fixed(
      chat.id,
      {
        operationId: 'op-source-only-toggle',
        expectedRevision: state.revision,
        binding: state.binding,
        values: { branch: '1' },
      },
      'req-source-only-toggle'
    );

    const { job, inputs } = await runScriptedTranslation(store, openingSource.id);
    expect(job.status).toBe('completed');
    expect(inputs[0]!.contextMode).toBe('source-only');
    expect(inputs[0]!.sourceText).toBe('ACTIVE_ONLY');
  });

  test('keeps isfirstmsg true when retranslating opening after later turns and false on later scenes', async () => {
    const store = createTestStore();
    const { chat, openingSource } = createNativeBotChat(store, {
      firstMes:
        '{{#when::{{isfirstmsg}}}}OPENING_TRUE{{/when}}{{#when::not::{{isfirstmsg}}}}OPENING_FALSE{{/when}}',
    });
    const laterSource = appendNormalScene(
      store,
      chat.id,
      'Next turn',
      '{{#when::{{isfirstmsg}}}}LATER_FIRST{{/when}}{{#when::not::{{isfirstmsg}}}}LATER_NORMAL{{/when}}'
    );

    const openingResult = await runScriptedTranslation(store, openingSource.id);
    expect(openingResult.inputs[0]!.sourceText).toBe('OPENING_TRUE');

    const laterResult = await runScriptedTranslation(store, laterSource.id);
    expect(laterResult.inputs[0]!.sourceText).toBe('LATER_NORMAL');
  });

  test('safely evaluates CBS for a source outside the current chat head branch', async () => {
    const store = createTestStore();
    const { chat, bot, openingSource } = createNativeBotChat(store, {
      firstMes: '{{#when::mood::vis::calm}}FIRST_BRANCH{{/when}}',
      altGreeting: 'Second opening branch',
      defaultVariables: 'mood=calm',
    });
    const refreshed = store.chat(chat.id);
    const profile = store.product.profile(chat.id);
    createPackageStart(store, chat.id, {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: 'start-1',
      expectedRevision: openingSource.id,
      expectedSourceHash: openingSource.hash,
      expectedSettingsRevision: refreshed.settingsRevision,
      expectedProfileRevision: profile.revision,
      idempotencyKey: randomUUID(),
    });

    const { job, inputs } = await runScriptedTranslation(store, openingSource.id);
    expect(job.status).toBe('completed');
    expect(inputs[0]!.sourceText).toBe('FIRST_BRANCH');
  });

  test('protects active Story UI blocks while stripping inactive Story UI blocks inside false CBS branches', async () => {
    const store = createTestStore();
    const firstMes = [
      '{{#when::not::toggle::show}}Hidden prose{{/when}}',
      '{{#when::not::toggle::show}}',
      '<a2ui>',
      'root = Frame(body, "Inactive Card")',
      'body = Column([Text("Inactive details")])',
      '</a2ui>',
      '{{/when}}',
      'Visible for {{user}}.',
      '<a2ui>',
      'root = Frame(body, "Active Card")',
      'body = Column([Text("Active details")])',
      '</a2ui>',
    ].join('\n');

    const { chat, openingSource } = createNativeBotChat(store, {
      firstMes,
      toggles: 'show=Show=bool',
      storyUi: true,
    });
    const optionsStore = new ChatOptionsStore(store);
    const state = optionsStore.get(chat.id);
    optionsStore.fixed(
      chat.id,
      {
        operationId: 'op-sui-toggle',
        expectedRevision: state.revision,
        binding: state.binding,
        values: { show: '1' },
      },
      'req-sui-toggle'
    );

    const { job, inputs } = await runScriptedTranslation(store, openingSource.id);
    expect(job.status).toBe('completed');
    const sent = inputs[0]!.sourceText!;
    expect(sent).toContain('Visible for User.');
    expect(sent).toContain('Active Card');
    expect(sent).not.toContain('Hidden prose');
    expect(sent).not.toContain('Inactive Card');
    expect(job.result?.text).toContain('Active Card');
    expect(job.result?.text).not.toContain('Inactive Card');
  });

  test('falls back to original source text when CBS pre-evaluation yields only whitespace', async () => {
    const store = createTestStore();
    const firstMes = '{{#when::toggle::show}}Visible only when enabled{{/when}}';
    const { openingSource } = createNativeBotChat(store, {
      firstMes,
      toggles: 'show=Show=bool',
    });

    const { job, inputs } = await runScriptedTranslation(store, openingSource.id);
    expect(job.status).toBe('completed');
    expect(inputs[0]!.sourceText).toBe(firstMes);
  });

  test('sets imagePolicyRelevant based on evaluated text rather than inactive branches', async () => {
    const store = createTestStore();
    const { openingSource } = createNativeBotChat(store, {
      firstMes: '{{#when::toggle::art}}{{img::hidden_pic}}{{/when}}Plain visible narration only.',
      toggles: 'art=Art=bool',
    });

    const { inputs } = await runScriptedTranslation(store, openingSource.id);
    expect(inputs[0]!.sourceText).toBe('Plain visible narration only.');
    expect(inputs[0]!.contract).not.toContain('Preserve existing image tags');
  });

  test('matches JEV verbatimMatch against CBS-evaluated source text while preserving original sourceHash wire validation', async () => {
    const store = createTestStore();
    const firstMes = '{{#when::toggle::flag}}Hidden branch{{/when}}Visible English passage.';
    const { openingSource } = createNativeBotChat(store, {
      firstMes,
      toggles: 'flag=Flag=bool',
    });

    const connection = store.product.connection({
      title: 'Live-mock translation connection',
      protocol: 'openai-chat-v1',
      endpoint: 'http://127.0.0.1:1/v1',
      apiKey: 'test-key',
      enabled: true,
    });
    const model = store.product.model({
      title: 'Translation model',
      connectionId: connection.id,
      modelId: 'trans-model',
      maxOutputTokens: 1024,
      temperature: null,
    });
    const models = modelWorkspace(store);
    updateModelWorkspace(store, {
      expectedRevision: models.revision,
      routes: { ...models.routes, translation: { id: model.id } },
      translationPolicy: {
        ...models.translationPolicy,
        maxRetries: 0,
        judgment: { enabled: true, threshold: 0.7 },
      },
    });

    const job = store.requestTranslation(openingSource.id);
    const wires: WireRecord[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Visible English passage.' }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}`,
          'data: [DONE]',
          '',
        ].join('\n\n'),
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      )) as typeof fetch;

    try {
      const outcome = await runAuxiliaryJob(
        auxiliaryBridge(store, new Controls(), new AbortController().signal),
        job.id,
        'jev-verbatim-test',
        {
          signal: new AbortController().signal,
          authorize: (c) => c,
          resolveCredential: () => 'test-token',
          jev: {
            credential: () => 'test-jev-key',
            fetch: async () =>
              new Response(
                JSON.stringify({
                  model: 'jev-latest',
                  answers: { explicitRefusal: { type: 'noul', noul: 0.05 } },
                  usage: { input_tokens: 10, output_tokens: 2 },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } }
              ),
          },
          onAttemptStart: (wire) => {
            wires.push(structuredClone(wire));
            if (wire.judgment) {
              validateTranslationJudgmentWire(
                openingSource.hash,
                { enabled: true, threshold: 0.7 },
                wire
              );
            }
            return `attempt-${wires.length}`;
          },
          onAttemptFinish: () => {},
        }
      );
      expect(outcome).toEqual(expect.objectContaining({ status: 'completed', error: null }));
    } finally {
      globalThis.fetch = originalFetch;
    }

    const judgmentWire = wires.find((wire) => wire.judgment);
    expect(judgmentWire).toBeDefined();
    const request = readJudgmentRequest(judgmentWire!);
    expect(
      (request?.state as { matchesSourceVerbatim?: boolean } | undefined)?.matchesSourceVerbatim
    ).toBe(true);
    expect(createHash('sha256').update('Visible English passage.').digest('hex')).not.toBe(
      openingSource.hash
    );
  });
});
