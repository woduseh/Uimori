import { refreshNativeSnapshot } from './fixtures/native-snapshot.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { nativeContent } from './fixtures/native-content.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { injectWithFixtureBot } from './fixtures/chat.js';
import { afterEach, describe, expect, test, vi } from 'vitest';
import Fastify from 'fastify';
import {
  buildMainProviderRequest,
  encodeMainPreview,
  storySubmissionEnabled,
  STORY_SUBMIT_MAX_CHARS,
} from '../server/execution/main-request.js';
import { attachMainHostContext } from '../server/execution/main-host-context.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { promptRoutes } from '../server/library/prompt-routes.js';
import { runMain, type MainHooks } from '../server/execution/model-runner.js';
import { defaultProfile, type ProviderProtocol } from '../core/product.js';
import { sourceHash as memoryHash } from '../core/source-history.js';
import type { RisuPrompt } from '../core/risu-prompt.js';
import type { RunSnapshot, ToolEvent } from '../core/types.js';
import type { Json, ProviderResult, WireRecord } from '../core/transport.js';
import type { Store } from '../server/store.js';
import * as chatVariables from '../server/chat/chat-variables.js';
import * as mainRequest from '../server/execution/main-request.js';
import { ProviderContractError } from '../core/provider-errors.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';
import { buildCodexNativeRequest } from '../core/codex-protocol.js';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import {
  NATIVE_HOST_CONTEXT_ID,
  NATIVE_STATIC_HOST_CONTEXT_ID,
  nativeHostContextText,
  withNativeHostContext,
} from '../core/provider-messages.js';
import { CATALOG_READ_GUIDANCE } from '../core/read-access.js';
import {
  CONTEXT_DERIVED_GUIDANCE,
  CONTEXT_RETRIEVAL_GUIDANCE,
} from '../core/context-summary-policy.js';
import { seedContextPlan } from '../server/story/context-planning.js';
import { mainContextParts } from '../server/story/context-parts.js';
import { parseStoryUi } from '#story-ui';
import { normalizeStoryUiOutput, storyUiPrompt } from '../server/story/story-ui.js';

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const close of closes.splice(0).reverse()) await close();
});
function program(terminal = false, mode = 'fiction'): RisuPrompt {
  return {
    ...nativePrompt('SYNTHETIC_STATIC_PROMPT', {
      customPromptTemplateToggle: 'writing_mode=Mode=text',
      promptTemplate: [
        { type: 'plain', role: 'system', text: 'SYNTHETIC_STATIC_PROMPT' },
        { type: 'cache', role: 'all', depth: 1 },
        { type: 'chat', rangeStart: 0, rangeEnd: 'end' },
      ],
    }),
    ...(terminal ? { execution: { storySubmission: mode === 'fiction' } } : {}),
  };
}
async function snapshot(
  endpoint = 'http://127.0.0.1:19099/v1/responses',
  terminal = false,
  mode = 'fiction'
): Promise<RunSnapshot> {
  const p = program(terminal, mode),
    profile = {
      ...defaultProfile('synthetic-chat'),
      models: {
        main: {
          id: 'model',
          revision: 1,
          title: 'Synthetic',
          connectionId: 'connection',
          connectionRevision: 1,
          modelId: 'gpt-5.6-sol',
          maxOutputTokens: 1024,
          temperature: null,
          connection: {
            id: 'connection',
            revision: 1,
            title: 'Synthetic',
            protocol: 'openai-chat-v1' as ProviderProtocol,
            endpoint,
            enabled: true,
            catalog: [],
            catalogError: null,
          },
        },
      },
      promptPresets: {
        main: {
          id: 'prompt',
          revision: 1,
          title: 'Synthetic',
          role: 'main' as const,
          text: '',
          program: p,
        },
      },
      promptControls: { 'prompt@1': { values: { writing_mode: mode }, combinations: [] } },
    };
  return prepareNativeRisuRun({
    chatId: profile.chatId,
    parentRevision: null,
    settingsRevision: 1,
    settings: { maxCalls: 3 },
    request: 'SYNTHETIC_CURRENT_ONCE',
    history: [],
    resources: [
      {
        id: 'synthetic-reference',
        chatId: profile.chatId,
        revision: 1,
        kind: 'lore',
        title: 'Synthetic reference',
        description: 'Synthetic unread reference',
        text: 'SYNTHETIC_REFERENCE_BODY',
        loading: 'discoverable',
      },
    ],
    logicalHistory: [],
    profile,
  });
}
async function withCompactedScene(work: RunSnapshot): Promise<RunSnapshot> {
  const text = 'SYNTHETIC_COMPACTED_SCENE';
  work.history = [{ revision: 'compacted', text, contentHash: memoryHash(text) }];
  work.parentRevision = 'compacted';
  await refreshNativeSnapshot(work);
  const plan = seedContextPlan(work).contextPlan!;
  work.contextPlan = {
    ...plan,
    status: 'ready',
    compacted: [{ revision: 'compacted', hash: memoryHash(text) }],
    recentSourceRevisions: [],
    summary: 'SYNTHETIC_SUMMARY',
  };
  delete work.promptCompilation;
  return work;
}
test('read tools, catalog and read guidance follow what is left outside the input', async () => {
  const build = async (current: RunSnapshot) => {
    delete current.promptCompilation;
    const { request } = buildMainProviderRequest(current);
    const host = request.prompt!.messages.find((message) => message.id === NATIVE_HOST_CONTEXT_ID)!
      .content[0] as { type: 'text'; text: string };
    return {
      tools: request.stable.tools.map((tool) => tool.name),
      contract: request.stable.contract,
      catalog: (
        JSON.parse(host.text.slice(host.text.indexOf('{'))) as { catalog: { id: string }[] }
      ).catalog,
    };
  };
  const empty = await snapshot();
  empty.resources = [];
  const first = await build(empty);
  expect(first.tools).toEqual([]);
  expect(first.contract).toBe('');

  const pinned = await snapshot();
  pinned.resources = [];
  pinned.profile!.packages = [nativeContent({ name: 'Bot', description: 'SYNTHETIC_BOT' })];
  pinned.profile!.packageAttachments = [{ id: 'synthetic-risu', revision: 1, role: 'bot' }];
  await refreshNativeSnapshot(pinned);
  const delivered = await build(pinned);
  expect(delivered.tools).toEqual([]);
  expect(delivered.contract).not.toContain(CATALOG_READ_GUIDANCE);
  expect(delivered.catalog).toEqual([]);

  const unread = await build(await snapshot());
  expect(unread.tools).toEqual(['knowledge.search', 'knowledge.read']);
  expect(unread.catalog.map((item) => item.id)).toEqual(['synthetic-reference']);
  expect(unread.contract).toContain(CATALOG_READ_GUIDANCE);
  expect(unread.contract).toContain(CONTEXT_RETRIEVAL_GUIDANCE);
  expect(unread.contract).not.toContain(CONTEXT_DERIVED_GUIDANCE);

  const compactedSnap = await withCompactedScene(await snapshot());
  const compacted = await build(compactedSnap);
  expect(compacted.tools).toEqual([
    'knowledge.search',
    'knowledge.read',
    'story.search',
    'story.read',
  ]);
  expect(compacted.contract).toBe(unread.contract);
  expect(JSON.stringify(buildMainProviderRequest(compactedSnap).request.input.source)).toContain(
    CONTEXT_DERIVED_GUIDANCE
  );
});
test('compacted reads stay in reference context, preserving the authored prompt and current request', async () => {
  const work = await snapshot();
  const original = buildMainProviderRequest(work).request;
  const { request } = buildMainProviderRequest(work, {
    completedToolHistory: [
      {
        callId: 'synthetic-lookup',
        name: 'knowledge.read',
        args: { ids: ['synthetic-reference'] },
        denied: false,
        result: {
          kind: 'host-compacted-reads',
          summary: 'SYNTHETIC_COMPACTED_FINDING',
          references: [{ name: 'knowledge.read', args: { ids: ['synthetic-reference'] } }],
        },
      },
    ],
  });
  expect(request.stable).toEqual(original.stable);
  const authored = (input: typeof request) =>
    input.prompt!.messages.filter((m) => m.id !== NATIVE_HOST_CONTEXT_ID);
  expect(authored(request)).toEqual(authored(original));
  const wire = JSON.stringify(encodeMainPreview(request, work.profile!.models.main!).body);
  expect(wire.match(/SYNTHETIC_COMPACTED_FINDING/g)).toHaveLength(1);
  expect(wire.match(/synthetic-lookup/g)).toHaveLength(1);
  expect(wire.indexOf('SYNTHETIC_CURRENT_ONCE')).toBeGreaterThan(
    wire.indexOf('SYNTHETIC_COMPACTED_FINDING')
  );
});
test('a scene is outside the input only while the compiled prompt leaves it out', async () => {
  const work = await snapshot();
  work.resources = [];
  const text = 'SYNTHETIC_RECENT_SCENE';
  work.history = [{ revision: 'recent', text, contentHash: memoryHash(text) }];
  work.logicalHistory = [
    {
      id: 'source:recent',
      role: 'assistant',
      text,
      sourceRevision: 'recent',
      sourceHash: memoryHash(text),
    },
  ];
  work.parentRevision = 'recent';
  await refreshNativeSnapshot(work);
  const tools = (current: RunSnapshot) =>
    buildMainProviderRequest(current).request.stable.tools.map((tool) => tool.name);
  expect(tools(compileSnapshotPrompt(work))).toEqual([]);
  const ranged = structuredClone(work);
  ranged.profile!.promptPresets!.main!.program = nativePrompt('NO_HISTORY', {
    customPromptTemplateToggle: 'writing_mode=Mode=text',
    promptTemplate: [
      { type: 'plain', role: 'system', text: 'NO_HISTORY' },
      { type: 'chat', rangeStart: 1, rangeEnd: 'end' },
    ],
  });
  await refreshNativeSnapshot(ranged);
  expect(tools(compileSnapshotPrompt(ranged))).toEqual(['story.search', 'story.read']);
  const hidden = structuredClone(work);
  hidden.history[0] = { ...hidden.history[0]!, sceneContext: { sceneEnabled: false } } as never;
  hidden.logicalHistory = [];
  await refreshNativeSnapshot(hidden);
  expect(tools(compileSnapshotPrompt(hidden))).toEqual([]);
});
test('Story UI guidance is an opted-in execution contract, not reference-data instructions', async () => {
  const uiPrompt = storyUiPrompt();
  const off = await snapshot();
  expect(buildMainProviderRequest(off).request.stable.contract).not.toContain(uiPrompt);
  const enabled = await snapshot();
  enabled.settings.storyUi = true;
  delete enabled.promptCompilation;
  enabled.storyUiAction = {
    sourceRevision: 'source',
    sourceHash: 'a'.repeat(64),
    blockId: 'story-ui-0',
    surfaceId: 'main',
    name: 'reply',
    context: { text: 'See you soon' },
    mode: 'short',
  };
  const { request } = buildMainProviderRequest(enabled);
  expect(request.stable.contract).toContain(uiPrompt);
  expect(request.stable.contract).not.toContain('Short UI interaction');
  expect(JSON.stringify(request.input.source)).toContain('Short UI interaction');
  expect(JSON.stringify(request.input.source)).not.toContain(uiPrompt);
  const wire = encodeMainPreview(request, enabled.profile!.models.main!);
  expect(JSON.stringify(wire.body)).toContain('# Story interface');
});

