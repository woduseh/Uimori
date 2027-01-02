import { expect, test, vi } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { sceneParticipants } from '../core/cast-selection.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import {
  nativeWorkJevCandidates,
  nativeWorkSelectedLoreResources,
  nativeWorkSelectedVisualCandidates,
  nativeWorkSelectedVoiceCandidates,
} from '../core/lore-selection.js';
import { createEmptyNativeWork, type NativeVisualAsset } from '../core/native-work.js';
import { PROMPT_COMPILER_VERSION } from '../core/risu-prompt.js';
import { sha256Hex } from '../core/sha256.js';
import { countTextTokens } from '../core/text-tokens.js';
import type { RunSnapshot } from '../core/types.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { requestLore } from '../server/execution/request-lore.js';
import { buildIllustrationScene } from '../server/illustration/runner-context.js';
import { createEntity, createVoiceSeed } from '../server/library/narrative-graph-store.js';
import { measureMainContext } from '../server/story/context-planning.js';
import { selectLoreContext } from '../server/story/lore-context.js';
import {
  loreSelectionAttemptInputHashes,
  loreSelectionTargets,
  prepareLoreSelection,
  selectedLoreReceiptTokens,
} from '../server/story/lore-selection.js';
import { resolveNarrativeContext } from '../server/story/narrative-context.js';
import { loreHooks, selectWithMockJev } from './fixtures/lore-selection.js';
import { createTestStore } from './fixtures/story.js';

