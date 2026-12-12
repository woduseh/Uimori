import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CodexRuntime,
  codexEnvironment,
  codexExecutable,
  type CodexAgentRequest,
  type CodexAgentExecutionOptions,
} from '../server/providers/codex-runtime.js';
import { CodexProcess } from '../server/providers/codex-process.js';
import { CodexHarness } from '../server/acp/codex-harness.js';
import type { HarnessTools, HarnessTurn } from '../server/acp/harness-turn.js';
import { buildCodexTurn, TEXT_BASE_INSTRUCTIONS } from '../core/codex-protocol.js';
import {
  INTERNAL_FAULT,
  ProviderContractError,
  type ProviderRequest,
  type ProviderResult,
  type WireRecord,
} from '../core/transport.js';
import { createProviderRuntime } from '../server/providers/provider-runtime.js';
import { Store } from '../server/store.js';

const fixture = resolve('tests/fixtures/codex-app-server.mjs');
const connection = {
  id: 'codex-connection',
  protocol: 'codex-app-server-v1' as const,
  endpoint: 'codex://local',
};
const request = (): ProviderRequest => ({
  role: 'main',
  modelId: 'gpt-5.4',
  stable: { contract: 'Write the synthetic scene.', tools: [] },
  generation: { maxOutputTokens: 8192, temperature: null, reasoningEffort: 'low' },
  input: { task: 'Synthetic request', controls: {} },
});
const output = JSON.stringify({ kind: 'final', text: 'A synthetic scene.', toolCalls: [] });
const agentRequest = (): CodexAgentRequest => ({
  modelId: 'gpt-5.4',
  developerInstructions: 'Read and revise the draft through the provided tools.',
  text: 'Revise the saved draft.',
  tools: [
    { name: 'data.search', description: 'Find saved data', inputSchema: { type: 'object' } },
    { name: 'app.call', description: 'Apply an edit', inputSchema: { type: 'object' } },
  ],
});
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 20_000 });
const instances: CodexRuntime[] = [],
  roots: string[] = [],
  stores: Store[] = [];