test('the writing prompt offers prose-only scenes and shows valid optional Story UI examples', () => {
  const prompt = storyUiPrompt();
  expect(prompt).toContain('entirely in prose');
  expect(prompt).toContain('with or without choices');
  const examples = prompt.match(/^<a2ui>\n[\s\S]*?^<\/a2ui>$/gm) ?? [];
  expect(examples.length).toBeGreaterThan(0);
  for (const example of examples)
    expect(parseStoryUi(normalizeStoryUiOutput(example))[0].kind).toBe('ui');
});

test('the transmitted history, pins and action share one complete copy of each Story UI layout', async () => {
  const work = await snapshot();
  work.settings.storyUi = true;
  const text = normalizeStoryUiOutput(`<a2ui>
$/_uimori/pin = "status"
root = Button(Text("SYNTHETIC_STATUS"), action=Event("roll", {sides: 20, count: 1}))
</a2ui>

<a2ui>
root = Button(Text("SYNTHETIC_REPLY"), action=Event("reply"))
</a2ui>`);
  const blocks = parseStoryUi(text).filter((part) => part.kind === 'ui');
  expect(blocks).toHaveLength(2);
  const sourceHash = memoryHash(text);
  work.parentRevision = 'recent';
  work.history = [{ revision: 'recent', text, contentHash: sourceHash }];
  work.logicalHistory = [
    { id: 'source:recent', role: 'assistant', text, sourceRevision: 'recent', sourceHash },
  ];
  await refreshNativeSnapshot(work);
  const send = (current: RunSnapshot) => {
    const { request } = buildMainProviderRequest(current);
    const wire = JSON.stringify(encodeMainPreview(request, current.profile!.models.main!).body);
    return { wire, source: request.input.source };
  };
  expect(send(work).wire.match(/SYNTHETIC_STATUS/g)).toHaveLength(1);
  work.storyUiAction = {
    sourceRevision: 'recent',
    sourceHash,
    blockId: blocks[0].id,
    surfaceId: 'main',
    name: 'roll',
    mode: 'short',
    context: { sides: 20, count: 1 },
    roll: { sides: 20, results: [17] },
  };
  const clicked = send(work);
  expect(clicked.wire.match(/SYNTHETIC_STATUS/g)).toHaveLength(1);
  expect(clicked.source).toMatchObject({
    storyUi: {
      referenceLayout: 'storyUi.pinned.status',
      submittedAction: {
        name: 'roll',
        context: { sides: 20, count: 1 },
        roll: { sides: 20, results: [17] },
      },
    },
  });
  const changed = compileSnapshotPrompt(work);
  const scene = changed.promptCompilation!.messages.find(
    (m) => m.provenance.sourceRevision === 'recent'
  )!;
  scene.content = [{ type: 'text', text: 'Only a fragment of this scene remains.' }];
  const partial = send(changed);
  expect(partial.wire.match(/SYNTHETIC_STATUS/g)).toHaveLength(1);
  expect(partial.source).toMatchObject({ storyUi: { pinned: { status: blocks[0].expression } } });
  work.storyUiAction = {
    sourceRevision: 'recent',
    sourceHash,
    blockId: blocks[1].id,
    surfaceId: 'main',
    name: 'reply',
    mode: 'continue',
    context: {},
  };
  const reply = send(work);
  expect(reply.wire.match(/SYNTHETIC_REPLY/g)).toHaveLength(1);
  expect(reply.source).toMatchObject({
    storyUi: { referenceLayout: expect.stringContaining('block 2') },
  });
  const shortened = compileSnapshotPrompt(work);
  shortened.promptCompilation!.messages.find(
    (m) => m.provenance.sourceRevision === 'recent'
  )!.content = [{ type: 'text', text: blocks[1].expression }];
  expect(send(shortened).source).toMatchObject({
    storyUi: {
      pinned: { status: blocks[0].expression },
      referenceLayout: expect.stringContaining('block 1'),
    },
  });
  work.profile!.promptPresets!.main!.program = nativePrompt('ONLY_CURRENT', {
    customPromptTemplateToggle: 'writing_mode=Mode=text',
    promptTemplate: [{ type: 'chat', rangeStart: -1, rangeEnd: 'end' }],
  });
  await refreshNativeSnapshot(work);
  expect(send(work).source).toMatchObject({
    storyUi: { pinned: { status: blocks[0].expression }, referenceLayout: blocks[1].expression },
  });
  work.history[0].sceneContext = {
    revision: 1,
    sceneEnabled: false,
    requestEnabled: false,
    requestText: null,
  };
  work.logicalHistory = [];
  await refreshNativeSnapshot(work);
  expect(send(work).wire).not.toMatch(/SYNTHETIC_(STATUS|REPLY)/);
});

