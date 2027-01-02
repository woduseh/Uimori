import { expect, test, vi } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { createEmptyNativeCreativeProgram } from '../core/creative-preset.js';
import { DEFAULT_LORE_CONTEXT, type RetainedLore } from '../core/lore-context.js';
import {
  nativeWorkJevCandidates,
  nativeWorkSelectedLoreResources,
} from '../core/lore-selection.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { PROMPT_COMPILER_VERSION } from '../core/risu-prompt.js';
import { sha256Hex } from '../core/sha256.js';
import { countTextTokens } from '../core/text-tokens.js';
import type { Resource, RunSnapshot } from '../core/types.js';
import { executeTool } from '../core/writer-tools.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { requestLore } from '../server/execution/request-lore.js';
import { buildIllustrationScene } from '../server/illustration/runner-context.js';
import { createEntity } from '../server/library/narrative-graph-store.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { persistedContextSnapshot } from '../server/story/context-planning.js';
import { selectLoreContext } from '../server/story/lore-context.js';
import {
  loreSelectionAttemptInputHashes,
  prepareLoreSelection,
  selectedLoreReceiptTokens,
} from '../server/story/lore-selection.js';
import { resolveNarrativeContext } from '../server/story/narrative-context.js';
import { loreHooks, selectWithMockJev } from './fixtures/lore-selection.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { createTestStore } from './fixtures/story.js';

function scene() {
  const store = createTestStore();
  const work = store.product.content({
    kind: 'bot',
    format: NATIVE_WORK_FORMAT,
    title: '항구',
    description: '',
    work: {
      ...createEmptyNativeWork(),
      documents: [{ id: 'bylaw', title: '선주 조합', mode: 'on-demand', textMd: '조합의 규약' }],
    },
  }) as NativeWorkContent;
  const presentIds: string[] = [];
  for (const [slug, name] of [
    ['seoha', '서하'],
    ['yujin', '유진'],
    ['minjae', '민재'],
  ]) {
    const { entity } = createEntity(store, work.id, {
      kind: 'character',
      slug,
      name,
      aliases: slug === 'seoha' ? ['등대지기', '서하 선배'] : [],
      summaryMd: `${name}의 소개`,
      sceneBriefMd: slug === 'seoha' ? '항구 등대를 지키는 선배 관리인' : '',
      canonDetailMd: `${name}의 과거. ${'등대의 기록. '.repeat(85)}${slug}_END`,
    });
    if (slug !== 'minjae') presentIds.push(entity.id);
  }
  const chat = store.createChat('시트 선택', { botId: work.id });
  const base: RunSnapshot = {
    chatId: chat.id,
    parentRevision: null,
    settingsRevision: chat.settingsRevision,
    settings: { maxCalls: 4 },
    request: '서하와 유진이 만났다.',
    history: [],
    resources: [],
    profile: {
      chatId: chat.id,
      revision: 1,
      routes: { main: null, translation: null },
      nativeWork: work,
      models: {
        main: {
          id: 'writer',
          revision: 1,
          title: 'writer',
          connectionId: 'local',
          modelId: 'claude-fable-5-2',
          maxOutputTokens: 2048,
          temperature: null,
          connection: {
            id: 'local',
            title: 'local',
            revision: 1,
            protocol: 'anthropic-messages-v1',
            endpoint: 'https://example.invalid',
            catalog: [],
            catalogError: null,
            enabled: true,
          },
        },
      },
    },
  };
  const opening = '등대에 불이 들어왔다.';
  const { narrative, narrativeReceipt } = resolveNarrativeContext(
    store,
    {
      ...base,
      packageStart: {
        mode: 'authored',
        packageId: work.id,
        packageRevision: work.revision,
        startId: 'opening',
        title: '도입',
        text: opening,
        staging: { presentIds },
      },
    },
    { consumeDirection: false }
  )!;
  const snapshot = selectLoreContext(
    {
      ...base,
      narrative,
      narrativeReceipt,
      logicalHistory: [
        { id: 'opening', role: 'assistant', text: opening, sourceKind: 'authored-start' },
      ],
    },
    {
      canonHash: 'test',
      parentReads: [],
      parentEligible: false,
    }
  );
  const find = (title: string) => narrative.visibleResources.find((item) => item.title === title)!;
  return {
    snapshot,
    seoha: find('서하'),
    yujin: find('유진'),
    minjae: find('민재'),
    doc: find('선주 조합'),
  };
}

