import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient } from '@tanstack/react-query';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { selectActiveCast } from '../core/cast-selection.js';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION, type ChatBackup } from '../core/chat-backup.js';
import { buildCodexNativeRequest, buildCodexTurn } from '../core/codex-protocol.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { defaultCreativePolicy, type CreativePolicy } from '../core/creative-policy.js';
import type { NativeCreativeProgramV1 } from '../core/creative-preset.js';
import { renderCanonEntityIndex, renderNarrativeTurnFrame } from '../core/entity-projection.js';
import { replayNarrativeLedger } from '../core/narrative-ledger.js';
import {
  computeVisibleHistoryDigest,
  evaluateNarrativeVisibility,
  isStoryGuideCardEligible,
  resolveVisibleHistoryBasis,
} from '../core/narrative-visibility.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { encodeChat } from '../core/openai-chat-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import { buildMainInput, executeTool, roleResources } from '../core/provider.js';
import { isSemanticProviderPrompt } from '../core/provider-prompt.js';
import { SEMANTIC_DYNAMIC_HOST_CONTEXT_ID } from '../core/semantic-prompt-ir.js';
import { normalizeStoryGuideCards, type StoryGuideCharacterCard } from '../core/story-guide.js';
import { sha256Hex } from '../core/sha256.js';
import { countTextTokens } from '../core/text-tokens.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { createApp } from '../server/app.js';
import {
  exportChatBackupArchive,
  importChatBackup,
  importChatBackupArchiveRequest,
} from '../server/chat/chat-backup.js';
import { captureChatCopy } from '../server/chat/chat-copy.js';
import { forkChat } from '../server/chat/chat-fork.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { applyEpisodeHandover } from '../server/chat/episode-handover.js';
import { deleteScenes, sceneDeletionImpact } from '../server/chat/scene-deletion.js';
import { selectChatBranch } from '../server/chat/scene-tree.js';
import { editSource } from '../server/chat/source-editing.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { previewNextRequest } from '../server/execution/request-preview.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { patchHelperResource } from '../server/helper/helper-resource-editing.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import { illustrationReferences } from '../server/illustration/illustration-settings.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { builtinPromptTemplate } from '../server/library/builtin-prompts.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  deleteEntity,
  deleteEpistemic,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { createPackageStart } from '../server/library/package-start.js';
import { prepareNativeArchive } from '../server/library/native-transfer-archive.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { applyWorkspacePromptPreset, promptWorkspace } from '../server/library/prompt-workspace.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { buildTranslationNativeCbsContext } from '../server/risu/risu-native-translation.js';
import { Store } from '../server/store.js';
import {
  resolveNarrativeContext,
  resolveVisibleContextForChat,
} from '../server/story/narrative-context.js';
import { mergeStoryGuideCards } from '../server/story/story-guide-routes.js';
import {
  buildPerspectivePatch,
  hasTurnFrameHeadChanged,
} from '../web/features/story/narrative-labels.js';
import { attachSseInvalidationBridge, queryKeys } from '../web/lib/query-client.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { updateTestProfile } from './fixtures/model-workspace.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const dirs: string[] = [];
const stores: Store[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStore() {
  const store = createTestStore();
  return { store };
}

async function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-pr7-app-'));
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
  return { app, store, dir };
}

function makeNativeWork(
  store: Store,
  options: {
    title?: string;
    mode?: 'novel' | 'roleplay';
    responseUnit?: 'manuscript' | 'exchange';
    openings?: NativeWorkContent['work']['openings'];
    preloadActiveCast?: boolean;
  } = {}
) {
  const work = createEmptyNativeWork(options.mode ?? 'novel');
  work.premiseMd = '안개 낀 항구 도시에서 벌어지는 미스터리.';
  work.worldMd = '항구에는 밤마다 종소리가 울린다.';
  if (options.responseUnit) work.defaultPolicy.authorship.responseUnit = options.responseUnit;
  if (options.preloadActiveCast !== undefined) {
    work.defaultPolicy.context.preloadActiveCast = options.preloadActiveCast;
  }
  if (options.openings) work.openings = options.openings;
  return store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: options.title ?? 'PR7 테스트 작품',
    description: '하드닝 테스트용 네이티브 작품',
    work,
  }) as NativeWorkContent;
}

function installPhemePreset(
  store: Store,
  chatId: string,
  templateId: 'pheme' | 'pheme-novel' = 'pheme-novel',
  controlOverrides: Record<string, string | number | boolean> = {},
  perspectiveOverride?: Partial<CreativePolicy['perspective']>
) {
  const tpl = builtinPromptTemplate(templateId)!;
  const program = structuredClone(tpl.program) as NativeCreativeProgramV1;
  if (perspectiveOverride) {
    program.defaultPolicy.perspective = {
      ...program.defaultPolicy.perspective,
      ...perspectiveOverride,
    };
  }
  const saved = store.product.promptPreset({
    title: tpl.title,
    role: 'main',
    program,
    values: { ...tpl.values, ...controlOverrides },
  });
  applyWorkspacePromptPreset(store, {
    expectedRevision: promptWorkspace(store).revision,
    role: 'main',
    presetId: saved.id,
  });
  updateTestProfile(store.product, chatId, {
    expectedRevision: store.product.profile(chatId).revision,
    pinned: { mainPromptPresetId: saved.id },
  });
  return saved;
}

function previewClock() {
  return { iso: '2026-12-16T00:00:00.000Z', unix: 1797379200 };
}

async function readStreamBytes(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function stageArchiveUpload(store: Store, bytes: Buffer): string {
  const id = randomBytes(16).toString('hex');
  mkdirSync(uploadDirectory(store.path), { recursive: true });
  writeFileSync(join(uploadDirectory(store.path), `${id}.bin`), bytes);
  return id;
}

function attachFixtureMainModel(store: Store, chatId: string) {
  const connection = store.product.connection({
    title: 'PR7 Vertex',
    protocol: 'vertex-gemini-v1',
    endpoint:
      'https://aiplatform.googleapis.com/v1/projects/pr7-test/locations/global/publishers/google/models',
    credentialRef: 'TEST_KEY',
    enabled: true,
  });
  const model = store.product.model({
    title: 'PR7 Writer',
    connectionId: connection.id,
    modelId: 'gemini-4-carbon',
    maxOutputTokens: 1024,
    temperature: null,
  });
  const profile = store.product.profile(chatId);
  updateTestProfile(store.product, chatId, {
    expectedRevision: profile.revision,
    routes: { main: { id: model.id }, translation: null },
  });
}

function attachFixtureSseModel(store: Store, chatId: string) {
  const connection = store.product.connection({
    title: 'PR7 Fixture SSE',
    protocol: 'fixture-sse-v1',
    endpoint: 'http://127.0.0.1:41999/v1/stream',
    credentialRef: 'TEST_KEY',
    enabled: true,
  });
  const model = store.product.model({
    title: 'PR7 Fixture Model',
    connectionId: connection.id,
    modelId: 'fixture-guide-model',
    maxOutputTokens: 1024,
    temperature: null,
  });
  const profile = store.product.profile(chatId);
  updateTestProfile(store.product, chatId, {
    expectedRevision: profile.revision,
    routes: { main: { id: model.id }, translation: null },
  });
}

function makeSnapshotProfile(store: Store, chatId: string) {
  return store.product.snapshot(chatId, 'inspect');
}

function emptyReplay(graph: ReturnType<typeof readNarrativeGraph>) {
  return replayNarrativeLedger({ epistemics: graph.epistemics }, [], []);
}

function samplePngBuffer(): Buffer {
  // Valid 1x1 PNG (verified by sharp)
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
    'base64'
  );
}