test('mainContextParts does not double-count storyGuide inside appInstructions', async () => {
  const base = await snapshot();
  delete base.promptCompilation;
  const withoutGuide = buildMainProviderRequest(base);
  const partsWithout = mainContextParts(withoutGuide.snapshot, withoutGuide.request, 50_000)!;

  const withGuide = await snapshot();
  delete withGuide.promptCompilation;
  withGuide.storyGuide = {
    revision: 1,
    config: {
      enabled: true,
      work: 'Test',
      reference: '',
      position: '',
      followCanon: false,
      webSearch: false,
    },
    brief: {
      fingerprint: 'a'.repeat(64),
      text: '원작 참고 브리프 '.repeat(200),
      createdAt: '2026-11-29T00:00:00Z',
      parentRevision: null,
      configRevision: 1,
      modelTitle: 'Test',
    },
  };
  const builtWithGuide = buildMainProviderRequest(withGuide);
  const partsWith = mainContextParts(builtWithGuide.snapshot, builtWithGuide.request, 50_000)!;

  expect(partsWith.storyGuide).toBeGreaterThan(200);
  expect((partsWith.appInstructions ?? 0) - (partsWithout.appInstructions ?? 0)).toBeLessThan(150);
});

test('skill tools are offered only when the approved scope contains a skill', async () => {
  const resource = (kind: 'lore' | 'skill') => ({
    id: `synthetic-${kind}`,
    chatId: 'synthetic-chat',
    kind,
    revision: 1,
    title: `Synthetic ${kind}`,
    description: `A ${kind} entry`,
    text: `The ${kind} text.`,
  });
  const build = async (kinds: ('lore' | 'skill')[]) => {
    const current = await snapshot();
    current.resources = kinds.map(resource);
    delete current.promptCompilation;
    return buildMainProviderRequest(current);
  };
  const names = (request: { stable: { tools: { name: string }[] } }) =>
    request.stable.tools.map((tool) => tool.name);
  const withSkill = await build(['lore', 'skill']);
  const withoutSkill = await build(['lore']);
  expect(names(withSkill.request)).toEqual(
    expect.arrayContaining(['knowledge.search', 'skills.list', 'skills.load'])
  );
  expect(names(withoutSkill.request)).toEqual(
    names(withSkill.request).filter((name) => !name.startsWith('skills.'))
  );
  expect(withoutSkill.input.tools).not.toContain('skills.list');
  expect(JSON.stringify(withoutSkill.request)).not.toContain('skills.');
});

function hooks(_origin: string) {
  const events: ToolEvent[] = [],
    attempts: WireRecord[] = [],
    finished: ProviderResult[] = [];
  const value: MainHooks = {
    signal: new AbortController().signal,

    authorize: (connection) => connection,
    onInput: () => {},
    onToolEvent: (event) => {
      events.push(event);
    },
    onAttemptStart: (wire) => {
      attempts.push(wire);
      return `attempt-${attempts.length}`;
    },
    onAttemptFinish: (_id, result) => {
      finished.push(result);
    },
  };
  return { value, events, attempts, finished };
}
const complete = (text: string): Json => ({
  id: 'response-synthetic',
  choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});