function scene(cgCount = 10) {
  const store = createTestStore();
  const bot = store.product.content({
    kind: 'bot',
    format: NATIVE_WORK_FORMAT,
    title: '막차',
    description: '',
    work: createEmptyNativeWork(),
  }) as NativeWorkContent;
  const station = createEntity(store, bot.id, {
    kind: 'location',
    slug: 'station',
    name: '간이역',
  }).entity;
  const speakers = ['서하', '유진', '민재'].map(
    (name, index) =>
      createEntity(store, bot.id, {
        kind: 'character',
        slug: 'speaker-' + index,
        name,
        sceneBriefMd: name + '의 장면 브리프',
        canonDetailMd: name + '의 지난 겨울',
      }).entity
  );
  function seed(index: number, tag: string, priority: number, textMd: string) {
    return createVoiceSeed(store, bot.id, {
      entityId: speakers[index]!.id,
      channel: 'dialogue',
      title: '예문 제목 ' + priority,
      priority,
      textMd,
      situationTags: [tag],
      intentTags: [],
      partnerIds: [],
      visibility: { kind: 'public' },
    }).voiceSeed;
  }
  seed(0, '막차', 50, 'RULE_SAMPLE');
  seed(0, 'ＨＥＳＩＴＡＴＥ', 5, 'DUPLICATE_SAMPLE');
  seed(0, 'farewell', 25, 'SECOND_SAMPLE');
  const winners = speakers.map((_, i) =>
    seed(i, 'hesitate', 40 - i, 'VOICE_SAMPLE_' + i + ' x'.repeat(380))
  );
  const assets: Record<string, NativeVisualAsset> = {};
  for (let i = 0; i < cgCount; i++) {
    assets['cg-' + i] = { role: 'cg', use: 'cue', event: '차창' + i, aliases: ['window-' + i] };
  }
  for (let i = 0; i < 9; i++) {
    assets['bg-' + i] = {
      role: 'background',
      use: 'ambient',
      locationId: station.id,
      alt: '승강장' + i,
    };
  }
  assets.requested = { role: 'cg', use: 'cue', tags: ['막차'] };
  assets.zero = { role: 'cg', use: 'ambient', tags: ['폭설'] };
  assets.manual = { role: 'cg', use: 'explicit', tags: ['막차'] };
  assets.hidden = { role: 'cg', use: 'hidden', tags: ['막차'] };
  // The frozen profile is sufficient. No image storage or provider is needed.
  bot.work.visuals = { assets };
  bot.work.images = Object.keys(assets).map((id) => ({
    id,
    title: id,
    description: '',
    allowedUse: 'inline',
    mime: 'image/png',
    blobHash: sha256Hex(id),
  }));
  bot.work.defaultLocationId = station.id;
  bot.work.documents = [
    { id: 'table', title: '시간표', mode: 'on-demand', textMd: '야간 운행 기록' },
  ];
  const chat = store.createChat('역', { botId: bot.id });
  const base: RunSnapshot = {
    chatId: chat.id,
    parentRevision: null,
    settingsRevision: chat.settingsRevision,
    settings: { maxCalls: 3 },
    request: '서하와 유진이 민재에게 막차를 묻는다.',
    history: [],
    resources: [],
    logicalHistory: [
      { id: 'start', role: 'assistant', text: '비가 그쳤다.', sourceKind: 'authored-start' },
    ],
    profile: {
      chatId: chat.id,
      revision: 1,
      routes: { main: null, translation: null },
      nativeWork: bot,
      models: {
        main: {
          id: 'writer',
          title: 'writer',
          revision: 1,
          connectionId: 'test',
          modelId: 'claude-fable-5-2',
          maxOutputTokens: 2048,
          temperature: null,
          connection: {
            id: 'test',
            title: 'test',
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
  function freeze(audience: 'writer' | 'reader' = 'writer') {
    const frozen = resolveNarrativeContext(
      store,
      {
        ...base,
        packageStart: {
          mode: 'authored',
          packageId: bot.id,
          packageRevision: bot.revision,
          startId: 'opening',
          text: '비가 그쳤다.',
          title: '도입',
          staging: { presentIds: speakers.slice(0, 2).map((s) => s.id) },
        },
      },
      { consumeDirection: false, audience }
    )!;
    return selectLoreContext(
      { ...base, ...frozen },
      { canonHash: 'test', parentEligible: false, parentReads: [] }
    );
  }
  return { base, bot, freeze, winners, snapshot: freeze() };
}

function frame(value: RunSnapshot) {
  const compiled = buildMainProviderRequest(value).snapshot.promptCompilation!;
  const message = compiled.messages.find((m) => m.id === 'semantic.turn.narrative-frame')!;
  expect(compiled.layout!.blocks[message.id]!.zone).toBe('turnFrame');
  return message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

function diagnostics(value: RunSnapshot) {
  const { snapshot, request, input } = buildMainProviderRequest(value);
  return requestLore(
    snapshot,
    request,
    {
      role: 'main',
      connectionId: 'test',
      protocol: 'anthropic-messages-v1',
      modelId: request.modelId,
      method: 'POST',
      url: 'https://example.invalid',
      body: encodeAnthropic(request).body,
      headers: {},
      bodySha256: '',
      stablePrefixSha256: '',
    },
    { pinned: input.pinnedSources ?? [] }
  );
}

test('optional CGs, transitions and voice samples share one native judgment and only extend Zone 5', async () => {
  const { snapshot, winners } = scene();
  const n = snapshot.narrative!;
  n.scriptContextMd = '스크립트 브리핑';
  n.turnFrameMd = n.turnFrameMd.replace('## 시점과 장면 구도', '## 투영 후 구도');
  const original = structuredClone(n);
  const visuals = n.visualJevCandidates!;
  const voices = n.voiceJevCandidates!;
  expect(n.turnFrameMd).toContain('{{img::requested}}');
  expect(n.turnFrameMd).toContain('RULE_SAMPLE');
  expect(n.turnFrameMd).not.toContain('VOICE_SAMPLE');
  expect(visuals.map((v) => v.imageId)).toEqual([
    'cg-5',
    'bg-6',
    'cg-6',
    'bg-7',
    'cg-7',
    'bg-8',
    'cg-8',
    'cg-9',
    'zero',
  ]);
  expect(voices.map((v) => v.tags)).toEqual([
    ['hesitate'],
    ['hesitate'],
    ['hesitate'],
    ['farewell'],
  ]);
  expect(voices.slice(0, 3).map((v) => v.seed.id)).toEqual(winners.map((s) => s.id));
  const before = buildMainProviderRequest(snapshot);
  const { prepared, questions, body, receipts } = await selectWithMockJev(snapshot);
  const lore = nativeWorkJevCandidates(snapshot);
  expect(receipts).toHaveLength(1);
  expect(questions).toHaveLength(lore.length + visuals.length + voices.length);
  expect(body).not.toMatch(/VOICE_SAMPLE|SECOND_SAMPLE|DUPLICATE_SAMPLE|RULE_SAMPLE/u);
  expect(
    questions.filter((q) => q.task.startsWith('Does this speaker')).map((q) => q.entry)
  ).toEqual(
    voices.map(({ entityName, tags, seed }) => ({
      entityName,
      tags,
      situation: seed.title,
    }))
  );
  expect(questions.filter((q) => q.task.startsWith('Would offering this optional'))).toHaveLength(
    visuals.length
  );
  const selected = nativeWorkSelectedVisualCandidates(prepared);
  expect(selected.map((v) => v.imageId)).toEqual(['cg-5', 'bg-6', 'cg-6', 'bg-7', 'cg-7']);
  expect(nativeWorkSelectedVoiceCandidates(prepared).map((v) => v.seed.id)).toEqual(
    winners.slice(0, 2).map((s) => s.id)
  );
  expect(nativeWorkSelectedLoreResources(prepared)).toEqual(lore);
  expect(prepared.narrative).toEqual(original);
  expect(sceneParticipants(prepared.narrative!.cast).map((s) => s.entityId)).toEqual(
    winners.slice(0, 2).map((s) => s.entityId)
  );
  expect(prepared.narrativeReceipt).toEqual(snapshot.narrativeReceipt);
  expect(prepared.loreContext).toEqual(snapshot.loreContext);
  const after = buildMainProviderRequest(prepared);
  const stable = (s: RunSnapshot) => {
    const c = s.promptCompilation!;
    return JSON.stringify(
      c.messages.filter((m) =>
        ['constitution', 'canon', 'workingMemory', 'immutableTranscript'].includes(
          c.layout!.blocks[m.id]!.zone
        )
      )
    );
  };
  expect(stable(before.snapshot)).toContain('비가 그쳤다.');
  expect(stable(after.snapshot)).toBe(stable(before.snapshot));
  expect(after.snapshot.promptCompilation!.cachePlan).toEqual(
    before.snapshot.promptCompilation!.cachePlan
  );
  const text = frame(prepared);
  expect(text).toContain('## 투영 후 구도');
  expect(text).toContain('RULE_SAMPLE');
  expect(JSON.stringify(after.request)).toContain('스크립트 브리핑');
  for (const v of selected) expect(text).toContain(`{{img::${v.canonicalAlias}}} (${v.label})`);
  const [visual, voice] = text
    .slice(text.indexOf('## 장면 그림 · 추가 참고'))
    .split('\n\n## 상황별 말투');
  expect(visual.length).toBeLessThanOrEqual(600);
  expect(countTextTokens('## 상황별 말투' + voice)).toBeLessThanOrEqual(1000);
  for (const s of winners.slice(0, 2)) {
    expect(voice).toContain(s.title);
    expect(voice).toContain(s.textMd);
  }
  expect(voice).not.toMatch(/VOICE_SAMPLE_2|SECOND_SAMPLE/u);
  expect(after.input.catalog.some((item) => /^(visual|voice):/u.test(item.id))).toBe(false);
  const report = diagnostics(prepared);
  expect(report.selection).toEqual({
    total: lore.length,
    evaluated: lore.length,
    selected: lore.length,
  });
  expect(report.entries.some((item) => /^(visual|voice):/u.test(item.id))).toBe(false);
  const profiles = [
    '차창5',
    '승강장6',
    '시간표',
    ...Array.from({ length: 32 }, (_, i) => '인물' + i),
  ];
  const illustration = buildIllustrationScene(
    {
      id: 'scene',
      chatId: prepared.chatId,
      text: '시간이 흐른다.',
      hash: 'test',
      runId: null,
      parentRevision: null,
      createdAt: '2026-12-16T00:00:00.000Z',
    },
    prepared,
    {
      version: 1,
      task: 'render',
      generator: 'codex',
      settingsRevision: 1,
      styleGuidance: '',
      maxAutoRetries: 0,
      characterProfiles: profiles.map((name, i) => ({ id: 'p' + i, name, appearance: '외모' })),
    },
    false
  );
  expect(illustration.scopedCharacterProfiles?.map((p) => p.name)).toEqual(['시간표']);
});

test('a full lore budget still leaves independent room for voice and whole visual tags', async () => {
  const { snapshot } = scene(65);
  const n = snapshot.narrative!;
  expect(n.visualJevCandidates).toHaveLength(48);
  expect(n.visualJevCandidates!.filter((v) => v.role === 'background')).toHaveLength(3);
  const doc = nativeWorkJevCandidates(snapshot)[0]!;
  snapshot.profile!.loreContext = {
    ...DEFAULT_LORE_CONTEXT,
    maxRetainedEntries: 1,
    maxRetainedTokens: countTextTokens(doc.text),
  };
  n.voiceJevRemainingTokens = 400;
  for (const v of n.visualJevCandidates!) v.canonicalAlias = v.imageId + 'x'.repeat(170);
  const { prepared, receipts } = await selectWithMockJev(snapshot);
  expect(receipts[0]!.judgment!.selectedTokens).toBe(countTextTokens(doc.text));
  expect(nativeWorkSelectedLoreResources(prepared)).toEqual([doc]);
  expect(nativeWorkSelectedVoiceCandidates(prepared)).toHaveLength(1);
  const selected = nativeWorkSelectedVisualCandidates(prepared);
  const text = frame(prepared);
  const extra = text
    .slice(text.indexOf('## 장면 그림 · 추가 참고'), text.indexOf('## 상황별 말투'))
    .trim();
  expect(selected).toHaveLength(2);
  expect(extra.length).toBeLessThanOrEqual(600);
  expect(extra.match(/\{\{img::[^}]+\}\}/gu)).toEqual(
    selected.map((v) => `{{img::${v.canonicalAlias}}}`)
  );
});

test('confidence can prefer a later tag or zero-score CG, without replacing the original frame', async () => {
  const { snapshot } = scene();
  const { prepared } = await selectWithMockJev(snapshot, (title, entry) => {
    if (entry.tags?.includes('farewell') || title === 'zero') return 0.95;
    if (entry.entityName === '서하') return 0.8;
    return 0.1;
  });
  expect(nativeWorkSelectedLoreResources(prepared)).toEqual([]);
  expect(nativeWorkSelectedVoiceCandidates(prepared).map((v) => v.tags)).toEqual([['farewell']]);
  expect(nativeWorkSelectedVisualCandidates(prepared).map((v) => v.imageId)).toEqual(['zero']);
  const text = frame(prepared);
  expect(text).toContain(snapshot.narrative!.turnFrameMd);
  expect(text).toContain('SECOND_SAMPLE');
  expect(text).not.toContain('VOICE_SAMPLE');
  expect(diagnostics(prepared).selection?.selected).toBe(0);
});

function attachPackage(snapshot: RunSnapshot) {
  const pkgText = '매점의 물건';
  snapshot.profile!.packageAttachments = [{ id: 'pack', revision: 1, role: 'module' }];
  snapshot.profile!.packages = [
    {
      id: 'pack',
      revision: 1,
      version: 2,
      title: '부록',
      description: '',
      loreActivation: { mode: 'model' },
      lore: [
        { id: 'store', title: '매점', description: '', text: pkgText, loading: 'discoverable' },
      ],
    },
  ];
  return countTextTokens(pkgText);
}

test('mixed package, docs and entities retain their slots and token counts as the executor pops supplements', async () => {
  const { snapshot } = scene();
  const lore = nativeWorkJevCandidates(snapshot);
  const loreTokens = lore.reduce((n, item) => n + countTextTokens(item.text), 0);
  const pkgTokens = attachPackage(snapshot);
  snapshot.profile!.loreContext = {
    ...DEFAULT_LORE_CONTEXT,
    maxRetainedEntries: lore.length + 1,
    maxRetainedTokens: loreTokens + pkgTokens,
  };
  const { prepared, receipts, body } = await selectWithMockJev(snapshot, (title) =>
    title.includes('매점') ? 0.7 : 1
  );
  expect(body).not.toContain('VOICE_SAMPLE');
  expect(receipts).toHaveLength(2);
  expect(receipts[0]!.selected).toEqual(['store']);
  const result = receipts[1]!;
  expect(result.judgment!.selectedTokens).toBe(loreTokens);
  expect(nativeWorkSelectedLoreResources(prepared)).toEqual(lore);
  expect(result.selected).toHaveLength(lore.length + 7);
  let measured = measureMainContext(prepared).estimatedInputTokens;
  expect(Number.isFinite(measured)).toBe(true);
  while (result.selected.length > lore.length) {
    const removed = result.selected.pop()!;
    expect(removed).toMatch(/^(visual|voice):/u);
    result.omitted.push({ id: removed, reason: 'budget' });
    expect(selectedLoreReceiptTokens(prepared, result.key)).toBe(loreTokens);
    delete prepared.promptCompilation;
    const next = measureMainContext(prepared).estimatedInputTokens;
    expect(next).toBeLessThan(measured);
    measured = next;
  }
  expect(nativeWorkSelectedLoreResources(prepared)).toEqual(lore);
  expect(frame(prepared)).not.toMatch(/추가 참고|상황별 말투 참고/u);
});

test('frozen order, labels, representative text and remaining budget participate in replay hashes', () => {
  const { snapshot } = scene();
  const hashes = loreSelectionAttemptInputHashes(snapshot);
  expect(hashes).toHaveLength(1);
  const saved = JSON.parse(JSON.stringify(snapshot)) as RunSnapshot;
  expect(loreSelectionAttemptInputHashes(saved)).toEqual(hashes);
  function changed(edit: (n: NonNullable<RunSnapshot['narrative']>) => void) {
    const copy = structuredClone(saved);
    edit(copy.narrative!);
    expect(loreSelectionAttemptInputHashes(copy)).not.toEqual(hashes);
  }
  changed((n) => {
    n.visualJevCandidates = n.visualJevCandidates!.toReversed();
  });
  changed((n) => {
    n.visualJevCandidates![0]!.label += '변경';
  });
  changed((n) => {
    n.voiceJevCandidates = n.voiceJevCandidates!.toReversed();
  });
  changed((n) => {
    n.voiceJevCandidates![0]!.seed.textMd += '변경';
  });
  changed((n) => {
    n.voiceJevRemainingTokens = 0;
  });
  changed((n) => {
    n.effectivePolicy.context.voice = 'compact';
  });
});

test('only the Semantic IR writer receives candidates, respecting density, bot assets and voice mode', () => {
  const { base, bot, freeze } = scene();
  const reader = freeze('reader');
  expect(reader.narrative!.voiceJevCandidates).toBeUndefined();
  expect(reader.narrative!.visualJevCandidates).toBeUndefined();
  base.promptCompilerVersion = PROMPT_COMPILER_VERSION;
  const legacy = freeze();
  expect(legacy.narrative!.voiceJevCandidates).toBeUndefined();
  expect(legacy.narrative!.visualJevCandidates).toBeUndefined();
  delete base.promptCompilerVersion;
  base.settings.botAssets = false;
  expect(freeze().narrative!.visualJevCandidates).toBeUndefined();
  expect(freeze().narrative!.voiceJevCandidates).toHaveLength(4);
  base.settings.botAssets = true;
  bot.work.visuals!.defaultDensity = 'off';
  expect(freeze().narrative!.visualJevCandidates).toBeUndefined();
  delete bot.work.visuals!.defaultDensity;
  for (const voice of ['compact', 'off'] as const) {
    bot.work.policy = { context: { voice } };
    expect(freeze().narrative!.voiceJevCandidates).toBeUndefined();
    expect(freeze().narrative!.visualJevCandidates).toBeDefined();
  }
});

test('supplements still evaluate cleanly when lore candidates are empty and stay isolated from requestLore', async () => {
  const { snapshot } = scene();
  const n = snapshot.narrative!;
  n.loadedResourceIds = n.visibleResources.map((r) => r.id);
  expect(nativeWorkJevCandidates(snapshot)).toEqual([]);
  expect(loreSelectionTargets(snapshot)).toHaveLength(1);
  const { prepared: standalone, receipts: standaloneReceipts } = await selectWithMockJev(snapshot);
  expect(standaloneReceipts).toHaveLength(1);
  expect(standaloneReceipts[0]!.judgment!.selectedTokens).toBe(0);
  expect(nativeWorkSelectedLoreResources(standalone)).toEqual([]);
  expect(nativeWorkSelectedVoiceCandidates(standalone)).toHaveLength(2);
  expect(nativeWorkSelectedVisualCandidates(standalone)).toHaveLength(5);
  expect(diagnostics(standalone).selection).toBeUndefined();

  // When a model-activated package is also present, supplements share its single batch call.
  attachPackage(snapshot);
  const { prepared, receipts } = await selectWithMockJev(snapshot);
  expect(receipts[0]!.selected).toEqual(['store']);
  expect(receipts[1]!.judgment!.selectedTokens).toBe(0);
  expect(nativeWorkSelectedVoiceCandidates(prepared)).toHaveLength(2);
  expect(nativeWorkSelectedVisualCandidates(prepared)).toHaveLength(5);
  expect(diagnostics(prepared).selection).toEqual({ total: 1, evaluated: 1, selected: 1 });
});

test('the native batch keeps the credential gate and six-second timeout with no retry', async () => {
  const { snapshot } = scene();
  const hooks = loreHooks();
  const send = vi.fn(
    (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init!.signal!.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
      })
  );
  const missing = await prepareLoreSelection(snapshot, hooks, {
    reserveCalls: 1,
    judgment: { credential: () => undefined, fetch: send },
  });
  expect(send).not.toHaveBeenCalled();
  expect(missing.usage.modelCalls).toBe(0);
  expect(frame(missing.snapshot)).toBe(frame(snapshot));
  vi.useFakeTimers();
  try {
    const options = { reserveCalls: 1, judgment: { credential: () => 'mock', fetch: send } };
    const pending = prepareLoreSelection(snapshot, hooks, options);
    await vi.advanceTimersByTimeAsync(5999);
    expect(hooks.onAttemptFinish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const timedOut = await pending;
    expect(timedOut.snapshot.loreSelection!.entries[0]!.error).toBe('JEV_TIMEOUT');
    expect(frame(timedOut.snapshot)).toBe(frame(snapshot));
    await prepareLoreSelection(timedOut.snapshot, hooks, options);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

test('character-owned overflow CGs include entityName in both JEV questions and Zone 5 labels', async () => {
  const { bot, freeze } = scene(0);
  const initial = freeze();
  const speaker = initial.narrative!.activeCastSummary[0]!;
  const assets: Record<string, NativeVisualAsset> = {};
  for (let i = 0; i < 8; i++) {
    assets[`hug-${i}`] = {
      role: 'cg',
      use: 'cue',
      entityId: speaker.entityId,
      event: i === 7 ? 'hug' : `pose-${i}`,
    };
  }
  bot.work.visuals = { assets };
  bot.work.images = Object.keys(assets).map((id) => ({
    id,
    title: id,
    description: '',
    allowedUse: 'inline',
    mime: 'image/png',
    blobHash: sha256Hex(id),
  }));
  const fresh = freeze();
  const hugCandidate = fresh.narrative!.visualJevCandidates!.find((v) => v.imageId === 'hug-7');
  expect(hugCandidate).toBeDefined();
  expect(hugCandidate).toMatchObject({
    entityName: speaker.name,
    label: `${speaker.name} · hug`,
  });
  const { questions, prepared } = await selectWithMockJev(fresh);
  const visualQ = questions.find((q) => q.entry.id === hugCandidate!.id);
  expect(visualQ?.entry).toMatchObject({
    title: `${speaker.name} · hug`,
    character: speaker.name,
  });
  expect(frame(prepared)).toContain(
    `{{img::${hugCandidate!.canonicalAlias}}} (${speaker.name} · hug)`
  );
});
