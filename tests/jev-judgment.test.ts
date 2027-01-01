import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  executeJudgment as executeJevJudgment,
  JEV_ENDPOINT,
  type JudgmentRequest as JevRequest,
} from '../server/execution/judgment.js';
import {
  prepareLoreSelection,
  loreSelectionAttemptInputHashes,
} from '../server/story/lore-selection.js';
import { defaultProfile, type Content } from '../core/product.js';
import { DEFAULT_LORE_CONTEXT, validateLoreContextPolicy } from '../core/lore-context.js';
import { DEFAULT_JEV_JUDGMENT } from '../core/judgment.js';
import type { RunSnapshot } from '../core/types.js';
import type { MainHooks } from '../server/execution/model-runner.js';
import type { WireRecord } from '../core/transport.js';
import { executeTool, knowledgeReadResults } from '../core/writer-tools.js';
import { MAIN_READ_TOOLS } from '../core/read-tools.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { freezeLoreContext } from '../server/story/lore-context.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { updateTestProfile } from './fixtures/model-workspace.js';
import { nativeContent } from './fixtures/native-content.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { settleWithin, stalledProviderBody } from './fixtures/stalled-provider-body.js';

const sentEntries = (body: {
  questions: Record<
    string,
    { instructions: { entry: { id: string; title: string; text: string; description?: string } } }
  >;
}) => Object.values(body.questions).map((question) => question.instructions.entry);

const response = (answers: Record<string, number>) =>
  new Response(
    JSON.stringify({
      model: 'jev-latest',
      answers: Object.fromEntries(
        Object.entries(answers).map(([name, noul]) => [name, { type: 'noul', noul }])
      ),
      usage: { input_tokens: 100, output_tokens: 5 },
    }),
    { status: 200 }
  );
const request: JevRequest = {
  state: { message: 'Example' },
  questions: { relevant: { type: 'noul', instructions: 'Is this relevant?' } },
};
const hooks = () => ({
  signal: new AbortController().signal,
  credential: () => 'test-secret',
  onAttemptStart: vi.fn((_wire: WireRecord) => 'attempt-1'),
  onAttemptFinish: vi.fn(),
});
const snapshot = (): RunSnapshot => ({
  chatId: 'test',
  parentRevision: null,
  settingsRevision: 1,
  settings: { maxCalls: 4 },
  request: 'Visit the harbor',
  history: [],
  resources: [],
  profile: {
    ...defaultProfile('test'),
    models: {},
    loreContext: { ...DEFAULT_LORE_CONTEXT, judgment: { ...DEFAULT_JEV_JUDGMENT } },
    packageAttachments: [{ id: 'bot', revision: 1, role: 'bot' }],
    packages: [
      {
        version: 2,
        id: 'bot',
        revision: 1,
        title: 'Test',
        description: '',
        body: 'Body',
        loreActivation: { mode: 'model' },
        lore: [
          {
            id: 'harbor',
            title: 'Harbor',
            description: '',
            text: 'The harbor is open.',
            loading: 'discoverable',
          },
          {
            id: 'mountain',
            title: 'Mountain',
            description: '',
            text: 'The mountain is closed.',
            loading: 'discoverable',
          },
          {
            id: 'always',
            title: 'Always',
            description: '',
            text: 'Always required.',
            loading: 'pinned',
          },
        ],
        nativeRisu: { version: 1, card: {}, assets: [], sourceHash: 'a'.repeat(64) },
      },
    ],
  },
});