const toolOutput = (
  body: Record<string, any>,
  name: string,
  content: unknown,
  id = 'Call.Submit'
) => ({
  index: id === 'Call.Read' ? 1 : 0,
  type: 'function',
  id,
  function: {
    name:
      body.tools.find((tool: { function: { name: string } }) =>
        tool.function.name.endsWith(name.replaceAll('.', '_'))
      )?.function.name ?? name,
    arguments: JSON.stringify(typeof content === 'string' ? { content } : content),
  },
});
const toolTurn = (output: Json[]): Json => ({
  id: 'tool-synthetic',
  choices: [
    { index: 0, delta: { role: 'assistant', tool_calls: output }, finish_reason: 'tool_calls' },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});

describe('Exact native main preview and terminal submission (synthetic loopback only)', () => {
  test('a lost upstream response leaves one failed attempt for one POST', async () => {
    const local = await loopbackProvider((_request, response) => {
      response.writeHead(504, { 'retry-after': '0' });
      response.end();
    });
    closes.push(local.close);
    const state = hooks(local.origin);
    const result = await runMain(await snapshot(`${local.origin}/v1`), state.value);
    expect(result).toMatchObject({ status: 'error', error: 'HTTP_504', usage: { modelCalls: 1 } });
    expect(state.attempts).toHaveLength(1);
    expect(state.finished).toMatchObject([{ status: 'error', error: { code: 'HTTP_504' } }]);
    expect(local.requests).toHaveLength(1);
  });

  test('an interrupted refusal delta is not a confirmed refusal eligible for another paid turn', async () => {
    const local = await loopbackProvider((_request, response) =>
      writeSse(response, [{ choices: [{ index: 0, delta: { refusal: 'Incomplete' } }] }])
    );
    closes.push(local.close);
    const state = hooks(local.origin);
    const result = await runMain(await snapshot(`${local.origin}/v1`), state.value);
    expect(result).toMatchObject({ status: 'error', error: 'UNEXPECTED_EOF' });
    expect(local.requests).toHaveLength(1);
  });

  test('Anthropic preview includes the same late-system boundary as the wire encoder without editing the snapshot', async () => {
    const work = await snapshot();
    const target = work.profile!.models.main!;
    target.connection.protocol = 'anthropic-messages-v1';
    target.modelId = 'claude-opus-5-5';
    const risuProgram = work.profile!.promptPresets!.main!.program;
    if ('kind' in risuProgram) throw new Error('expected RisuPrompt');
    risuProgram.nativeRisuPreset.preset.promptTemplate = [
      { type: 'plain', role: 'system', text: 'STABLE_PREFIX' },
      { type: 'cache', role: 'all', depth: 1 },
      { type: 'plain', role: 'user', text: 'CURRENT_NOTE' },
      { type: 'plain', role: 'system', text: 'ACTIVE_CONTROLS' },
      { type: 'plain', role: 'system', text: 'LANGUAGE_SEAL' },
      { type: 'chat', rangeStart: 0, rangeEnd: 'end' },
    ];
    await refreshNativeSnapshot(work);
    const before = structuredClone(work);
    const built = buildMainProviderRequest(work);
    const requestBefore = structuredClone(built.request);
    const preview = encodeMainPreview(built.request, target);
    expect(preview.body).toEqual(encodeAnthropic(built.request).body);
    expect(preview.capabilityVersion).toBe('native-wire-2026-10-17');
    expect(preview.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'ANTHROPIC_SYSTEM_BOUNDARY_ASSISTANT_INSERTED',
        blockId: 'risu-block-5',
      })
    );
    expect(
      JSON.stringify(preview.body).split('I will continue within the active controls.')
    ).toHaveLength(2);
    expect(work).toEqual(before);
    expect(built.request).toEqual(requestBefore);
  });

  test('submission uses the compiled explicit decision; source provenance and familiar option names grant no tool', async () => {
    const unrelated = await snapshot();
    const selected = unrelated.profile!.promptPresets!.main!.program;
    if ('kind' in selected) throw new Error('expected RisuPrompt');
    selected.nativeRisuPreset.preset.customPromptTemplateToggle +=
      '\npheme_session_mode=Unrelated imported value=text';
    await refreshNativeSnapshot(unrelated);
    expect(storySubmissionEnabled(compileSnapshotPrompt(unrelated))).toBe(false);
    const enabled = compileSnapshotPrompt(await snapshot(undefined, true));
    expect(enabled.promptCompilation?.execution).toEqual({ storySubmission: true });
    const enabledProgram = enabled.profile!.promptPresets!.main!.program;
    if (!('kind' in enabledProgram)) delete enabledProgram.execution;
    enabled.profile!.promptControls!['prompt@1'].values.writing_mode = 'planning';
    expect(storySubmissionEnabled(enabled)).toBe(true);
    expect(
      buildMainProviderRequest(enabled).request.stable.tools.some(
        (tool) => tool.name === 'story.submit'
      )
    ).toBe(true);
    expect(
      storySubmissionEnabled(
        compileSnapshotPrompt(await snapshot(undefined, false), program(true), {
          writing_mode: 'fiction',
        })
      )
    ).toBe(true);
    expect(
      storySubmissionEnabled(
        compileSnapshotPrompt(await snapshot(undefined, true), program(true, 'planning'), {
          writing_mode: 'planning',
        })
      )
    ).toBe(false);
  });
  async function previewMainPrompt(work: RunSnapshot) {
    const app = Fastify();
    closes.push(() => app.close());
    const fake = {
      chat: () => ({
        id: work.chatId,
        headRevision: work.parentRevision,
        settingsRevision: work.settingsRevision,
        settings: work.settings,
      }),
      history: () => [],
      product: {
        snapshot: () => structuredClone(work.profile),
        resources: () => structuredClone(work.resources),
      },
      native: { snapshot: () => undefined },
      outline: { freezeFocus: () => undefined },
      story: {
        prepareRunInTransaction: (value: RunSnapshot) => value,
        notes: {
          scope: () => ({ chatId: work.chatId, history: [] }),
          canonHash: () => memoryHash('[]'),
        },
      },
    } as unknown as Store;
    const variables = vi
      .spyOn(chatVariables, 'readChatVariables')
      .mockReturnValue({ revision: 0, values: {} });
    promptRoutes(app, fake);
    const response = await injectWithFixtureBot(app, {
      method: 'POST',
      url: `/api/chats/${work.chatId}/prompt-preview`,
      payload: {
        program: work.profile!.promptPresets!.main!.program,
        request: work.request,
        role: 'main',
        values: { writing_mode: 'fiction' },
      },
    });
    return { fake, variables, response };
  }

  test.each([
    [new Error('PRIVATE_ENCODER_DETAIL at line 3'), { code: 'PROMPT_PREVIEW_FAILED' }],
    [
      new ProviderContractError('IMAGE_INPUT_UNSUPPORTED_MODEL'),
      { code: 'IMAGE_INPUT_UNSUPPORTED_MODEL' },
    ],
    [
      new ProviderContractError('PROMPT_CACHE_UNSUPPORTED:block=system:index=0:model=m'),
      { code: 'PROMPT_CACHE_UNSUPPORTED', detail: 'block=system:index=0:model=m' },
    ],
  ])(
    'a preview whose provider mapping fails answers a code, not the exception text',
    async (cause, code) => {
      const work = await snapshot('https://provider.invalid/v1/responses');
      vi.spyOn(mainRequest, 'encodeMainPreview').mockImplementation(() => {
        throw cause;
      });
      const { response } = await previewMainPrompt(work);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ provider: null });
      expect(response.json().error).toEqual(code);
    }
  );

  test('NMR01 preview route and runner use byte-equivalent encoder bodies, current once, no call during preview', async () => {
    const server = await loopbackProvider(async (_request, response) =>
      writeSse(response, [complete('Synthetic final prose.'), '[DONE]'])
    );
    closes.push(server.close);
    const work = await snapshot(`${server.origin}/v1/responses`),
      frozen = compileSnapshotPrompt(work),
      built = buildMainProviderRequest(frozen),
      expected = encodeMainPreview(built.request, work.profile!.models.main!);
    const { fake, variables, response } = await previewMainPrompt(work);
    expect(response.statusCode).toBe(200);
    expect(variables).toHaveBeenCalledWith(fake, work.chatId);
    expect(response.json().provider.body).toEqual(expected.body);
    expect(server.requests).toHaveLength(0);
    const log = hooks(server.origin),
      result = await runMain(frozen, log.value);
    expect(result.status).toBe('completed');
    expect(log.attempts).toHaveLength(1);
    expect(log.attempts[0].body).toEqual(expected.body);
    expect(JSON.parse(server.requests[0].body)).toEqual(expected.body);
    expect(server.requests[0].body.split(work.request).length - 1).toBe(1);
    expect(
      response
        .json()
        .compilation.messages.some((m: { id: string }) => m.id === 'native.host-context')
    ).toBe(true);
  });

  test('Vercel preview, journal and HTTP preserve prior scene text through a tool round', async () => {
    const history = '이전 장면의 원문 🌙\n'.repeat(3000) + 'LAST_SCENE_LINE';
    let count = 0;
    const server = await loopbackProvider(async (request, response) => {
      const body = JSON.parse(request.body);
      await writeSse(response, [
        ++count === 1
          ? toolTurn([toolOutput(body, 'knowledge.search', { query: '' }, 'Call.History')])
          : complete('Continued synthetic prose.'),
        '[DONE]',
      ]);
    });
    closes.push(server.close);
    const work = await snapshot(server.origin + '/v1');
    work.profile!.models.main!.connection.protocol = 'vercel-chat-v1';
    work.profile!.models.main!.connection.credentialRef = 'SYNTHETIC_HISTORY_CREDENTIAL';
    work.profile!.models.main!.modelId = 'openai/gpt-5.6-sol';
    work.logicalHistory = [
      { id: 'prior-request', role: 'user', text: '이전 요청.' },
      { id: 'prior-scene', role: 'assistant', text: history },
    ];
    await refreshNativeSnapshot(work);
    const frozen = compileSnapshotPrompt(work);
    const built = buildMainProviderRequest(frozen);
    const preview = encodeMainPreview(built.request, work.profile!.models.main!);
    expect(server.requests).toHaveLength(0);
    const log = hooks(server.origin);
    log.value.resolveCredential = () => 'synthetic-history-token';
    const result = await runMain(frozen, log.value);
    expect(result.error).toBeNull();
    expect(result).toMatchObject({
      status: 'completed',
      text: 'Continued synthetic prose.',
    });
    expect(server.requests).toHaveLength(2);
    expect(server.requests.map((request) => request.url)).toEqual([
      '/v1/chat/completions',
      '/v1/chat/completions',
    ]);
    const bodies = server.requests.map((request) => JSON.parse(request.body));
    expect(bodies[0]).toEqual(preview.body);
    expect(log.attempts.map((attempt) => attempt.body)).toEqual(bodies);
    expect(bodies[1].messages.slice(0, bodies[0].messages.length)).toEqual(bodies[0].messages);
    for (const body of bodies) {
      expect(body.messages.filter((message: any) => message.content === history)).toEqual([
        { role: 'assistant', content: history },
      ]);
      expect(JSON.stringify(body).split('LAST_SCENE_LINE')).toHaveLength(2);
      expect(JSON.stringify(body).split(work.request)).toHaveLength(2);
    }
    expect(bodies[1].messages.slice(-2)).toMatchObject([
      { role: 'assistant', tool_calls: [expect.objectContaining({ id: 'Call.History' })] },
      { role: 'tool', tool_call_id: 'Call.History' },
    ]);
  });

  test('shared model metadata reaches the writer wire without exposing settings or repricing the snapshot', async () => {
    const server = await loopbackProvider(async (_request, response) =>
      writeSse(response, [complete('Synthetic final prose.'), '[DONE]'])
    );
    closes.push(server.close);
    const work = await snapshot(server.origin + '/v1'),
      target = work.profile!.models.main!;
    target.modelId = 'openai/gpt-5.6-sol';
    target.title = 'HOST_ONLY_MODEL_TITLE';
    target.connection.protocol = 'vercel-chat-v1';
    target.connection.credentialRef = 'HOST_ONLY_CREDENTIAL_REFERENCE';
    target.providerOptions = { gateway: { order: ['synthetic-first', 'synthetic-second'] } };
    target.pricingSnapshot = {
      version: 1,
      protocol: 'vercel-chat-v1',
      modelId: target.modelId,
      source: 'manual',
      checkedAt: '2026-09-09',
      serviceTier: 'standard',
      rates: { input: 2, output: 8, cacheRead: null, cacheWrite: null },
      notes: ['HOST_ONLY_PRICE_NOTE'],
    };
    target.pricing = {
      mode: 'manual',
      rates: { input: 20, output: 80, cacheRead: null, cacheWrite: null },
    };
    const before = structuredClone(work),
      log = hooks(server.origin);
    log.value.resolveCredential = () => 'synthetic-native-test-token';
    const result = await runMain(work, log.value);
    expect(result).toMatchObject({ status: 'completed', usage: { modelCalls: 1 } });
    expect(server.requests).toHaveLength(1);
    const body = JSON.parse(server.requests[0].body);
    expect(body).toMatchObject({
      model: 'openai/gpt-5.6-sol',
      max_completion_tokens: 1024,
      providerOptions: { gateway: { order: ['synthetic-first', 'synthetic-second'] } },
    });
    expect(body).not.toHaveProperty('pricingSnapshot');
    expect(body).not.toHaveProperty('contextBudget');
    expect(server.requests[0].body).not.toContain('HOST_ONLY_');
    expect(log.attempts).toHaveLength(1);
    expect(log.attempts[0].pricingSnapshot).toEqual(before.profile!.models.main!.pricingSnapshot);
    expect(log.attempts[0].requestReceipt).toMatchObject({
      model: { modelId: 'openai/gpt-5.6-sol', title: 'HOST_ONLY_MODEL_TITLE', presetId: 'model' },
      prompt: { id: 'prompt', revision: 1, title: 'Synthetic' },
      persona: null,
    });
    expect(work).toEqual(before);
  });

  test('NMR02 story notes are host context after the static native cache prefix', async () => {
    const work = await snapshot(),
      entry = {
        id: 'author',
        chatId: work.chatId,
        atRevision: null,
        atHash: null,
        kind: 'author-note' as const,
        text: 'SYNTHETIC_MEMORY_SENTINEL',
        declaration: { author: 'Synthetic author', text: 'SYNTHETIC_MEMORY_SENTINEL' },
      };
    work.story = {
      canonHash: 'synthetic',
      notes: [entry],
    };
    work.profile!.models.main!.connection.protocol = 'openai-responses-v1';
    const built = buildMainProviderRequest(compileSnapshotPrompt(work)),
      body = encodeMainPreview(built.request, work.profile!.models.main!).body as Record<
        string,
        any
      >;
    const compiled = built.request.prompt!;
    const host = compiled.messages.find((m) => m.id === 'native.host-context')!;
    expect((host.content[0] as { type: 'text'; text: string }).text).toContain(entry.text);
    expect(JSON.stringify(body).split(entry.text)).toHaveLength(2);
    expect((built.request.input.source as any).notes[0]).toEqual({
      ...entry,
      declaration: { author: 'Synthetic author' },
    });
    expect(work.story.notes[0].declaration.text).toBe(entry.text);
    expect((built.request.input.source as Record<string, Json>).memory).toBeUndefined();
    expect(body.instructions).not.toContain('parentRevision');
    expect(body.instructions).not.toContain(entry.text);
    expect(compiled.messages[0].id).toBe('risu-block-1');
    expect(compiled.cachePlan[0].afterMessageId).toBe('risu-block-1');
    expect(body.input[0].content[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
    expect(compiled.messages.indexOf(host)).toBeGreaterThan(0);
    expect(attachMainHostContext(built.snapshot)).toEqual(built.snapshot);
    expect(work.promptCompilation).toBeUndefined();
  });

  test('NMR03 explicitly enabled terminal body completes once with host provenance and no tool-result round', async () => {
    const prose = 'Synthetic submitted fiction.';
    const server = await loopbackProvider(async (request, response) => {
      const body = JSON.parse(request.body);
      await writeSse(response, [toolTurn([toolOutput(body, 'story.submit', prose)]), '[DONE]']);
    });
    closes.push(server.close);
    const work = compileSnapshotPrompt(await snapshot(`${server.origin}/v1/responses`, true)),
      before = structuredClone(work),
      log = hooks(server.origin),
      result = await runMain(work, log.value);
    expect(result).toMatchObject({ status: 'completed', text: prose, error: null });
    expect(server.requests).toHaveLength(1);
    expect(log.events).toHaveLength(1);
    expect(log.events[0]).toMatchObject({
      name: 'story.submit',
      args: { content: prose },
      denied: false,
      result: {
        accepted: true,
        host: {
          chatId: work.chatId,
          parentRevision: null,
          settingsRevision: 1,
          promptPreset: { id: 'prompt', revision: 1 },
        },
      },
    });
    expect(work).toEqual(before);
  });

  test('NMR04 mixed terminal/read, foreign source identity and empty/oversized terminal contents fail without executing tools', async () => {
    for (const invalid of ['mixed', 'mixed-last', 'foreign', 'oversized'] as const) {
      const server = await loopbackProvider(async (request, response) => {
        const body = JSON.parse(request.body);
        const content =
          invalid === 'foreign'
            ? { content: 'Synthetic prose', sourceId: 'another-source' }
            : invalid === 'oversized'
              ? 'x'.repeat(STORY_SUBMIT_MAX_CHARS + 1)
              : 'Synthetic prose';
        const output = [toolOutput(body, 'story.submit', content)];
        if (invalid === 'mixed' || invalid === 'mixed-last')
          output.push(toolOutput(body, 'knowledge.read', { ids: ['synthetic'] }, 'Call.Read'));
        await writeSse(response, [toolTurn(output), '[DONE]']);
      });
      closes.push(server.close);
      const log = hooks(server.origin);
      const work = compileSnapshotPrompt(await snapshot(`${server.origin}/v1/responses`, true));
      if (invalid === 'mixed-last') work.settings.maxCalls = 1;
      const result = await runMain(work, log.value);
      expect(result.status).toBe('error');
      expect(result.text).toBe('');
      expect(log.events).toHaveLength(0);
      expect(server.requests).toHaveLength(1);
    }
  });

  test('NMR05 absent or false conditions omit submission; text fallback remains supported', async () => {
    for (const [terminal, mode] of [
      [false, 'fiction'],
      [true, 'planning'],
    ] as const) {
      const work = compileSnapshotPrompt(await snapshot(undefined, terminal, mode));
      expect(storySubmissionEnabled(work)).toBe(false);
      expect(
        buildMainProviderRequest(work).request.stable.tools.some((t) => t.name === 'story.submit')
      ).toBe(false);
    }
    const server = await loopbackProvider(async (_request, response) =>
      writeSse(response, [complete('Normal text fallback.'), '[DONE]'])
    );
    closes.push(server.close);
    const work = compileSnapshotPrompt(await snapshot(`${server.origin}/v1/responses`, true)),
      log = hooks(server.origin);
    expect((await runMain(work, log.value)).text).toBe('Normal text fallback.');
    expect(log.events).toHaveLength(0);
  });

  test.each([2, 3])(
    'NMR07 submission after a read preserves the original request (budget %i)',
    async (budget) => {
      let count = 0;
      const server = await loopbackProvider(async (request, response) => {
        count++;
        const body = JSON.parse(request.body);
        await writeSse(
          response,
          count === 1
            ? [
                toolTurn([toolOutput(body, 'knowledge.search', { query: '' }, 'Call.Lookup')]),
                '[DONE]',
              ]
            : [
                toolTurn([toolOutput(body, 'story.submit', 'Synthetic second-round fiction.')]),
                '[DONE]',
              ]
        );
      });
      closes.push(server.close);
      const work = compileSnapshotPrompt(await snapshot(`${server.origin}/v1`, true)),
        before = structuredClone(work.promptCompilation),
        log = hooks(server.origin);
      work.settings.maxCalls = budget;
      const result = await runMain(work, log.value);
      expect(result).toMatchObject({
        status: 'completed',
        text: 'Synthetic second-round fiction.',
      });
      expect(server.requests).toHaveLength(2);
      expect(log.events.map((e) => e.name)).toEqual(['knowledge.search', 'story.submit']);
      const first = JSON.parse(server.requests[0].body),
        second = JSON.parse(server.requests[1].body);
      expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
      expect(second.tools).toEqual(first.tools);
      if (budget === 2) {
        expect(second.messages.at(-1)).toMatchObject({
          role: 'user',
          content: expect.stringContaining('story.submit'),
        });
      } else expect(second.messages.at(-1).role).toBe('tool');
      expect(
        second.messages.filter((m: { content: unknown }) =>
          JSON.stringify(m.content).includes('Host context (JSON reference data')
        ).length
      ).toBe(1);
      expect(work.promptCompilation).toEqual(before);
    }
  );

  test('NMR09 native pinned and selected context slots have no duplicate host-envelope bodies', async () => {
    const server = await loopbackProvider(async (_request, response) =>
      writeSse(response, [complete('Synthetic final prose.'), '[DONE]'])
    );
    closes.push(server.close);
    const work = await snapshot(`${server.origin}/v1`);
    work.profile!.packages = [
      nativeContent({ name: 'Bot', description: 'SYNTHETIC_PINNED_BOT' }, { id: 'bot' }),
      nativeContent(
        {
          name: 'Canon',
          character_book: {
            entries: [
              {
                id: 'canon',
                comment: 'Canon fact',
                content: 'SYNTHETIC_CANON_ALWAYS_PINNED',
                constant: true,
                enabled: true,
              },
              {
                id: 'harbor',
                comment: 'Selected harbor fact',
                content: 'SYNTHETIC_CANON_SELECTED',
                constant: false,
                enabled: true,
              },
            ],
          },
        },
        { id: 'canon' },
        'module'
      ),
    ];
    work.profile!.packageAttachments = [
      { id: 'bot', revision: 1, role: 'bot' },
      { id: 'canon', revision: 1, role: 'module' },
    ];
    work.loreSelection = {
      version: 1,
      entries: [
        {
          key: 'canon@1:module',
          inputHash: 'a'.repeat(64),
          budget: 16_000,
          selected: ['lore-1'],
          omitted: [],
          model: 'jev-latest',
          coverage: { total: 1, evaluated: 1 },
        },
      ],
    };
    const mainProgram = work.profile!.promptPresets!.main!.program!;
    if ('kind' in mainProgram) throw new Error('expected RisuPrompt');
    (mainProgram.nativeRisuPreset.preset.promptTemplate as Record<string, unknown>[]).splice(
      1,
      0,
      { type: 'description' },
      { type: 'lorebook' }
    );
    await refreshNativeSnapshot(work);
    const built = buildMainProviderRequest(compileSnapshotPrompt(work)),
      source = built.request.input.source as Record<string, Json>;
    expect(source.pinnedSources).toEqual([]);
    expect(source.facts).toEqual([]);

    const expected = encodeMainPreview(built.request, work.profile!.models.main!).body;
    const wire = JSON.stringify(expected);
    for (const marker of [
      'SYNTHETIC_PINNED_BOT',
      'SYNTHETIC_CANON_ALWAYS_PINNED',
      'SYNTHETIC_CANON_SELECTED',
    ])
      expect(wire.split(marker).length - 1).toBe(1);
    const log = hooks(server.origin);
    expect((await runMain(built.snapshot, log.value)).status).toBe('completed');
    expect(log.attempts[0].requestLore).toMatchObject({
      status: 'complete',
      entries: [
        { title: 'Canon fact', via: 'pinned', delivery: 'full', source: { contentId: 'canon' } },
        {
          title: 'Selected harbor fact',
          via: 'selected',
          delivery: 'full',
          source: { contentId: 'canon' },
        },
      ],
    });
    expect(log.attempts[0].requestLore!.entries).toHaveLength(2);
    expect(log.attempts[0].body).toEqual(expected);
    expect(JSON.parse(server.requests[0].body)).toEqual(expected);
    expect(server.requests[0].body).not.toContain('requestLore');
  });

  test.each(['END_SCENE', 'UNREQUESTED_SEQUENCE'])(
    'NMR10 Claude stop %s keeps the requested completion contract through the main runner',
    async (stopSequence) => {
      const prose = 'The synthetic scene closes.';
      const server = await loopbackProvider(async (_request, response) =>
        writeSse(response, [
          {
            type: 'message_start',
            message: {
              id: 'synthetic-stop',
              type: 'message',
              role: 'assistant',
              content: [],
              stop_reason: null,
              usage: { input_tokens: 10, output_tokens: 0 },
            },
          },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: prose } },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'stop_sequence', stop_sequence: stopSequence },
            usage: { output_tokens: 4 },
          },
          { type: 'message_stop' },
        ])
      );
      closes.push(server.close);
      const work = await snapshot('https://api.anthropic.com/v1'),
        target = work.profile!.models.main!;
      target.connection.protocol = 'anthropic-messages-v1';
      target.connection.credentialRef = 'UIMORI_PROVIDER_NATIVE_TEST';
      target.modelId = 'claude-opus-5-5';
      target.stopSequences = ['END_SCENE'];
      const nativeFetch = globalThis.fetch;
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input) !== 'https://api.anthropic.com/v1/messages')
            throw new Error('Unexpected external request');
          return nativeFetch(`${server.origin}/v1/messages`, init);
        })
      );
      const before = structuredClone(work),
        log = hooks('https://api.anthropic.com');
      log.value.resolveCredential = () => 'synthetic-native-test-token';
      const result = await runMain(work, log.value),
        matched = stopSequence === 'END_SCENE';
      expect(result).toMatchObject({
        status: matched ? 'completed' : 'partial',
        text: prose,
        error: matched ? null : 'ANTHROPIC_STOP_SEQUENCE',
        usage: { modelCalls: 1, inputTokens: 10, outputTokens: 4, costUsd: null },
      });
      expect(server.requests).toHaveLength(1);
      expect(JSON.parse(server.requests[0].body).stop_sequences).toEqual(['END_SCENE']);
      expect(log.finished).toHaveLength(1);
      expect(log.finished[0].status).toBe(result.status);
      expect(log.events).toEqual([]);
      expect(work).toEqual(before);
    }
  );
});

