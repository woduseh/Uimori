import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient } from '@tanstack/react-query';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION, type ChatBackup } from '../core/chat-backup.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import {
  createEmptyNativeCreativeProgram,
  isNativeCreativeProgram,
  type NativeCreativeProgramV1,
} from '../core/creative-preset.js';
import { evaluateNarrativeVisibility } from '../core/narrative-visibility.js';
import { NATIVE_TRANSFER_VERSION_V2, NATIVE_TRANSFER_VERSION_V3 } from '../core/native-transfer.js';
import { validateNativeTransfer } from '../core/native-transfer-validation.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import type { PromptPreset } from '../core/product.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { executeTool } from '../core/provider.js';
import { isSemanticProviderPrompt } from '../core/provider-prompt.js';
import { createApp } from '../server/app.js';
import { importChatBackup } from '../server/chat/chat-backup.js';
import { captureChatCopy } from '../server/chat/chat-copy.js';
import {
  readChatVariables,
  writeChatVariablesInTransaction,
} from '../server/chat/chat-variables.js';
import { editSource } from '../server/chat/source-editing.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { previewNextRequest } from '../server/execution/request-preview.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { readRunSnapshot, readStoredRunSnapshot } from '../server/execution/run-projections.js';
import { retryRun } from '../server/execution/run-retry.js';
import { recordAutoIllustrationContinuity } from '../server/illustration/illustration-continuity.js';
import { storeImage } from '../server/illustration/image-storage.js';
import {
  illustrationJob,
  reserveIllustrationPlan,
  retryIllustration,
} from '../server/illustration/illustrations.js';
import { builtinPromptTemplate } from '../server/library/builtin-prompts.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  createVoiceSeed,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { extractNativePhemeProgram } from '../server/library/native-pheme-preset.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import {
  applyWorkspacePromptPreset,
  modelWorkspace,
  promptWorkspace,
  updateModelWorkspace,
} from '../server/library/prompt-workspace.js';
import {
  captureResourceBundle,
  importResourceBundle,
  prepareBundle,
} from '../server/library/resource-bundle.js';
import { exportRisuPrompt } from '../server/risu/risu-export.js';
import { prepareNativeRisuRequest } from '../server/risu/risu-native-request.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { buildTranslationNativeCbsContext } from '../server/risu/risu-native-translation.js';
import { contextDependencyKey } from '../server/story/context-dependency.js';
import { contextSourceRefs, withContextProjection } from '../server/story/context-planning.js';
import { inspectNarrativeEyes } from '../server/story/narrative-context.js';
import type { Store } from '../server/store.js';
import { attachSseInvalidationBridge, queryKeys } from '../web/lib/query-client.js';
import { fixtureSettings, reserveIllustration } from './fixtures/illustration.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const dirs: string[] = [];
const stores: Store[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-pr8-app-'));
  dirs.push(dir);
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'test',
    testMode: true,
    updateCheck: false,
  });
  await app.ready();
  apps.push(app);
  const store = (app as FastifyInstance & { store: Store }).store;
  const conn = store.product.connection({
    title: 'Test OpenAI',
    protocol: 'openai-responses-v1',
    endpoint: 'https://api.openai.com/v1',
    apiKey: 'sk-test-pr8',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Test Main Model',
    connectionId: conn.id,
    modelId: 'gpt-5.4',
    maxOutputTokens: 1024,
    temperature: null,
    enabled: true,
  });
  const mw = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: mw.revision,
    routes: { ...mw.routes, main: { id: model.id } },
    translationPolicy: mw.translationPolicy,
  });
  return { app, store, dir };
}

function makeNativeWork(
  store: Store,
  options: {
    title?: string;
    mode?: 'novel' | 'roleplay';
    policyInheritance?: NativeWorkContent['work']['policyInheritance'];
  } = {}
) {
  const work = createEmptyNativeWork(options.mode ?? 'novel');
  work.premiseMd = '오래된 항구 서점에서 펼쳐지는 회상과 진실.';
  work.worldMd = '안개 낀 항구 구도심.';
  if (options.policyInheritance) work.policyInheritance = options.policyInheritance;
  return store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: options.title ?? 'PR8 테스트 작품',
    description: 'PR8 통합 테스트 작품',
    work,
  }) as NativeWorkContent;
}