function retain(item: Resource, start = 0, end = item.text.length): RetainedLore {
  return {
    id: item.id,
    title: item.title,
    revision: item.revision,
    hash: sha256Hex(item.text),
    text: item.text.slice(start, end),
    start,
    end,
    lastUsed: 'previous',
    origin: { sourceRevision: 'previous', sourceHash: '', runId: 'run', callId: 'read' },
  };
}

function withResources(snapshot: RunSnapshot, resources: Resource[]): RunSnapshot {
  return {
    ...snapshot,
    narrative: {
      ...snapshot.narrative!,
      visibleResources: resources,
      readerVisibleResources: resources,
    },
  };
}

test('only discoverable, unloaded Native Work sheets join docs on Semantic IR', () => {
  const { snapshot, doc, seoha, minjae } = scene();
  const value = withResources(snapshot, [
    seoha,
    doc,
    minjae,
    { ...seoha, id: 'entity:other:1' },
    { ...seoha, id: seoha.id + '-skill', kind: 'skill' },
    { ...seoha, id: seoha.id + '-pinned', loading: 'pinned' },
    { ...seoha, id: seoha.id + '-blank', text: '  ' },
  ]);
  value.narrative!.loadedResourceIds = [minjae.id];
  value.resources = [minjae];
  expect(nativeWorkJevCandidates(value)).toEqual([doc, seoha]);
  expect(
    nativeWorkJevCandidates({ ...value, promptCompilerVersion: PROMPT_COMPILER_VERSION })
  ).toEqual([doc]);
  const main = { id: 'preset', role: 'main' as const, revision: 1, title: 'prompt' };
  value.profile!.promptPresets = { main: { ...main, program: nativePrompt() } };
  expect(nativeWorkJevCandidates(value)).toEqual([doc]);
  value.profile!.promptPresets = { main: { ...main, program: createEmptyNativeCreativeProgram() } };
  expect(nativeWorkJevCandidates(value)).toEqual([doc, seoha]);
  value.narrative!.effectivePolicy.context.preloadActiveCast = false;
  expect(nativeWorkJevCandidates(value)).toEqual([doc]);
});