describe('Batch recovery in the real main tool loop', () => {
  test('replays a durable tool receipt instead of executing or persisting it twice', async () => {
    const work = await snapshot('https://api.anthropic.com/v1');
    const target = work.profile!.models.main!;
    target.connection.protocol = 'anthropic-messages-v1';
    target.modelId = 'claude-opus-5-5';
    target.executionMode = 'batch';

    const execute = (log: ReturnType<typeof hooks>) => {
      let calls = 0;
      log.value.executeBatch = async (_connection, _request, options) => {
        calls++;
        const attemptId = await options.onWire?.({
          connectionId: 'connection',
          protocol: 'anthropic-messages-v1',
          role: 'main',
          modelId: 'claude-opus-5-5',
          method: 'POST',
          url: 'https://api.anthropic.com/v1/messages/batches',
          headers: {},
          body: {},
          bodySha256: `body-${calls}`,
          stablePrefixSha256: 'stable',
          executionMode: 'batch',
        });
        expect(typeof attemptId).toBe('string');
        return calls === 1
          ? {
              status: 'tool_calls',
              text: '',
              toolCalls: [
                {
                  id: 'batch-read',
                  name: 'knowledge.search',
                  arguments: { query: 'harbor' },
                },
              ],
              refusal: null,
              error: null,
              usage: {
                inputTokens: 10,
                outputTokens: 2,
                costUsd: null,
                raw: null,
                priceRevision: null,
              },
              opaqueState: null,
            }
          : {
              status: 'completed',
              text: 'Batch continuation complete.',
              toolCalls: [],
              refusal: null,
              error: null,
              usage: {
                inputTokens: 12,
                outputTokens: 5,
                costUsd: null,
                raw: null,
                priceRevision: null,
              },
              opaqueState: null,
            };
      };
      return () => calls;
    };

    const first = hooks('');
    const firstCalls = execute(first);
    expect(await runMain(work, first.value)).toMatchObject({
      status: 'completed',
      text: 'Batch continuation complete.',
      usage: { modelCalls: 2, inputTokens: 22, outputTokens: 7 },
    });
    expect(firstCalls()).toBe(2);
    expect(first.events).toHaveLength(1);
    expect(first.events[0]).toMatchObject({ callId: 'batch-read', name: 'knowledge.search' });

    const resumed = hooks('');
    resumed.value.replayToolEvents = structuredClone(first.events);
    const resumedCalls = execute(resumed);
    expect(await runMain(work, resumed.value)).toMatchObject({
      status: 'completed',
      text: 'Batch continuation complete.',
    });
    expect(resumedCalls()).toBe(2);
    expect(resumed.events).toEqual([]);
  });
});