function setup(
  mode = 'normal',
  extra: NodeJS.ProcessEnv = {},
  maxConcurrent?: number,
  keepSession?: (id: string) => boolean
) {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-codex-runtime-test-'));
  roots.push(dir);
  const log = join(dir, 'requests.jsonl');
  const runtime = new CodexRuntime(join(dir, 'db.sqlite'), {
    enabled: true,
    maxConcurrent,
    keepSession,
    launch: {
      command: process.execPath,
      args: [fixture],
      env: {
        UIMORI_CODEX_FIXTURE_MODE: mode,
        UIMORI_CODEX_FIXTURE_OUTPUT: output,
        UIMORI_CODEX_FIXTURE_LOG: log,
        ...extra,
      },
    },
  });
  instances.push(runtime);
  const records = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  return { runtime, records, dir };
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(instances.splice(0).map((runtime) => runtime.close()));
  for (const store of stores.splice(0)) store.close();
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('official Codex runtime boundary using a synthetic stdio executable', () => {
  function helperTurn(remoteId: string | null = null) {
    return {
      sessionId: randomUUID(),
      remoteId,
      modelId: 'gpt-5.4',
      thoughtLevel: 'low',
      instructions: 'Respect the request and use only Uimori tools.',
      text: 'Revise this draft.',
      images: [{ mimeType: 'image/png', data: 'AQID' }],
      signal: new AbortController().signal,
      onRemoteId: vi.fn(),
      onUsage: vi.fn(),
      onText: vi.fn(),
      onThought: vi.fn(),
    } satisfies HarnessTurn;
  }

  it('continues a helper conversation with live tools, isolated environments, images and current-turn usage', async () => {
    const { runtime, records } = setup('agent-helper');
    const harness = new CodexHarness(runtime);
    const status = await harness.status();
    expect(status).toMatchObject({
      harness: 'codex',
      state: 'idle',
      configOptions: [
        { id: 'model', currentValue: 'gpt-5.4' },
        { id: 'thought_level:gpt-5.4', currentValue: 'low', options: [{ value: 'low' }] },
      ],
    });
    expect(JSON.stringify(status)).not.toContain('synthetic@example');
    expect(records().some((item) => item.method === 'turn/start')).toBe(false);
    const call = vi.fn<HarnessTools['call']>().mockImplementation(async (name) =>
      name === 'data.search'
        ? {
            content: [
              { type: 'text', text: 'saved portrait' },
              { type: 'image', mimeType: 'image/webp', data: 'BAUG' },
            ],
          }
        : { content: [{ type: 'text', text: 'denied by user' }], isError: true }
    );
    const tools: HarnessTools = {
      definitions: agentRequest().tools.map(({ name, description }) => ({
        name,
        description,
        title: name,
        inputSchema: { type: 'object' },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      })),
      call,
    };
    const first = helperTurn();
    await harness.run(first, tools);
    expect(first.onRemoteId).toHaveBeenCalledExactlyOnceWith('fixture-thread-1');
    const second = {
      ...helperTurn('fixture-thread-1'),
      sessionId: first.sessionId,
      text: 'Continue.',
      images: [],
    };
    await harness.run(second, tools);
    expect(second.onRemoteId).not.toHaveBeenCalled();
    expect(second.onThought).toHaveBeenCalledExactlyOnceWith('Checking the draft.\n');
    expect(second.onText.mock.calls.flat().join('')).toBe('Saved the draft.');
    expect(second.onUsage.mock.calls).toEqual([
      [{ used: 95, size: 16384 }],
      [{ used: 100, size: 16384 }],
    ]);
    expect(call.mock.calls.map(([name]) => name)).toEqual([
      'data.search',
      'app.call',
      'data.search',
      'app.call',
    ]);
    const requests = records();
    expect(requests.filter((item) => item.method === 'thread/start')).toHaveLength(1);
    expect(requests.find((item) => item.method === 'thread/start').params).toMatchObject({
      ephemeral: false,
      environments: [],
      selectedCapabilityRoots: [],
      developerInstructions: first.instructions,
      config: {
        'features.shell_tool': false,
        'features.image_generation': false,
        'features.code_mode': false,
        web_search: 'live',
      },
      dynamicTools: [{ name: 'uimori' }],
    });
    const resumed = requests.find((item) => item.method === 'thread/resume').params;
    expect(resumed).toMatchObject({
      threadId: second.remoteId,
      excludeTurns: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
    });
    expect(resumed).not.toHaveProperty('dynamicTools');
    const turns = requests.filter((item) => item.method === 'turn/start').map((row) => row.params);
    expect(turns).toHaveLength(2);
    for (const turn of turns) {
      expect(turn).toMatchObject({
        threadId: 'fixture-thread-1',
        model: 'gpt-5.4',
        effort: 'low',
        environments: [],
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      });
    }
    expect(turns[0].input[1]).toEqual({ type: 'image', url: 'data:image/png;base64,AQID' });
    expect(turns[1].input).toEqual([{ type: 'text', text: 'Continue.', text_elements: [] }]);
    expect(requests.find((item) => item.id === 'tool-1').result.contentItems[1]).toEqual({
      type: 'inputImage',
      imageUrl: 'data:image/webp;base64,BAUG',
    });
    expect(requests.find((item) => item.id === 'tool-2').result.success).toBe(false);
  });

  it('does not send the manuscript or create a replacement thread after a mismatched resume', async () => {
    const { runtime, records } = setup('agent-mismatch-resume');
    const turn = helperTurn('saved-thread');
    await expect(
      new CodexHarness(runtime).run(turn, { definitions: [], call: vi.fn() })
    ).rejects.toThrow('Codex 대화를 이어가지 못했어요');
    expect(records().filter((item) => item.method === 'thread/resume')).toHaveLength(1);
    expect(records().some((item) => ['turn/start', 'thread/start'].includes(item.method))).toBe(
      false
    );
    expect(JSON.stringify(records())).not.toContain(turn.text);
  });

  it('interrupts a resumed helper turn and keeps the longer approval window scoped to helpers', async () => {
    const { runtime, records } = setup('turn-hang');
    const controller = new AbortController();
    const turn = { ...helperTurn('saved-thread'), signal: controller.signal };
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const result = new CodexHarness(runtime).run(turn, { definitions: [], call: vi.fn() });
    await eventually(() =>
      expect(records().some((item) => item.method === 'turn/start')).toBe(true)
    );
    expect(timeout).toHaveBeenCalledWith(60 * 60_000);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(records().filter((item) => item.method === 'turn/interrupt')).toHaveLength(1);
    expect(records().filter((item) => item.method === 'turn/start')).toHaveLength(1);
    const ordinary = await runtime.execute(connection, request(), {
      signal: new AbortController().signal,
      timeoutMs: 60 * 60_000,
    });
    expect(ordinary.error?.code).toBe('INVALID_TIMEOUT');
  });

  it('protects referenced Codex helper rollouts from time and size pruning until the session is removed', async () => {
    const id = randomUUID();
    const refs = new Set<string>([id]);
    const { runtime, dir } = setup('normal', {}, undefined, (key) => refs.has(key));
    const folder = join(dir, 'db.sqlite.codex', 'sessions', '2026', '12', '12');
    mkdirSync(folder, { recursive: true });
    const path = join(folder, `rollout-2026-12-12T17-35-14-${id}.jsonl`);
    writeFileSync(path, 'assistant');
    const stale = new Date(0);
    utimesSync(path, stale, stale);
    await runtime.pruneStaleSessions(1, 1, { maxSessionBytes: 0 });
    expect(existsSync(path)).toBe(true);
    refs.clear();
    await runtime.pruneStaleSessions(1, 1, { maxSessionBytes: 0 });
    expect(existsSync(path)).toBe(false);
  });
  it('enables live guide search and records only native search receipts as sources', async () => {
    const { runtime, records } = setup('story-guide-search');
    const guide = request();
    guide.webSearch = true;
    guide.input.controls.purpose = 'story-guide';
    const wires: WireRecord[] = [];
    const result = await runtime.execute(connection, guide, {
      signal: new AbortController().signal,
      onWire: (wire) => {
        wires.push(wire);
      },
    });
    expect(result).toMatchObject({
      status: 'completed',
      webSearch: {
        performed: true,
        sources: [{ url: 'https://example.com/official', title: 'example.com' }],
        queries: ['public work edition'],
      },
    });
    expect(wires[0].body).toMatchObject({ builtinTools: { webSearch: 'live' } });
    expect(records().find((row) => row.method === 'thread/start').params.config.web_search).toBe(
      'live'
    );
  });
  it('keeps host tool results and plain assistant final output inside one native turn', async () => {
    const { runtime, records } = setup('agent-normal');
    const base64 = Buffer.from('RIFF\x04\x00\x00\x00WEBP', 'binary').toString('base64');
    const portrait = { mime: 'image/webp' as const, base64, width: 1, height: 1 };
    const onToolCall = vi
      .fn<CodexAgentExecutionOptions['onToolCall']>()
      .mockResolvedValueOnce({
        success: true,
        text: 'portrait',
        images: [portrait],
      })
      .mockResolvedValueOnce({ success: true, text: 'host result' });
    const onProgress = vi.fn();
    const onCommentary = vi.fn();
    const result = await runtime.executeAgent(connection, agentRequest(), {
      signal: new AbortController().signal,
      onToolCall,
      onProgress,
      onCommentary,
    });
    expect(result).toMatchObject({
      status: 'completed',
      text: 'Saved the draft.',
      toolCalls: [],
      usage: { inputTokens: 200, outputTokens: 60, raw: { modelCalls: null } },
    });
    expect(onToolCall.mock.calls.map(([call]) => call)).toEqual([
      { name: 'data.search', callId: 'call-1', arguments: { query: 'saved draft' } },
      { name: 'app.call', callId: 'call-2', arguments: { id: 'draft-1', value: 'revised' } },
    ]);
    expect(onProgress.mock.calls.map(([value]) => value)).toEqual([
      { text: 'Saved ', offset: 6 },
      { text: 'the draft.', offset: 16 },
    ]);
    expect(onCommentary).toHaveBeenCalledExactlyOnceWith('Checking the draft.');
    expect(result.usage.raw).not.toHaveProperty('nativeActivity');
    expect(records().filter((row) => row.method === 'thread/start')).toHaveLength(1);
    expect(records().find((row) => row.method === 'thread/start').params.config.web_search).toBe(
      'live'
    );
    expect(records().filter((row) => row.method === 'turn/start')).toHaveLength(1);
    expect(records().find((row) => row.method === 'turn/start').params).not.toHaveProperty(
      'outputSchema'
    );
    expect(records().find((row) => row.method === 'thread/start').params.dynamicTools).toEqual([
      {
        type: 'namespace',
        name: 'uimori',
        description: 'Scoped Uimori application reads and saved changes for the current task.',
        tools: [
          {
            type: 'function',
            name: 'uimori_data_search',
            description: 'Host tool: data.search. Find saved data',
            inputSchema: { type: 'object' },
          },
          {
            type: 'function',
            name: 'uimori_app_call',
            description: 'Host tool: app.call. Apply an edit',
            inputSchema: { type: 'object' },
          },
        ],
      },
    ]);
    expect(records().find((row) => row.id === 'tool-1').result).toEqual({
      success: true,
      contentItems: [
        { type: 'inputText', text: 'portrait' },
        { type: 'inputImage', imageUrl: `data:image/webp;base64,${base64}` },
      ],
    });
    expect(records().filter((row) => row.id === 'tool-2')).toEqual([
      {
        id: 'tool-2',
        result: { contentItems: [{ type: 'inputText', text: 'host result' }], success: true },
      },
    ]);
  });
  async function startSteerableTurn(mode: 'agent-normal' | 'agent-steer-exit', text: string) {
    const { runtime, records } = setup(mode);
    let steer!: (text: string) => Promise<void>;
    let ready!: () => void;
    const registered = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cleanup = vi.fn();
    const result = runtime.executeAgent(connection, agentRequest(), {
      signal: new AbortController().signal,
      onToolCall: async () => {
        await gate;
        return { success: true, text };
      },
      onSteerReady: (send) => {
        steer = send;
        ready();
        return cleanup;
      },
    });
    await registered;
    return { records, steer, release, result, cleanup };
  }
  it('steers user input into the active native turn and detaches when it finishes', async () => {
    const { records, steer, release, result, cleanup } = await startSteerableTurn(
      'agent-normal',
      'host result'
    );
    await steer('지금은 설명문만 확인해줘.');
    expect(records().filter((row) => row.method === 'turn/steer')).toEqual([
      expect.objectContaining({
        params: {
          threadId: 'fixture-thread-1',
          expectedTurnId: 'fixture-turn-1',
          input: [{ type: 'text', text: '지금은 설명문만 확인해줘.', text_elements: [] }],
        },
      }),
    ]);
    release();
    expect(await result).toMatchObject({ status: 'completed', text: 'Saved the draft.' });
    expect(cleanup).toHaveBeenCalledTimes(1);
    await expect(steer('이미 끝난 작업의 추가 지시')).rejects.toThrow('CODEX_STEER_UNAVAILABLE');
    expect(records().filter((row) => row.method === 'turn/steer')).toHaveLength(1);
    expect(records().filter((row) => row.method === 'turn/start')).toHaveLength(1);
  });
  it('does not replay steering when the native process exits before acknowledging it', async () => {
    const { records, steer, release, result, cleanup } = await startSteerableTurn(
      'agent-steer-exit',
      'late result'
    );
    await expect(steer('추가 지시')).rejects.toThrow();
    expect(await result).toMatchObject({ status: 'error' });
    release();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(records().filter((row) => row.method === 'turn/steer')).toHaveLength(1);
    expect(records().filter((row) => row.method === 'turn/start')).toHaveLength(1);
  });
  it.each(['agent-wrong-turn', 'agent-unknown-tool'])(
    'rejects %s before invoking a host tool',
    async (mode) => {
      const { runtime } = setup(mode);
      const onToolCall = vi.fn(async () => ({ success: true, text: 'should not run' }));
      expect(
        await runtime.executeAgent(connection, agentRequest(), {
          signal: new AbortController().signal,
          onToolCall,
        })
      ).toMatchObject({ status: 'error', error: { code: 'CODEX_TOOL_NOT_ALLOWED' } });
      expect(onToolCall).not.toHaveBeenCalled();
    }
  );
  it('never replays a duplicate tool call or a turn that exited after a write', async () => {
    for (const mode of ['agent-duplicate', 'agent-exit-after-write']) {
      const { runtime, records } = setup(mode);
      const calls: string[] = [];
      const result = await runtime.executeAgent(connection, agentRequest(), {
        signal: new AbortController().signal,
        onToolCall: async ({ callId }) => {
          calls.push(callId);
          return { success: true, text: 'saved' };
        },
      });
      expect(result.status).toBe('error');
      expect(new Set(calls).size).toBe(calls.length);
      expect(records().filter((row) => row.method === 'turn/start')).toHaveLength(1);
      if (mode === 'agent-exit-after-write') expect(calls).toEqual(['call-1', 'call-2']);
    }
  });
  it('interrupts cancellation and suppresses a late host response without replay', async () => {
    const { runtime, records } = setup('agent-normal');
    const controller = new AbortController();
    let release!: () => void;
    let toolSignal: AbortSignal | undefined;
    const onToolCall = vi.fn(async (_call, signal: AbortSignal) => {
      toolSignal = signal;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { success: true, text: 'late saved result' };
    });
    const result = runtime.executeAgent(connection, agentRequest(), {
      signal: controller.signal,
      onToolCall,
    });
    await eventually(() => expect(onToolCall).toHaveBeenCalledTimes(1));
    controller.abort();
    expect(await result).toMatchObject({ status: 'cancelled' });
    expect(toolSignal?.aborted).toBe(true);
    release();
    await Promise.resolve();
    expect(records().filter((row) => row.method === 'turn/interrupt')).toHaveLength(1);
    expect(records().filter((row) => row.id === 'tool-1')).toHaveLength(0);
  });
  it('retains a thrown host error without requesting another model turn', async () => {
    const { runtime, records } = setup('agent-normal');
    expect(
      await runtime.executeAgent(connection, agentRequest(), {
        signal: new AbortController().signal,
        onToolCall: async () => {
          throw new ProviderContractError('WRITE_OUTCOME_UNKNOWN');
        },
      })
    ).toMatchObject({ status: 'error', error: { code: 'WRITE_OUTCOME_UNKNOWN' } });
    expect(records().filter((row) => row.method === 'turn/start')).toHaveLength(1);
  });
  it('reserves bounded child capacity for two native parents and cancels a waiting child', async () => {
    const { runtime } = setup('agent-normal');
    const parents = [new AbortController(), new AbortController()];
    const childResults: ProviderResult[] = [];
    const onChildWire = vi.fn();
    const onOrdinaryWire = vi.fn();
    let arrivals = 0;
    let waitingParent: AbortController | undefined;
    let releaseParents!: () => void;
    const bothParents = new Promise<void>((resolve) => {
      releaseParents = resolve;
    });
    let releaseChild!: () => void;
    const firstChildGate = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    let childRequests = 0;
    const executions = parents.map((controller) =>
      runtime.executeAgent(connection, agentRequest(), {
        signal: controller.signal,
        timeoutMs: 10_000,
        onToolCall: async (call, signal) => {
          if (call.callId === 'call-1') {
            if (++arrivals === 2) releaseParents();
            await bothParents;
            if (++childRequests === 2) waitingParent = controller;
            const child = await runtime.execute(connection, request(), {
              signal,
              timeoutMs: 5000,
              onWire: onChildWire,
              beforeTurn: () => (onChildWire.mock.calls.length === 1 ? firstChildGate : undefined),
            });
            childResults.push(child);
            if (child.status !== 'completed') throw new Error('Nested child failed');
          }
          return { success: true, text: 'Synthetic child finished.' };
        },
      })
    );
    await eventually(() => {
      expect(childRequests).toBe(2);
      expect(onChildWire).toHaveBeenCalledTimes(1);
    });
    const ordinary = runtime.execute(connection, request(), {
      signal: new AbortController().signal,
      timeoutMs: 5000,
      onWire: onOrdinaryWire,
    });
    expect(onOrdinaryWire).not.toHaveBeenCalled();
    waitingParent!.abort();
    await eventually(() => expect(childResults).toHaveLength(1));
    expect(childResults[0].status).toBe('cancelled');
    expect(onChildWire).toHaveBeenCalledTimes(1);
    releaseChild();
    const results = await Promise.all(executions);
    expect(results.map((result) => result.status).sort()).toEqual(['cancelled', 'completed']);
    expect(childResults.map((result) => result.status).sort()).toEqual(['cancelled', 'completed']);
    expect(await ordinary).toMatchObject({ status: 'completed', text: 'A synthetic scene.' });
    expect(onChildWire).toHaveBeenCalledTimes(1);
  });
  it('starts disabled without creating credentials and rejects shell wrapper configuration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-codex-runtime-test-'));
    roots.push(dir);
    const runtime = new CodexRuntime(join(dir, 'db'));
    instances.push(runtime);
    expect(await runtime.status()).toMatchObject({
      available: false,
      authenticated: false,
      error: 'CODEX_DISABLED',
    });
    expect(existsSync(join(dir, 'db.codex'))).toBe(false);
    expect(() => codexExecutable('codex --dangerously-bypass-approvals-and-sandbox')).toThrow(
      'CODEX_EXECUTABLE_INVALID'
    );
    expect(() => codexExecutable(resolve('codex.cmd'))).toThrow('CODEX_EXECUTABLE_INVALID');
    const env = codexEnvironment(resolve(dir, 'home'), dir, {
      PATH: 'synthetic',
      OPENAI_API_KEY: 'secret',
      UIMORI_PROVIDER_CUSTOM: 'secret',
      CODEX_HOME: 'personal-home',
      NODE_OPTIONS: '--require secret.js',
    });
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
    expect(env).not.toHaveProperty('UIMORI_PROVIDER_CUSTOM');
    expect(env).not.toHaveProperty('NODE_OPTIONS');
    expect(env.CODEX_HOME).toBe(resolve(dir, 'home'));
    expect(env.HOME).toBe(resolve(dir, 'home'));
  });
  it('checks the required protocol version before starting or authorizing work', async () => {
    const { runtime, records } = setup('normal', { UIMORI_CODEX_FIXTURE_VERSION: '0.152.0' });
    expect(await runtime.status()).toMatchObject({
      available: false,
      error: 'CODEX_VERSION_UNSUPPORTED',
    });
    expect(records()).toEqual([]);
  });
  it('exposes subscription metadata and catalog without identities, credentials or a model turn', async () => {
    const { runtime, records } = setup();
    const status = await runtime.status();
    expect(status).toMatchObject({
      available: true,
      authenticated: true,
      authMode: 'chatgpt',
      planType: 'plus',
      limits: [{ usedPercent: 12, windowDurationMins: 300 }],
      credits: null,
    });
    expect(JSON.stringify(status)).not.toMatch(/synthetic@example|SECRET|auth\.json/);
    expect(await runtime.catalog()).toMatchObject([
      { id: 'gpt-5.4', capabilities: { tools: null, structuredOutput: null }, priceRevision: null },
    ]);
    expect(records().some((row) => row.method === 'turn/start')).toBe(false);
    expect((await runtime.logout()).authenticated).toBe(false);
  });
  it('delegates device login to Codex and cancels it without accepting a token', async () => {
    const { runtime, records } = setup('logged-out');
    expect(await runtime.status()).toMatchObject({
      available: true,
      authenticated: false,
      login: null,
    });
    expect((await runtime.login()).login).toEqual({
      id: 'fixture-login',
      verificationUrl: 'https://auth.openai.com/codex/device',
      userCode: 'TEST-1234',
    });
    expect(records().find((row) => row.method === 'account/login/start').params).toEqual({
      type: 'chatgptDeviceCode',
    });
    expect((await runtime.cancelLogin()).login).toBeNull();
    expect(records().filter((row) => row.method === 'account/login/cancel')).toHaveLength(1);
  });
  it('does not offer an arbitrary provider login URL or fall back to API authentication', async () => {
    const bad = setup('logged-out', {
      UIMORI_CODEX_FIXTURE_LOGIN_URL: 'https://example.invalid/steal',
    });
    await expect(bad.runtime.login()).rejects.toThrow('CODEX_INVALID_LOGIN');
    expect((await bad.runtime.status()).login).toBeNull();
    const api = setup('api-key');
    expect(await api.runtime.status()).toMatchObject({
      authenticated: false,
      authMode: 'apikey',
      error: 'CODEX_SUBSCRIPTION_REQUIRED',
    });
    const onWire = vi.fn();
    expect(
      await api.runtime.execute(connection, request(), {
        signal: new AbortController().signal,

        onWire,
      })
    ).toMatchObject({ status: 'error', error: { code: 'CODEX_LOGIN_REQUIRED' } });
    expect(onWire).not.toHaveBeenCalled();
    expect(api.records().some((row) => row.method === 'turn/start')).toBe(false);
  });
  it('records native utility availability before any turn while preserving the host environment boundary', async () => {
    const { runtime, records } = setup();
    let wire: WireRecord | undefined;
    const result = await runtime.execute(connection, request(), {
      signal: new AbortController().signal,

      onWire: (value) => {
        expect(
          records().some((row) => row.method === 'thread/start' || row.method === 'turn/start')
        ).toBe(false);
        wire = value;
      },
    });
    expect(result).toMatchObject({
      status: 'completed',
      text: 'A synthetic scene.',
      opaqueState: null,
      usage: { inputTokens: 100, outputTokens: 30, costUsd: null, raw: { modelCalls: null } },
    });
    expect(wire).toMatchObject({
      method: 'RPC',
      url: 'codex://local',
      headers: {},
      body: {
        method: 'turn/start',
        environmentAccess: false,
        builtinTools: { codeMode: true, webSearch: 'cached' },
      },
    });
    const start = records().find((row) => row.method === 'thread/start').params;
    expect(start.baseInstructions).toBe(TEXT_BASE_INSTRUCTIONS);
    expect(wire?.body).toMatchObject({ baseInstructions: TEXT_BASE_INSTRUCTIONS });
    expect(start).toMatchObject({
      environments: [],
      selectedCapabilityRoots: [],
      ephemeral: true,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      config: {
        web_search: 'cached',
        'features.code_mode': true,
        'code_mode.excluded_tool_namespaces': ['functions'],
        'features.shell_tool': false,
        'features.js_repl': false,
        'features.apps': false,
        'features.request_permissions': false,
      },
    });
    expect(records().find((row) => row.method === 'turn/start').params).toMatchObject({
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    });
    expect(Object.keys(start.config).some((key) => key.startsWith('model_providers.openai.'))).toBe(
      false
    );
    expect(records().filter((row) => row.method === 'turn/start')).toHaveLength(1);
    expect(JSON.stringify(wire)).not.toMatch(/fixture-thread|auth\.json|synthetic@example/);
  });
  it('sends helper base instructions in the thread request and records the same prefix', async () => {
    const { runtime, records } = setup();
    const helper = { ...request(), role: 'helper' as const };
    const built = buildCodexTurn(helper);
    let wire: WireRecord | undefined;
    const result = await runtime.execute(connection, helper, {
      signal: new AbortController().signal,
      onWire: (value) => {
        wire = value;
      },
    });
    expect(result.status).toBe('completed');
    const start = records().find((row) => row.method === 'thread/start').params;
    expect(start.baseInstructions).toBe(built.baseInstructions);
    expect(start.config.web_search).toBe('live');
    expect(start.developerInstructions).toBe(built.developerInstructions);
    expect(wire?.body).toMatchObject({
      baseInstructions: built.baseInstructions,
      builtinTools: { webSearch: 'live' },
    });
    expect(wire?.stablePrefixSha256).toBe(
      createHash('sha256')
        .update(JSON.stringify([built.baseInstructions, built.developerInstructions]))
        .digest('hex')
    );
  });
  it.each([false, true])(
    'retains token details with the accounting basis for session=%s',
    async (reusable) => {
      const { runtime } = setup();
      const session = reusable ? runtime.createSession(connection) : undefined;
      const onNotification = CodexProcess.prototype.onNotification;
      const intercept = vi
        .spyOn(CodexProcess.prototype, 'onNotification')
        .mockImplementation(function (this: CodexProcess, listener) {
          return onNotification.call(this, (method, params) => {
            if (method !== 'thread/tokenUsage/updated') return listener(method, params);
            const event = params as { threadId: string; turnId: string };
            listener(method, {
              ...event,
              tokenUsage: {
                total: {
                  totalTokens: 130,
                  inputTokens: 100,
                  cachedInputTokens: 40,
                  cacheWriteInputTokens: 6,
                  outputTokens: 30,
                  reasoningOutputTokens: 12,
                },
                last: { inputTokens: 50, cachedInputTokens: 30, outputTokens: 10 },
              },
            });
          });
        });
      try {
        const options = { signal: new AbortController().signal };
        const result = session
          ? await session.execute(request(), options)
          : await runtime.execute(connection, request(), options);
        expect(result.usage).toMatchObject({
          inputTokens: reusable ? 50 : 100,
          outputTokens: reusable ? 10 : 30,
        });
        expect(result.usage.raw).toEqual({
          kind: 'codex-agent-turn',
          modelCalls: null,
          tokenUsageBasis: reusable ? 'last' : 'total',
          tokenUsage: {
            total: {
              totalTokens: 130,
              inputTokens: 100,
              cachedInputTokens: 40,
              cacheWriteInputTokens: 6,
              outputTokens: 30,
              reasoningOutputTokens: 12,
            },
            last: { inputTokens: 50, cachedInputTokens: 30, outputTokens: 10 },
          },
        });
      } finally {
        intercept.mockRestore();
        await session?.close();
      }
    }
  );
  it('does not execute when durable attempt recording fails', async () => {
    const { runtime, records } = setup();
    const result = await runtime.execute(connection, request(), {
      signal: new AbortController().signal,

      onWire: () => {
        throw new ProviderContractError('RECORDING_FAILED');
      },
    });
    expect(result).toMatchObject({ status: 'error', error: { code: 'RECORDING_FAILED' } });
    expect(records().some((row) => row.method === 'turn/start')).toBe(false);
  });
  describe('native agent turns through the provider runtime', () => {
    function agentRuntime() {
      const { runtime, records, dir } = setup('agent-normal');
      const store = new Store(join(dir, 'app.sqlite'));
      stores.push(store);
      const stored = store.product.connection({
        title: 'Codex',
        protocol: 'codex-app-server-v1',
        endpoint: 'codex://local',
        enabled: true,
      });
      const providers = createProviderRuntime(store, {
        dbPath: join(dir, 'db.sqlite'),
        codexRuntime: runtime,
      });
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      return {
        records,
        faultLines: () =>
          stderr.mock.calls.filter(([line]) => String(line).startsWith('PROVIDER_CALL_FAULT ')),
        execute: (options: Partial<CodexAgentExecutionOptions>) =>
          providers.executeCodexAgent({ ...connection, id: stored.id }, agentRequest(), {
            signal: new AbortController().signal,
            onToolCall: async () => ({ success: true, text: 'host result' }),
            ...options,
          }),
      };
    }
    it('finishes the turn with its full text when the progress listener throws', async () => {
      const agent = agentRuntime();
      const delivered: unknown[] = [];
      const result = await agent.execute({
        onProgress: (progress) => {
          delivered.push(progress);
          throw new Error('listener failed');
        },
      });
      expect(result).toMatchObject({ status: 'completed', text: 'Saved the draft.' });
      expect(delivered).toEqual([{ text: 'Saved ', offset: 6 }]);
      expect(result.faults).toEqual([{ source: 'onProgress', label: expect.any(String) }]);
      expect(agent.faultLines()).toHaveLength(1);
      expect(agent.records().filter((row) => row.method === 'turn/start')).toHaveLength(1);
    });
    it('starts no turn and reports an internal fault when attempt recording throws', async () => {
      const agent = agentRuntime();
      const result = await agent.execute({
        onWire: () => {
          throw new Error('attempt bookkeeping failed');
        },
      });
      expect(result).toMatchObject({ status: 'error', error: { code: INTERNAL_FAULT } });
      expect(result.faults).toEqual([{ source: 'onWire', label: expect.any(String) }]);
      expect(agent.records().some((row) => row.method === 'turn/start')).toBe(false);
    });
  });
  it('rechecks host authority after thread setup and before starting the model turn', async () => {
    const { runtime, records } = setup();
    const result = await runtime.execute(connection, request(), {
      signal: new AbortController().signal,

      beforeTurn: () => {
        throw new ProviderContractError('CONNECTION_NOT_AUTHORIZED');
      },
    });
    expect(result).toMatchObject({ status: 'error', error: { code: 'CONNECTION_NOT_AUTHORIZED' } });
    expect(records().filter((row) => row.method === 'thread/start')).toHaveLength(1);
    expect(records().some((row) => row.method === 'turn/start')).toBe(false);
  });
  it.each(['turn-hang', 'init-timeout'])(
    'bounds %s and never replays a possibly executing request',
    async (mode) => {
      const { runtime, records } = setup(mode);
      const result = await runtime.execute(connection, request(), {
        signal: new AbortController().signal,

        timeoutMs: 500,
      });
      expect(result).toMatchObject({ status: 'error', error: { code: 'TIMEOUT' } });
      expect(records().filter((row) => row.method === 'turn/start').length).toBeLessThanOrEqual(1);
    }
  );
  it.each([
    ['builtin', 'CODEX_TOOL_NOT_ALLOWED'],
    ['approval-during-turn', 'CODEX_TOOL_NOT_ALLOWED'],
    ['native-without-final', 'CODEX_INVALID_OUTPUT'],
    ['turn-exit', 'CODEX_EXECUTION_INTERRUPTED'],
    ['wrong-model', 'CODEX_INVALID_THREAD'],
  ])('rejects %s without adopting a result or exposing diagnostics', async (mode, code) => {
    const { runtime, records } = setup(mode);
    const result = await runtime.execute(connection, request(), {
      signal: new AbortController().signal,

      timeoutMs: 5000,
    });
    expect(result).toMatchObject({ status: 'error', text: '', error: { code } });
    expect(JSON.stringify(result)).not.toContain('SECRET_AUTH_TOKEN');
    expect(records().filter((row) => row.method === 'turn/start').length).toBeLessThanOrEqual(1);
  });
  it.each(['native-tools', 'phase-less-final'])(
    'accepts %s while keeping intermediate messages and native tool output out of the result',
    async (mode) => {
      const { runtime, records } = setup(mode);
      const result = await runtime.execute(connection, request(), {
        signal: new AbortController().signal,
      });
      expect(result).toMatchObject({
        status: 'completed',
        text: 'A synthetic scene.',
        toolCalls: [],
      });
      expect(JSON.stringify(result)).not.toContain('INTERNAL_');
      if (mode === 'native-tools') {
        expect(result.usage.raw).toMatchObject({
          nativeActivity: {
            items: [
              {
                id: 'native-search',
                type: 'webSearch',
                status: 'completed',
                elapsedMs: expect.any(Number),
              },
              { id: 'native-output', type: 'functionCallOutput', status: 'completed' },
              { id: 'native-plan', type: 'plan', status: 'completed' },
            ],
            contextCompactions: [
              { id: 'native-compaction', type: 'contextCompaction', status: 'completed' },
            ],
            omittedItems: 0,
            omittedContextCompactions: 0,
          },
        });
      }
      expect(records().filter((row) => row.method === 'turn/start')).toHaveLength(1);
    }
  );
  it('accepts completion before the turn-start acknowledgement without losing or duplicating the result', async () => {
    const { runtime } = setup('early-completion');
    expect(
      await runtime.execute(connection, request(), {
        signal: new AbortController().signal,
      })
    ).toMatchObject({ status: 'completed', text: 'A synthetic scene.' });
  });
  it('cancels a waiting execution without an attempt and keeps independent turns isolated', async () => {
    const { runtime, records } = setup('turn-hang', {}, 1);
    const first = new AbortController(),
      second = new AbortController(),
      onSecondWire = vi.fn();
    const a = runtime.execute(connection, request(), {
      signal: first.signal,

      timeoutMs: 5000,
    });
    await eventually(() => expect(records().some((row) => row.method === 'turn/start')).toBe(true));
    const b = runtime.execute(connection, request(), {
      signal: second.signal,

      timeoutMs: 5000,
      onWire: onSecondWire,
    });
    second.abort();
    expect(await b).toMatchObject({ status: 'cancelled' });
    expect(onSecondWire).not.toHaveBeenCalled();
    first.abort();
    expect(await a).toMatchObject({ status: 'cancelled' });
    expect(records().filter((row) => row.method === 'turn/start')).toHaveLength(1);
  });
  it('closes during installation and initialization without leaving a usable manager', async () => {
    const first = setup();
    const pending = first.runtime.status();
    await first.runtime.close();
    expect(await pending).toMatchObject({ available: false, error: 'CODEX_CLOSED' });
    expect(first.records()).toEqual([]);
    const second = setup('init-timeout');
    const initializing = second.runtime.status();
    await eventually(() =>
      expect(second.records().some((row) => row.method === 'initialize')).toBe(true)
    );
    await second.runtime.close();
    expect(await initializing).toMatchObject({ available: false, error: 'CODEX_CLOSED' });
    expect(await second.runtime.status()).toMatchObject({
      available: false,
      error: 'CODEX_CLOSED',
    });
  });
});