describe('Jev typed judgment transport', () => {
  it('sends one official typed request and audits without secret material', async () => {
    const h = hooks(),
      send = vi.fn(async (_url: unknown, _init?: RequestInit) => response({ relevant: 0.9 }));
    const result = await executeJevJudgment(request, 'a'.repeat(64), 5000, { ...h, fetch: send });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe(JEV_ENDPOINT);
    expect(result.scores).toEqual({ relevant: 0.9 });
    expect(result.usage).toMatchObject({ inputTokens: 100, outputTokens: 5, costUsd: null });
    expect(JSON.stringify(h.onAttemptStart.mock.calls)).not.toContain('test-secret');
    expect(h.onAttemptFinish).toHaveBeenCalledWith(
      'attempt-1',
      expect.objectContaining({ status: 'completed' })
    );
  });
  it('records uncertain transport failures once without retry', async () => {
    const h = hooks(),
      send = vi.fn(async () => {
        throw new Error('sensitive provider detail');
      });
    await expect(
      executeJevJudgment(request, 'b'.repeat(64), 5000, { ...h, fetch: send })
    ).rejects.toMatchObject({ name: 'JudgmentError', code: 'JEV_EXECUTION_FAILED' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.onAttemptFinish).toHaveBeenCalledWith(
      'attempt-1',
      expect.objectContaining({
        status: 'error',
        usage: expect.objectContaining({ inputTokens: null }),
      })
    );
    expect(JSON.stringify(h.onAttemptFinish.mock.calls)).not.toContain('sensitive');
  });
  it('does not start a paid attempt for missing credentials or a cancelled request', async () => {
    const h = hooks(),
      send = vi.fn();
    await expect(
      executeJevJudgment(request, 'c'.repeat(64), 5000, {
        ...h,
        credential: () => undefined,
        fetch: send,
      })
    ).rejects.toThrow('JEV_CREDENTIAL_REQUIRED');
    const controller = new AbortController();
    controller.abort();
    await expect(
      executeJevJudgment(request, 'c'.repeat(64), 5000, {
        ...h,
        signal: controller.signal,
        fetch: send,
      })
    ).rejects.toThrow('JEV_CANCELLED');
    expect(send).not.toHaveBeenCalled();
    expect(h.onAttemptStart).not.toHaveBeenCalled();
  });
  it('refuses malformed typed answers instead of accepting a fabricated relevance value', async () => {
    const h = hooks();
    await expect(
      executeJevJudgment(request, 'd'.repeat(64), 5000, {
        ...h,
        fetch: async () => response({ relevant: 2 }),
      })
    ).rejects.toThrow('JEV_RESPONSE_INVALID');
    expect(h.onAttemptFinish).toHaveBeenCalledWith(
      'attempt-1',
      expect.objectContaining({
        status: 'error',
        usage: expect.objectContaining({ inputTokens: 100 }),
      })
    );
  });
  it('keeps the response byte limit and records the failure once', async () => {
    const h = hooks();
    const send = vi.fn(async () => new Response('x'.repeat(2 * 1024 * 1024 + 1)));
    await expect(
      executeJevJudgment(request, '1'.repeat(64), 5000, { ...h, fetch: send })
    ).rejects.toThrow('JEV_RESPONSE_LIMIT');
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.onAttemptFinish).toHaveBeenCalledTimes(1);
    expect(h.onAttemptFinish).toHaveBeenCalledWith(
      'attempt-1',
      expect.objectContaining({ status: 'error', error: { code: 'JEV_RESPONSE_LIMIT' } })
    );
  });
  it('releases a response body that arrives after cancellation', async () => {
    const h = hooks();
    const controller = new AbortController();
    const stalled = stalledProviderBody();
    try {
      await expect(
        executeJevJudgment(request, 'e'.repeat(64), 5000, {
          ...h,
          signal: controller.signal,
          fetch: async () => {
            controller.abort();
            return stalled.response;
          },
        })
      ).rejects.toThrow('JEV_CANCELLED');
      expect(stalled.cancellations).toBe(1);
      expect(h.onAttemptFinish).toHaveBeenCalledTimes(1);
      expect(h.onAttemptFinish).toHaveBeenCalledWith(
        'attempt-1',
        expect.objectContaining({
          status: 'cancelled',
          usage: expect.objectContaining({ inputTokens: null }),
        })
      );
    } finally {
      stalled.release();
    }
  });
  it.each(['cancel', 'timeout'] as const)(
    '%s stops a stalled response body and finishes the attempt once',
    async (mode) => {
      const h = hooks();
      const controller = new AbortController();
      const stalled = stalledProviderBody();
      const send = vi.fn(async () => stalled.response);
      const pending = executeJevJudgment(request, 'f'.repeat(64), 5000, {
        ...h,
        signal: controller.signal,
        timeoutMs: mode === 'timeout' ? 100 : 5000,
        fetch: send,
      }).then(
        () => 'unexpected success',
        (error: Error) => error.message
      );
      try {
        await stalled.pendingRead;
        if (mode === 'cancel') controller.abort();
        expect(await settleWithin(pending)).toBe(
          mode === 'cancel' ? 'JEV_CANCELLED' : 'JEV_TIMEOUT'
        );
        expect(stalled.cancellations).toBe(1);
        expect(send).toHaveBeenCalledTimes(1);
        expect(h.onAttemptFinish).toHaveBeenCalledTimes(1);
        expect(h.onAttemptFinish).toHaveBeenCalledWith(
          'attempt-1',
          expect.objectContaining({
            status: mode === 'cancel' ? 'cancelled' : 'error',
            error: { code: mode === 'cancel' ? 'JEV_CANCELLED' : 'JEV_TIMEOUT' },
          })
        );
      } finally {
        stalled.release();
        await pending;
      }
    }
  );
});
describe('Lore judgment and batch supplemental reads', () => {
  it.each([
    ['default', 'JEV'],
    ['typesafe-compatible', 'JUDGMENT'],
  ] as const)(
    'uses the %s provider error codes for local lore failures',
    async (provider, prefix) => {
      const controller = new AbortController();
      const h = hooks();
      const mainHooks = {
        ...h,
        signal: controller.signal,
        authorize: () => {
          throw new Error('unused');
        },
        onInput: () => {},
        onToolEvent: () => {},
      } as MainHooks;
      const target =
        provider === 'default'
          ? undefined
          : {
              provider,
              connectionId: 'compatible',
              modelId: 'jev-latest',
              endpoint: 'https://example.invalid/judgment',
            };
      const select = async (value: RunSnapshot, credential = h.credential) => {
        const result = await prepareLoreSelection(value, mainHooks, {
          reserveCalls: 1,
          judgment: {
            target,
            credential,
            fetch: async () => response({ entry_0: 0.9, entry_1: 0.1 }),
          },
        });
        return result.snapshot.loreSelection?.entries[0].error;
      };
      const oversized = snapshot();
      oversized.profile!.loreContext!.judgment!.maxInputTokens = 1000;
      oversized.request = 'harbor '.repeat(2500);
      expect(await select(oversized)).toBe(prefix + '_INPUT_BUDGET');
      expect(
        await select(snapshot(), () => {
          throw new Error('credential unavailable');
        })
      ).toBe(prefix + '_EXECUTION_FAILED');
      expect(h.onAttemptStart).not.toHaveBeenCalled();
      h.onAttemptFinish.mockImplementation(() => controller.abort());
      expect(await select(snapshot())).toBe(prefix + '_CANCELLED');
      expect(h.onAttemptStart).toHaveBeenCalledTimes(1);
    }
  );

  it('shares one judgment across packages with colliding lore ids and one global selection budget', async () => {
    const value = snapshot();
    value.profile!.packages!.push({
      ...structuredClone(value.profile!.packages![0]),
      id: 'module',
      title: 'Module',
    });
    value.profile!.packageAttachments!.push({ id: 'module', revision: 1, role: 'module' });
    value.profile!.loreContext!.maxRetainedEntries = 1;
    const h = hooks();
    const send = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(sentEntries(body)).toHaveLength(4);
      expect(new Set(sentEntries(body).map((entry: { id: string }) => entry.id)).size).toBe(4);
      return response({ entry_0: 0.8, entry_1: 0.1, entry_2: 0.95, entry_3: 0.2 });
    });
    const result = await prepareLoreSelection(
      value,
      {
        ...h,

        authorize: () => {
          throw new Error('unused');
        },
        onInput: () => {},
        onToolEvent: () => {},
      } as MainHooks,
      { reserveCalls: 1, judgment: { fetch: send, credential: h.credential } }
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.usage.modelCalls).toBe(1);
    const receipt = result.snapshot.loreSelection!;
    expect(receipt.entries.map((entry) => entry.selected)).toEqual([[], ['harbor']]);
    expect(receipt.entries[0].omitted).toContainEqual({ id: 'harbor', reason: 'budget' });
    expect(receipt.entries.map((entry) => entry.judgment?.attemptId)).toEqual([
      'attempt-1',
      'attempt-1',
    ]);
    const wire = h.onAttemptStart.mock.calls[0][0];
    expect(loreSelectionAttemptInputHashes(value)).toContain(wire.judgment!.inputHash);
    expect(receipt.entries.map((entry) => entry.inputHash)).not.toContain(wire.judgment!.inputHash);
  });
  it('chooses optional lore in one typed call and never asks about always-on entries', async () => {
    const h = hooks(),
      send = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        expect(sentEntries(body).map((e: { id: string }) => e.id)).toEqual(['harbor', 'mountain']);
        return response({ entry_0: 0.9, entry_1: 0.1 });
      });
    const mainHooks = {
      ...h,

      authorize: () => {
        throw new Error('context model is separate');
      },
      onInput: () => {},
      onToolEvent: () => {},
    } as MainHooks;
    const result = await prepareLoreSelection(snapshot(), mainHooks, {
      reserveCalls: 1,
      judgment: { fetch: send, credential: h.credential },
    });
    expect(result.usage.modelCalls).toBe(1);
    expect(result.snapshot.loreSelection?.entries[0]).toMatchObject({
      selected: ['harbor'],
      omitted: [{ id: 'mountain', reason: 'irrelevant' }],
      judgment: {
        scores: [
          { id: 'harbor', probability: 0.9 },
          { id: 'mountain', probability: 0.1 },
        ],
      },
    });
    const replay = await prepareLoreSelection(result.snapshot, mainHooks, {
      reserveCalls: 1,
      judgment: { fetch: send, credential: h.credential },
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(replay.usage.modelCalls).toBe(0);
  });
  it('applies the host token budget and preserves policy through normal validation', async () => {
    const value = snapshot();
    value.profile!.loreContext!.judgment!.maxSelectedTokens = 0;
    expect(validateLoreContextPolicy(value.profile!.loreContext).judgment?.maxSelectedTokens).toBe(
      0
    );
    const h = hooks(),
      mainHooks = {
        ...h,

        authorize: () => {
          throw new Error('unused');
        },
        onInput: () => {},
        onToolEvent: () => {},
      } as MainHooks;
    const result = await prepareLoreSelection(value, mainHooks, {
      reserveCalls: 1,
      judgment: {
        credential: h.credential,
        fetch: async () => response({ entry_0: 0.9, entry_1: 0.8 }),
      },
    });
    expect(result.snapshot.loreSelection?.entries[0]).toMatchObject({
      selected: [],
      omitted: [
        { id: 'harbor', reason: 'budget' },
        { id: 'mountain', reason: 'budget' },
      ],
    });
  });
  it('keeps empty logical conversations empty and filters the legacy fallback for lore judgment', async () => {
    const value = snapshot();
    value.history = [
      {
        revision: 'old',
        text: 'HIDDEN_ORIGINAL',
        sceneContext: { revision: 1, sceneEnabled: false, requestEnabled: true, requestText: null },
      },
      { revision: 'recent', text: 'VISIBLE_ORIGINAL' },
    ];
    const h = hooks();
    const conversations: unknown[] = [];
    const judge = async (input: RunSnapshot) =>
      prepareLoreSelection(
        input,
        {
          ...h,
          authorize: (connection) => connection,
          onInput: () => {},
          onToolEvent: () => {},
        } as MainHooks,
        {
          reserveCalls: 1,
          judgment: {
            credential: h.credential,
            fetch: async (_url, init) => {
              conversations.push(JSON.parse(String(init?.body)).state.conversation);
              return response({ entry_0: 0.9, entry_1: 0.1 });
            },
          },
        }
      );
    await judge({ ...value, logicalHistory: [] });
    await judge({ ...value, history: value.history.slice(0, 1) });
    await judge(value);
    expect(conversations).toEqual([
      [],
      [],
      [{ role: 'assistant', text: 'VISIBLE_ORIGINAL', truncated: false }],
    ]);
  });

  it('excludes native lore whose explicit CBS condition rendered empty', async () => {
    const value = snapshot();
    value.profile!.packages![0].nativeRisu = {
      version: 1,
      card: {},
      assets: [],
      sourceHash: 'a'.repeat(64),
    };
    value.nativeRisuExecution = {
      version: 2,
      beforeVariableRevision: 0,
      variables: {},
      fields: { 'bot@1:bot': { 'lore:harbor': '', 'lore:mountain': 'Evaluated mountain.' } },
      request: 'Native edited request',
      messages: [],
      history: [
        { id: 'recent', role: 'assistant', text: 'OLD_PREFIX' + 'x'.repeat(1000) + 'SCENE_TAIL' },
      ],
      issues: [],
    };
    const h = hooks(),
      mainHooks = {
        ...h,

        authorize: () => {
          throw new Error('unused');
        },
        onInput: () => {},
        onToolEvent: () => {},
      } as MainHooks;
    const result = await prepareLoreSelection(value, mainHooks, {
      reserveCalls: 1,
      judgment: {
        credential: h.credential,
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body));
          const state = body.state;
          expect(state.request).toBe('Native edited request');
          expect(state.conversation[0]).toEqual({
            role: 'assistant',
            text: value.nativeRisuExecution!.history[0].text,
            truncated: false,
          });
          expect(sentEntries(body)).toEqual([
            { id: 'mountain', title: 'Mountain', text: 'Evaluated mountain.' },
          ]);
          return response({ entry_0: 0.9 });
        },
      },
    });
    expect(result.snapshot.loreSelection!.entries[0].selected).toEqual(['mountain']);
  });
  it('fetches known ids together without search, scopes errors and returns independent provenance', () => {
    const value = snapshot();
    value.profile = undefined;
    value.resources = [
      {
        id: 'one',
        chatId: 'test',
        kind: 'lore',
        revision: 1,
        title: 'One',
        description: '',
        text: 'abcdefgh',
      },
      {
        id: 'private',
        chatId: 'other',
        kind: 'lore',
        revision: 1,
        title: 'Secret',
        description: '',
        text: 'SECRET',
      },
    ];
    const result = executeTool(value, {
      name: 'knowledge.read',
      callId: 'batch',
      args: { ids: ['one', 'private', 'missing'], limit: 3 },
    });
    expect(result.denied).toBe(false);
    expect(knowledgeReadResults(result)).toHaveLength(1);
    expect(knowledgeReadResults(result)[0]).toMatchObject({
      text: 'abc',
      range: { start: 0, end: 3 },
      source: { id: 'one' },
    });
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(
      MAIN_READ_TOOLS.find((tool) => tool.name === 'knowledge.read')?.inputSchema
    ).toHaveProperty('properties.ids');
    expect(
      executeTool(value, { name: 'knowledge.read', callId: 'bad', args: { ids: ['one', 'one'] } })
        .denied
    ).toBe(true);
  });
});