describe('Recoverable read failures in the real main runner', () => {
  test.each([
    ['knowledge.search', { query: 'harbor', limit: 101 }, 'INVALID_ARGUMENTS'],
    ['story.read', { sceneNumber: 999999 }, 'RESOURCE_UNAVAILABLE'],
  ] as const)(
    'returns %s failure for correction without treating it as success',
    async (name, args, code) => {
      let calls = 0;
      const server = await loopbackProvider(async (request, response) => {
        const body = JSON.parse(request.body);
        calls++;
        await writeSse(response, [
          calls === 1
            ? toolTurn([toolOutput(body, name, args, 'bad-read')])
            : complete('Recovered prose.'),
          '[DONE]',
        ]);
      });
      closes.push(server.close);
      const fresh = await snapshot(`${server.origin}/v1/responses`);
      const work = name === 'story.read' ? await withCompactedScene(fresh) : fresh;
      const log = hooks(server.origin);
      expect(await runMain(work, log.value)).toMatchObject({
        status: 'completed',
        text: 'Recovered prose.',
      });
      expect(log.events[0]).toMatchObject({
        denied: true,
        errorKind: 'recoverable',
        result: { code },
      });
      expect(server.requests).toHaveLength(2);
      expect(server.requests[1].body).toContain(code);
      const [first, second] = server.requests.map((request) => JSON.parse(request.body));
      expect(second.tools).toEqual(first.tools);
      expect(second.messages[0]).toEqual(first.messages[0]);
    }
  );

  test('repeated invalid reads remain correctable until the configured call budget', async () => {
    let calls = 0;
    const server = await loopbackProvider(async (request, response) => {
      const body = JSON.parse(request.body);
      await writeSse(response, [
        toolTurn([toolOutput(body, 'knowledge.search', { limit: 101 }, `bad-${++calls}`)]),
        '[DONE]',
      ]);
    });
    closes.push(server.close);
    const work = await snapshot(`${server.origin}/v1/responses`);
    work.settings.maxCalls = 8;
    expect(await runMain(work, hooks(server.origin).value)).toMatchObject({
      status: 'error',
      error: 'MODEL_CALL_BUDGET_EXHAUSTED',
    });
    expect(calls).toBe(8);
  });
});