describe('PR 8 — Editable Native Creative Preset & Native Phēmē', () => {
  test('extracts verified built-in Phēmē into editable NativeCreativeProgramV1, preserves Block 22, stays on uimori-semantic-ir-1 after edit, and rejects non-Phēmē clone / .risup export', async () => {
    const { app, store } = await makeApp();
    const phemeTemplate = builtinPromptTemplate('pheme-novel');
    expect(phemeTemplate).toBeTruthy();

    const phemePreset = store.product.promptPreset({
      title: phemeTemplate!.title,
      role: 'main',
      program: phemeTemplate!.program,
      values: phemeTemplate!.values,
    }) as PromptPreset;

    // Summary marks built-in Phēmē accurately without scanning full body in UI.
    const summaries = store.product.promptMetadata();
    const phemeSummary = summaries.find((item) => item.id === phemePreset.id);
    expect(phemeSummary?.phemeBuiltin).toBe(true);
    expect(phemeSummary?.programKind).toBe('risu');

    // 1-click clone into editable NativeCreativeProgramV1 via HTTP endpoint.
    const cloneRes = await app.inject({
      method: 'POST',
      url: `/api/prompt-presets/${phemePreset.id}/clone-native`,
      payload: {},
    });
    expect(cloneRes.statusCode).toBe(200);
    const cloned = cloneRes.json() as PromptPreset;
    expect(isNativeCreativeProgram(cloned.program)).toBe(true);
    const nativeProgram = cloned.program as NativeCreativeProgramV1;
    expect(nativeProgram.origin?.family).toBe('pheme');
    expect(nativeProgram.origin?.edition).toBe('v6.1.1');
    expect(nativeProgram.defaultPolicy.mode).toBe('novel');
    expect(nativeProgram.constitution.creativePrinciplesMd).toBeTruthy();
    expect(nativeProgram.direction.handoffMd).toContain('It is yours now, Phēmē.');
    expect(nativeProgram.direction.handoffMd).toContain('Your judgment and craft are trusted.');
    // No raw CBS macro noise leaked into extracted literary craft.
    const combinedExtracted = [
      nativeProgram.constitution.welcomeMd,
      nativeProgram.constitution.creativePrinciplesMd,
      nativeProgram.constitution.characterCraftMd,
      nativeProgram.constitution.proseCraftMd,
      nativeProgram.direction.readerPreferencesMd,
      nativeProgram.direction.responseStyleMd,
      nativeProgram.direction.handoffMd,
    ].join('\n');
    expect(combinedExtracted).not.toContain('{{getglobalvar::');
    expect(combinedExtracted).not.toContain('{{#if');

    // Edit 1 character and save — MUST stay on uimori-semantic-ir-1 (NEVER downgrade to legacy Risu!).
    const editedProgram: NativeCreativeProgramV1 = structuredClone(nativeProgram);
    editedProgram.constitution.proseCraftMd = `${editedProgram.constitution.proseCraftMd ?? ''}\n문장 리듬을 한 호흡 더 차분하게 유지한다.`;
    const savedEdited = store.product.promptPreset(
      {
        expectedRevision: cloned.revision,
        title: `${cloned.title} 편집`,
        role: 'main',
        program: editedProgram,
        values: {},
      },
      cloned.id
    ) as PromptPreset;
    expect(isNativeCreativeProgram(savedEdited.program)).toBe(true);
    const editedSummary = store.product.promptMetadata().find((item) => item.id === savedEdited.id);
    expect(editedSummary?.programKind).toBe('native-semantic');
    expect(editedSummary?.phemeBuiltin).toBeUndefined();

    // Apply edited native preset as workspace main prompt and verify Semantic IR compilation.
    const ws = promptWorkspace(store);
    applyWorkspacePromptPreset(store, {
      expectedRevision: ws.revision,
      role: 'main',
      presetId: savedEdited.id,
    });
    const work = makeNativeWork(store, { title: '네이티브 프리셋 작품' });
    const chat = store.createChat('네이티브 프리셋 테스트', { botId: work.id });
    const profile = store.product.snapshot(chat.id, 'main', null);
    const snapshot = store.transaction(() =>
      freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: null,
          settingsRevision: chat.settingsRevision,
          settings: chat.settings,
          request: '서점 문을 열고 들어선다.',
          history: [],
          resources: store.product.resources(chat.id, profile),
          profile,
        },
        { purpose: 'run', runId: 'run-native-edit' }
      )
    );
    const readySnap = snapshot.contextPlan ? withContextProjection(snapshot, [], null) : snapshot;
    const compiled = compileSnapshotPrompt(readySnap);
    expect(compiled.promptCompilation?.compilerVersion).toBe('uimori-semantic-ir-1');
    expect(compiled.narrativeReceipt?.compilerVersion).toBe('uimori-semantic-ir-1');
    const built = buildMainProviderRequest(compiled);
    expect(isSemanticProviderPrompt(built.request.prompt)).toBe(true);
    expect(JSON.stringify(built.request.prompt)).toContain(
      '문장 리듬을 한 호흡 더 차분하게 유지한다.'
    );
    expect(JSON.stringify(built.request.prompt)).toContain('It is yours now, Phēmē.');

    // Non-Phēmē RISUP preset cannot be cloned via clone-native; original Phēmē RISUP remains intact.
    const plainRisu = store.product.promptPreset({
      title: '일반 리수 프리셋',
      role: 'main',
      program: createDefaultRisuPrompt('Plain instructions'),
      values: {},
    }) as PromptPreset;
    const rejectClone = await app.inject({
      method: 'POST',
      url: `/api/prompt-presets/${plainRisu.id}/clone-native`,
      payload: {},
    });
    expect(rejectClone.statusCode).toBe(400);
    expect(rejectClone.json().code).toBe('NATIVE_PHEME_SOURCE_UNVERIFIED');

    // Legacy Phēmē RISUP still exports cleanly while Native Creative Preset rejects .risup honestly.
    expect(() => exportRisuPrompt(phemePreset)).not.toThrow();
    expect(() => exportRisuPrompt(savedEdited)).toThrow(/NATIVE_PRESET_RISUP_UNSUPPORTED/);
    const plainProgram = plainRisu.program;
    if (isNativeCreativeProgram(plainProgram)) throw new Error('expected risu program');
    expect(() => extractNativePhemeProgram(plainProgram, {})).toThrow();
  });

  test('NativeWork.policyInheritance follows active Native Creative Preset when opted in and preserves work defaults when omitted', () => {
    const store = createTestStore();
    stores.push(store);

    const nativeProgram = createEmptyNativeCreativeProgram('roleplay');
    nativeProgram.defaultPolicy.authorship.responseUnit = 'manuscript';
    nativeProgram.defaultPolicy.perspective = {
      person: 'first',
      distance: 'deep',
      unreliableNarrator: true,
    };
    nativeProgram.defaultPolicy.form = 'epistolary';
    nativeProgram.defaultPolicy.context.epistemicMode = 'hint_only';

    const preset = store.product.promptPreset({
      title: '서간체 1인칭 네이티브 프리셋',
      role: 'main',
      program: nativeProgram,
      values: {},
    }) as PromptPreset;
    const ws = promptWorkspace(store);
    applyWorkspacePromptPreset(store, {
      expectedRevision: ws.revision,
      role: 'main',
      presetId: preset.id,
    });

    // Work A opts into inheriting all 4 axes from active preset.
    const inheritingWork = makeNativeWork(store, {
      title: '프리셋 따르기 작품',
      mode: 'novel',
      policyInheritance: { authorship: true, perspective: true, form: true, context: true },
    });
    const chatA = store.createChat('상속 채팅', { botId: inheritingWork.id });
    const profileA = store.product.snapshot(chatA.id, 'main', null);
    const snapA = store.transaction(() =>
      freezeReservationSnapshot(
        store,
        {
          chatId: chatA.id,
          parentRevision: null,
          settingsRevision: chatA.settingsRevision,
          settings: chatA.settings,
          request: '편지를 써 내려간다.',
          history: [],
          resources: store.product.resources(chatA.id, profileA),
          profile: profileA,
        },
        { purpose: 'run', runId: 'run-inherit' }
      )
    );
    expect(snapA.narrative?.effectivePolicy.mode).toBe('roleplay');
    // Editable Native Creative Presets honor responseUnit directly (no Phēmē RISUP override).
    expect(snapA.narrative?.effectivePolicy.authorship.responseUnit).toBe('manuscript');
    expect(snapA.narrative?.effectivePolicy.perspective.person).toBe('first');
    expect(snapA.narrative?.effectivePolicy.perspective.distance).toBe('deep');
    expect(snapA.narrative?.effectivePolicy.perspective.unreliableNarrator).toBe(true);
    expect(snapA.narrative?.effectivePolicy.form).toBe('epistolary');
    expect(snapA.narrative?.effectivePolicy.context.epistemicMode).toBe('hint_only');

    // Work B omits policyInheritance — keeps its own novel/prose/strict defaults unchanged.
    const explicitWork = makeNativeWork(store, {
      title: '작품 지정 유지 작품',
      mode: 'novel',
    });
    const chatB = store.createChat('직접 지정 채팅', { botId: explicitWork.id });
    const profileB = store.product.snapshot(chatB.id, 'main', null);
    const snapB = store.transaction(() =>
      freezeReservationSnapshot(
        store,
        {
          chatId: chatB.id,
          parentRevision: null,
          settingsRevision: chatB.settingsRevision,
          settings: chatB.settings,
          request: '항구를 바라본다.',
          history: [],
          resources: store.product.resources(chatB.id, profileB),
          profile: profileB,
        },
        { purpose: 'run', runId: 'run-explicit' }
      )
    );
    expect(snapB.narrative?.effectivePolicy.mode).toBe('novel');
    expect(snapB.narrative?.effectivePolicy.form).toBe('prose');
    expect(snapB.narrative?.effectivePolicy.perspective.person).toBe('auto');
    expect(snapB.narrative?.effectivePolicy.context.epistemicMode).toBe('dramatic_irony');
  });

  test('.uimori bundle emits v3 for NativeCreativeProgramV1 while keeping non-native bundles on legacy v1/v2', () => {
    const store = createTestStore();
    stores.push(store);

    const risuPreset = store.product.promptPreset({
      title: '레거시 리수 프리셋',
      role: 'main',
      program: createDefaultRisuPrompt('Legacy prompt'),
      values: {},
    }) as PromptPreset;
    const nativeProgram = createEmptyNativeCreativeProgram('novel');
    nativeProgram.constitution.creativePrinciplesMd = '네이티브 번들 무손실 왕복 확인 문구.';
    const nativePreset = store.product.promptPreset({
      title: '네이티브 번들 프리셋',
      role: 'main',
      program: nativeProgram,
      values: {},
    }) as PromptPreset;

    const legacyBundle = captureResourceBundle(
      store,
      [{ kind: 'prompt-preset', id: risuPreset.id }],
      'library'
    );
    expect(legacyBundle.version).toBeLessThanOrEqual(NATIVE_TRANSFER_VERSION_V2);

    const v3Bundle = captureResourceBundle(
      store,
      [{ kind: 'prompt-preset', id: nativePreset.id }],
      'library'
    );
    expect(v3Bundle.version).toBe(NATIVE_TRANSFER_VERSION_V3);
    expect(() => validateNativeTransfer(v3Bundle)).not.toThrow();

    const dest = createTestStore();
    stores.push(dest);
    const prepared = prepareBundle(v3Bundle);
    importResourceBundle(dest, {
      file: v3Bundle,
      digest: prepared.preview.digest,
      idempotencyKey: 'native-preset-roundtrip-1',
    });
    const restored = dest.product
      .all('prompt-preset')
      .find((item) => item.title === '네이티브 번들 프리셋') as PromptPreset;
    expect(restored).toBeTruthy();
    expect(isNativeCreativeProgram(restored.program)).toBe(true);
    expect((restored.program as NativeCreativeProgramV1).constitution.creativePrinciplesMd).toBe(
      '네이티브 번들 무손실 왕복 확인 문구.'
    );
  });
});