it.each([{ error_type: 'max_tokens_exceeded' }, { detail: { error_type: 'max_tokens_exceeded' } }])(
  'preserves an explicit provider input limit as JEV_INPUT_BUDGET without replay: %j',
  async (payload) => {
    const h = hooks();
    const send = vi.fn(async () => new Response(JSON.stringify(payload), { status: 400 }));
    await expect(
      executeJevJudgment(request, 'e'.repeat(64), null, { ...h, fetch: send })
    ).rejects.toThrow('JEV_INPUT_BUDGET');
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.onAttemptFinish).toHaveBeenCalledWith(
      'attempt-1',
      expect.objectContaining({
        status: 'error',
        error: { code: 'JEV_INPUT_BUDGET' },
        usage: expect.objectContaining({ inputTokens: null }),
      })
    );
  }
);

describe('documented JEV input admission limits', () => {
  const sized = (count: number, copies = 1): JevRequest => ({
    state: { response: 'State' },
    questions: Object.fromEntries(
      Array.from({ length: copies }, (_, i) => [
        `question${i}`,
        { type: 'noul' as const, instructions: 'word '.repeat(count) },
      ])
    ),
  });
  const lastAdmitted = 29_048;
  it.each([
    ['one oversized question', sized(lastAdmitted + 1)],
    ['three individually admissible questions over the shared limit', sized(22_000, 3)],
  ] as const)('rejects %s before credentials, attempts, or fetch', async (_label, value) => {
    const h = hooks(),
      credential = vi.fn(() => 'test-key'),
      send = vi.fn();
    await expect(
      executeJevJudgment(value, 'f'.repeat(64), null, { ...h, credential, fetch: send })
    ).rejects.toThrow('JEV_INPUT_BUDGET');
    expect(credential).not.toHaveBeenCalled();
    expect(h.onAttemptStart).not.toHaveBeenCalled();
    expect(h.onAttemptFinish).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it('dispatches the complete request at the longest-question boundary', async () => {
    const value = sized(lastAdmitted);
    const h = hooks(),
      send = vi.fn(async (_url: unknown, _init?: RequestInit) => response({ question0: 0.58 }));
    await expect(
      executeJevJudgment(value, 'f'.repeat(64), null, { ...h, fetch: send })
    ).resolves.toMatchObject({ scores: { question0: 0.58 } });
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toMatchObject(value);
  });
  it('retains a narrower application input budget', async () => {
    const h = hooks(),
      send = vi.fn();
    await expect(
      executeJevJudgment(sized(1000), 'f'.repeat(64), 100, { ...h, fetch: send })
    ).rejects.toThrow('JEV_INPUT_BUDGET');
    expect(send).not.toHaveBeenCalled();
    expect(h.onAttemptStart).not.toHaveBeenCalled();
  });
});

describe('documented JEV choice option admission', () => {
  const criteria = (count: number): Record<string, string | null> =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`option_${i}`, i % 2 ? `Option ${i}` : null])
    );
  const choiceRequest = (options: Record<string, string | null>): JevRequest => ({
    state: 'Example',
    questions: {
      selected: { type: 'choice', instructions: 'Choose the best option.', criteria: options },
    },
  });

  it('sends all 255 serialized options in one request at the official limit', async () => {
    const options = criteria(255),
      value = choiceRequest(options);
    const h = hooks(),
      send = vi.fn(
        async (_url: unknown, _init?: RequestInit) =>
          new Response(
            JSON.stringify({
              model: 'jev-latest',
              answers: {
                selected: {
                  type: 'choice',
                  choice: 'option_254',
                  probabilities: Object.fromEntries(
                    Array.from({ length: 255 }, (_, i) => [`option_${i}`, i === 254 ? 1 : 0])
                  ),
                  confidence: 1,
                },
              },
            }),
            { status: 200 }
          )
      );
    await expect(
      executeJevJudgment(value, 'f'.repeat(64), null, { ...h, fetch: send })
    ).resolves.toMatchObject({ choices: { selected: { choice: 'option_254' } } });
    expect(send).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String(send.mock.calls[0]?.[1]?.body));
    expect(Object.keys(sent.questions.selected.criteria)).toHaveLength(255);
    expect(sent.questions.selected.criteria).toEqual(options);
    expect(h.onAttemptFinish).toHaveBeenCalledWith(
      'attempt-1',
      expect.objectContaining({ status: 'completed' })
    );
  });

  it.each([
    ['256 options', criteria(256)],
    ['array options', ['one', 'two']],
  ])('rejects %s before credentials, attempts, or HTTP', async (_label, options) => {
    const h = hooks(),
      credential = vi.fn(() => 'test-key'),
      onStarted = vi.fn(),
      send = vi.fn();
    await expect(
      executeJevJudgment(
        choiceRequest(options as Record<string, string | null>),
        'f'.repeat(64),
        null,
        { ...h, credential, onStarted, fetch: send }
      )
    ).rejects.toMatchObject({ code: 'JEV_REQUEST_INVALID', attempted: false });
    expect(credential).not.toHaveBeenCalled();
    expect(h.onAttemptStart).not.toHaveBeenCalled();
    expect(h.onAttemptFinish).not.toHaveBeenCalled();
    expect(onStarted).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('carries selected JEV lore bodies as stable references across turns on legacy Risu presets without re-judging them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-jev-carry-'));
    const store = new Store(join(dir, 'story.sqlite'));
    try {
      const chat = createFixtureChat(store, 'JEV carry-over');
      const risuPreset = store.product.promptPreset({
        title: 'Legacy Risu Carry Preset',
        role: 'main',
        program: nativePrompt('Legacy Risu Carry Preset'),
        values: {},
      });
      const loreText = '0123456789ABCDEFGHIJklmnopqrstUNREAD_TAIL';
      const lore = store.product.content({
        kind: 'module',
        title: 'Synthetic reference',
        description: '',
        text: '',
        package: {
          ...nativeContent(
            {
              name: 'Synthetic reference',
              character_book: { entries: [{ content: loreText, name: 'Reference' }] },
            },
            {},
            'module'
          ),
          loreActivation: { mode: 'model' },
        },
        loading: 'discoverable',
        relatedIds: [],
      }) as Content;
      const { chatId: _id, revision, ...profile } = store.profiles.get(chat.id);
      updateTestProfile(store, chat.id, {
        ...profile,
        expectedRevision: revision,
        pinned: { ...profile.pinned, mainPromptPresetId: risuPreset.id },
        packageAttachments: [
          ...profile.packageAttachments!,
          { id: lore.id, revision: lore.revision, role: 'module' },
        ],
      });

      const queueRun = async (loreContextReset?: boolean) => {
        const current = store.chat(chat.id);
        const snap = store.profiles.snapshot(chat.id)!;
        const created = store.createRun(
          chat.id,
          {
            request: 'Continue synthetic scene',
            expectedRevision: current.headRevision,
            expectedSettingsRevision: current.settingsRevision,
            expectedProfileRevision: snap.revision,
            idempotencyKey: randomUUID(),
            ...(loreContextReset ? { loreContextReset: true } : {}),
          },
          (c) => ({
            chatId: c.id,
            parentRevision: c.headRevision,
            settingsRevision: c.settingsRevision,
            settings: c.settings,
            request: 'Continue synthetic scene',
            history: store.history(c.headRevision),
            resources: store.profiles.resources(c.id, snap),
            profile: snap,
          })
        );
        const compiled = compileSnapshotPrompt(
          freezeLoreContext(store, await prepareNativeRisuRun(created.run.snapshot))
        );
        store.db
          .prepare('UPDATE runs SET snapshot=? WHERE id=?')
          .run(JSON.stringify(compiled), created.run.id);
        return store.run(created.run.id);
      };

      const send = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              model: 'jev-latest',
              answers: { entry_0: { type: 'noul', noul: 0.99 } },
              usage: { input_tokens: 10, output_tokens: 1 },
            })
          )
      );
      const mainHooks: MainHooks = {
        signal: new AbortController().signal,
        onInput: () => {},
        onToolEvent: () => {},
        onAttemptStart: () => 'synthetic-selection',
        onAttemptFinish: () => {},
        authorize: (connection) => connection,
      };

      let first = await queueRun();
      const selected = await prepareLoreSelection(first.snapshot, mainHooks, {
        reserveCalls: 1,
        judgment: { credential: () => 'synthetic', fetch: send },
      });
      expect(selected.snapshot.loreSelection!.entries[0].selected).toEqual(['lore-0']);
      const initial = compileSnapshotPrompt(selected.snapshot);
      const reference = initial.promptCompilation!.messages.find(
        (message) =>
          message.id.startsWith('lore-reference:') || message.id === 'semantic.turn.dynamic-lore'
      )!;
      expect(JSON.stringify(reference.content)).toContain(loreText);
      store.db
        .prepare('UPDATE runs SET snapshot=? WHERE id=?')
        .run(JSON.stringify(initial), first.id);
      first = store.run(first.id);
      store.startRun(first.id);
      store.completeRun(first.id, 'Synthetic source.', {
        modelCalls: 1,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
      });

      const second = await queueRun();
      expect(second.snapshot.loreContext!.entries).toMatchObject([
        { retention: 'selection', text: loreText },
      ]);
      const next = await prepareLoreSelection(second.snapshot, mainHooks, {
        reserveCalls: 1,
        judgment: { credential: () => 'synthetic', fetch: send },
      });
      expect(next.usage.modelCalls).toBe(0);
      expect(next.snapshot.loreSelection!.entries[0].selected).toEqual([]);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