describe('runs frozen by an earlier build', () => {
  async function frozenByEarlierBuild(endpoint: string) {
    const work = await snapshot(endpoint);
    work.profile!.packages = [nativeContent({ name: 'Bot', description: 'SYNTHETIC_PINNED_BOT' })];
    work.profile!.packageAttachments = [{ id: 'synthetic-risu', revision: 1, role: 'bot' }];
    await refreshNativeSnapshot(work);
    const compiled = compileSnapshotPrompt(work);
    const host = compiled.promptCompilation!.messages.find(
      (message) => message.id === NATIVE_HOST_CONTEXT_ID
    )!.content[0] as { type: 'text'; text: string };
    const current = host.text;
    const prefix = current.slice(0, current.indexOf('{'));
    const context = JSON.parse(current.slice(prefix.length)) as { catalog: unknown[] };
    context.catalog = [
      {
        id: 'package:synthetic-risu:bot:body',
        revision: 1,
        kind: 'lore',
        title: 'Bot',
        description: '',
        sourceKind: 'bot',
        loading: 'pinned',
      },
      ...context.catalog,
    ];
    host.text = prefix + JSON.stringify(context);
    return { compiled, current, frozen: host.text };
  }
  const hostTexts = (bodies: string[]) =>
    bodies.map((body) =>
      (JSON.parse(body).messages as { content: unknown }[])
        .map((message) =>
          typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
        )
        .filter((text) => text.includes('Host context (JSON reference data'))
    );

  test('a tool round and a replayed resume complete with one consistent host context', async () => {
    let calls = 0;
    const server = await loopbackProvider(async (request, response) => {
      const body = JSON.parse(request.body);
      calls++;
      await writeSse(response, [
        calls % 2 === 1
          ? toolTurn([toolOutput(body, 'knowledge.read', { ids: ['synthetic-reference'] }, 'read')])
          : complete('Frozen run finished.'),
        '[DONE]',
      ]);
    });
    closes.push(server.close);
    const { compiled, current, frozen } = await frozenByEarlierBuild(`${server.origin}/v1`);
    expect(frozen).not.toBe(current);
    const first = hooks(server.origin);
    expect(await runMain(compiled, first.value)).toMatchObject({
      status: 'completed',
      text: 'Frozen run finished.',
    });
    expect(first.events.map((event) => [event.name, event.denied])).toEqual([
      ['knowledge.read', false],
    ]);
    const resumed = hooks(server.origin);
    resumed.value.replayToolEvents = structuredClone(first.events);
    expect(await runMain(compiled, resumed.value)).toMatchObject({
      status: 'completed',
      text: 'Frozen run finished.',
    });
    expect(resumed.events).toEqual([]);
    const bodies = server.requests.map((request) => request.body);
    expect(bodies).toHaveLength(4);
    const texts = hostTexts(bodies);
    expect(texts.every((found) => found.length === 1)).toBe(true);
    expect(JSON.stringify(texts)).not.toContain('"loading":"pinned"');
    const tools = bodies.map((body) => JSON.stringify(JSON.parse(body).tools));
    expect(new Set(tools).size).toBe(1);
    expect(tools[0]).toContain('knowledge');
  });

  test('legacy single-block frozen snapshot without static host message refreshes combined payload in place', async () => {
    const work = await snapshot();
    work.settings.storyUi = true;
    work.profile!.packages = [nativeContent({ name: 'Bot', description: 'SYNTHETIC_PINNED_BOT' })];
    work.profile!.packageAttachments = [{ id: 'synthetic-risu', revision: 1, role: 'bot' }];
    await refreshNativeSnapshot(work);
    const compiled = compileSnapshotPrompt(work);
    const messages = compiled.promptCompilation!.messages.filter(
      (message) => message.id !== NATIVE_STATIC_HOST_CONTEXT_ID
    );
    const firstNonSystem = messages.findIndex((message) => message.role !== 'system');
    const prevId = firstNonSystem > 0 ? messages[firstNonSystem - 1].id : messages[0].id;
    const legacy: RunSnapshot = {
      ...compiled,
      promptCompilation: {
        ...compiled.promptCompilation!,
        messages,
        cachePlan: compiled.promptCompilation!.cachePlan.map((anchor) =>
          anchor.afterMessageId === NATIVE_STATIC_HOST_CONTEXT_ID
            ? { ...anchor, afterMessageId: prevId }
            : anchor
        ),
      },
    };
    const hostMsg = legacy.promptCompilation!.messages.find(
      (m) => m.id === NATIVE_HOST_CONTEXT_ID
    )!;
    const baseReq = buildMainProviderRequest(work).request;
    hostMsg.content = [{ type: 'text', text: nativeHostContextText(baseReq) }];

    const { request } = buildMainProviderRequest(legacy, {
      completedToolHistory: [
        {
          callId: 'legacy-read',
          name: 'knowledge.read',
          args: { ids: ['synthetic-reference'] },
          denied: false,
          result: {
            kind: 'host-compacted-reads',
            summary: 'LEGACY_RESUME_FINDING',
            references: [],
          },
        },
      ],
    });
    expect(request.prompt!.messages.some((m) => m.id === NATIVE_STATIC_HOST_CONTEXT_ID)).toBe(
      false
    );
    const updatedHost = (
      request.prompt!.messages.find((m) => m.id === NATIVE_HOST_CONTEXT_ID)!.content[0] as {
        type: 'text';
        text: string;
      }
    ).text;
    expect(updatedHost).toContain('risuSourceGuide');
    expect(updatedHost).toContain('catalogId');
    expect(updatedHost).toContain('LEGACY_RESUME_FINDING');
  });
});