test('a compact card selects the full sheet only in Zone 5, keeping the stage, script and tools intact', async () => {
  const { snapshot, doc, seoha, yujin, minjae } = scene();
  const narrative = snapshot.narrative!;
  expect(narrative.turnFrameMd).toContain('`entity:seoha`');
  expect(narrative.turnFrameMd).toContain('`entity:yujin`');
  narrative.turnFrameMd = narrative.turnFrameMd.replace('`entity:yujin`', '`' + yujin.id + '`');
  narrative.scriptContextMd = '스크립트가 남긴 힌트';
  const frozen = structuredClone(narrative);
  expect(frozen.cast.map((member) => member.role)).toEqual(['present', 'present']);
  const before = buildMainProviderRequest(snapshot);
  const { prepared, questions, receipts } = await selectWithMockJev(snapshot, (title) =>
    title === seoha.title || title === minjae.title ? 0.65 : 0.649
  );
  const after = buildMainProviderRequest(prepared);
  const card = questions.find((q) => q.entry.id === seoha.id)!;
  expect(card.task).toMatch(/^Would the writer materially benefit/);
  expect(card.entry).toMatchObject({
    title: seoha.title,
    description: seoha.description,
    currentlyInTurnFrame: true,
  });
  expect(card.entry.text).toContain('별칭: 등대지기, 서하 선배');
  expect(card.entry.text).toContain('항구 등대를 지키는 선배 관리인');
  expect(card.entry.text).toContain('서하의 과거');
  expect(card.entry.text).not.toContain('seoha_END');
  expect(countTextTokens(card.entry.text!)).toBeLessThanOrEqual(165);
  expect(questions.find((q) => q.entry.id === minjae.id)?.entry.currentlyInTurnFrame).toBe(false);
  expect(questions.find((q) => q.entry.id === doc.id)?.task).toMatch(/^Is the information/);
  expect(receipts[0]!.judgment!.selectedTokens).toBe(
    countTextTokens(seoha.text) + countTextTokens(minjae.text)
  );
  expect(selectedLoreReceiptTokens(prepared, receipts[0]!.key)).toBe(
    receipts[0]!.judgment!.selectedTokens
  );
  expect(receipts[0]!.omitted).toContainEqual({ id: yujin.id, reason: 'irrelevant' });
  expect(after.snapshot.narrative).toEqual(frozen);
  expect(after.snapshot.narrativeReceipt).toEqual(before.snapshot.narrativeReceipt);
  const stable = (snap: RunSnapshot) => {
    const compiled = snap.promptCompilation!;
    return compiled.messages.filter((m) =>
      ['constitution', 'canon', 'workingMemory', 'immutableTranscript'].includes(
        compiled.layout!.blocks[m.id]!.zone
      )
    );
  };
  expect(JSON.stringify(stable(before.snapshot))).toContain('등대에 불이 들어왔다.');
  expect(JSON.stringify(stable(after.snapshot))).toBe(JSON.stringify(stable(before.snapshot)));
  expect(after.snapshot.promptCompilation!.cachePlan).toEqual(
    before.snapshot.promptCompilation!.cachePlan
  );
  const compiled = after.snapshot.promptCompilation!;
  const lore = compiled.messages.find((m) => m.id === 'semantic.turn.dynamic-lore')!;
  expect(compiled.layout!.blocks[lore.id]!.zone).toBe('turnFrame');
  const text = lore.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
  expect(text).toContain('<turn_lore>');
  expect(text).toContain(seoha.text);
  expect(text).toContain(minjae.text);
  expect(text).not.toContain('yujin_END');
  const frame = compiled.messages.find((m) => m.id === 'semantic.turn.narrative-frame')!;
  expect(frame.content).toEqual([
    {
      type: 'text',
      text: frozen.turnFrameMd
        .split('\n')
        .filter((line) => !line.endsWith('`entity:seoha`'))
        .join('\n'),
    },
  ]);
  expect(JSON.stringify(compiled.messages)).toContain(narrative.scriptContextMd);
  expect(after.input.catalog.some((r) => r.id === seoha.id)).toBe(false);
  expect(after.input.tools).toContain('knowledge.read');
  const read = executeTool(after.snapshot, {
    callId: 'read',
    name: 'knowledge.read',
    args: { ids: ['entity:seoha', minjae.id] },
  });
  expect(read.denied).toBe(false);
  expect(JSON.stringify(read.result)).toContain('seoha_END');
  const body = encodeAnthropic(after.request).body;
  const diagnostics = requestLore(
    after.snapshot,
    after.request,
    {
      role: 'main',
      connectionId: 'local',
      protocol: 'anthropic-messages-v1',
      modelId: after.request.modelId,
      method: 'POST',
      url: 'https://example.invalid',
      body,
      headers: {},
      bodySha256: '',
      stablePrefixSha256: '',
    },
    { pinned: after.input.pinnedSources ?? [] }
  );
  for (const item of [seoha, minjae]) {
    expect(item.sourceKind).toBe('narrative-entity');
    expect(diagnostics.entries).toContainEqual({
      id: item.id,
      title: item.title,
      via: 'selected',
      delivery: 'full',
    });
  }
  expect(diagnostics.selection).toMatchObject({ selected: 2, evaluated: 4 });
});

test('only complete retained slices suppress questions and hints, including canonical references', async () => {
  const { snapshot, seoha, yujin } = scene();
  const frame = snapshot.narrative!;
  frame.turnFrameMd = frame.turnFrameMd.replace('`entity:yujin`', '`' + yujin.id + '`');
  snapshot.loreContext!.entries = [retain(seoha, 13), retain(seoha, 0, 13), retain(yujin, 0, 13)];
  const partial = compileSnapshotPrompt(snapshot);
  const manifest = (value: RunSnapshot) =>
    JSON.stringify(
      value.promptCompilation!.messages.find((m) => m.id === 'semantic.turn.narrative-frame')!
        .content
    );
  expect(manifest(partial)).toContain(yujin.id);
  expect(manifest(partial)).not.toContain('entity:seoha');
  const { prepared, questions } = await selectWithMockJev(snapshot);
  expect(questions.some((q) => q.entry.id === seoha.id)).toBe(false);
  expect(questions.some((q) => q.entry.id === yujin.id)).toBe(true);
  expect(manifest(compileSnapshotPrompt(prepared))).not.toContain('loaded_references');
  expect(frame.turnFrameMd).toContain('<loaded_references>');
});

function sheets(seed: Resource, tokens: number[]) {
  return tokens.map((cost, index) => {
    const text = ' x'.repeat(cost);
    expect(countTextTokens(text)).toBe(cost);
    return { ...seed, title: '시트 ' + index, id: seed.id + '-' + index, text };
  });
}