it('illustration text requests disable native search and code in both the descriptor and actual thread config', async () => {
  const { runtime, records } = setup();
  const wires: WireRecord[] = [];
  const result = await runtime.execute(
    connection,
    { ...request(), role: 'illustration' },
    {
      signal: new AbortController().signal,
      onWire: (wire) => {
        wires.push(wire);
      },
    }
  );
  expect(result.status).toBe('completed');
  expect(wires[0].body).toMatchObject({ builtinTools: { codeMode: false, webSearch: 'disabled' } });
  expect(records().find((row) => row.method === 'thread/start').params.config).toMatchObject({
    web_search: 'disabled',
    'features.code_mode': false,
    'features.image_generation': false,
  });
});

describe('explicit reusable sessions', () => {
  it('reuses one isolated thread for consecutive turns and closes explicitly', async () => {
    const { runtime, records } = setup();
    const session = runtime.createSession(connection);
    const options = { signal: new AbortController().signal };
    expect((await session.execute(request(), options)).status).toBe('completed');
    expect((await session.execute(request(), options)).status).toBe('completed');
    expect(records().filter((row) => row.method === 'thread/start')).toHaveLength(1);
    expect(records().filter((row) => row.method === 'turn/start')).toHaveLength(2);
    await session.close();
    expect((await session.execute(request(), options)).error?.code).toBe('CODEX_SESSION_CLOSED');
    expect((await runtime.execute(connection, request(), options)).status).toBe('completed');
    expect(records().filter((row) => row.method === 'thread/start')).toHaveLength(2);
  });

  it('pins model and instructions and never silently starts another thread', async () => {
    const { runtime, records } = setup();
    const session = runtime.createSession(connection);
    const options = { signal: new AbortController().signal };
    await session.execute(request(), options);
    const changed = request();
    changed.modelId = 'another-model';
    expect((await session.execute(changed, options)).error?.code).toBe('CODEX_SESSION_MISMATCH');
    expect(records().filter((row) => row.method === 'turn/start')).toHaveLength(1);
    await session.close();
  });

  it('rejects concurrent turns and invalidates a cancelled active conversation', async () => {
    const { runtime, records } = setup('turn-hang');
    const session = runtime.createSession(connection);
    const controller = new AbortController();
    const active = session.execute(request(), { signal: controller.signal });
    await eventually(() => expect(records().some((row) => row.method === 'turn/start')).toBe(true));
    expect(
      (await session.execute(request(), { signal: new AbortController().signal })).error?.code
    ).toBe('CODEX_SESSION_BUSY');
    controller.abort();
    expect((await active).status).toBe('cancelled');
    expect(
      (await session.execute(request(), { signal: new AbortController().signal })).error?.code
    ).toBe('CODEX_SESSION_CLOSED');
  });

  it('counts host tool responses when admitting another native turn', async () => {
    const { runtime, records } = setup('agent-tools');
    const session = runtime.createSession(connection);
    const limited = {
      ...agentRequest(),
      contextBudget: { inputTokenLimit: 8192, estimator: 'o200k_base-v1' as const },
    };
    const options = {
      signal: new AbortController().signal,
      onToolCall: async () => ({ success: true, text: 'large tool response '.repeat(10000) }),
    };
    expect((await session.executeAgent(limited, options)).status).toBe('completed');
    expect((await session.executeAgent(limited, options)).error?.code).toBe('CODEX_SESSION_FULL');
    expect(records().filter((row) => row.method === 'turn/start')).toHaveLength(1);
    await session.close();
  });

  it('uses provider-reported context and refuses unmeasured native tool history', async () => {
    for (const extra of [
      { UIMORI_CODEX_FIXTURE_INPUT_TOKENS: '9000' },
      { UIMORI_CODEX_FIXTURE_NO_USAGE: '1' },
    ]) {
      const { runtime, records } = setup('native-tools', extra);
      const session = runtime.createSession(connection);
      const limited = {
        ...request(),
        contextBudget: { inputTokenLimit: 8192, estimator: 'o200k_base-v1' as const },
      };
      const options = { signal: new AbortController().signal };
      expect((await session.execute(limited, options)).status).toBe('completed');
      expect((await session.execute(limited, options)).error?.code).toBe('CODEX_SESSION_FULL');
      expect(records().filter((row) => row.method === 'turn/start')).toHaveLength(1);
      await session.close();
    }
  });

  it('invalidates uncertain timed out sessions', async () => {
    const { runtime } = setup('turn-hang');
    const session = runtime.createSession(connection);
    const options = { signal: new AbortController().signal, timeoutMs: 100 };
    expect((await session.execute(request(), options)).error?.code).toBe('TIMEOUT');
    expect((await session.execute(request(), options)).error?.code).toBe('CODEX_SESSION_CLOSED');
  });

  it('skips pruneStaleSessions while a turn is occupied and safely removes only stale files and empty dirs when idle', async () => {
    const { runtime, records, dir } = setup('turn-hang');
    const codexHome = `${join(dir, 'db.sqlite')}.codex`;
    const staleDir = join(codexHome, 'generated_images', 'old-sub');
    const activeDir = join(codexHome, '.tmp', 'active-sub');
    mkdirSync(staleDir, { recursive: true });
    mkdirSync(activeDir, { recursive: true });
    const staleFile = join(staleDir, 'old.png');
    const freshFile = join(activeDir, 'fresh.tmp');
    const cacheDir = join(codexHome, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    const bigCache = join(cacheDir, 'catalog.json');
    const logsDb = join(codexHome, 'logs_2.sqlite');
    writeFileSync(staleFile, 'old');
    writeFileSync(freshFile, 'fresh');
    writeFileSync(bigCache, 'C'.repeat(4096));
    writeFileSync(logsDb, 'L'.repeat(4096));
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(staleFile, twoDaysAgo, twoDaysAgo);

    const session = runtime.createSession(connection);
    const controller = new AbortController();
    const active = session.execute(request(), { signal: controller.signal });
    await eventually(() => expect(records().some((row) => row.method === 'turn/start')).toBe(true));

    await runtime.pruneStaleSessions(7 * 24 * 60 * 60 * 1000, 24 * 60 * 60 * 1000, {
      maxCacheBytes: 1024,
      maxLogSqliteBytes: 1024,
    });
    expect(existsSync(staleFile)).toBe(true);
    expect(existsSync(bigCache)).toBe(true);
    expect(existsSync(logsDb)).toBe(true);

    controller.abort();
    await active;
    await runtime.pruneStaleSessions(7 * 24 * 60 * 60 * 1000, 24 * 60 * 60 * 1000, {
      maxCacheBytes: 1024,
      maxLogSqliteBytes: 1024,
    });
    expect(existsSync(staleFile)).toBe(false);
    expect(existsSync(staleDir)).toBe(false);
    expect(existsSync(bigCache)).toBe(false);
    expect(existsSync(logsDb)).toBe(false);
    expect(existsSync(freshFile)).toBe(true);
    expect(existsSync(activeDir)).toBe(true);
  });

  it('prunes oversized codex cache, logs_*.sqlite, tmp, and session files within caps while protecting auth.json, state db, and active turns', async () => {
    const { runtime, dir } = setup('normal');
    const codexHome = `${join(dir, 'db.sqlite')}.codex`;
    const cacheDir = join(codexHome, 'cache', 'remote_plugin_catalog');
    const tmpDir = join(codexHome, 'tmp', 'sub');
    const sessionsDir = join(codexHome, 'sessions', '2026');
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(tmpDir, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });

    const authFile = join(codexHome, 'auth.json');
    const stateDb = join(codexHome, 'state_5.sqlite');
    const modelsCache = join(codexHome, 'models_cache.json');
    writeFileSync(authFile, '{"token":"secret"}');
    writeFileSync(stateDb, 'state-bytes');
    writeFileSync(modelsCache, '{}');

    const oldCatalog = join(cacheDir, 'old-catalog.json');
    const smallFreshCache = join(cacheDir, 'small.json');
    writeFileSync(oldCatalog, 'X'.repeat(4000));
    writeFileSync(smallFreshCache, 'Y'.repeat(500));
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(oldCatalog, oneHourAgo, oneHourAgo);

    const oldTmp = join(tmpDir, 'stale.tmp');
    writeFileSync(oldTmp, 'Z'.repeat(100));
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(oldTmp, twoDaysAgo, twoDaysAgo);

    const oldSess = join(sessionsDir, 'older.jsonl');
    const newSess = join(sessionsDir, 'newer.jsonl');
    writeFileSync(oldSess, 'S'.repeat(2000));
    writeFileSync(newSess, 'N'.repeat(1000));
    utimesSync(oldSess, oneHourAgo, oneHourAgo);

    const logsDb = join(codexHome, 'logs_2.sqlite');
    const logsWal = join(codexHome, 'logs_2.sqlite-wal');
    const logsShm = join(codexHome, 'logs_2.sqlite-shm');
    writeFileSync(logsDb, 'L'.repeat(3000));
    writeFileSync(logsWal, 'W'.repeat(1000));
    writeFileSync(logsShm, 'M'.repeat(256));

    expect((await runtime.status()).available).toBe(true);

    await runtime.pruneStaleSessions(7 * 24 * 60 * 60 * 1000, 24 * 60 * 60 * 1000, {
      maxCacheBytes: 1000,
      maxLogSqliteBytes: 2000,
      maxSessionBytes: 1500,
      maxArtifactBytes: 1000,
    });

    expect(existsSync(authFile)).toBe(true);
    expect(existsSync(stateDb)).toBe(true);
    expect(existsSync(modelsCache)).toBe(true);
    expect(existsSync(oldCatalog)).toBe(false);
    expect(existsSync(smallFreshCache)).toBe(true);
    expect(existsSync(oldTmp)).toBe(false);
    expect(existsSync(tmpDir)).toBe(false);
    expect(existsSync(oldSess)).toBe(false);
    expect(existsSync(newSess)).toBe(true);
    expect(existsSync(logsDb)).toBe(false);
    expect(existsSync(logsWal)).toBe(false);
    expect(existsSync(logsShm)).toBe(false);

    expect((await runtime.status()).available).toBe(true);
  });

  it('disables unused Codex plugin, remote_plugin, memory, and goals features in runtime config', async () => {
    const { runtime, records } = setup('normal');
    expect(
      (await runtime.execute(connection, request(), { signal: new AbortController().signal }))
        .status
    ).toBe('completed');
    const start = records().find((row) => row.method === 'thread/start')?.params;
    expect(start?.config).toMatchObject({
      'features.plugins': false,
      'features.remote_plugin': false,
      'features.plugin_sharing': false,
      'features.tool_suggest': false,
      'features.memories': false,
      'features.goals': false,
    });
  });

  it('rejects oversized assembled context before creating session state or spawning a process', async () => {
    const dbPath = join(tmpdir(), `uimori-codex-budget-${randomUUID()}`, 'db.sqlite');
    const runtime = new CodexRuntime(dbPath, {
      enabled: true,
      launch: { command: process.execPath, args: [fixture] },
    });
    const oversized: ProviderRequest = {
      ...request(),
      contextBudget: { inputTokenLimit: 8192, estimator: 'o200k_base-v1' },
      stable: { contract: 'Long synthetic context. 긴 합성 문맥이에요. '.repeat(1600), tools: [] },
    };
    const before = structuredClone(oversized);
    const onWire = vi.fn();
    const beforeTurn = vi.fn();
    try {
      const result = await runtime.execute(connection, oversized, {
        signal: new AbortController().signal,
        onWire,
        beforeTurn,
      });
      expect(result.error?.code).toBe('INPUT_CONTEXT_LIMIT_EXCEEDED');
      expect(onWire).not.toHaveBeenCalled();
      expect(beforeTurn).not.toHaveBeenCalled();
      expect(existsSync(`${dbPath}.codex`)).toBe(false);
      expect(oversized).toEqual(before);
    } finally {
      await runtime.close();
    }
  });
});