describe('static host context invariants (cardText, codex, context-parts, collisions)', () => {
  test('tail prompt toggles and static host block itself never flip cardDefinesImageNames', async () => {
    const bareNames = Array.from({ length: 12 }, (_, i) => `amber_lantern_expr_${i}`);
    const buildWithTail = async (tailText: string) => {
      const work = await snapshot();
      work.profile!.promptPresets!.main!.program = {
        ...nativePrompt('STATIC_LEAD', {
          customPromptTemplateToggle: 'writing_mode=Mode=text',
          promptTemplate: [
            { type: 'plain', role: 'system', text: 'STATIC_LEAD' },
            { type: 'cache', role: 'all', depth: 1 },
            { type: 'plain', role: 'user', text: 'HISTORY_WRAPPER' },
            { type: 'plain', role: 'system', text: tailText },
            { type: 'chat', rangeStart: 0, rangeEnd: 'end' },
          ],
        }),
      };
      await refreshNativeSnapshot(work);
      const compiled = compileSnapshotPrompt(work);
      const baseMessages = compiled.promptCompilation!.messages.filter(
        (m) => m.id !== NATIVE_HOST_CONTEXT_ID && m.id !== NATIVE_STATIC_HOST_CONTEXT_ID
      );
      const cleanSnap: RunSnapshot = {
        ...compiled,
        promptCompilation: { ...compiled.promptCompilation!, messages: baseMessages },
      };
      const mainInput = {
        role: 'main' as const,
        contract: '',
        task: work.request,
        facts: [],
        history: [],
        catalog: [],
        tools: [],
        results: [],
        prefetch: [],
        imagePlacement: {
          owner: 'writer' as const,
          catalog: bareNames.map((name) => ({ name })),
        },
      };
      const attached = attachMainHostContext(cleanSnap, mainInput);
      // Idempotency and second-pass stability (must not self-match static host block text)
      expect(attachMainHostContext(attached, mainInput)).toEqual(attached);
      const staticText = (
        attached.promptCompilation!.messages.find((m) => m.id === NATIVE_STATIC_HOST_CONTEXT_ID)!
          .content[0] as { type: 'text'; text: string }
      ).text;
      return staticText;
    };

    const withoutWords = await buildWithTail('TAIL_TOGGLE_OFF');
    const withWordsInTail = await buildWithTail(`TAIL_TOGGLE_ON ${bareNames.join(' ')}`);
    expect(withWordsInTail).toBe(withoutWords);
    expect(withoutWords).not.toContain('cardNamedImages');
    expect(withoutWords).toContain('amber_lantern_expr_0');
  });

  test('Codex strips both static and dynamic host messages while preserving full input fields', async () => {
    const work = await snapshot();
    work.settings.storyUi = true;
    work.profile!.packages = [nativeContent({ name: 'Bot', description: 'SYNTHETIC_BOT' })];
    work.profile!.packageAttachments = [{ id: 'synthetic-risu', revision: 1, role: 'bot' }];
    await refreshNativeSnapshot(work);
    const { request } = buildMainProviderRequest(compileSnapshotPrompt(work));
    expect(request.prompt!.messages.some((m) => m.id === NATIVE_STATIC_HOST_CONTEXT_ID)).toBe(true);
    expect(request.prompt!.messages.some((m) => m.id === NATIVE_HOST_CONTEXT_ID)).toBe(true);

    const codex = JSON.parse(buildCodexNativeRequest(request).text) as {
      orderedMessages: { id: string }[];
      input: { source: Record<string, unknown> };
    };
    const ids = codex.orderedMessages.map((m) => m.id);
    expect(ids).not.toContain(NATIVE_STATIC_HOST_CONTEXT_ID);
    expect(ids).not.toContain(NATIVE_HOST_CONTEXT_ID);
    expect(codex.input.source).toHaveProperty('risuSourceGuide');
    expect(codex.input.source).toHaveProperty('storyUi.catalogId');
  });

  test('mainContextParts counts static host context tokens under appInstructions', async () => {
    const base = await snapshot();
    delete base.promptCompilation;
    const withoutStatic = buildMainProviderRequest(base);
    const partsWithout = mainContextParts(withoutStatic.snapshot, withoutStatic.request, 50_000)!;

    const withStatic = await snapshot();
    const imgNames = Array.from({ length: 140 }, (_, i) => `character_sprite_emotion_variant_${i}`);
    const bot = nativeContent(
      { name: 'AssetBot', description: 'Short.' },
      {
        id: 'asset-bot',
        revision: 1,
        images: imgNames.map((name, i) => ({
          id: `img-${i}`,
          title: name,
          description: '',
          blobHash: memoryHash(name),
          mime: 'image/webp' as const,
          allowedUse: 'inline' as const,
        })),
      }
    );
    bot.nativeRisu.assets = imgNames.map((name, i) => ({
      name,
      uri: `assets/${name}.webp`,
      imageId: `img-${i}`,
    }));
    withStatic.profile!.packages = [bot];
    withStatic.profile!.packageAttachments = [{ id: bot.id, revision: 1, role: 'bot' }];
    await refreshNativeSnapshot(withStatic);
    delete withStatic.promptCompilation;
    const builtWithStatic = buildMainProviderRequest(withStatic);
    expect(
      builtWithStatic.request.prompt!.messages.some((m) => m.id === NATIVE_STATIC_HOST_CONTEXT_ID)
    ).toBe(true);
    const partsWith = mainContextParts(builtWithStatic.snapshot, builtWithStatic.request, 50_000)!;
    expect(partsWith.appInstructions ?? 0).toBeGreaterThan(
      (partsWithout.appInstructions ?? 0) + 150
    );
  });

  test('rejects collisions with native.host-context.static', async () => {
    const work = await snapshot();
    const compiled = compileSnapshotPrompt(work);
    const collided: RunSnapshot = {
      ...compiled,
      promptCompilation: {
        ...compiled.promptCompilation!,
        messages: [
          {
            id: NATIVE_STATIC_HOST_CONTEXT_ID,
            role: 'user',
            content: [{ type: 'text', text: 'spoofed' }],
            completion: 'complete',
            provenance: { blockId: 'authored', origin: 'prompt' },
          },
          ...compiled.promptCompilation!.messages,
        ],
      },
    };
    expect(() => attachMainHostContext(collided)).toThrow(ProviderContractError);

    const { request } = buildMainProviderRequest(work);
    const collidedReq = structuredClone(request);
    collidedReq.prompt!.messages = collidedReq.prompt!.messages.filter(
      (m) => m.id !== NATIVE_HOST_CONTEXT_ID
    );
    collidedReq.prompt!.messages.unshift({
      id: NATIVE_STATIC_HOST_CONTEXT_ID,
      role: 'system',
      content: [{ type: 'text', text: 'orphan static' }],
      completion: 'complete',
      provenance: { blockId: NATIVE_STATIC_HOST_CONTEXT_ID, origin: 'prompt' },
    });
    expect(() => withNativeHostContext(collidedReq)).toThrow(ProviderContractError);
  });
});