function attachPackage(snapshot: RunSnapshot) {
  snapshot.profile!.packageAttachments = [{ id: 'pack', revision: 1, role: 'module' }];
  snapshot.profile!.packages = [
    {
      id: 'pack',
      revision: 1,
      version: 2,
      title: '패키지',
      description: '',
      loreActivation: { mode: 'model' },
      lore: [
        {
          id: 'note',
          title: '안내',
          description: '',
          text: '인쇄소 기록',
          loading: 'discoverable',
        },
      ],
    },
  ];
}

test('single mixed batch protects package and document slots and caps entities at eight', async () => {
  const { snapshot, seoha, doc } = scene();
  const entities = sheets(seoha, Array(10).fill(60));
  const mixed = withResources(snapshot, [...entities, doc]);
  attachPackage(mixed);
  const { receipts, questions, prepared } = await selectWithMockJev(mixed);
  expect(questions).toHaveLength(12);
  expect(questions.filter((q) => q.task.startsWith('Would the writer'))).toHaveLength(10);
  expect(receipts).toHaveLength(2);
  expect(receipts[0]!.selected).toEqual(['note']);
  expect(receipts[1]!.selected).toEqual([doc.id, ...entities.slice(0, 8).map((r) => r.id)]);
  expect(receipts[1]!.omitted).toEqual(
    entities.slice(8).map((r) => ({ id: r.id, reason: 'budget' }))
  );
  expect(nativeWorkSelectedLoreResources(prepared)).toEqual([doc, ...entities.slice(0, 8)]);
  expect(receipts[1]!.judgment?.selectedTokens).toBe(countTextTokens(doc.text) + 480);
});

test('full sheet costs enforce 3,000 per entity and 10,000 total even for tiny cards', async () => {
  const { snapshot, seoha } = scene();
  const entities = sheets(seoha, [3001, 3000, 3000, 3000, 1000, 1]);
  const { receipts, questions } = await selectWithMockJev(withResources(snapshot, entities));
  expect(questions).toHaveLength(5);
  expect(questions.some((q) => q.entry.id === entities[0]!.id)).toBe(false);
  expect(receipts[0]!.judgment?.selectedTokens).toBe(10_000);
  expect(receipts[0]!.selected).toEqual(entities.slice(1, 5).map((r) => r.id));
  expect(receipts[0]!.omitted).toEqual(
    [0, 5].map((index) => ({ id: entities[index]!.id, reason: 'budget' }))
  );
});

test.each([
  { maxRetainedEntries: 2, maxRetainedTokens: 5000, maxSelectedTokens: 5000 },
  { maxRetainedEntries: 5, maxRetainedTokens: 1000, maxSelectedTokens: 5000 },
  { maxRetainedEntries: 5, maxRetainedTokens: 5000, maxSelectedTokens: 600 },
])(
  'respects the shared limits with retained lore %o',
  async ({ maxRetainedEntries, maxRetainedTokens, maxSelectedTokens }) => {
    const { snapshot, seoha } = scene();
    const [prior, first, second] = sheets(seoha, [400, 600, 1]);
    const value = withResources(snapshot, [prior!, first!, second!]);
    value.loreContext!.entries = [retain(prior!)];
    value.profile!.loreContext = {
      ...DEFAULT_LORE_CONTEXT,
      maxRetainedEntries,
      maxRetainedTokens,
      judgment: { ...DEFAULT_LORE_CONTEXT.judgment, maxSelectedTokens },
    };
    const { receipts } = await selectWithMockJev(value);
    expect(receipts[0]!.selected).toEqual([first!.id]);
    expect(receipts[0]!.omitted).toEqual([{ id: second!.id, reason: 'budget' }]);
  }
);

test('hash replay includes card context, unabridged body, order and policy', () => {
  const { snapshot, seoha, yujin } = scene();
  const value = withResources(snapshot, [seoha, yujin]);
  const hashes = loreSelectionAttemptInputHashes(value);
  const persisted = JSON.parse(JSON.stringify(persistedContextSnapshot(snapshot, value)));
  expect(loreSelectionAttemptInputHashes(persisted)).toEqual(hashes);
  const changedTail = { ...seoha, text: seoha.text + ' changed outside the excerpt' };
  for (const items of [
    [yujin, seoha],
    [changedTail, yujin],
  ]) {
    expect(loreSelectionAttemptInputHashes(withResources(value, items))).not.toEqual(hashes);
  }
  persisted.narrative.cast = [];
  expect(loreSelectionAttemptInputHashes(persisted)).not.toEqual(hashes);
  value.profile!.loreContext = {
    ...DEFAULT_LORE_CONTEXT,
    judgment: { ...DEFAULT_LORE_CONTEXT.judgment, threshold: 0.8 },
  };
  expect(loreSelectionAttemptInputHashes(value)).not.toEqual(hashes);
});