describe('PR 8 — Narrative Time Anchor / Flashback & RelationshipFactDetails & Character Eyes', () => {
  test('Flashback Time Anchor has 0 future leaks across wire, knowledge.*, story.*, CBS variables, Story Guide, and compaction, auto-omits flashback commit from present, fails closed 409 on stale anchor, and remaps on copy-retry', async () => {
    const { app, store } = await makeApp();
    const work = makeNativeWork(store, { title: '회상 누출 검증 작품', mode: 'novel' });

    const seoha = createEntity(store, work.id, {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      summaryMd: '구도심 서점 점주.',
      voiceProfile: { baselineMd: '차분하고 정중한 존댓말.' },
    }).entity;
    const yujin = createEntity(store, work.id, {
      slug: 'yujin',
      kind: 'character',
      name: '유진',
      summaryMd: '서점을 찾는 대학생.',
      voiceProfile: { baselineMd: '솔직하고 다정한 반말.' },
    }).entity;

    const warmRelation = createRelation(store, work.id, {
      fromEntityId: seoha.id,
      toEntityId: yujin.id,
      relationKind: '단골과 점주',
      direction: 'mutual',
      summaryMd: 'WARM_BASELINE_REL_1001: 서로를 아끼며 우산을 나눠 쓰는 따뜻한 사이.',
      voiceHintMd: 'WARM_VOICE_HINT_1002: 부드러운 농담과 다정한 어조.',
      visibility: 'public',
    }).relation;

    const secret = createEpistemic(store, work.id, {
      slug: 'basement-key',
      subjectEntityId: seoha.id,
      title: '지하실 열쇠의 비밀',
      truthMd: 'SECRET_TOKEN_9981: 서하는 사실 유진의 친언니이며 지하실 열쇠를 숨겨 두었다.',
      revealConditionMd: '유진이 오래된 사진을 발견했을 때',
      disclosurePolicy: 'strict',
      defaultRevealed: false,
    }).epistemic;

    const secretRelation = createRelation(store, work.id, {
      fromEntityId: seoha.id,
      toEntityId: yujin.id,
      relationKind: '숨겨진 자매',
      direction: 'mutual',
      summaryMd: 'SECRET_REL_TOKEN_8844: 실은 친자매 관계다.',
      voiceHintMd: '비밀스러운 애정.',
      visibility: 'secret',
      epistemicId: secret.id,
    }).relation;

    upsertEpistemicHolder(store, work.id, secret.id, seoha.id, {
      state: 'knows',
      perceivedMd: '친동생 유진에게 사실을 숨기고 있다.',
      observableBehaviorMd: '유진이 비를 맞고 오면 말없이 수건을 건넨다.',
      coverStoryMd: '그저 정이 많은 서점 주인.',
      permittedCluesMd: '유진의 생일 날짜를 무심코 기억한다.',
    });
    upsertEpistemicHolder(store, work.id, secret.id, yujin.id, {
      state: 'believes',
      perceivedMd: '서하는 그저 친절한 동네 서점 점주라고 믿는다.',
      observableBehaviorMd: '서하에게 편하게 책 추천을 부탁한다.',
      coverStoryMd: '단골 서점 주인.',
      permittedCluesMd: '',
    });

    createVoiceSeed(store, work.id, {
      entityId: yujin.id,
      title: '평소 서하에게 하는 말투',
      channel: 'dialogue',
      partnerIds: [seoha.id],
      textMd: 'VOICE_SEED_WARM_2001: "점주님, 오늘도 비 오네요. 따뜻한 차 한 잔 주실래요?"',
      priority: 10,
    });

    const chat = store.createChat('회상 테스트 채팅', { botId: work.id });

    // Fix focal POV to 유진 so strict epistemic gating applies to her perspective.
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        defaultPerspective: { person: 'third', distance: 'limited', focalEntityId: yujin.id },
      },
    });

    // Scene 1: peaceful day before secret is revealed + day-1 variable checkpoint.
    store.transaction(() => {
      writeChatVariablesInTransaction(
        store,
        chat.id,
        {
          expectedRevision: 0,
          expectedSourceHash: null,
          idempotencyKey: 'var-s1',
          values: { mood_var: 'calm_day1' },
        },
        false
      );
    });
    const s1 = completedSource(
      store,
      chat.id,
      'SCENE1_TEXT_1111: 비 오는 오후, 서하가 유진에게 따뜻한 홍차를 건넸다.'
    );

    // Scene 2: secret learned, relationship fractures, day-2 fact + variable + Story Note + compaction summary!
    store.transaction(() => {
      writeChatVariablesInTransaction(
        store,
        chat.id,
        {
          expectedRevision: readChatVariables(store, chat.id).revision,
          expectedSourceHash: s1.hash,
          idempotencyKey: 'var-s2',
          values: { mood_var: 'betrayed_day2' },
        },
        false
      );
    });
    const s2 = completedSource(
      store,
      chat.id,
      'SCENE2_TEXT_2222: 유진은 낡은 사진 뒷면에서 서하의 본명을 보고 충격에 휩싸였다.'
    );

    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s2.id,
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: yujin.id,
        state: 'knows',
        perceivedMd: '서하가 친언니였음을 알게 되었다.',
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s2.id,
      kind: 'fact',
      op: 'assert',
      payload: {
        kind: 'fact',
        factType: 'event',
        textMd: 'SCENE2_FACT_7721: 유진이 지하실 열쇠와 사진을 모두 확인했다.',
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s2.id,
      kind: 'fact',
      op: 'assert',
      payload: {
        kind: 'fact',
        factType: 'relationship',
        textMd: '서하와 유진의 관계가 진실 발각 이후 차갑게 얼어붙었다.',
        relationship: {
          relationId: warmRelation.id,
          state: 'active',
          summaryMd: 'FRACTURED_REL_3001: 배신감으로 멀어진 차가운 사이.',
          voiceHintMd: 'FRACTURED_VOICE_3002: 차갑고 거리감 있는 짧은 말투.',
        },
      },
    });
    // Also verify a public relationship ledger fact referencing a SECRET relation NEVER unlocks it!
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      payload: {
        kind: 'fact',
        factType: 'relationship',
        textMd: '자매 관계 갱신 메모',
        relationship: {
          relationId: secretRelation.id,
          state: 'active',
          summaryMd: 'SECRET_REL_OVERRIDE_9999: 절대 누출되면 안 되는 비밀 관계 요약',
        },
      },
    });

    // Story note anchored at Scene 2.
    store.story.notes.write(chat.id, {
      text: 'NOTE_SCENE2_6611: 진실 발각 후 갈등 메모',
      author: 'author',
      expectedRevision: 0,
      expectedHeadRevision: s2.id,
      idempotencyKey: 'note-s2',
    });

    // Publish a present-day compaction checkpoint covering Scene 1 & Scene 2.
    const presentProfile = store.product.snapshot(chat.id, 'main', s2.id);
    const presentSnap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: s2.id,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: '현재 시점 확인',
        history: store.history(s2.id),
        resources: store.product.resources(chat.id, presentProfile),
        profile: presentProfile,
      },
      {
        purpose: 'preview-main',
        executionClock: () => ({ iso: '2026-12-17T00:00:00.000Z', unix: 1 }),
      }
    );
    const preparedPresent = store.context.prepareRun(presentSnap);
    const presentRefs = contextSourceRefs(preparedPresent);
    const presentCompacted = store.context.publishPrepared(
      {
        ...preparedPresent,
        contextPlan: {
          ...preparedPresent.contextPlan!,
          status: 'ready',
          dependencyKey: contextDependencyKey(preparedPresent, {
            compactedCount: presentRefs.length,
          }),
          estimatedInputTokens: 100,
          compacted: presentRefs,
          recentSourceRevisions: [],
          summary: 'SUMMARY_CONTAINS_SCENE2_5511: 유진이 서하의 정체를 알아챈 뒤의 요약.',
        },
      },
      { origin: 'manual' }
    );
    expect(presentCompacted.contextPlan?.checkpoint).toBeTruthy();

    // === 1. Zero-LLM "인물의 눈으로 보기" (GET /api/chats/:chatId/narrative-eyes) ===
    // Stage a 1-shot reveal to verify read-only eyes NEVER consumes or mutates chat_turn_frame!
    const stagedFrame = store.narrativeLedger.updateFrame(chat.id, {
      direction: {
        revealAuthorizations: [{ secretId: secret.id, scope: 'next-generation' }],
      },
    });

    const eyesSeohaRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/narrative-eyes?entityId=${seoha.id}`,
    });
    expect(eyesSeohaRes.statusCode).toBe(200);
    const eyesSeoha = eyesSeohaRes.json();
    expect(eyesSeoha.entityName).toBe('서하');
    expect(eyesSeoha.hiddenSecretCount).toBe(0);
    expect(JSON.stringify(eyesSeoha.knownFacts)).toContain('SECRET_TOKEN_9981');

    // 유진 at Scene 1 flashback anchor: DOES NOT know secret, sees warm baseline relation, 0 leaks!
    const eyesYujinFlashbackRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/narrative-eyes?entityId=${yujin.id}&anchorSourceId=${s1.id}`,
    });
    expect(eyesYujinFlashbackRes.statusCode).toBe(200);
    const eyesYujinS1 = eyesYujinFlashbackRes.json();
    expect(eyesYujinS1.mode).toBe('flashback');
    expect(eyesYujinS1.anchorSourceId).toBe(s1.id);
    expect(eyesYujinS1.anchorSceneNumber).toBe(1);
    expect(eyesYujinS1.hiddenSecretCount).toBe(1);
    const eyesYujinS1Json = JSON.stringify(eyesYujinS1);
    expect(eyesYujinS1Json).not.toContain('SECRET_TOKEN_9981');
    expect(eyesYujinS1Json).not.toContain('SECRET_REL_TOKEN_8844');
    expect(eyesYujinS1Json).not.toContain('SECRET_REL_OVERRIDE_9999');
    expect(eyesYujinS1Json).not.toContain('FRACTURED_REL_3001');
    expect(eyesYujinS1Json).not.toContain('SCENE2_FACT_7721');
    expect(eyesYujinS1Json).toContain('WARM_BASELINE_REL_1001');
    expect(eyesYujinS1Json).toContain('WARM_VOICE_HINT_1002');
    expect(eyesYujinS1Json).toContain('VOICE_SEED_WARM_2001');
    expect(eyesYujinS1.beliefs).toEqual([
      expect.objectContaining({
        epistemicId: null,
        title: null,
        state: 'believes',
        perceivedMd: '서하는 그저 친절한 동네 서점 점주라고 믿는다.',
      }),
    ]);
    expect(
      eyesYujinS1.observableCues.some(
        (c: { holderEntityId: string }) => c.holderEntityId === seoha.id
      )
    ).toBe(true);

    // 유진 at Present (after Scene 2): KNOWS secret, sees fractured Scene 2 relation!
    const eyesYujinPresentRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/narrative-eyes?entityId=${yujin.id}`,
    });
    expect(eyesYujinPresentRes.statusCode).toBe(200);
    const eyesYujinPresent = eyesYujinPresentRes.json();
    expect(eyesYujinPresent.mode).toBe('present');
    expect(eyesYujinPresent.hiddenSecretCount).toBe(0);
    expect(JSON.stringify(eyesYujinPresent)).toContain('SECRET_TOKEN_9981');
    expect(JSON.stringify(eyesYujinPresent)).toContain('FRACTURED_REL_3001');
    expect(JSON.stringify(eyesYujinPresent)).toContain('FRACTURED_VOICE_3002');

    // Verify GET /narrative-eyes did NOT mutate chat_turn_frame or consume 1-shot reveals!
    const frameAfterEyes = store.narrativeLedger.readFrame(chat.id);
    expect(frameAfterEyes.revision).toBe(stagedFrame.revision);
    expect(frameAfterEyes.direction?.revealAuthorizations).toEqual([
      { secretId: secret.id, scope: 'next-generation' },
    ]);

    // === 2. Flashback Run anchored to Scene 1 (written at head = s2.id) ===
    store.narrativeLedger.updateFrame(chat.id, {
      direction: {
        timeAnchor: { sourceId: s1.id, sourceHash: s1.hash },
      },
    });

    // Request preview reflects flashback mode & 0 stale error.
    const preview = await previewNextRequest(store, chat.id, '그날 오후의 대화를 회상한다.');
    expect(preview.snapshot.stale).toBe(false);
    expect(preview.narrative?.readScopeMode).toBe('flashback');
    expect(preview.narrative?.flashbackSceneNumber).toBe(1);
    expect(preview.narrative?.timeAnchor).toEqual({
      sourceId: s1.id,
      sourceHash: s1.hash,
    });

    // Reserve Scene 3 (Flashback) via real run creation transaction!
    const fbProfile = store.product.snapshot(chat.id, 'main', s2.id);
    const { run: fbRun } = store.transaction(() =>
      store.createRunInTransaction(
        chat.id,
        {
          request: '회상: 첫 장면 직후 서하와 나눈 대화.',
          expectedRevision: s2.id,
          expectedSettingsRevision: chat.settingsRevision,
          expectedProfileRevision: fbProfile.revision,
          idempotencyKey: 'flashback-run-3',
        },
        (current) => ({
          chatId: chat.id,
          parentRevision: s2.id,
          settingsRevision: current.settingsRevision,
          settings: current.settings,
          request: '회상: 첫 장면 직후 서하와 나눈 대화.',
          history: store.history(s2.id),
          resources: store.product.resources(chat.id, fbProfile),
          profile: fbProfile,
        })
      )
    );

    expect(fbRun.parentRevision).toBe(s2.id);
    expect(fbRun.snapshot.readScope).toEqual({
      writeParentRevision: s2.id,
      readThroughRevision: s1.id,
      mode: 'flashback',
    });
    expect(fbRun.snapshot.history.map((h) => h.revision)).toEqual([s1.id]);
    expect(fbRun.snapshot.profile?.variableState?.values).toEqual({ mood_var: 'calm_day1' });
    expect(fbRun.snapshot.narrative?.turnFrameMd).toContain(
      '- 시간 기준: 회상 장면 (1장 직후 시점의 인식과 관계 기준)'
    );
    expect(fbRun.snapshot.narrative?.turnFrameMd).toContain('WARM_BASELINE_REL_1001');
    expect(fbRun.snapshot.narrative?.turnFrameMd).toContain('WARM_VOICE_HINT_1002');

    // Wire body (through full prepareNativeRisuRun + context ready + compileSnapshotPrompt + buildMainProviderRequest): 0 future leaks!
    const preparedFbBase = await prepareNativeRisuRun(fbRun.snapshot);
    const preparedFb = compileSnapshotPrompt(
      preparedFbBase.contextPlan ? withContextProjection(preparedFbBase, [], null) : preparedFbBase
    );
    const fbWire = JSON.stringify(buildMainProviderRequest(preparedFb).request);
    for (const forbidden of [
      'SECRET_TOKEN_9981',
      'SECRET_REL_TOKEN_8844',
      'SECRET_REL_OVERRIDE_9999',
      'SCENE2_TEXT_2222',
      'SCENE2_FACT_7721',
      'FRACTURED_REL_3001',
      'FRACTURED_VOICE_3002',
      'NOTE_SCENE2_6611',
      'betrayed_day2',
      'SUMMARY_CONTAINS_SCENE2_5511',
    ]) {
      expect(fbWire, `flashback wire leaked ${forbidden}`).not.toContain(forbidden);
    }

    // knowledge.search / knowledge.read & story.search / story.read: 0 future leaks!
    const kSearch = JSON.stringify(
      executeTool(preparedFb, { callId: 't1', name: 'knowledge.search', args: { query: '지하실' } })
    );
    expect(kSearch).not.toContain('SECRET_TOKEN_9981');
    expect(kSearch).not.toContain('FRACTURED_REL_3001');
    const sSearch = JSON.stringify(
      executeTool(preparedFb, { callId: 't2', name: 'story.search', args: { query: '사진' } })
    );
    expect(sSearch).not.toContain('SCENE2_TEXT_2222');
    const sRead1 = JSON.stringify(
      executeTool(preparedFb, {
        callId: 't3',
        name: 'story.read',
        args: { sceneNumber: 1 },
      })
    );
    expect(sRead1).toContain('SCENE1_TEXT_1111');
    expect(sRead1).not.toContain('SCENE2_TEXT_2222');
    const sRead2 = executeTool(preparedFb, {
      callId: 't4',
      name: 'story.read',
      args: { sceneNumber: 2 },
    });
    expect(sRead2.denied).toBe(true);
    expect(JSON.stringify(sRead2)).not.toContain('SCENE2_TEXT_2222');

    // Story Guide visible resources: 0 future leaks!
    const guideResJson = JSON.stringify(fbRun.snapshot.narrative?.storyGuideVisibleResources ?? []);
    expect(guideResJson).not.toContain('SECRET_TOKEN_9981');
    expect(guideResJson).not.toContain('FRACTURED_REL_3001');

    // Compaction reuse & isolation: present-day summary covering Scene 2 is NEVER reused,
    // and publishing a flashback compaction summary NEVER promotes onto context_heads!
    expect(store.context.previous(fbRun.snapshot)).toBeUndefined();
    const headBefore = store.context.current(chat.id).checkpoint?.id;
    const fbPrepared = store.context.prepareRun(fbRun.snapshot);
    const fbRefs = contextSourceRefs(fbPrepared);
    const fbPublished = store.context.publishPrepared(
      {
        ...fbPrepared,
        contextPlan: {
          ...fbPrepared.contextPlan!,
          status: 'ready',
          dependencyKey: contextDependencyKey(fbPrepared, { compactedCount: fbRefs.length }),
          estimatedInputTokens: 100,
          compacted: fbRefs,
          recentSourceRevisions: [],
          summary: 'FLASHBACK_ONLY_SUMMARY_4411',
        },
      },
      { origin: 'automatic' }
    );
    expect(fbPublished.contextPlan?.checkpoint).toBeTruthy();
    expect(store.context.current(chat.id).checkpoint?.id).toBe(headBefore);

    // Commit Scene 3 (Flashback) -> appended at head = s2.id, live variables untouched, auto-omitted!
    store.startRun(fbRun.id);
    const s3 = store.completeRun(
      fbRun.id,
      'FLASHBACK_UNIQUE_TOKEN_3344: 그날 오후 서하는 웃으며 작은 책갈피를 건넸다.',
      { modelCalls: 1, inputTokens: 100, outputTokens: 50, costUsd: 0 }
    );
    expect(s3.parentRevision).toBe(s2.id);
    expect(store.chat(chat.id).headRevision).toBe(s3.id);
    expect(readChatVariables(store, chat.id).values).toEqual({ mood_var: 'betrayed_day2' });

    const frameAfterCommit = store.narrativeLedger.readFrame(chat.id);
    expect(frameAfterCommit.defaults.sceneOverrides?.[s3.id]).toEqual({ kind: 'omitted' });

    // === 3. Scene 4 (Present-Day) retains Scene 2 knowledge & does NOT back-contaminate from Scene 3 ===
    const p4Profile = store.product.snapshot(chat.id, 'main', s3.id);
    const snap4 = store.transaction(() =>
      freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: s3.id,
          settingsRevision: chat.settingsRevision,
          settings: chat.settings,
          request: '현재로 돌아와 서하를 마주한다.',
          history: store.history(s3.id),
          resources: store.product.resources(chat.id, p4Profile),
          profile: p4Profile,
        },
        { purpose: 'run', runId: 'run-present-4' }
      )
    );
    expect(snap4.readScope).toBeUndefined();
    expect(snap4.profile?.variableState?.values).toEqual({ mood_var: 'betrayed_day2' });
    const preparedSnap4Base = await prepareNativeRisuRun(snap4);
    const preparedSnap4 = compileSnapshotPrompt(
      preparedSnap4Base.contextPlan
        ? withContextProjection(preparedSnap4Base, [], null)
        : preparedSnap4Base
    );
    const wire4 = JSON.stringify(buildMainProviderRequest(preparedSnap4).request);
    expect(wire4).toContain('SECRET_TOKEN_9981');
    expect(wire4).toContain('FRACTURED_REL_3001');
    expect(wire4).toContain('SCENE2_TEXT_2222');
    expect(wire4).not.toContain('FLASHBACK_UNIQUE_TOKEN_3344');

    // === 4. Copy-Retry remaps timeAnchor by scene index into forked chat ===
    const retried = retryRun(store, fbRun.id, 'copy-retry-fb', { mode: 'copy' });
    expect(retried.created).toBe(true);
    expect(retried.run.chatId).not.toBe(chat.id);
    const forkedHistory = store.history(retried.run.parentRevision);
    expect(retried.run.snapshot.readScope?.mode).toBe('flashback');
    expect(retried.run.snapshot.readScope?.readThroughRevision).toBe(forkedHistory[0]!.revision);
    expect(retried.run.snapshot.narrativeReceipt?.timeAnchor?.sourceId).toBe(
      forkedHistory[0]!.revision
    );

    // === 5. Stale / Edited / Non-ancestor timeAnchor FAILS CLOSED with 409 ===
    const oldS1Hash = s1.hash;
    editSource(store, s1.id, {
      expectedRevision: 0,
      text: 'SCENE1_EDITED: 수정된 첫 장면 본문.',
    });
    // Staging with stale hash fails 409.
    expect(() =>
      store.narrativeLedger.updateFrame(chat.id, {
        direction: { timeAnchor: { sourceId: s1.id, sourceHash: oldS1Hash } },
      })
    ).toThrow(/NARRATIVE_TIME_ANCHOR_STALE/);

    // Inline stale anchor during reservation also fails closed with 409 (NEVER silently falls back to present!).
    const staleProfile = store.product.snapshot(chat.id, 'main', s3.id);
    expect(() =>
      store.transaction(() =>
        freezeReservationSnapshot(
          store,
          {
            chatId: chat.id,
            parentRevision: s3.id,
            settingsRevision: chat.settingsRevision,
            settings: chat.settings,
            request: '오래된 해시로 회상 시도',
            history: store.history(s3.id),
            resources: store.product.resources(chat.id, staleProfile),
            profile: staleProfile,
            turnDirection: { timeAnchor: { sourceId: s1.id, sourceHash: oldS1Hash } },
          },
          { purpose: 'run', runId: 'run-stale-anchor' }
        )
      )
    ).toThrow(/NARRATIVE_TIME_ANCHOR_STALE/);
  });

  test('RelationshipFactDetails deactivating a relation hides it at present while restoring it at a pre-deactivation flashback anchor', () => {
    const store = createTestStore();
    stores.push(store);
    const work = makeNativeWork(store, { title: '관계 비활성화 테스트' });
    const a = createEntity(store, work.id, {
      slug: 'alpha',
      kind: 'character',
      name: '알파',
    }).entity;
    const b = createEntity(store, work.id, {
      slug: 'beta',
      kind: 'character',
      name: '베타',
    }).entity;
    const rel = createRelation(store, work.id, {
      fromEntityId: a.id,
      toEntityId: b.id,
      relationKind: '동료',
      summaryMd: '서로를 신뢰하는 동료',
      voiceHintMd: '편안한 반말',
      visibility: 'public',
    }).relation;

    const chat = store.createChat('관계 테스트', { botId: work.id });
    const s1 = completedSource(store, chat.id, '함께 모험을 떠났다.');
    const s2 = completedSource(store, chat.id, '결별을 선언했다.');
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s2.id,
      kind: 'fact',
      op: 'assert',
      payload: {
        kind: 'fact',
        factType: 'relationship',
        textMd: '동료 관계를 종료했다.',
        relationship: { relationId: rel.id, state: 'inactive' },
      },
    });

    const graph = readNarrativeGraph(store.db, work.id);
    const presentState = store.narrativeLedger.readReplayedState(chat.id, s2.id).state;
    const presentVis = evaluateNarrativeVisibility(
      graph,
      presentState,
      {
        audience: 'writer',
        narration: 'limited',
        focalEntityId: a.id,
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: s2.id,
      },
      store.history(s2.id)
    );
    expect(presentVis.relations.some((r) => r.id === rel.id)).toBe(false);

    const flashbackState = store.narrativeLedger.readReplayedState(chat.id, s1.id).state;
    const flashbackVis = evaluateNarrativeVisibility(
      graph,
      flashbackState,
      {
        audience: 'writer',
        narration: 'limited',
        focalEntityId: a.id,
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: s1.id,
        timeAnchor: { sourceId: s1.id, sourceHash: s1.hash },
      },
      store.history(s1.id)
    );
    expect(flashbackVis.relations.some((r) => r.id === rel.id)).toBe(true);
    expect(flashbackVis.relations[0]?.voiceHintMd).toBe('편안한 반말');
    expect(flashbackVis.visibilityKey).not.toBe(presentVis.visibilityKey);
    expect(flashbackVis.policyKey).toBe(presentVis.policyKey);
  });

  test('inspectNarrativeEyes counts dramatic-irony secrets unknown to the character in hiddenSecretCount without leaking them into knownFacts', () => {
    const store = createTestStore();
    stores.push(store);
    const workDef = createEmptyNativeWork('novel');
    workDef.defaultPolicy.context.epistemicMode = 'dramatic_irony';
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '극적 아이러니 시선 테스트',
      description: '극적 아이러니 모드 검증',
      work: workDef,
    }) as NativeWorkContent;

    const seoha = createEntity(store, work.id, {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      summaryMd: '비밀을 알고 있는 인물',
    }).entity;
    const yujin = createEntity(store, work.id, {
      slug: 'yujin',
      kind: 'character',
      name: '유진',
      summaryMd: '비밀을 모르는 인물',
    }).entity;
    const secret = createEpistemic(store, work.id, {
      slug: 'ironic-secret',
      title: '서하의 가짜 신분',
      truthMd: '서하는 실제로 왕실 조사관이며 위장 잠입 중이다.',
      disclosurePolicy: 'dramatic_irony',
      defaultRevealed: false,
      subjectEntityId: seoha.id,
    }).epistemic;
    upsertEpistemicHolder(store, work.id, secret.id, seoha.id, {
      state: 'knows',
      perceivedMd: '임무 완료 전까지 정체를 숨긴다.',
      observableBehaviorMd: '문서를 넘길 때 시선을 낮춘다.',
    });
    upsertEpistemicHolder(store, work.id, secret.id, yujin.id, {
      state: 'suspects',
      perceivedMd: '평범한 서점 주인인 것 같지만 어딘가 수상하다.',
      observableBehaviorMd: '편하게 말을 건넨다.',
    });
    const secretRel = createRelation(store, work.id, {
      fromEntityId: seoha.id,
      toEntityId: yujin.id,
      relationKind: '비밀 임무 감시',
      summaryMd: '왕실 조사관으로서 몰래 감시 중 (SECRET_REL_IRONY_77)',
      voiceHintMd: '조사관 비밀 어투 (SECRET_VOICE_IRONY_88)',
      visibility: 'secret',
      epistemicId: secret.id,
    }).relation;
    createVoiceSeed(store, work.id, {
      entityId: yujin.id,
      title: '비밀 알게 된 뒤 말투',
      textMd: '당신이 왕실 조사관이었다니! (SECRET_SEED_IRONY_99)',
      visibility: { kind: 'requires-secret', secretId: secret.id },
    });

    const chat = store.createChat('극적 아이러니 채팅', { botId: work.id });
    const s1 = completedSource(store, chat.id, '두 사람이 서점에서 처음 만났다.');
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      payload: {
        kind: 'fact',
        factType: 'event',
        textMd: '왕실 명령서를 책장 뒤에 숨겼다 (SECRET_FACT_IRONY_66)',
        visibility: { kind: 'requires-secret', secretId: secret.id },
      },
    });

    const yujinEyes = inspectNarrativeEyes(store, { chatId: chat.id, entityId: yujin.id });
    expect(yujinEyes.epistemicMode).toBe('dramatic_irony');
    expect(yujinEyes.hiddenSecretCount).toBe(1);
    const yujinDump = JSON.stringify(yujinEyes);
    expect(yujinDump).not.toContain('왕실 조사관');
    expect(yujinDump).not.toContain('서하의 가짜 신분');
    expect(yujinDump).not.toContain('SECRET_FACT_IRONY_66');
    expect(yujinDump).not.toContain('SECRET_REL_IRONY_77');
    expect(yujinDump).not.toContain('SECRET_VOICE_IRONY_88');
    expect(yujinDump).not.toContain('SECRET_SEED_IRONY_99');
    expect(yujinEyes.beliefs[0]?.epistemicId).toBeNull();
    expect(yujinEyes.beliefs[0]?.title).toBeNull();
    expect(yujinEyes.activeRelations.some((r) => r.id === secretRel.id)).toBe(false);

    const seohaEyes = inspectNarrativeEyes(store, { chatId: chat.id, entityId: seoha.id });
    expect(seohaEyes.hiddenSecretCount).toBe(0);
    expect(JSON.stringify(seohaEyes.knownFacts)).toContain('왕실 조사관');
    expect(JSON.stringify(seohaEyes.knownFacts)).toContain('SECRET_FACT_IRONY_66');
    expect(seohaEyes.activeRelations.some((r) => r.id === secretRel.id)).toBe(true);
  });

  test('flashback scene illustration freezes and retries character profiles, auto-continuity, and prior research strictly at readScope.readThroughRevision', () => {
    const store = createTestStore();
    stores.push(store);
    const work = makeNativeWork(store, { title: '회상 삽화 시간 경계 테스트' });
    const seoha = createEntity(store, work.id, {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      summaryMd: '항구 서점 주인',
      projection: {
        illustration: {
          appearanceMd: '긴 흑발, 어두운 네이비 가디건',
          gender: 'female',
        },
      },
    }).entity;

    const chat = store.createChat('회상 삽화 채팅', { botId: work.id });
    const s1 = completedSource(store, chat.id, '장면 1: 아직 다치기 전 평온한 오후.');
    const s2 = completedSource(
      store,
      chat.id,
      '장면 2: 폭풍 속 사고로 왼쪽 눈썹에 깊은 흉터가 생겼다.'
    );
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s2.id,
      kind: 'fact',
      op: 'assert',
      payload: {
        kind: 'fact',
        factType: 'injury',
        subjectEntityId: seoha.id,
        textMd: '왼쪽 눈썹 위 붕대와 깊은 흉터',
      },
    });
    // Seed Scene 2 future auto-continuity AND completed prior illustrations on Scene 1 and Scene 2.
    recordAutoIllustrationContinuity(
      store,
      chat.id,
      s2.id,
      'FUTURE_SCAR_AUTO_CONTINUITY_8811',
      'Future scar caption'
    );
    const s1IllJob = reserveIllustration(store, s1, 'manual', {
      settings: fixtureSettings(),
      testMode: true,
    });
    const s2IllJob = reserveIllustration(store, s2, 'manual', {
      settings: fixtureSettings(),
      testMode: true,
    });
    store.db
      .prepare(`UPDATE illustration_jobs SET status='completed' WHERE id IN (?, ?)`)
      .run(s1IllJob.id, s2IllJob.id);
    const nowIso = new Date().toISOString();
    const hashS1 = '1'.repeat(64);
    const hashS2 = '2'.repeat(64);
    storeImage(store.db, { hash: hashS1, mime: 'image/png', bytes: Buffer.from([1, 2, 3]) });
    storeImage(store.db, { hash: hashS2, mime: 'image/png', bytes: Buffer.from([4, 5, 6]) });
    store.db
      .prepare(
        `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at) VALUES(?,?,?,?,?,?,?,?)`
      )
      .run(
        'ill-img-s1',
        s1IllJob.id,
        chat.id,
        0,
        'image/png',
        hashS1,
        JSON.stringify({ caption: 'ANCHOR_PRIOR_ILL_1122', prompt: 'calm bookstore' }),
        nowIso
      );
    store.db
      .prepare(
        `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at) VALUES(?,?,?,?,?,?,?,?)`
      )
      .run(
        'ill-img-s2',
        s2IllJob.id,
        chat.id,
        0,
        'image/png',
        hashS2,
        JSON.stringify({ caption: 'FUTURE_PRIOR_ILL_9911', prompt: 'bandaged eye scar' }),
        nowIso
      );

    // Commit Scene 3 as a flashback anchored to Scene 1 (before the Scene 2 injury!).
    store.narrativeLedger.updateFrame(chat.id, {
      direction: { timeAnchor: { sourceId: s1.id, sourceHash: s1.hash } },
    });
    const profileBeforeFlashback = store.product.snapshot(chat.id, 'main', s2.id);
    const { run: fbRun } = store.transaction(() =>
      store.createRun(
        chat.id,
        {
          request: '회상: 사고 이전의 오후를 떠올린다.',
          expectedRevision: s2.id,
          expectedSettingsRevision: chat.settingsRevision,
          expectedProfileRevision: profileBeforeFlashback.revision,
          idempotencyKey: 'idem-flashback-ill',
        },
        (current) => ({
          chatId: chat.id,
          parentRevision: s2.id,
          settingsRevision: current.settingsRevision,
          settings: current.settings,
          request: '회상: 사고 이전의 오후를 떠올린다.',
          history: store.history(s2.id),
          resources: store.product.resources(chat.id, profileBeforeFlashback),
          profile: profileBeforeFlashback,
        })
      )
    );
    expect(fbRun.snapshot.readScope).toEqual({
      writeParentRevision: s2.id,
      readThroughRevision: s1.id,
      mode: 'flashback',
    });
    store.startRun(fbRun.id);
    const s3 = store.completeRun(fbRun.id, '회상 장면: 흉터가 없던 시절 서점 창가에 앉아 있었다.', {
      modelCalls: 1,
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0,
    });

    // Present-day Scene 2 illustration SHOULD include the Scene 2 injury.
    const presentProfiles = illustrationJob(store, s2IllJob.id).input.characterProfiles ?? [];
    expect(JSON.stringify(presentProfiles)).toContain('왼쪽 눈썹 위 붕대와 깊은 흉터');

    // Flashback Scene 3 illustration MUST NOT replay Scene 2's future injury, auto-continuity, or prior image!
    const flashbackJob = reserveIllustrationPlan(store, s3, 'manual', {
      settings: fixtureSettings(),
      testMode: true,
    });
    const fbInput = illustrationJob(store, flashbackJob.id).input;
    expect(JSON.stringify(fbInput.characterProfiles ?? [])).toContain('긴 흑발');
    expect(JSON.stringify(fbInput.characterProfiles ?? [])).not.toContain(
      '왼쪽 눈썹 위 붕대와 깊은 흉터'
    );
    expect(JSON.stringify(fbInput.sceneAppearanceNotes ?? [])).not.toContain(
      'FUTURE_SCAR_AUTO_CONTINUITY_8811'
    );
    expect(JSON.stringify(fbInput.research?.prior ?? [])).toContain('ANCHOR_PRIOR_ILL_1122');
    expect(JSON.stringify(fbInput.research?.prior ?? [])).not.toContain('FUTURE_PRIOR_ILL_9911');

    // Retry path (when stripped job recomputes characterProfiles/notes/research) must also scope to readThroughRevision!
    const strippedInput = { ...fbInput };
    delete strippedInput.characterProfiles;
    delete strippedInput.sceneAppearanceNotes;
    delete strippedInput.research;
    store.db
      .prepare(
        `UPDATE illustration_jobs SET status='failed', error='TEST_FAIL', input=? WHERE id=?`
      )
      .run(JSON.stringify(strippedInput), flashbackJob.id);
    retryIllustration(store, flashbackJob.id);
    const retriedInput = illustrationJob(store, flashbackJob.id).input;
    expect(JSON.stringify(retriedInput.characterProfiles ?? [])).toContain('긴 흑발');
    expect(JSON.stringify(retriedInput.characterProfiles ?? [])).not.toContain(
      '왼쪽 눈썹 위 붕대와 깊은 흉터'
    );
    expect(JSON.stringify(retriedInput.sceneAppearanceNotes ?? [])).not.toContain(
      'FUTURE_SCAR_AUTO_CONTINUITY_8811'
    );
    expect(JSON.stringify(retriedInput.research?.prior ?? [])).toContain('ANCHOR_PRIOR_ILL_1122');
    expect(JSON.stringify(retriedInput.research?.prior ?? [])).not.toContain(
      'FUTURE_PRIOR_ILL_9911'
    );
  });

  test('copy-retry preserves timeAnchor even when request is supplied and fails closed 409 on stale edited anchor', () => {
    const store = createTestStore();
    stores.push(store);
    const work = makeNativeWork(store, { title: '복사 재시도 회상 검증' });
    const chat = store.createChat('복사 재시도 채팅', { botId: work.id });
    const s1 = completedSource(store, chat.id, '장면 1 원본 내용');
    const s2 = completedSource(store, chat.id, '장면 2 미래 내용');

    store.narrativeLedger.updateFrame(chat.id, {
      direction: { timeAnchor: { sourceId: s1.id, sourceHash: s1.hash } },
    });
    const fbProfile = store.product.snapshot(chat.id, 'main', s2.id);
    const { run: fbRun } = store.transaction(() =>
      store.createRun(
        chat.id,
        {
          request: '회상 원본 요청',
          expectedRevision: s2.id,
          expectedSettingsRevision: chat.settingsRevision,
          expectedProfileRevision: fbProfile.revision,
          idempotencyKey: 'fb-copy-orig-1',
        },
        (current) => ({
          chatId: chat.id,
          parentRevision: s2.id,
          settingsRevision: current.settingsRevision,
          settings: current.settings,
          request: '회상 원본 요청',
          history: store.history(s2.id),
          resources: store.product.resources(chat.id, fbProfile),
          profile: fbProfile,
        })
      )
    );
    store.startRun(fbRun.id);
    store.completeRun(fbRun.id, '회상 결과 본문', {
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0,
    });

    // 1) Passing unchanged OR edited request on copy-retry MUST still carry & remap timeAnchor!
    const copySameReq = retryRun(store, fbRun.id, 'copy-same-req', {
      mode: 'copy',
      request: '회상 원본 요청',
    });
    expect(copySameReq.run.snapshot.readScope?.mode).toBe('flashback');
    expect(copySameReq.run.snapshot.history).toHaveLength(1);
    expect(copySameReq.run.snapshot.history[0]?.text).toBe('장면 1 원본 내용');

    const copyEditedReq = retryRun(store, fbRun.id, 'copy-edited-req', {
      mode: 'copy',
      request: '회상 수정 요청',
    });
    expect(copyEditedReq.run.snapshot.readScope?.mode).toBe('flashback');
    expect(copyEditedReq.run.snapshot.history).toHaveLength(1);

    // 2) Editing original Scene 1 makes the saved anchor stale -> copy-retry MUST fail closed 409!
    editSource(store, s1.id, {
      text: '장면 1 수정 후 내용',
      expectedRevision: 0,
    });
    expect(() =>
      retryRun(store, fbRun.id, 'copy-stale-anchor', {
        mode: 'copy',
        request: '회상 원본 요청',
      })
    ).toThrow(/NARRATIVE_TIME_ANCHOR_STALE/);
  });

  test('flashback translation restoration and CBS context strictly scope history and variable checkpoint to readThroughRevision', () => {
    const store = createTestStore();
    stores.push(store);
    const work = makeNativeWork(store, { title: '회상 번역 격리 테스트' });
    const chat = store.createChat('회상 번역 채팅', { botId: work.id });

    store.transaction(() => {
      writeChatVariablesInTransaction(
        store,
        chat.id,
        {
          expectedRevision: 0,
          expectedSourceHash: null,
          idempotencyKey: 'fb-trans-var-s1',
          values: { mood_var: 'calm_day1' },
        },
        false
      );
    });
    const s1 = completedSource(store, chat.id, 'SCENE1_ANCHOR_TEXT_1111');
    store.transaction(() => {
      writeChatVariablesInTransaction(
        store,
        chat.id,
        {
          expectedRevision: readChatVariables(store, chat.id).revision,
          expectedSourceHash: s1.hash,
          idempotencyKey: 'fb-trans-var-s2',
          values: { mood_var: 'future_day2' },
        },
        false
      );
    });
    const s2 = completedSource(store, chat.id, 'SCENE2_FUTURE_TEXT_2222');

    store.narrativeLedger.updateFrame(chat.id, {
      direction: { timeAnchor: { sourceId: s1.id, sourceHash: s1.hash } },
    });
    const fbProfile = store.product.snapshot(chat.id, 'main', s2.id);
    const { run: fbRun } = store.transaction(() =>
      store.createRun(
        chat.id,
        {
          request: '회상 번역 대상 요청',
          expectedRevision: s2.id,
          expectedSettingsRevision: chat.settingsRevision,
          expectedProfileRevision: fbProfile.revision,
          idempotencyKey: 'fb-trans-1',
        },
        (current) => ({
          chatId: chat.id,
          parentRevision: s2.id,
          settingsRevision: current.settingsRevision,
          settings: current.settings,
          request: '회상 번역 대상 요청',
          history: store.history(s2.id),
          resources: store.product.resources(chat.id, fbProfile),
          profile: fbProfile,
        })
      )
    );
    store.startRun(fbRun.id);
    const s3 = store.completeRun(fbRun.id, 'SCENE3_FLASHBACK_TEXT_3333', {
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0,
    });

    // Full-context translation snapshot restoration (executionSnapshot via readRunSnapshot):
    const restored = readRunSnapshot(store, s3.runId!);
    expect(restored.history.map((entry) => entry.revision)).toEqual([s1.id]);
    expect(JSON.stringify(restored.history)).not.toContain('SCENE2_FUTURE_TEXT_2222');
    expect(restored.profile?.variableState?.values).toEqual({ mood_var: 'calm_day1' });

    // Translation CBS context (buildTranslationNativeCbsContext):
    const cbs = buildTranslationNativeCbsContext(
      store,
      s3,
      readStoredRunSnapshot(store, s3.runId!)
    );
    expect(cbs).toBeDefined();
    expect(cbs!.variables.mood_var).toBe('calm_day1');
    const cbsDump = JSON.stringify(cbs!.messages);
    expect(cbsDump).toContain('SCENE1_ANCHOR_TEXT_1111');
    expect(cbsDump).toContain('SCENE3_FLASHBACK_TEXT_3333');
    expect(cbsDump).not.toContain('SCENE2_FUTURE_TEXT_2222');
  });

  test('Native Creative Preset projects Risu positioned lorebooks into Semantic IR and safely runs editRequest Risu hooks via in-memory flattening', async () => {
    const store = createTestStore();
    stores.push(store);
    const conn = store.product.connection({
      title: 'Test OpenAI',
      protocol: 'openai-responses-v1',
      endpoint: 'https://api.openai.com/v1',
      apiKey: 'sk-test-hook',
      enabled: true,
    });
    const model = store.product.model({
      title: 'Test Main Model',
      connectionId: conn.id,
      modelId: 'gpt-5.4',
      maxOutputTokens: 1024,
      temperature: null,
      enabled: true,
    });
    const mw = modelWorkspace(store);
    updateModelWorkspace(store, {
      expectedRevision: mw.revision,
      routes: { ...mw.routes, main: { id: model.id } },
      translationPolicy: mw.translationPolicy,
    });
    const nativeProgram = createEmptyNativeCreativeProgram('novel');
    const nativePreset = store.product.promptPreset({
      title: '네이티브 Risu 호환 테스트 프리셋',
      role: 'main',
      program: nativeProgram,
      values: {},
    }) as PromptPreset;
    const ws = promptWorkspace(store);
    applyWorkspacePromptPreset(store, {
      expectedRevision: ws.revision,
      role: 'main',
      presetId: nativePreset.id,
    });

    // 1) Risu card with positioned lorebook (no editRequest/Lua hooks) -> compiles on Semantic IR WITH positioned lore included!
    const positionedBot = store.product.content({
      kind: 'bot',
      title: '위치 지정 로어 Risu 봇',
      description: '위치 지정 로어북 포함',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: {
        version: 2,
        id: 'bot-pos-lore',
        revision: 1,
        title: '로어봇',
        description: '차분한 항구 봇',
        identity: { name: '로어봇', description: '차분한 항구 봇' },
        body: '차분한 항구 봇',
        lore: [
          {
            id: 'pos-lore-1',
            title: '항구 위치 로어',
            description: '항구 위치 로어',
            text: 'POSITIONED_LORE_PAYLOAD_7741',
            loading: 'pinned',
            nativeRisuPosition: { mode: 'depth', depth: 1, role: 'system', order: 100 },
          },
        ],
        nativeRisu: {
          version: 1,
          card: {
            name: '로어봇',
            description: '차분한 항구 봇',
            character_book: {
              entries: [
                {
                  id: 1,
                  comment: '항구 위치 로어',
                  keys: ['항구'],
                  enabled: true,
                  constant: true,
                  insertion_order: 100,
                  content: '@@depth 1\nPOSITIONED_LORE_PAYLOAD_7741',
                },
              ],
            },
          },
          assets: [],
          sourceHash: 'a'.repeat(64),
        },
      },
    });
    const posChat = store.createChat('위치 지정 로어 채팅', { botId: positionedBot.id });
    const posProfile = store.product.snapshot(posChat.id, 'main', null);
    expect(posProfile.packages?.[0]?.lore[0]?.nativeRisuPosition).toBeDefined();
    const posCompiled = compileSnapshotPrompt({
      chatId: posChat.id,
      parentRevision: null,
      settingsRevision: posChat.settingsRevision,
      settings: posChat.settings,
      request: '항구 풍경을 묘사해 줘.',
      history: [],
      resources: store.product.resources(posChat.id, posProfile),
      profile: posProfile,
    });
    expect(posCompiled.promptCompilation?.compilerVersion).toBe('uimori-semantic-ir-1');
    expect(JSON.stringify(posCompiled.promptCompilation)).toContain('POSITIONED_LORE_PAYLOAD_7741');

    // 2) Risu card with editRequest trigger -> succeeds without HTTP 400 by flattening Semantic IR
    //    in-memory for editRequest execution while preserving Native preset instructions!
    const hookBot = store.product.content({
      kind: 'bot',
      title: 'editRequest 훅 Risu 봇',
      description: 'editRequest 트리거 포함',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: {
        version: 2,
        id: 'bot-hook-incompat',
        revision: 1,
        title: '훅봇',
        description: '요청 수정 스크립트 봇',
        identity: { name: '훅봇', description: '요청 수정 스크립트 봇' },
        body: '요청 수정 스크립트 봇',
        lore: [],
        nativeRisu: {
          version: 1,
          card: {
            name: '훅봇',
            description: '요청 수정 스크립트 봇',
            extensions: {
              risuai: {
                triggerscript: [
                  {
                    comment: 'edit request hook',
                    type: 'editRequest',
                    conditions: [],
                    effect: [{ type: 'setvar', var: 'x', operator: '=', value: '1' }],
                  },
                ],
              },
            },
          },
          assets: [],
          sourceHash: 'b'.repeat(64),
        },
      },
    });
    const hookChat = store.createChat('훅 호환 실행 채팅', { botId: hookBot.id });
    const hookProfile = store.product.snapshot(hookChat.id, 'main', null);
    const hookFrozen = store.transaction(() =>
      freezeReservationSnapshot(
        store,
        {
          chatId: hookChat.id,
          parentRevision: null,
          settingsRevision: hookChat.settingsRevision,
          settings: hookChat.settings,
          request: '첫 장면 요청',
          history: [],
          resources: store.product.resources(hookChat.id, hookProfile),
          profile: hookProfile,
        },
        { purpose: 'run', runId: 'run-hook-compatible' }
      )
    );
    const hookPrepared = await prepareNativeRisuRun(hookFrozen);
    const hookBuilt = buildMainProviderRequest(hookPrepared);
    expect(isSemanticProviderPrompt(hookBuilt.request.prompt)).toBe(true);
    const hookFlattened = await prepareNativeRisuRequest(hookBuilt.snapshot, hookBuilt.request);
    expect(isSemanticProviderPrompt(hookFlattened.request.prompt)).toBe(false);
    expect(JSON.stringify(hookFlattened.request.prompt)).toContain('첫 장면 요청');
  });

  test('chat backup restore remaps duplicate (from, to, kind, direction) public and secret relations 1:1 via exact relationIdMap', async () => {
    const store = createTestStore();
    stores.push(store);
    const work = makeNativeWork(store, { title: '복수 관계 백업 복원 테스트' });
    const a = createEntity(store, work.id, { slug: 'a', kind: 'character', name: '서하' }).entity;
    const b = createEntity(store, work.id, { slug: 'b', kind: 'character', name: '유진' }).entity;
    const secret = createEpistemic(store, work.id, {
      slug: 'secret-deal',
      title: '비밀 거래',
      truthMd: '둘은 몰래 밀약을 맺었다.',
      disclosurePolicy: 'strict',
      defaultRevealed: false,
      subjectEntityId: a.id,
    }).epistemic;

    // Two relations sharing IDENTICAL (fromEntityId, toEntityId, relationKind, direction)!
    const publicRel = createRelation(store, work.id, {
      fromEntityId: a.id,
      toEntityId: b.id,
      relationKind: '지인',
      direction: 'mutual',
      summaryMd: 'PUBLIC_SURFACE_RELATION_101',
      voiceHintMd: '공손한 존댓말',
      visibility: 'public',
    }).relation;
    const secretRel = createRelation(store, work.id, {
      fromEntityId: a.id,
      toEntityId: b.id,
      relationKind: '지인',
      direction: 'mutual',
      summaryMd: 'SECRET_HIDDEN_RELATION_202',
      voiceHintMd: '은밀한 암호 어투',
      visibility: 'secret',
      epistemicId: secret.id,
    }).relation;

    const chat = store.createChat('복수 관계 채팅', { botId: work.id });
    const s1 = completedSource(store, chat.id, '서점 지하실에서 밀약이 깨졌다.');
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      payload: {
        kind: 'fact',
        factType: 'relationship',
        textMd: '비밀 거래 관계가 파기되었다.',
        relationship: {
          relationId: secretRel.id,
          state: 'inactive',
          summaryMd: '파기된 비밀 거래',
        },
      },
    });

    const copy = captureChatCopy(store, chat.id, undefined, true);
    const resources = captureResourceBundle(
      store,
      [{ kind: 'content', id: work.id }],
      'preserve'
    ) as ChatBackup['resources'];
    const backup: ChatBackup = {
      format: CHAT_BACKUP_FORMAT,
      version: CHAT_BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      title: chat.title,
      resources,
      chats: [copy],
    };

    const dest = createTestStore();
    stores.push(dest);
    const restored = await importChatBackup(dest, {
      backup,
      idempotencyKey: 'restore-dup-relations-1',
    });
    const restoredChat = dest.chat(restored.chat.id);
    const restoredGraph = readNarrativeGraph(dest.db, restoredChat.botId);
    const restoredPublic = restoredGraph.relations.find(
      (r) => r.summaryMd === 'PUBLIC_SURFACE_RELATION_101'
    );
    const restoredSecret = restoredGraph.relations.find(
      (r) => r.summaryMd === 'SECRET_HIDDEN_RELATION_202'
    );
    expect(restoredPublic).toBeDefined();
    expect(restoredSecret).toBeDefined();
    expect(restoredPublic!.id).not.toBe(publicRel.id);
    expect(restoredSecret!.id).not.toBe(secretRel.id);

    const restoredEvents = dest.narrativeLedger.listAncestryEvents(
      restored.chat.id,
      restoredChat.headRevision
    );
    const relEvent = restoredEvents.find(
      (ev) => ev.payload.kind === 'fact' && ev.payload.factType === 'relationship'
    );
    expect(relEvent?.payload.kind === 'fact' && relEvent.payload.relationship?.relationId).toBe(
      restoredSecret!.id
    );
    expect(relEvent?.payload.kind === 'fact' && relEvent.payload.relationship?.relationId).not.toBe(
      restoredPublic!.id
    );
  });

  test('attachSseInvalidationBridge invalidates narrativeEyes on narrative, branch, source, profile, and run completion signals', () => {
    const qc = new QueryClient();
    const invalidated: unknown[][] = [];
    const origInvalidate = qc.invalidateQueries.bind(qc);
    qc.invalidateQueries = ((filters?: { queryKey?: unknown[] }) => {
      if (filters?.queryKey) invalidated.push(filters.queryKey);
      return origInvalidate(filters as Parameters<typeof origInvalidate>[0]);
    }) as typeof qc.invalidateQueries;
    let listener: ((signal: unknown) => void) | null = null;
    const detach = attachSseInvalidationBridge(qc, {
      stream: {
        state: () => 'open',
        subscribe: (_filter, cb) => {
          listener = cb as (signal: unknown) => void;
          return () => {
            listener = null;
          };
        },
      },
      hidden: () => false,
      target: { addEventListener: () => {}, removeEventListener: () => {} },
      spacingMs: 0,
    });
    const chatId = 'chat-eyes-sse-1';
    const expectedKey = JSON.stringify(queryKeys.narrativeEyesPrefix(chatId));
    try {
      for (const kind of [
        'narrative.frame.updated',
        'narrative.ledger.updated',
        'profile.updated',
        'source.deleted',
        'source.edited',
        'chat.branch-switched',
        'chat.branch-rewound',
        'run.completed',
      ]) {
        invalidated.length = 0;
        listener!({ event: 'chats', chatId, kind });
        expect(
          invalidated.some((key) => JSON.stringify(key) === expectedKey),
          `expected ${kind} to invalidate narrativeEyesPrefix`
        ).toBe(true);
      }
    } finally {
      detach();
    }
  });
});