describe('PR 7: Cross-PR Hardening, IR Unification & Volatile Cache Optimization', () => {
  test('P0-1: Hybrid Risu + omniscient Phēmē focal switch auto-switches distance to limited on server, HTTP API, and UI helper', async () => {
    const { app, store } = await makeApp();
    const bot = store.product.content(fixtureBotInput('하이브리드 봇', '항구 봇 설명'));
    const alice = createEntity(store, bot.id, {
      slug: 'alice',
      kind: 'character',
      name: '앨리스',
      summaryMd: '비밀을 아는 인물',
    }).entity;
    const bruno = createEntity(store, bot.id, {
      slug: 'bruno',
      kind: 'character',
      name: '브루노',
      summaryMd: '비밀을 모르는 인물',
    }).entity;
    const secret = createEpistemic(store, bot.id, {
      slug: 'hidden-ledger',
      title: '이중 장부',
      truthMd: 'CANARY_P01_HYBRID_OMNI_SECRET_NEVER_LEAK',
      disclosurePolicy: 'strict',
    }).epistemic;
    upsertEpistemicHolder(store, bot.id, secret.id, alice.id, { state: 'knows' });
    upsertEpistemicHolder(store, bot.id, secret.id, bruno.id, { state: 'unaware' });

    const chat = store.createChat('하이브리드 전지적 시점 테스트', { botId: bot.id });
    // Omniscient Phēmē Novel preset baseline
    installPhemePreset(
      store,
      chat.id,
      'pheme-novel',
      {},
      { person: 'third', distance: 'omniscient', unreliableNarrator: false }
    );

    // Before focal switch: GET /narrative-frame reports inheritedPerspective & effectivePerspective as omniscient
    const initialRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/narrative-frame`,
    });
    expect(initialRes.statusCode).toBe(200);
    const initialFrame = initialRes.json();
    expect(initialFrame.inheritedPerspective?.distance).toBe('omniscient');
    expect(initialFrame.effectivePerspective?.distance).toBe('omniscient');

    // UI buildPerspectivePatch switches omniscient -> limited when focalEntityId is selected
    const uiPatch = buildPerspectivePatch(
      'turn',
      undefined,
      initialFrame.effectivePerspective,
      { focalEntityId: bruno.id },
      initialFrame.inheritedPerspective
    );
    expect(uiPatch).toEqual({ distance: 'limited', focalEntityId: bruno.id });

    // Server ALSO auto-switches even if caller sends ONLY focalEntityId (without explicit distance)!
    const patchRes = await app.inject({
      method: 'PUT',
      url: `/api/chats/${chat.id}/narrative-frame`,
      payload: {
        direction: { perspective: { focalEntityId: bruno.id } },
        expectedFrameRevision: initialFrame.revision,
        expectedHeadRevision: initialFrame.chatHeadRevision,
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const updatedFrame = patchRes.json();
    expect(updatedFrame.inheritedPerspective?.distance).toBe('omniscient');
    expect(updatedFrame.effectivePerspective?.distance).toBe('limited');
    expect(updatedFrame.effectivePerspective?.focalEntityId).toBe(bruno.id);

    // Narrative context enforces limited POV for bruno and WITHHOLDS the secret!
    const snapshot = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: chat.headRevision,
        settingsRevision: chat.settingsRevision,
        settings: store.chat(chat.id).settings,
        request: '브루노가 부두를 살핀다.',
        history: store.history(chat.headRevision),
        resources: store.product.resources(chat.id, makeSnapshotProfile(store, chat.id)),
        profile: makeSnapshotProfile(store, chat.id),
      },
      { purpose: 'preview-main', executionClock: previewClock }
    );
    expect(snapshot.narrativeReceipt?.effectivePerspective?.distance).toBe('limited');
    expect(snapshot.narrativeReceipt?.effectivePerspective?.focalEntityId).toBe(bruno.id);
    expect(snapshot.narrative?.turnFrameMd).not.toContain(
      'CANARY_P01_HYBRID_OMNI_SECRET_NEVER_LEAK'
    );
    expect(JSON.stringify(snapshot.narrative?.visibleResources ?? [])).not.toContain(
      'CANARY_P01_HYBRID_OMNI_SECRET_NEVER_LEAK'
    );

    // Explicit omniscient distance in the same update stays omniscient and strips focalEntityId
    const explicitOmni = await app.inject({
      method: 'PUT',
      url: `/api/chats/${chat.id}/narrative-frame`,
      payload: {
        direction: { perspective: { distance: 'omniscient', focalEntityId: bruno.id } },
        expectedFrameRevision: updatedFrame.revision,
      },
    });
    expect(explicitOmni.statusCode).toBe(200);
    expect(explicitOmni.json().effectivePerspective?.distance).toBe('omniscient');
    expect(explicitOmni.json().effectivePerspective?.focalEntityId).toBeUndefined();
  });

  test('P0-2: NativeWork opening staging survives chat fork, JSON backup import (with entity ID remapping), and archive import', async () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '도입문 구도 보존 테스트' });
    const alice = createEntity(store, work.id, {
      slug: 'alice',
      kind: 'character',
      name: '앨리스',
      summaryMd: '비밀을 아는 안내인',
    }).entity;
    const bruno = createEntity(store, work.id, {
      slug: 'bruno',
      kind: 'character',
      name: '브루노',
      summaryMd: '초점 인물',
    }).entity;
    const harbor = createEntity(store, work.id, {
      slug: 'harbor',
      kind: 'location',
      name: '북쪽 부두',
      summaryMd: '안개 낀 부두',
    }).entity;
    const secret = createEpistemic(store, work.id, {
      slug: 'harbor-key',
      title: '항구 열쇠의 비밀',
      truthMd: 'CANARY_P02_OPENING_STAGING_SECRET',
      disclosurePolicy: 'strict',
    }).epistemic;
    upsertEpistemicHolder(store, work.id, secret.id, alice.id, { state: 'knows' });
    upsertEpistemicHolder(store, work.id, secret.id, bruno.id, { state: 'unaware' });

    const latestBefore = store.product.stored('content', work.id) as NativeWorkContent;
    const updatedWork = store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: latestBefore.title,
        description: latestBefore.description,
        expectedRevision: latestBefore.revision,
        work: {
          ...structuredClone(latestBefore.work),
          openings: [
            {
              id: 'opening-bruno-pov',
              title: '브루노 시점 도입',
              textMd: '브루노는 북쪽 부두에 서 있었다.',
              staging: {
                focalEntityId: bruno.id,
                locationId: harbor.id,
                presentIds: [alice.id],
              },
            },
          ],
        },
      },
      work.id
    ) as NativeWorkContent;

    const chat = store.createChat('원본 도입 채팅', { botId: updatedWork.id });
    const started = createPackageStart(store, chat.id, {
      packageId: updatedWork.id,
      packageRevision: updatedWork.revision,
      startId: 'opening-bruno-pov',
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: store.product.profile(chat.id).revision,
      idempotencyKey: 'p02-start-1',
    });
    expect(started.run.status).toBe('completed');

    // (a) Fork preserves opening staging
    const forked = forkChat(store, chat.id, {
      fromRevision: started.run.sourceRevision!,
      title: '포크된 도입 채팅',
      idempotencyKey: 'p02-fork-1',
    });
    const forkedCtx = resolveNarrativeContext(
      store,
      {
        chatId: forked.id,
        parentRevision: forked.headRevision,
        settingsRevision: forked.settingsRevision,
        settings: store.chat(forked.id).settings,
        request: '브루노가 주위를 살핀다.',
        history: store.history(forked.headRevision),
        resources: store.product.resources(forked.id, makeSnapshotProfile(store, forked.id)),
        profile: makeSnapshotProfile(store, forked.id),
      },
      { consumeDirection: false }
    );
    expect(forkedCtx?.narrativeReceipt.effectivePerspective?.focalEntityId).toBe(bruno.id);
    expect(forkedCtx?.narrative.turnFrameMd).not.toContain('CANARY_P02_OPENING_STAGING_SECRET');
    expect(forkedCtx?.narrative.activeCastSummary.some((c) => c.entityId === alice.id)).toBe(true);

    // (b) JSON backup import into a brand-new store remaps entity IDs in nativeOpening.staging!
    const copy = captureChatCopy(store, chat.id, undefined, true);
    expect(copy.state.messages?.[0]?.nativeOpening?.startId).toBe('opening-bruno-pov');
    expect(copy.state.messages?.[0]?.nativeOpening?.staging?.focalEntityId).toBe(bruno.id);
    const jsonBackup: ChatBackup = {
      format: CHAT_BACKUP_FORMAT,
      version: CHAT_BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      title: 'PR7 P0-2 JSON Backup',
      resources: captureResourceBundle(
        store,
        [{ kind: 'content', id: updatedWork.id }],
        'preserve'
      ) as ChatBackup['resources'],
      chats: [copy],
    };
    const targetJson = makeStore().store;
    const restoredJson = await importChatBackup(targetJson, {
      backup: jsonBackup,
      idempotencyKey: 'p02-json-import',
    });
    const restoredGraph = readNarrativeGraph(targetJson.db, restoredJson.chat.botId);
    const remappedBruno = restoredGraph.entities.find((e) => e.slug === 'bruno')!;
    const remappedAlice = restoredGraph.entities.find((e) => e.slug === 'alice')!;
    const jsonCtx = resolveNarrativeContext(
      targetJson,
      {
        chatId: restoredJson.chat.id,
        parentRevision: restoredJson.chat.headRevision,
        settingsRevision: restoredJson.chat.settingsRevision,
        settings: targetJson.chat(restoredJson.chat.id).settings,
        request: '브루노가 부두 끝을 바라본다.',
        history: targetJson.history(restoredJson.chat.headRevision),
        resources: targetJson.product.resources(
          restoredJson.chat.id,
          makeSnapshotProfile(targetJson, restoredJson.chat.id)
        ),
        profile: makeSnapshotProfile(targetJson, restoredJson.chat.id),
      },
      { consumeDirection: false }
    );
    expect(jsonCtx?.narrativeReceipt.effectivePerspective?.focalEntityId).toBe(remappedBruno.id);
    expect(jsonCtx?.narrative.turnFrameMd).not.toContain('CANARY_P02_OPENING_STAGING_SECRET');
    expect(jsonCtx?.narrative.activeCastSummary.some((c) => c.entityId === remappedAlice.id)).toBe(
      true
    );

    // (c) Archive backup round-trip preserves remapped nativeOpening.staging too!
    const archiveBytes = await readStreamBytes(exportChatBackupArchive(store, chat.id));
    const targetArchive = makeStore().store;
    const uploadId = stageArchiveUpload(targetArchive, archiveBytes);
    const preparedArchive = await prepareNativeArchive(targetArchive, uploadId, 'chat');
    const restoredArchive = importChatBackupArchiveRequest(targetArchive, {
      preparedId: preparedArchive.preparedId,
      digest: preparedArchive.digest,
      idempotencyKey: 'p02-archive-import',
    });
    const archiveGraph = readNarrativeGraph(targetArchive.db, restoredArchive.chat.botId);
    const archiveBruno = archiveGraph.entities.find((e) => e.slug === 'bruno')!;
    const archiveCtx = resolveNarrativeContext(
      targetArchive,
      {
        chatId: restoredArchive.chat.id,
        parentRevision: restoredArchive.chat.headRevision,
        settingsRevision: restoredArchive.chat.settingsRevision,
        settings: targetArchive.chat(restoredArchive.chat.id).settings,
        request: '브루노가 걸음을 옮긴다.',
        history: targetArchive.history(restoredArchive.chat.headRevision),
        resources: targetArchive.product.resources(
          restoredArchive.chat.id,
          makeSnapshotProfile(targetArchive, restoredArchive.chat.id)
        ),
        profile: makeSnapshotProfile(targetArchive, restoredArchive.chat.id),
      },
      { consumeDirection: false }
    );
    expect(archiveCtx?.narrativeReceipt.effectivePerspective?.focalEntityId).toBe(archiveBruno.id);
    expect(archiveCtx?.narrative.turnFrameMd).not.toContain('CANARY_P02_OPENING_STAGING_SECRET');
  });

  test('P0-3: Story Guide ALWAYS evaluates visibility independently and NEVER inherits writer-only secret relations (epistemicId: null)', () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '스토리 가이드 독립 가시성' });
    const alice = createEntity(store, work.id, {
      slug: 'alice',
      kind: 'character',
      name: '앨리스',
      summaryMd: '기록관',
    }).entity;
    const bruno = createEntity(store, work.id, {
      slug: 'bruno',
      kind: 'character',
      name: '브루노',
      summaryMd: '선장',
    }).entity;
    createRelation(store, work.id, {
      fromEntityId: alice.id,
      toEntityId: bruno.id,
      relationKind: '밀약',
      visibility: 'secret',
      epistemicId: null,
      summaryMd: 'CANARY_P03_WRITER_ONLY_SECRET_RELATION',
    });

    const chat = store.createChat('전지적 가이드 격리', { botId: work.id });
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: { defaultPerspective: { distance: 'omniscient' } },
    });

    const snapshot = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: chat.headRevision,
        settingsRevision: chat.settingsRevision,
        settings: store.chat(chat.id).settings,
        request: '부두에서 두 사람이 마주친다.',
        history: store.history(chat.headRevision),
        resources: store.product.resources(chat.id, makeSnapshotProfile(store, chat.id)),
        profile: makeSnapshotProfile(store, chat.id),
      },
      { purpose: 'preview-main', executionClock: previewClock }
    );

    const entityResId = `entity:${work.id}:${alice.id}`;
    const writerRead = executeTool(
      snapshot,
      { callId: 'w-1', name: 'knowledge.read', args: { ids: [entityResId] } },
      undefined,
      'main'
    );
    const guideRead = executeTool(
      snapshot,
      { callId: 'g-1', name: 'knowledge.read', args: { ids: [entityResId] } },
      undefined,
      'story-guide'
    );
    expect(JSON.stringify(writerRead.result)).toContain('CANARY_P03_WRITER_ONLY_SECRET_RELATION');
    expect(JSON.stringify(guideRead.result)).not.toContain(
      'CANARY_P03_WRITER_ONLY_SECRET_RELATION'
    );
  });

  test('P0-4: Story Guide cards isolate sibling branches via basis provenance and never clobber different policy/basis scopes by name', () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '분기 카드 격리' });
    const chat = store.createChat('분기 테스트', { botId: work.id });
    const s0 = completedSource(store, chat.id, '공통 장면 0');
    const sA1 = completedSource(store, chat.id, '분기 A 장면 1: CANARY_BRANCH_A_CLUE');
    const historyA1 = store.history(sA1.id);
    const toProjected = (hist: ReturnType<Store['history']>) =>
      hist.map((h) => ({
        kind: 'verbatim' as const,
        sourceId: h.revision,
        sourceHash: h.contentHash ?? sha256Hex(h.text),
        text: h.text,
      }));
    const digestA1 = computeVisibleHistoryDigest(toProjected(historyA1));

    const cardA: StoryGuideCharacterCard = {
      id: 'card-a',
      name: '서하',
      aliases: [],
      speechRegister: '존댓말',
      catchphrases: [],
      relationships: '분기 A 전용 관계',
      coreTraits: 'CANARY_BRANCH_A_CLUE',
      updatedAt: '2026-12-16T00:00:00.000Z',
      policyHash: 'hash-same',
      basis: { sourceId: sA1.id, historyDigest: digestA1 },
    };

    // (a) Simple append on Branch A reuses cardA!
    const sA2 = completedSource(store, chat.id, '분기 A 장면 2');
    const histA2 = toProjected(store.history(sA2.id));
    expect(isStoryGuideCardEligible(cardA, 'hash-same', histA2)).toBe(true);

    // (b) Sibling Branch B (same policyHash, different branch!) MUST NOT reuse cardA!
    selectChatBranch(store, chat.id, {
      targetHeadRevision: s0.id,
      expectedHeadRevision: sA2.id,
    });
    const sB1 = completedSource(store, chat.id, '분기 B 장면 1');
    const histB1 = toProjected(store.history(sB1.id));
    expect(isStoryGuideCardEligible(cardA, 'hash-same', histB1)).toBe(false);

    // (c) Editing prior scene sA1 invalidates cardA even on Branch A!
    selectChatBranch(store, chat.id, {
      targetHeadRevision: sA2.id,
      expectedHeadRevision: sB1.id,
    });
    editSource(store, sA1.id, {
      expectedRevision: sA1.editRevision,
      text: '분기 A 장면 1 수정됨',
    });
    const histA2Edited = toProjected(store.history(sA2.id));
    expect(isStoryGuideCardEligible(cardA, 'hash-same', histA2Edited)).toBe(false);

    // (d) Changing visibility of sA1 invalidates cardA!
    const histA2Restricted = [
      { kind: 'verbatim' as const, sourceId: s0.id, sourceHash: s0.hash, text: s0.text },
      {
        kind: 'restricted' as const,
        sourceId: sA1.id,
        visibleText: '대체문',
        projectionHash: sha256Hex('대체문'),
      },
      { kind: 'verbatim' as const, sourceId: sA2.id, sourceHash: sA2.hash, text: sA2.text },
    ];
    expect(isStoryGuideCardEligible(cardA, 'hash-same', histA2Restricted)).toBe(false);

    // (e) Manual work-wide card (basis: undefined) coexists with branch-scoped card of the SAME name!
    const manualCard: StoryGuideCharacterCard = {
      id: 'card-manual',
      name: '서하',
      aliases: [],
      speechRegister: '차분한 어조',
      catchphrases: [],
      relationships: '공통 관계',
      coreTraits: '작가 공통 카드',
      updatedAt: '2026-12-16T00:01:00.000Z',
      policyHash: 'hash-same',
    };
    expect(isStoryGuideCardEligible(manualCard, 'hash-same', histB1)).toBe(true);
    const normalized = normalizeStoryGuideCards([cardA, manualCard]);
    expect(normalized).toHaveLength(2);
    const merged = mergeStoryGuideCards([cardA], [manualCard], { preserveExisting: true });
    expect(merged).toHaveLength(2);
  });

  test('P0-5: Translation CBS context projects prior scenes via visibility overrides and recalculates messageIndex', () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '번역 CBS 가시성' });
    const chat = store.createChat('번역 가시성 테스트', { botId: work.id });
    completedSource(store, chat.id, '공개 장면 1 본문');
    const s2 = completedSource(store, chat.id, 'CANARY_P05_OMITTED_SCENE_TEXT');
    const s3 = completedSource(store, chat.id, 'CANARY_P05_RESTRICTED_RAW_TEXT');
    const s4 = completedSource(store, chat.id, '번역 대상 장면 4 본문');

    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        sceneOverrides: {
          [s2.id]: { kind: 'omitted' },
          [s3.id]: {
            kind: 'restricted',
            visibleText: '안전한 대체 요약 장면 3',
            sourceHash: s3.hash,
          },
        },
      },
    });

    const run = store.run(s4.runId)!;
    const cbsCtx = buildTranslationNativeCbsContext(
      store,
      { id: s4.id, chatId: chat.id },
      run.snapshot
    );
    expect(cbsCtx).toBeDefined();
    const serialized = JSON.stringify(cbsCtx);
    expect(serialized).not.toContain('CANARY_P05_OMITTED_SCENE_TEXT');
    expect(serialized).not.toContain('CANARY_P05_RESTRICTED_RAW_TEXT');
    expect(serialized).toContain('안전한 대체 요약 장면 3');
    // s2 was omitted, so s1 + s3 + s4 are the 3 visible char scenes (index recalculated cleanly)
    const charLogs = (cbsCtx!.messages ?? []).filter((entry) => entry.role === 'char');
    expect(charLogs.map((entry) => entry.data)).toEqual([
      '공개 장면 1 본문',
      '안전한 대체 요약 장면 3',
      '번역 대상 장면 4 본문',
    ]);
    expect(cbsCtx!.messageIndex).toBe((cbsCtx!.messages ?? []).length - 1);
  });

  test('Sia P1-1: POST /api/prompts/preview uses unified EffectiveMainPreset on Novel NativeWork + RP Phēmē without receipt mismatch', async () => {
    const { app, store } = await makeApp();
    const work = makeNativeWork(store, { title: '소설 작품 + RP 프리셋', mode: 'novel' });
    const chat = store.createChat('소설+RP 프리뷰', { botId: work.id });
    const rpPreset = installPhemePreset(store, chat.id, 'pheme');

    const res = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/prompt-preview`,
      payload: {
        role: 'main',
        request: '항구의 밤을 묘사한다.',
        values: { ...rpPreset.values, pacing: 'event_advance' },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.compilation?.warnings ?? []).not.toContain('RISU_NATIVE_PRESET_RECEIPT_MISMATCH');
    expect(body.compilation?.messages?.length ?? 0).toBeGreaterThan(0);
  });

  test('Sia P1-2: Cache optimization OFF leaves zero unevaluated {{#when::}} across all 5 protocols, and custom RISUP without description/postEverything backfills NativeWork canon & Turn Frame once', async () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '캐시 OFF + 커스텀 RISUP' });
    createEntity(store, work.id, {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      summaryMd: '항구 서점 주인',
    });
    const chat = store.createChat('캐시 OFF 테스트', { botId: work.id });
    attachFixtureMainModel(store, chat.id);
    installPhemePreset(store, chat.id, 'pheme-novel');
    store.settings(chat.id, chat.settingsRevision, {
      ...store.chat(chat.id).settings,
      promptCacheOptimizePrompt: false,
    });

    let snap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: chat.headRevision,
        settingsRevision: store.chat(chat.id).settingsRevision,
        settings: store.chat(chat.id).settings,
        request: '서하가 등불을 켠다.',
        history: store.history(chat.headRevision),
        resources: store.product.resources(chat.id, makeSnapshotProfile(store, chat.id)),
        profile: makeSnapshotProfile(store, chat.id),
      },
      { purpose: 'preview-main', executionClock: previewClock }
    );
    snap = await prepareNativeRisuRun(snap, { preview: true });
    snap = compileSnapshotPrompt(snap);
    const { request } = buildMainProviderRequest(snap);

    const wires = [
      JSON.stringify(
        encodeVertex({ ...request, modelId: 'gemini-2.5-pro' }, 'vertex-gemini-v1', {
          executionMode: 'realtime',
        })
      ),
      JSON.stringify(encodeAnthropic({ ...request, modelId: 'claude-sonnet-4-5' })),
      JSON.stringify(encodeResponses({ ...request, modelId: 'gpt-5' })),
      JSON.stringify(encodeChat({ ...request, modelId: 'gpt-5' }, 'openai-chat-v1')),
      JSON.stringify(buildCodexNativeRequest({ ...request, modelId: 'gpt-5-codex' })),
    ];
    for (const wire of wires) {
      expect(wire).not.toContain('{{#when::');
    }

    // Custom minimal RISUP missing description and postEverything slots
    const customChat = store.createChat('커스텀 프리셋 테스트', { botId: work.id });
    const baseCustomProgram = createDefaultRisuPrompt('Write clearly in Korean.');
    const rawTemplate = Array.isArray(baseCustomProgram.nativeRisuPreset.preset.promptTemplate)
      ? (baseCustomProgram.nativeRisuPreset.preset.promptTemplate as Array<{ type?: string }>)
      : [];
    const minimalProgram = {
      ...baseCustomProgram,
      nativeRisuPreset: {
        ...baseCustomProgram.nativeRisuPreset,
        preset: {
          ...baseCustomProgram.nativeRisuPreset.preset,
          promptTemplate: rawTemplate.filter(
            (b) => b.type !== 'description' && b.type !== 'postEverything'
          ),
        },
      },
    };
    const minimalPreset = store.product.promptPreset({
      title: 'Minimal Custom Preset',
      role: 'main',
      program: minimalProgram,
      values: {},
    });
    updateTestProfile(store.product, customChat.id, {
      expectedRevision: store.product.profile(customChat.id).revision,
      pinned: { mainPromptPresetId: minimalPreset.id },
    });

    let customSnap = freezeReservationSnapshot(
      store,
      {
        chatId: customChat.id,
        parentRevision: customChat.headRevision,
        settingsRevision: store.chat(customChat.id).settingsRevision,
        settings: store.chat(customChat.id).settings,
        request: '서하에게 말을 건다.',
        history: store.history(customChat.headRevision),
        resources: store.product.resources(
          customChat.id,
          makeSnapshotProfile(store, customChat.id)
        ),
        profile: makeSnapshotProfile(store, customChat.id),
      },
      { purpose: 'preview-main', executionClock: previewClock }
    );
    customSnap = await prepareNativeRisuRun(customSnap, { preview: true });
    customSnap = compileSnapshotPrompt(customSnap);
    const customMessages = customSnap.promptCompilation!.messages;
    const canonMsgs = customMessages.filter((m) => m.id === '__host_native_work_canon__');
    const frameMsgs = customMessages.filter((m) => m.id === '__host_narrative_turn_frame__');
    expect(canonMsgs).toHaveLength(1);
    expect(frameMsgs).toHaveLength(1);
    expect(JSON.stringify(canonMsgs)).toContain('안개 낀 항구 도시');
    expect(JSON.stringify(frameMsgs)).toContain('<turn_frame');
  });

  test('Sia P1-3: Turn Frame & Run endpoints + MCP enforce expectedFrameRevision (allowing 0) and expectedHeadRevision with 409', async () => {
    const { app, store } = await makeApp();
    const work = makeNativeWork(store, { title: '동시성 409 가드' });
    const hero = createEntity(store, work.id, {
      slug: 'hero',
      kind: 'character',
      name: '서하',
      summaryMd: '주인공',
    }).entity;
    const chat = store.createChat('CAS 가드 테스트', { botId: work.id });

    // 1. Fresh chat has frame revision 0; PUT with expectedFrameRevision: 0 succeeds -> revision 1
    const putOk = await app.inject({
      method: 'PUT',
      url: `/api/chats/${chat.id}/narrative-frame`,
      payload: {
        direction: { includeIds: [hero.id] },
        expectedFrameRevision: 0,
        expectedHeadRevision: null,
      },
    });
    expect(putOk.statusCode).toBe(200);
    expect(putOk.json().revision).toBe(1);

    // 2. Stale expectedFrameRevision: 0 returns 409 REVISION_CONFLICT
    const putConflict = await app.inject({
      method: 'PUT',
      url: `/api/chats/${chat.id}/narrative-frame`,
      payload: {
        direction: { excludeIds: [hero.id] },
        expectedFrameRevision: 0,
        expectedHeadRevision: null,
      },
    });
    expect(putConflict.statusCode).toBe(409);
    expect(putConflict.json().code).toBe('REVISION_CONFLICT');

    // 3. Stale expectedHeadRevision returns 409 REVISION_CONFLICT
    const s1 = completedSource(store, chat.id, '장면 1');
    const headConflict = await app.inject({
      method: 'PUT',
      url: `/api/chats/${chat.id}/narrative-frame`,
      payload: {
        direction: { includeIds: [hero.id] },
        expectedFrameRevision: 1,
        expectedHeadRevision: null,
      },
    });
    expect(headConflict.statusCode).toBe(409);
    expect(s1.id).toBeTruthy();

    // 4. MCP frame_update honors expectedFrameRevision & expectedHeadRevision
    const mcpConflict = await executeMcpTool(
      'context_notes',
      {
        action: 'frame_update',
        chatId: chat.id,
        direction: { includeIds: [hero.id] },
        expectedFrameRevision: 0,
      },
      {
        store,
        signal: new AbortController().signal,
        chatChanged: () => {},
        chatDeleted: () => {},
        sceneChanged: () => {},
      }
    );
    expect(mcpConflict.isError).toBe(true);

    // 5. POST /api/chats/:chatId/runs accepts expectedNarrativeFrameRevision: 0 on fresh chat and rejects with 409 on mismatch
    const chat2 = store.createChat('Run 0 리비전 테스트', { botId: work.id });
    store.narrativeLedger.updateFrame(chat2.id, { direction: { includeIds: [hero.id] } }); // revision -> 1
    const runRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat2.id}/runs`,
      payload: {
        request: '다음 장면',
        expectedRevision: null,
        expectedSettingsRevision: chat2.settingsRevision,
        expectedNarrativeFrameRevision: 0,
        idempotencyKey: 'p13-zero-rev-conflict',
      },
    });
    expect(runRes.statusCode).toBe(409);
    expect(runRes.json().code).toBe('REVISION_CONFLICT');
  });

  test('Sia P1-4: preloadActiveCast=false honors manual staging & prioritizes manual over auto caps; already-known secret emits sharing cue; preview reports responseUnitNormalized', async () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, {
      title: '수동 연출과 공유 허가',
      mode: 'novel',
      responseUnit: 'exchange',
      preloadActiveCast: false,
    });
    const alice = createEntity(store, work.id, {
      slug: 'alice',
      kind: 'character',
      name: '앨리스',
      summaryMd: '비밀 보유 초점 인물',
    }).entity;
    const bruno = createEntity(store, work.id, {
      slug: 'bruno',
      kind: 'character',
      name: '브루노',
      summaryMd: '수동 포함 상대 인물',
    }).entity;
    const extraChars = Array.from(
      { length: 8 },
      (_, idx) =>
        createEntity(store, work.id, {
          slug: `extra-${idx}`,
          kind: 'character',
          name: `인물${idx + 1}`,
          summaryMd: '배경 인물',
        }).entity
    );
    const harbor = createEntity(store, work.id, {
      slug: 'harbor',
      kind: 'location',
      name: '등대 앞',
      summaryMd: '해안 등대',
    }).entity;
    const secret = createEpistemic(store, work.id, {
      slug: 'secret-map',
      title: '숨겨진 해도',
      truthMd: '해도는 등대 바닥 아래 숨겨져 있다.',
      disclosurePolicy: 'strict',
    }).epistemic;
    upsertEpistemicHolder(store, work.id, secret.id, alice.id, { state: 'knows' });
    upsertEpistemicHolder(store, work.id, secret.id, bruno.id, { state: 'unaware' });

    const graph = readNarrativeGraph(store.db, work.id);
    const replayed = emptyReplay(graph);
    const vis = evaluateNarrativeVisibility(
      graph,
      replayed,
      {
        audience: 'writer',
        narration: 'limited',
        focalEntityId: alice.id,
        epistemicMode: 'strict',
        authorizedSecretIds: [secret.id],
        authorizedRecipientsBySecret: { [secret.id]: [bruno.id] },
        branchHead: null,
      },
      []
    );

    // (a) autoInfer: false still includes manual focal, includeIds, and locationId while skipping auto-inferred extras!
    const manualOnlyCast = selectActiveCast(vis, {
      direction: {
        includeIds: [bruno.id],
        excludeIds: [extraChars[0]!.id],
        locationId: harbor.id,
        perspective: { focalEntityId: alice.id },
      },
      history: extraChars.map((c, idx) => ({
        revision: `s-${idx}`,
        text: `${c.name}가 걸어왔다.`,
        contentHash: sha256Hex(`${c.name}가 걸어왔다.`),
      })),
      request: '등대 앞에서 대화한다.',
      autoInfer: false,
    });
    expect(manualOnlyCast.cast.some((e) => e.entityId === alice.id && e.role === 'focal')).toBe(
      true
    );
    expect(manualOnlyCast.cast.some((e) => e.entityId === bruno.id && e.role === 'present')).toBe(
      true
    );
    expect(manualOnlyCast.activeLocationId).toBe(harbor.id);
    expect(manualOnlyCast.cast.some((e) => e.entityId === extraChars[1]!.id)).toBe(false);

    // Manual includeIds survive ROLE_CAPS ahead of auto-inferred present characters!
    const cappedText = extraChars.map((c) => `${c.name}가 고개를 끄덕였다.`).join(' ');
    const cappedCast = selectActiveCast(vis, {
      direction: { includeIds: [bruno.id] },
      history: [{ revision: 's-cap', text: cappedText, contentHash: sha256Hex(cappedText) }],
      request: extraChars.map((c) => `${c.name}가 말했다.`).join(' '),
      autoInfer: true,
    });
    expect(cappedCast.cast.some((e) => e.entityId === bruno.id && e.role === 'present')).toBe(true);

    // (b) Already-known secret + revealAuthorizations with intendedRecipients emits calm optional sharing cue!
    const limitedPolicy = defaultCreativePolicy('novel');
    limitedPolicy.perspective = {
      person: 'third',
      distance: 'limited',
      focalEntityId: alice.id,
      unreliableNarrator: false,
    };
    const turnFrame = renderNarrativeTurnFrame(vis, manualOnlyCast, [], limitedPolicy, work.id, {
      request: '등대 앞에서 대화한다.',
    });
    expect(turnFrame.turnFrameMd).toContain('숨겨진 해도');
    expect(turnFrame.turnFrameMd).toContain('브루노');
    expect(turnFrame.turnFrameMd).toContain('털어놓거나 밝힐 수 있음');

    // (c) Canonical editable Native Phēmē honors novel+exchange directly without responseUnitNormalized coercion
    const chat = store.createChat('응답 단위 정규화 테스트', { botId: work.id });
    installPhemePreset(store, chat.id, 'pheme-novel');
    const preview = await previewNextRequest(store, chat.id, '장면을 이어간다.');
    expect(preview.narrative?.responseUnitNormalized).toBeUndefined();
  });

  test('Sia P1-5 & Nia P1-2: Scene deletion prunes sceneOverrides; deleteEntity & deleteEpistemic prune chat_turn_frame; backup preserves stale vs fresh sourceHash & visibleText blobs', async () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '삭제 및 백업 정합성' });
    const alice = createEntity(store, work.id, {
      slug: 'alice',
      kind: 'character',
      name: '앨리스',
      summaryMd: '인물 1',
    }).entity;
    const bruno = createEntity(store, work.id, {
      slug: 'bruno',
      kind: 'character',
      name: '브루노',
      summaryMd: '인물 2',
    }).entity;
    const harbor = createEntity(store, work.id, {
      slug: 'harbor',
      kind: 'location',
      name: '항구',
      summaryMd: '장소',
    }).entity;
    const secret = createEpistemic(store, work.id, {
      slug: 'secret-1',
      title: '비밀 1',
      truthMd: '비밀 진실',
    }).epistemic;

    const chat = store.createChat('삭제 정리 테스트', { botId: work.id });
    const imgBytes = samplePngBuffer();
    const imgHash = createHash('sha256').update(imgBytes).digest('hex');
    storeImage(store.db, { hash: imgHash, mime: 'image/png', bytes: imgBytes });
    const s1 = completedSource(store, chat.id, '장면 1 본문');
    const s2 = completedSource(store, chat.id, '장면 2 본문');

    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        defaultPerspective: { person: 'third', distance: 'limited', focalEntityId: alice.id },
        sceneOverrides: {
          [s1.id]: {
            kind: 'restricted',
            visibleText: `대체문 ![그림](/api/package-image-blobs/${imgHash})`,
            sourceHash: s1.hash,
          },
          [s2.id]: {
            kind: 'restricted',
            visibleText: '오래된 대체문',
            sourceHash: 'deadbeef'.repeat(8),
          },
        },
      },
      direction: {
        includeIds: [alice.id, bruno.id],
        locationId: harbor.id,
        perspective: { focalEntityId: alice.id },
        revealAuthorizations: [
          { secretId: secret.id, intendedRecipients: [alice.id], scope: 'next-generation' },
        ],
      },
    });

    // Archive export includes sceneOverrides.visibleText image blob and keeps stale hash stale while fresh hash matches!
    const archiveBytes = await readStreamBytes(exportChatBackupArchive(store, chat.id));
    const target = makeStore().store;
    const uploadId = stageArchiveUpload(target, archiveBytes);
    const prepared = await prepareNativeArchive(target, uploadId, 'chat');
    const restored = importChatBackupArchiveRequest(target, {
      preparedId: prepared.preparedId,
      digest: prepared.digest,
      idempotencyKey: 'p15-archive-import',
    });
    const restoredHistory = target.history(restored.chat.headRevision);
    const restoredOverrides = target.narrativeLedger.readFrame(restored.chat.id).defaults
      .sceneOverrides;
    const ov0 = restoredOverrides?.[restoredHistory[0]!.revision];
    expect(ov0?.kind).toBe('restricted');
    if (ov0?.kind === 'restricted') {
      expect(ov0.sourceHash).toBe(target.source(restoredHistory[0]!.revision).hash);
      expect(ov0.visibleText).toContain('/api/package-image-blobs/');
    }
    const ov1 = restoredOverrides?.[restoredHistory[1]!.revision];
    if (ov1?.kind === 'restricted') {
      // Stale hash stays stale!
      expect(ov1.sourceHash).toBe('deadbeef'.repeat(8));
    }

    // Scene deletion prunes deleted s2 key from defaults.sceneOverrides
    const impact = sceneDeletionImpact(store, chat.id, s2.id);
    await deleteScenes(store, chat.id, s2.id, {
      ...impact.request,
      scope: 'only',
      idempotencyKey: 'p15-delete-s2',
    });
    const afterSceneDel = store.narrativeLedger.readFrame(chat.id);
    expect(afterSceneDel.defaults.sceneOverrides?.[s2.id]).toBeUndefined();
    expect(afterSceneDel.defaults.sceneOverrides?.[s1.id]).toBeDefined();

    // Re-stage direction on current head (s1) then deleteEntity(alice) and deleteEntity(harbor)
    store.narrativeLedger.updateFrame(chat.id, {
      direction: {
        includeIds: [alice.id, bruno.id],
        locationId: harbor.id,
        perspective: { focalEntityId: alice.id },
        revealAuthorizations: [
          { secretId: secret.id, intendedRecipients: [alice.id], scope: 'next-generation' },
        ],
      },
    });
    deleteEntity(store, work.id, alice.id);
    deleteEntity(store, work.id, harbor.id);

    const afterEntityDel = store.narrativeLedger.readFrame(chat.id);
    expect(afterEntityDel.defaults.defaultPerspective?.focalEntityId).toBeUndefined();
    expect(afterEntityDel.direction?.includeIds).toEqual([bruno.id]);
    expect(afterEntityDel.direction?.locationId).toBeUndefined();
    expect(afterEntityDel.direction?.perspective?.focalEntityId).toBeUndefined();
    // Sole intendedRecipient (alice) was deleted -> revealAuthorization dropped so scope NEVER widens!
    expect(afterEntityDel.direction?.revealAuthorizations).toBeUndefined();

    // Subsequent Turn Frame save succeeds with ZERO 404 locks!
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: afterEntityDel.defaults,
      direction: {
        includeIds: [bruno.id],
        revealAuthorizations: [{ secretId: secret.id, scope: 'next-generation' }],
      },
    });
    // deleteEpistemic prunes dangling secretId from direction.revealAuthorizations!
    deleteEpistemic(store, work.id, secret.id);
    const afterEpDel = store.narrativeLedger.readFrame(chat.id);
    expect(afterEpDel.direction?.revealAuthorizations).toBeUndefined();
  });

  test('Sia P1-6 & P1-7: Illustration profiles cut off future-scene ledger injuries; GET /narrative-ledger honors headRevision; profile.updated invalidates ledger & frame in SSE bridge', async () => {
    const { app, store } = await makeApp();
    const work = makeNativeWork(store, { title: '삽화 컷오프와 SSE 무효화' });
    const hero = createEntity(store, work.id, {
      slug: 'hero',
      kind: 'character',
      name: '세린',
      summaryMd: '은발의 탐정',
      projection: {
        illustration: {
          appearanceMd: 'silver hair, dark coat',
        },
      },
    }).entity;

    const chat = store.createChat('삽화 시점 테스트', { botId: work.id });
    const s1 = completedSource(store, chat.id, '장면 1: 멀쩡한 세린');
    const s2 = completedSource(store, chat.id, '장면 2: 세린이 왼쪽 팔을 다쳤다.');
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s2.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'injury-arm',
      origin: 'author',
      payload: {
        kind: 'fact',
        factType: 'injury',
        subjectEntityId: hero.id,
        entityIds: [hero.id],
        textMd: '왼쪽 팔에 흰 붕대를 감고 있다',
        visibility: { kind: 'public' },
      },
    });

    // Past scene s1 illustration profiles MUST NOT contain s2 injury!
    const refsAtS1 = illustrationReferences(store, chat.id, { throughSourceId: s1.id });
    const refsAtS2 = illustrationReferences(store, chat.id, { throughSourceId: s2.id });
    expect(JSON.stringify(refsAtS1.characterProfiles)).not.toContain('왼쪽 팔에 흰 붕대');
    expect(JSON.stringify(refsAtS2.characterProfiles)).toContain('왼쪽 팔에 흰 붕대');

    // GET /narrative-ledger?headRevision=<s1.id> returns only facts up to s1!
    const ledgerAtS1 = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/narrative-ledger?headRevision=${encodeURIComponent(s1.id)}`,
    });
    expect(ledgerAtS1.statusCode).toBe(200);
    expect(ledgerAtS1.json().headRevision).toBe(s1.id);
    expect(ledgerAtS1.json().state.facts).toHaveLength(0);

    // SSE invalidation bridge invalidates narrativeLedgerPrefix & narrativeFrame on profile.updated!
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
    try {
      listener!({ event: 'chats', chatId: chat.id, kind: 'profile.updated' });
      expect(
        invalidated.some(
          (key) => JSON.stringify(key) === JSON.stringify(queryKeys.narrativeLedgerPrefix(chat.id))
        )
      ).toBe(true);
      expect(
        invalidated.some(
          (key) => JSON.stringify(key) === JSON.stringify(queryKeys.narrativeFrame(chat.id))
        )
      ).toBe(true);
    } finally {
      detach();
    }
  });

  test('Nia P1-1: relation visibility known-by with epistemicId=null is visible to both participants and hidden from unrelated third-party POV', () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '당사자 관계 가시성' });
    const alice = createEntity(store, work.id, {
      slug: 'alice',
      kind: 'character',
      name: '앨리스',
      summaryMd: '당사자 A',
    }).entity;
    const bruno = createEntity(store, work.id, {
      slug: 'bruno',
      kind: 'character',
      name: '브루노',
      summaryMd: '당사자 B',
    }).entity;
    const carol = createEntity(store, work.id, {
      slug: 'carol',
      kind: 'character',
      name: '캐롤',
      summaryMd: '제3자',
    }).entity;
    createRelation(store, work.id, {
      fromEntityId: alice.id,
      toEntityId: bruno.id,
      relationKind: '비밀 약혼',
      visibility: 'known-by',
      epistemicId: null,
      summaryMd: '둘만 아는 비밀 약혼 관계',
    });

    const graph = readNarrativeGraph(store.db, work.id);
    const replayed = emptyReplay(graph);

    const visAlice = evaluateNarrativeVisibility(
      graph,
      replayed,
      {
        audience: 'writer',
        narration: 'limited',
        focalEntityId: alice.id,
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );
    const visBruno = evaluateNarrativeVisibility(
      graph,
      replayed,
      {
        audience: 'writer',
        narration: 'limited',
        focalEntityId: bruno.id,
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );
    const visCarol = evaluateNarrativeVisibility(
      graph,
      replayed,
      {
        audience: 'writer',
        narration: 'limited',
        focalEntityId: carol.id,
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );

    expect(visAlice.relations).toHaveLength(1);
    expect(visBruno.relations).toHaveLength(1);
    expect(visCarol.relations).toHaveLength(0);
  });

  test('Nia P1-3: NativeWork applyEpisodeHandover seeds spinoff chat with opening, keeps merge-bot worldMd clean, and deduplicates facts', () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '인계 정합성 작품' });
    const chat = store.createChat('원본 세션', { botId: work.id });
    const s1 = completedSource(store, chat.id, '장면 1: 세린이 열쇠를 손에 넣었다.');
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'got-key',
      origin: 'author',
      payload: {
        kind: 'fact',
        factType: 'possession',
        textMd: '세린이 황동 열쇠를 획득했다.',
        visibility: { kind: 'public' },
      },
    });

    const originalWorldMd = work.work.worldMd;

    // 1. merge-bot keeps shared work.worldMd untouched, writes non-duplicate loreEntry as chat-scoped imported-memory note
    const merged = applyEpisodeHandover(store, chat.id, {
      mode: 'merge-bot',
      expectedBotRevision: work.revision,
      chatTitle: '2부 머지 세션',
      loreEntries: [
        {
          name: '중복 사실',
          keys: ['열쇠'],
          content: '세린이 황동 열쇠를 획득했다.',
          constant: true,
        },
        { name: '새 배경', keys: ['항구'], content: '항구 축제가 사흘 뒤 열린다.', constant: true },
      ],
    });
    const botAfterMerge = store.product.stored('content', work.id) as NativeWorkContent;
    expect(botAfterMerge.work.worldMd).toBe(originalWorldMd);
    const mergedNotes = store.story.notes.entries({
      chatId: merged.chat.id,
      history: store.history(merged.chat.headRevision),
    });
    expect(mergedNotes).toHaveLength(1);
    expect(mergedNotes[0]!.kind).toBe('imported-memory');
    expect(mergedNotes[0]!.text).toContain('항구 축제가 사흘 뒤 열린다.');
    expect(mergedNotes[0]!.text).not.toContain('황동 열쇠를 획득했다');
    expect(
      store.narrativeLedger.readReplayedState(merged.chat.id).state.facts.map((f) => f.claimId)
    ).toEqual(['got-key']);

    // 2. spinoff-bot seeds nextChat via packageStart (headRevision !== null) and avoids duplicating ledger facts in worldMd!
    const spinoff = applyEpisodeHandover(store, chat.id, {
      mode: 'spinoff-bot',
      expectedBotRevision: botAfterMerge.revision,
      spinoffTitle: '인계 스핀오프',
      chatTitle: '2부 스핀오프 세션',
      firstMessage: '3년 뒤, 세린이 다시 항구에 도착했다.',
      loreEntries: [
        {
          name: '중복 사실',
          keys: ['열쇠'],
          content: '세린이 황동 열쇠를 획득했다.',
          constant: true,
        },
        {
          name: '시간 경과',
          keys: ['3년'],
          content: '항구의 등대가 새로 칠해졌다.',
          constant: true,
        },
      ],
    });
    expect(spinoff.chat.headRevision).not.toBeNull();
    expect(store.source(spinoff.chat.headRevision!).text).toBe(
      '3년 뒤, 세린이 다시 항구에 도착했다.'
    );
    const spinoffBot = store.product.stored('content', spinoff.botId) as NativeWorkContent;
    expect(spinoffBot.work.worldMd).toContain('항구의 등대가 새로 칠해졌다.');
    expect(spinoffBot.work.worldMd).not.toContain('세린이 황동 열쇠를 획득했다.');
    expect(
      store.narrativeLedger.readReplayedState(spinoff.chat.id).state.facts.map((f) => f.claimId)
    ).toEqual(['got-key']);
  });

  test('Nia P2-2 & P2-3: Novel compiler omits RP player-decision rule, helper patch blocks /format & /work/images, Codex semantic developerInstructions drops orderedMessages', async () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '소설 순수 컴파일러', mode: 'novel' });
    const chat = store.createChat('소설 순수 모드', { botId: work.id });
    attachFixtureMainModel(store, chat.id);

    // No main preset pinned -> compileNativeWorkToSemanticIr
    let snap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: chat.headRevision,
        settingsRevision: store.chat(chat.id).settingsRevision,
        settings: store.chat(chat.id).settings,
        request: '첫 장을 시작한다.',
        history: store.history(chat.headRevision),
        resources: store.product.resources(chat.id, makeSnapshotProfile(store, chat.id)),
        profile: makeSnapshotProfile(store, chat.id),
      },
      { purpose: 'preview-main', executionClock: previewClock }
    );
    snap = await prepareNativeRisuRun(snap, { preview: true });
    snap = compileSnapshotPrompt(snap);
    const { request } = buildMainProviderRequest(snap);
    expect(isSemanticProviderPrompt(request.prompt)).toBe(true);
    const constitutionText = JSON.stringify(request.prompt);
    expect(constitutionText).not.toContain("player character's own decisions");
    expect(constitutionText).not.toContain('player character’s own decisions');

    // Codex semantic developerInstructions drops orderedMessages
    const codexTurn = buildCodexTurn(request);
    const codexNative = buildCodexNativeRequest(request);
    expect(codexTurn.developerInstructions).not.toContain('orderedMessages');
    expect(codexTurn.developerInstructions).toContain('[constitution]');
    expect(codexNative.developerInstructions).not.toContain('orderedMessages');
    expect(codexNative.developerInstructions).toContain('[turnFrame]');

    // Helper resource_patch allows normal NativeWork fields while blocking /format and /work/images!
    const patchedOk = patchHelperResource(store, 'content', work.id, work.revision, [
      { op: 'set', path: '/work/premiseMd', value: '수정된 항구 전제.' },
    ]);
    expect(patchedOk.changedPaths).toEqual(['/work/premiseMd']);
    expect(() =>
      patchHelperResource(store, 'content', work.id, patchedOk.revision, [
        { op: 'set', path: '/format', value: 'legacy-risu-v1' },
      ])
    ).toThrow(/protected/i);
    expect(() =>
      patchHelperResource(store, 'content', work.id, patchedOk.revision, [
        { op: 'set', path: '/work/images', value: [] },
      ])
    ).toThrow(/protected/i);
  });

  test('Bench #113 + Prose-Feel + Relevance Budget + Accusative Co-presence: deduplicates entity:* from volatile host-dynamic while keeping 100% tool discoverability', async () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '대규모 캐시 최적화 + 문체 폴리싱' });
    const focal = createEntity(store, work.id, {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
      summaryMd: '항구 조사관',
      canonDetailMd: '서하의 깊은 배경 설정.',
    }).entity;
    const companion = createEntity(store, work.id, {
      slug: 'doyun',
      kind: 'character',
      name: '도윤',
      summaryMd: '동행하는 기록가',
    }).entity;
    // Add 35 more entities without canonDetailMd + 40 secrets to exercise dedup, short stable keys & disclosure budget
    for (let i = 0; i < 35; i++) {
      createEntity(store, work.id, {
        slug: `npc-${i}`,
        kind: 'character',
        name: `주민${i + 1}`,
        summaryMd: `항구 주민 ${i + 1}의 간략 소개`,
      });
    }
    for (let i = 0; i < 40; i++) {
      const ep = createEpistemic(store, work.id, {
        slug: `ep-${i}`,
        title: `비밀 항목 ${i + 1}`,
        truthMd: `비밀 진실 내용 ${i + 1} — 긴 서술 텍스트가 반복되는 배경 정보`,
        disclosurePolicy: 'strict',
        ...(i === 0 ? { subjectEntityId: focal.id } : {}),
      }).epistemic;
      upsertEpistemicHolder(store, work.id, ep.id, focal.id, { state: 'knows' });
      upsertEpistemicHolder(store, work.id, ep.id, companion.id, {
        state: i % 3 === 0 ? 'believes' : i % 3 === 1 ? 'suspects' : 'unaware',
      });
    }

    const chat = store.createChat('최적화 벤치 검증', { botId: work.id });
    attachFixtureMainModel(store, chat.id);
    installPhemePreset(store, chat.id, 'pheme-novel');
    const s1 = completedSource(store, chat.id, '서하가 도윤을 바라보며 조용히 고개를 끄덕였다.');
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'ev-1',
      origin: 'author',
      payload: {
        kind: 'fact',
        factType: 'event',
        entityIds: [focal.id],
        textMd: '부두의 첫 번째 종이 울렸다.',
        visibility: { kind: 'public' },
      },
    });

    // 1. Volatile semantic.turn.host-dynamic has ZERO entity:* JSON while tools still discover & read entities!
    let snap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: chat.headRevision,
        settingsRevision: store.chat(chat.id).settingsRevision,
        settings: store.chat(chat.id).settings,
        request: '다음 단서를 찾는다.',
        history: store.history(chat.headRevision),
        resources: store.product.resources(chat.id, makeSnapshotProfile(store, chat.id)),
        profile: makeSnapshotProfile(store, chat.id),
      },
      { purpose: 'preview-main', executionClock: previewClock }
    );
    snap = await prepareNativeRisuRun(snap, { preview: true });
    snap = compileSnapshotPrompt(snap);
    const { request } = buildMainProviderRequest(snap);
    expect(isSemanticProviderPrompt(request.prompt)).toBe(true);
    const dynBlock = isSemanticProviderPrompt(request.prompt)
      ? request.prompt.messages.find((m) => m.id === SEMANTIC_DYNAMIC_HOST_CONTEXT_ID)
      : undefined;
    const dynText = dynBlock?.content.map((p) => (p.type === 'text' ? p.text : '')).join('') ?? '';
    expect(dynText).not.toContain(`"entity:${work.id}:`);
    expect(countTextTokens(dynText)).toBeLessThan(200);

    // Tool discoverability remains 100% functional for ALL entities!
    const allWriterResources = roleResources(snap, 'main');
    expect(allWriterResources.some((r) => r.id === `entity:${work.id}:${focal.id}`)).toBe(true);
    const searchRes = executeTool(
      snap,
      { callId: 's-1', name: 'knowledge.search', args: { query: '주민12' } },
      undefined,
      'main'
    );
    expect(JSON.stringify(searchRes.result)).toContain('주민12');
    const readRes = executeTool(
      snap,
      { callId: 'r-1', name: 'knowledge.read', args: { ids: [`entity:${work.id}:${focal.id}`] } },
      undefined,
      'main'
    );
    expect(JSON.stringify(readRes.result)).toContain('서하의 깊은 배경 설정');
    const shortKeyReadRes = executeTool(
      snap,
      { callId: 'r-2', name: 'knowledge.read', args: { ids: ['entity:seoha'] } },
      undefined,
      'main'
    );
    expect(JSON.stringify(shortKeyReadRes.result)).toContain('서하의 깊은 배경 설정');

    // 2. Prose-feel checks: editorial register, no double-UUID without canonDetailMd, no `- 시점: 자동 시점`, no `[사건]`, localized omniscient enums, disclosure budget
    const graph = readNarrativeGraph(store.db, work.id);
    const replayed = store.narrativeLedger.readReplayedState(chat.id, s1.id).state;
    const visAuto = evaluateNarrativeVisibility(
      graph,
      replayed,
      {
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: s1.id,
      },
      []
    );
    const indexMd = renderCanonEntityIndex(visAuto);
    expect(indexMd).not.toMatch(/있어요|두었어요|판단하세요/u);
    expect(indexMd).not.toContain(`entity:${work.id}:`);

    const gazeText = '서하가 도윤을 바라보며 조용히 고개를 끄덕였다.';
    const castAuto = selectActiveCast(visAuto, {
      direction: null,
      history: [{ revision: 's-gaze', text: gazeText, contentHash: sha256Hex(gazeText) }],
      request: '서하가 도윤을 바라보며 고개를 끄덕인다.',
    });
    // Korean accusative co-presence ('도윤을 바라보며') detects present, while mental-only ('도윤을 떠올리며') does NOT cause FP!
    expect(castAuto.cast.some((e) => e.entityId === companion.id && e.role === 'present')).toBe(
      true
    );
    const mentalText = '서하는 홀로 창밖을 보며 도윤을 떠올렸다.';
    const mentalOnlyCast = selectActiveCast(visAuto, {
      direction: null,
      history: [{ revision: 's-mental', text: mentalText, contentHash: sha256Hex(mentalText) }],
      request: '서하는 홀로 도윤을 떠올리며 편지를 계속 적는다.',
    });
    expect(
      mentalOnlyCast.cast.some((e) => e.entityId === companion.id && e.role === 'present')
    ).toBe(false);

    const autoPolicy = defaultCreativePolicy('novel');
    autoPolicy.perspective = { person: 'auto', distance: 'auto', unreliableNarrator: false };
    const frameAuto = renderNarrativeTurnFrame(visAuto, castAuto, [], autoPolicy, work.id);
    expect(frameAuto.turnFrameMd).not.toContain('- 시점: 자동 시점');
    expect(frameAuto.turnFrameMd).not.toContain('[사건]');
    expect(frameAuto.turnFrameMd).not.toMatch(/있어요|두었어요|판단하세요/u);
    // <loaded_references> uses short stable entity:<slug> key when canonDetailMd exists, omits key when absent!
    expect(frameAuto.turnFrameMd).toContain('`entity:seoha`');
    expect(frameAuto.turnFrameMd).not.toContain(`entity:${work.id}:${focal.id}`);
    expect(frameAuto.turnFrameMd).not.toContain(`entity:${work.id}:${companion.id}`);
    expect(frameAuto.turnFrameMd).not.toContain('entity:doyun');

    // Omniscient Turn Frame localizes holder states to Korean and caps 40 disclosures cleanly via relevance budget (MAX_TURN_FRAME_DISCLOSURES=32)!
    const visOmni = evaluateNarrativeVisibility(
      graph,
      replayed,
      {
        audience: 'writer',
        narration: 'omniscient',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: s1.id,
      },
      []
    );
    const omniPolicy = defaultCreativePolicy('novel');
    omniPolicy.perspective = { person: 'third', distance: 'omniscient', unreliableNarrator: false };
    const frameOmni = renderNarrativeTurnFrame(visOmni, castAuto, [], omniPolicy, work.id);
    expect(frameOmni.turnFrameMd).not.toMatch(/\b(believes|suspects|unaware)\b/u);
    expect(frameOmni.turnFrameMd).toMatch(/다르게 믿고 있음|의심함|모르고 있음/u);
    // Epistemic budget keeps Turn Frame bounded (< 40 items) while preserving focal-relevant secret #1!
    expect(frameOmni.turnFrameMd).toContain('비밀 항목 1');
    expect(frameOmni.turnFrameMd).toContain('외 8건의 공개된 인식 기록');
    expect(frameOmni.hasOmittedLedgerItems).toBe(true);
  });

  test('Verifier #120-1 [P1]: chat-copy capture & restore honor sceneContext.sceneEnabled=false when preserving and remapping Story Guide card basis', async () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '제외 장면 포함 카드 복사 테스트' });
    const chat = store.createChat('제외 장면 채팅', { botId: work.id });
    const s1 = completedSource(store, chat.id, '장면 1: 항구의 시작');
    const s2 = completedSource(store, chat.id, '장면 2: 문맥에서 제외된 막간');
    const s3 = completedSource(store, chat.id, '장면 3: 등대 도착');
    updateSceneContext(store, s2.id, {
      expectedRevision: 0,
      sceneEnabled: false,
      requestEnabled: false,
      requestText: null,
    });

    const visibleBefore = resolveVisibleContextForChat(store, chat.id, 'story-guide')!;
    const basisBefore = resolveVisibleHistoryBasis(visibleBefore.visible.history)!;
    expect(basisBefore.sourceId).toBe(s3.id);
    expect(visibleBefore.visible.history.find((h) => h.sourceId === s2.id)?.kind).toBe('omitted');

    const generatedCard: StoryGuideCharacterCard = {
      id: 'card-excluded-scene',
      name: '세린',
      aliases: [],
      speechRegister: '차분한 존댓말',
      catchphrases: [],
      relationships: '등대지기',
      coreTraits: '제외 장면이 있어도 보존되는 카드',
      updatedAt: '2026-12-16T00:00:00.000Z',
      policyHash: visibleBefore.policyHash,
      basis: basisBefore,
    };
    store.storyGuide.saveCards(chat.id, [generatedCard]);

    // 1. Fork preserves the generated Story Guide card with remapped basis matching restored visible history!
    const forked = forkChat(store, chat.id, {
      fromRevision: s3.id,
      title: '제외 장면 포크',
      idempotencyKey: 'verifier-120-1-fork',
    });
    const forkedCards = store.storyGuide.get(forked.id).cards;
    expect(forkedCards).toHaveLength(1);
    const forkedVisible = resolveVisibleContextForChat(store, forked.id, 'story-guide')!;
    expect(
      isStoryGuideCardEligible(
        forkedCards[0]!,
        forkedVisible.policyHash,
        forkedVisible.visible.history
      )
    ).toBe(true);

    // 2. JSON backup restore into a fresh store preserves the card and produces a valid matching basis!
    const copy = captureChatCopy(store, chat.id, undefined, true);
    expect(copy.state.storyGuideCards).toHaveLength(1);
    const backup: ChatBackup = {
      format: CHAT_BACKUP_FORMAT,
      version: CHAT_BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      title: 'Excluded Scene Backup',
      resources: captureResourceBundle(
        store,
        [{ kind: 'content', id: work.id }],
        'preserve'
      ) as ChatBackup['resources'],
      chats: [copy],
    };
    const target = makeStore().store;
    const restored = await importChatBackup(target, {
      backup,
      idempotencyKey: 'verifier-120-1-backup',
    });
    const restoredCards = target.storyGuide.get(restored.chat.id).cards;
    expect(restoredCards).toHaveLength(1);
    const restoredVisible = resolveVisibleContextForChat(target, restored.chat.id, 'story-guide')!;
    expect(
      isStoryGuideCardEligible(
        restoredCards[0]!,
        restoredVisible.policyHash,
        restoredVisible.visible.history
      )
    ).toBe(true);
    expect(s1.id).toBeTruthy();
  });

  test('Verifier #120-2 [P1]: story-guide ledger resource presence never leaks writer-only dramatic-irony overflow, and writer ledger preserves dramatic-irony framing', () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '극적 아이러니 원장 격리' });
    const focal = createEntity(store, work.id, {
      slug: 'bruno',
      kind: 'character',
      name: '브루노',
      summaryMd: '비밀을 모르는 초점 인물',
    }).entity;
    const knower = createEntity(store, work.id, {
      slug: 'alice',
      kind: 'character',
      name: '앨리스',
      summaryMd: '비밀 보유자',
    }).entity;

    // Add 36 dramatic_irony secrets unknown to focal (exceeds MAX_TURN_FRAME_DISCLOSURES=32 ONLY for writer!)
    for (let i = 0; i < 36; i++) {
      const ep = createEpistemic(store, work.id, {
        slug: `irony-${i}`,
        title: `아이러니 비밀 ${i + 1}`,
        truthMd: `WRITER_ONLY_IRONY_TRUTH_${i + 1}`,
        disclosurePolicy: 'dramatic_irony',
      }).epistemic;
      upsertEpistemicHolder(store, work.id, ep.id, knower.id, { state: 'knows' });
      upsertEpistemicHolder(store, work.id, ep.id, focal.id, {
        state: 'believes',
        perceivedMd: `단순한 오해 ${i + 1}`,
      });
    }

    const chat = store.createChat('아이러니 원장 테스트', { botId: work.id });
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        defaultPerspective: {
          person: 'third',
          distance: 'limited',
          focalEntityId: focal.id,
        },
        creativeOverrides: {
          context: { epistemicMode: 'dramatic_irony' },
        },
      },
    });
    const s1 = completedSource(store, chat.id, '브루노와 앨리스가 항구에서 마주쳤다.');

    const resolved = resolveNarrativeContext(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: store.chat(chat.id).settingsRevision,
        settings: store.chat(chat.id).settings,
        request: '브루노가 앨리스에게 말을 건다.',
        history: store.history(s1.id),
        resources: store.product.resources(chat.id, makeSnapshotProfile(store, chat.id)),
        profile: makeSnapshotProfile(store, chat.id),
      },
      { consumeDirection: false }
    )!;

    const ledgerId = `ledger:${work.id}:facts`;
    const writerLedger = resolved.narrative.visibleResources.find((r) => r.id === ledgerId);
    const guideLedger = resolved.narrative.storyGuideVisibleResources?.find(
      (r) => r.id === ledgerId
    );

    // (a) Story Guide MUST NOT gain a ledger resource merely because writer-only dramatic_irony overflowed!
    expect(guideLedger).toBeUndefined();
    expect(JSON.stringify(resolved.narrative.storyGuideVisibleResources ?? [])).not.toContain(
      'WRITER_ONLY_IRONY_TRUTH_'
    );

    // (b) Writer ledger resource exists AND frames dramatic-irony under '## 서사 사실과 인물의 인식' with focal unawareness!
    expect(writerLedger).toBeDefined();
    expect(writerLedger!.text).toContain('## 서사 사실과 인물의 인식');
    expect(writerLedger!.text).toContain('브루노의 인식 (진실을 알지 못함): 단순한 오해 1');
    expect(writerLedger!.text).not.toContain('## 공개된 인식 기록');
  });

  test('Sia #124-1 & #124-2 [P0]: fromBrief extraction stamps currentBasis (not ancestor brief basis), and legacy Risu card generation excludes sceneEnabled=false scenes', async () => {
    const { app, store } = await makeApp();

    // (1) NativeWork fromBrief extraction on Branch A stamps Branch A currentBasis so sibling Branch B NEVER reuses it
    const work = makeNativeWork(store, { title: 'fromBrief 분기 격리' });
    const chat = store.createChat('fromBrief 분기 테스트', { botId: work.id });
    attachFixtureSseModel(store, chat.id);
    const s0 = completedSource(store, chat.id, '공통 조상 장면 0');
    const vis0 = resolveVisibleContextForChat(store, chat.id, 'story-guide')!;
    const basis0 = resolveVisibleHistoryBasis(vis0.visible.history)!;
    store.storyGuide.savePreviewBrief(chat.id, {
      fingerprint: 'fp-ancestor',
      text: '조상 시점 참고문: 서하는 조용한 서점 주인이다.',
      createdAt: new Date().toISOString(),
      parentRevision: s0.id,
      configRevision: 0,
      origin: 'preview',
      policyHash: vis0.policyHash,
      cardPolicyHash: vis0.policyHash,
      cardBasis: basis0,
      modelTitle: 'Test',
    });

    // Branch A advances past s0
    const sA = completedSource(store, chat.id, '분기 A 전용 대화: 서하가 비밀 편지를 꺼냈다.');
    const capturedBodies: string[] = [];
    const mockJsonCardResponse = () => {
      const payloadText = JSON.stringify({
        cards: [
          {
            name: '서하',
            aliases: [],
            speechRegister: '존댓말',
            catchphrases: [],
            relationships: '분기 A 관계',
            coreTraits: '분기 A에서 추출한 서하 카드',
          },
        ],
      });
      return new Response(
        [
          { type: 'text_delta', delta: payloadText },
          { type: 'usage', inputTokens: 10, outputTokens: 10, costUsd: 0 },
          { type: 'done', reason: 'stop' },
        ]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join(''),
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      );
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedBodies.push(String(init?.body ?? ''));
      return mockJsonCardResponse();
    });
    try {
      const resA = await app.inject({
        method: 'POST',
        url: `/api/chats/${chat.id}/story-guide/cards/generate`,
        payload: { fromBrief: true, names: ['서하'] },
      });
      expect(resA.statusCode).toBe(200);
      const cardsA = store.storyGuide.get(chat.id).cards;
      expect(cardsA).toHaveLength(1);
      // MUST stamp Branch A's currentBasis (sA.id), NOT ancestor brief's cardBasis (s0.id)!
      expect(cardsA[0]!.basis?.sourceId).toBe(sA.id);

      // Switch to sibling Branch B -> Branch A's extracted card MUST NOT be eligible!
      selectChatBranch(store, chat.id, { targetHeadRevision: s0.id, expectedHeadRevision: sA.id });
      const sB = completedSource(store, chat.id, '분기 B 전용 장면');
      const visB = resolveVisibleContextForChat(store, chat.id, 'story-guide')!;
      expect(isStoryGuideCardEligible(cardsA[0]!, visB.policyHash, visB.visible.history)).toBe(
        false
      );
      expect(sB.id).toBeTruthy();

      // (2) Legacy Risu chat (0 graph entities, 0 ledger events -> !visibleCtx) MUST NOT send sceneEnabled=false text!
      const legacyBot = store.product.content(fixtureBotInput('레거시 봇', '레거시 봇 설명'));
      const legacyChat = store.createChat('레거시 제외 장면 카드 생성', { botId: legacyBot.id });
      attachFixtureSseModel(store, legacyChat.id);
      completedSource(store, legacyChat.id, '레거시 공개 장면 1');
      const legacyExcluded = completedSource(
        store,
        legacyChat.id,
        'CANARY_LEGACY_EXCLUDED_SCENE_9911'
      );
      completedSource(store, legacyChat.id, '레거시 공개 장면 3');
      updateSceneContext(store, legacyExcluded.id, {
        expectedRevision: 0,
        sceneEnabled: false,
        requestEnabled: false,
        requestText: null,
      });

      capturedBodies.length = 0;
      const legacyRes = await app.inject({
        method: 'POST',
        url: `/api/chats/${legacyChat.id}/story-guide/cards/generate`,
        payload: { names: ['서하'] },
      });
      expect(legacyRes.statusCode).toBe(200);
      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]).not.toContain('CANARY_LEGACY_EXCLUDED_SCENE_9911');
      expect(capturedBodies[0]).toContain('레거시 공개 장면 1');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('Sia #124-3 [P0]: dramatic_irony knows -> unaware transition rotates Story Guide independent policyHash so old secret cards are rejected', () => {
    const { store } = makeStore();
    const work = makeNativeWork(store, { title: '극적 아이러니 가이드 해시 독립성' });
    const focal = createEntity(store, work.id, {
      slug: 'bruno',
      kind: 'character',
      name: '브루노',
      summaryMd: '초점 인물',
    }).entity;
    const secret = createEpistemic(store, work.id, {
      slug: 'irony-secret',
      title: '봉인된 진실',
      truthMd: 'CANARY_SIA124_DRAMATIC_IRONY_GUIDE',
      disclosurePolicy: 'dramatic_irony',
    }).epistemic;
    upsertEpistemicHolder(store, work.id, secret.id, focal.id, { state: 'knows' });

    const chat = store.createChat('아이러니 해시 전이', { botId: work.id });
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        defaultPerspective: { person: 'third', distance: 'limited', focalEntityId: focal.id },
        creativeOverrides: { context: { epistemicMode: 'dramatic_irony' } },
      },
    });
    const s1 = completedSource(store, chat.id, '장면 1');

    const guideBefore = resolveVisibleContextForChat(store, chat.id, 'story-guide')!;
    const ctxBefore = resolveNarrativeContext(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: store.chat(chat.id).settingsRevision,
        settings: store.chat(chat.id).settings,
        request: '진행',
        history: store.history(s1.id),
        resources: store.product.resources(chat.id, makeSnapshotProfile(store, chat.id)),
        profile: makeSnapshotProfile(store, chat.id),
      },
      { consumeDirection: false }
    )!;
    const cardBefore: StoryGuideCharacterCard = {
      id: 'card-knows',
      name: '브루노',
      aliases: [],
      speechRegister: '반말',
      catchphrases: [],
      relationships: '비밀 인지 시점',
      coreTraits: 'CANARY_SIA124_DRAMATIC_IRONY_GUIDE',
      updatedAt: '2026-12-16T00:00:00.000Z',
      policyHash: guideBefore.policyHash,
    };

    // Correct focal knowledge: knows -> unaware!
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'epistemic',
      op: 'assert',
      claimId: 'ep-bruno-unaware',
      origin: 'author',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: focal.id,
        state: 'unaware',
      },
    });

    const guideAfter = resolveVisibleContextForChat(store, chat.id, 'story-guide')!;
    const ctxAfter = resolveNarrativeContext(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: store.chat(chat.id).settingsRevision,
        settings: store.chat(chat.id).settings,
        request: '진행',
        history: store.history(s1.id),
        resources: store.product.resources(chat.id, makeSnapshotProfile(store, chat.id)),
        profile: makeSnapshotProfile(store, chat.id),
      },
      { consumeDirection: false }
    )!;

    // Story Guide independent policyKey & durable policyHash MUST change even though writer still sees dramatic_irony!
    expect(ctxAfter.narrative.storyGuidePolicyKey).not.toBe(
      ctxBefore.narrative.storyGuidePolicyKey
    );
    expect(guideAfter.policyHash).not.toBe(guideBefore.policyHash);
    expect(
      isStoryGuideCardEligible(cardBefore, guideAfter.policyHash, guideAfter.visible.history)
    ).toBe(false);
  });

  test('Sia #124-4, #124-5, #124-6, #124-7 [P1]: 409 HEAD-change abort, backup policyHash migration across UUID remap, /work whole-set block, and Story Guide entity:* catalog retention', async () => {
    // #124-4: TurnFrameBar HEAD-change guard aborts auto-retry when branch/HEAD changed
    expect(hasTurnFrameHeadChanged('src-1', 'src-1')).toBe(false);
    expect(hasTurnFrameHeadChanged(null, null)).toBe(false);
    expect(hasTurnFrameHeadChanged('src-1', 'src-2')).toBe(true);
    expect(hasTurnFrameHeadChanged(null, 'src-1')).toBe(true);
    expect(hasTurnFrameHeadChanged(undefined, 'src-1')).toBe(false);

    const { store } = makeStore();
    const work = makeNativeWork(store, { title: 'P1 4건 통합 검증' });
    const focal = createEntity(store, work.id, {
      slug: 'bruno',
      kind: 'character',
      name: '브루노',
      summaryMd: '항구 조사관',
      canonDetailMd: '브루노 상세 설정',
    }).entity;
    const revealedSecret = createEpistemic(store, work.id, {
      slug: 'revealed-truth',
      title: '공개된 단서',
      truthMd: '항구 지도가 공개되었다.',
      defaultRevealed: true,
    }).epistemic;

    // #124-6: helper resource_patch blocks whole-object set /work (preventing work.images wipe)
    const latestWork = store.product.stored('content', work.id) as NativeWorkContent;
    expect(() =>
      patchHelperResource(store, 'content', work.id, latestWork.revision, [
        { op: 'set', path: '/work', value: { ...latestWork.work, images: [] } },
      ])
    ).toThrow(/protected/i);

    // #124-5: Backup restore migrates matching source policyHash across remapped entity/epistemic UUIDs while NOT laundering cross-POV cards!
    const chat = store.createChat('정책 해시 이관 테스트', { botId: work.id });
    attachFixtureMainModel(store, chat.id);
    installPhemePreset(store, chat.id, 'pheme-novel');
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        defaultPerspective: { person: 'third', distance: 'limited', focalEntityId: focal.id },
      },
    });
    const s1 = completedSource(store, chat.id, '브루노가 항구 지도를 펼쳤다.');
    const sourceVis = resolveVisibleContextForChat(store, chat.id, 'story-guide')!;
    const sourceBasis = resolveVisibleHistoryBasis(sourceVis.visible.history)!;
    const otherPovHash = 'a'.repeat(64);
    store.storyGuide.saveCards(chat.id, [
      {
        id: 'card-matching',
        name: '브루노',
        aliases: [],
        speechRegister: '담백한 반말',
        catchphrases: [],
        relationships: '항구 조사관',
        coreTraits: '현재 정책과 일치하는 카드',
        updatedAt: '2026-12-16T00:00:00.000Z',
        policyHash: sourceVis.policyHash,
        basis: sourceBasis,
      },
      {
        id: 'card-other-pov',
        name: '브루노',
        aliases: [],
        speechRegister: '전지적 말투',
        catchphrases: [],
        relationships: '다른 시점 카드',
        coreTraits: 'OMNI_OTHER_POV_CARD_NEVER_LAUNDER',
        updatedAt: '2026-12-16T00:00:00.000Z',
        policyHash: otherPovHash,
      },
    ]);

    const copy = captureChatCopy(store, chat.id, undefined, true);
    expect(copy.state.storyGuidePolicyHash).toBe(sourceVis.policyHash);
    const backup: ChatBackup = {
      format: CHAT_BACKUP_FORMAT,
      version: CHAT_BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      title: 'PolicyHash Remap Backup',
      resources: captureResourceBundle(
        store,
        [{ kind: 'content', id: work.id }],
        'preserve'
      ) as ChatBackup['resources'],
      chats: [copy],
    };
    const target = makeStore().store;
    const restored = await importChatBackup(target, {
      backup,
      idempotencyKey: 'sia-124-5-remap',
    });
    const restoredVis = resolveVisibleContextForChat(target, restored.chat.id, 'story-guide')!;
    // Entity & epistemic UUIDs changed on fresh store -> restoredVis.policyHash differs from sourceVis.policyHash
    expect(restoredVis.policyHash).not.toBe(sourceVis.policyHash);
    const restoredCards = target.storyGuide.get(restored.chat.id).cards;
    const migratedCard = restoredCards.find((c) => c.coreTraits === '현재 정책과 일치하는 카드')!;
    const untouchedOtherCard = restoredCards.find(
      (c) => c.coreTraits === 'OMNI_OTHER_POV_CARD_NEVER_LAUNDER'
    )!;
    expect(migratedCard.policyHash).toBe(restoredVis.policyHash);
    expect(
      isStoryGuideCardEligible(migratedCard, restoredVis.policyHash, restoredVis.visible.history)
    ).toBe(true);
    // Cross-POV card MUST NOT be laundered!
    expect(untouchedOtherCard.policyHash).toBe(otherPovHash);
    expect(
      isStoryGuideCardEligible(
        untouchedOtherCard,
        restoredVis.policyHash,
        restoredVis.visible.history
      )
    ).toBe(false);

    // #124-7: Compiled Semantic IR snapshot deduplicates entity:* for writer delivery ONLY, while Story Guide direct request RETAINS entity:* in catalog!
    let snap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: store.chat(chat.id).settingsRevision,
        settings: store.chat(chat.id).settings,
        request: '브루노가 부두를 살핀다.',
        history: store.history(s1.id),
        resources: store.product.resources(chat.id, makeSnapshotProfile(store, chat.id)),
        profile: makeSnapshotProfile(store, chat.id),
      },
      { purpose: 'preview-main', executionClock: previewClock }
    );
    snap = await prepareNativeRisuRun(snap, { preview: true });
    snap = compileSnapshotPrompt(snap);

    const entityResId = `entity:${work.id}:${focal.id}`;
    const writerInput = buildMainInput(snap, [], undefined, { delivery: 'writer' });
    const guideInput = buildMainInput(snap, [], undefined, {
      delivery: 'direct',
      narrativeAudience: 'story-guide',
    });
    expect(writerInput.catalog.some((entry) => entry.id === entityResId)).toBe(false);
    expect(guideInput.catalog.some((entry) => entry.id === entityResId)).toBe(true);
    expect(revealedSecret.id).toBeTruthy();
  });
});