test('missing credentials and transport failures leave the prompt unchanged without a second attempt', async () => {
  const { snapshot } = scene();
  const before = compileSnapshotPrompt(snapshot).promptCompilation;
  for (const credential of [undefined, 'mock']) {
    const events = loreHooks();
    const send = vi.fn(async () => new Response('', { status: 503 }));
    const result = await prepareLoreSelection(snapshot, events, {
      reserveCalls: 1,
      judgment: { credential: () => credential, fetch: send },
    });
    expect(compileSnapshotPrompt(result.snapshot).promptCompilation).toEqual(before);
    if (credential) expect(result.snapshot.loreSelection?.entries[0]?.error).toBe('JEV_HTTP_503');
    else expect(result.snapshot.loreSelection?.entries).toEqual([]);
    await prepareLoreSelection(result.snapshot, events, {
      reserveCalls: 1,
      judgment: { credential: () => 'mock', fetch: send },
    });
    expect(send).toHaveBeenCalledTimes(credential ? 1 : 0);
    expect(events.onAttemptStart).toHaveBeenCalledTimes(credential ? 1 : 0);
  }
});

test.each([false, true])(
  'native-only timeout is six seconds without shortening mixed batches (mixed=%s)',
  async (mixed) => {
    const { snapshot } = scene();
    if (mixed) attachPackage(snapshot);
    const events = loreHooks();
    const send = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(new Error('timeout')), {
            once: true,
          });
        })
    );
    vi.useFakeTimers();
    try {
      const pending = prepareLoreSelection(snapshot, events, {
        reserveCalls: 1,
        judgment: { credential: () => 'mock', fetch: send },
      });
      await vi.advanceTimersByTimeAsync(5999);
      expect(send).toHaveBeenCalledTimes(1);
      expect(events.onAttemptFinish).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(events.onAttemptFinish).toHaveBeenCalledTimes(mixed ? 0 : 1);
      if (mixed) await vi.advanceTimersByTimeAsync(54000);
      const result = await pending;
      expect(result.snapshot.loreSelection!.entries.map((r) => r.error)).toEqual(
        mixed ? ['JEV_TIMEOUT', 'JEV_TIMEOUT'] : ['JEV_TIMEOUT']
      );
      expect(result.usage.modelCalls).toBe(1);
      expect(events.signal.aborted).toBe(false);
      expect(nativeWorkSelectedLoreResources(result.snapshot)).toEqual([]);
      expect(compileSnapshotPrompt(result.snapshot).promptCompilation).toEqual(
        compileSnapshotPrompt(snapshot).promptCompilation
      );
    } finally {
      vi.useRealTimers();
    }
  }
);

test('offstage references cannot promote illustration profiles, and only reader-visible docs can hint', async () => {
  const { snapshot, doc, minjae } = scene();
  const { prepared } = await selectWithMockJev(snapshot);
  const profiles = [
    minjae.title,
    doc.title,
    '기록자',
    ...Array.from({ length: 32 }, (_, i) => '후보' + i),
  ];
  const draw = (value: RunSnapshot) =>
    buildIllustrationScene(
      {
        id: 'source',
        createdAt: '2026-12-16T00:00:00.000Z',
        parentRevision: null,
        runId: null,
        chatId: value.chatId,
        text: '기록자가 나갔다.',
        hash: 'test',
      },
      value,
      {
        version: 1,
        task: 'render',
        generator: 'codex',
        settingsRevision: 1,
        styleGuidance: '',
        maxAutoRetries: 0,
        characterProfiles: profiles.map((name, i) => ({ id: 'c' + i, name, appearance: '외모' })),
      },
      false
    ).scopedCharacterProfiles?.map((item) => item.name);
  expect(draw(prepared)).toEqual([doc.title, '기록자']);
  const narrowed = structuredClone(prepared);
  narrowed.narrative!.readerVisibleResources = [minjae];
  expect(draw(narrowed)).toEqual(draw(snapshot));
});
