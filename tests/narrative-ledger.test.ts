import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION } from '../core/chat-backup.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import {
  mergeTurnDirections,
  validateChatNarrativeDefaults,
  replayNarrativeLedger,
  validateLedgerPayload,
  validateTurnDirection,
  type NarrativeLedgerEvent,
} from '../core/narrative-ledger.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import type { ModelPreset, PromptPreset } from '../core/product.js';
import { evaluateAcpPermission } from '../server/acp/permission-gate.js';
import { createApp } from '../server/app.js';
import {
  exportChatBackupArchive,
  importChatBackupArchiveRequest,
} from '../server/chat/chat-backup.js';
import { importCraftedChatArchive } from './fixtures/chat-archive.js';
import { captureChatCopy, validatePortableNarrativeLedger } from '../server/chat/chat-copy.js';
import { deleteChat } from '../server/chat/chat-deletion.js';
import { forkChat } from '../server/chat/chat-fork.js';
import { readSceneContext } from '../server/chat/scene-context.js';
import { deleteScenes, sceneDeletionImpact } from '../server/chat/scene-deletion.js';
import { rewindChatBranch, selectChatBranch } from '../server/chat/scene-tree.js';
import { editSource } from '../server/chat/source-editing.js';
import { flushPendingImageCleanup } from '../server/db/unused-data.js';
import { previewNextRequest } from '../server/execution/request-preview.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import { processImage } from '../server/illustration/image-processing.js';
import { readImage, storeImage } from '../server/illustration/image-storage.js';
import {
  createEntity,
  createEpistemic,
  deleteEntity,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { prepareNativeArchive } from '../server/library/native-transfer-archive.js';
import { applyWorkspacePromptPreset, promptWorkspace } from '../server/library/prompt-workspace.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { updateTestProfile } from './fixtures/model-workspace.js';
import { completedSource, createTestStore, queued } from './fixtures/story.js';

const CANARY_TRUTH = 'CANARY_SECRET_TRUTH_9f83a2_NEVER_LEAK';
const dirs: string[] = [];
const stores: Store[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStore(): Store {
  const store = createTestStore();
  stores.push(store);
  return store;
}

async function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-narrative-ledger-app-'));
  dirs.push(dir);
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'test',
    testMode: true,
    updateCheck: false,
  });
  await app.ready();
  apps.push(app);
  return { app, store: app.store };
}

function seedNativeWorkWithGraph(store: Store) {
  const work = store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: '안개 등대의 기록',
    description: '서사 원장 테스트 작품',
    work: {
      ...createEmptyNativeWork(),
      premiseMd: '안개 낀 항구에서 비밀이 풀린다.',
      worldMd: '등대와 부두 마을.',
    },
  }) as NativeWorkContent;

  const mira = createEntity(store, work.id, {
    slug: 'mira',
    kind: 'character',
    name: '미라',
    summaryMd: '등대지기',
  }).entity;
  const ren = createEntity(store, work.id, {
    slug: 'ren',
    kind: 'character',
    name: '렌',
    summaryMd: '항구 조사관',
  }).entity;
  const lighthouse = createEntity(store, work.id, {
    slug: 'lighthouse',
    kind: 'location',
    name: '등대',
    summaryMd: '바다 끝 석조 등대',
  }).entity;
  const harbor = createEntity(store, work.id, {
    slug: 'harbor',
    kind: 'location',
    name: '부두',
    summaryMd: '안개 낀 항구 부두',
  }).entity;

  const secret = createEpistemic(store, work.id, {
    slug: 'hidden-ledger-key',
    subjectEntityId: mira.id,
    title: '지하실 열쇠의 정체',
    truthMd: CANARY_TRUTH,
    revealConditionMd: '미라가 스스로 열쇠를 꺼낼 때만 공개',
    disclosurePolicy: 'strict',
    defaultRevealed: false,
  }).epistemic;

  upsertEpistemicHolder(store, work.id, secret.id, mira.id, {
    state: 'knows',
    perceivedMd: '열쇠가 등대 계단 아래에 있다는 것을 안다.',
  });
  upsertEpistemicHolder(store, work.id, secret.id, ren.id, {
    state: 'unaware',
    perceivedMd: '단순한 고장이라고 생각한다.',
  });

  const chat = createFixtureChat(store, '등대 본편', { botId: work.id });
  return { work, mira, ren, lighthouse, harbor, secret, chat };
}

function configureMainModelForPreview(store: Store, chatId: string) {
  const connection = store.product.connection({
    title: 'Preview Vertex',
    protocol: 'vertex-gemini-v1',
    endpoint:
      'https://aiplatform.googleapis.com/v1/projects/preview-test/locations/global/publishers/google/models',
    credentialRef: 'TEST_KEY',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Preview Writer',
    connectionId: connection.id,
    modelId: 'gemini-4-carbon',
    maxOutputTokens: 1024,
    temperature: null,
  }) as ModelPreset;
  const preset = store.product.promptPreset({
    title: 'Preview Preset',
    role: 'main',
    program: createDefaultRisuPrompt('Write clearly.'),
    values: {},
  }) as PromptPreset;
  applyWorkspacePromptPreset(store, {
    role: 'main',
    presetId: preset.id,
    expectedRevision: promptWorkspace(store).revision,
  });
  const profile = store.profiles.get(chatId);
  updateTestProfile(store, chatId, {
    expectedRevision: profile.revision,
    routes: { main: { id: model.id }, translation: null },
  });
}

function stageUpload(store: Store, bytes: Buffer): string {
  const id = randomBytes(16).toString('hex');
  mkdirSync(uploadDirectory(store.path), { recursive: true });
  writeFileSync(join(uploadDirectory(store.path), `${id}.bin`), bytes);
  return id;
}

async function readStreamBytes(stream: AsyncIterable<Buffer | Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('PR 4: Branch-Safe Narrative State Engine', () => {
  test('1. pure deterministic replay folds fact/thread/epistemic, ignores proposed, tracks location, and detects orphans', () => {
    const hashA = createHash('sha256').update('Scene A').digest('hex');
    const hashB = createHash('sha256').update('Scene B').digest('hex');
    const baseline = {
      defaultLocationId: 'loc-default',
      epistemics: [
        {
          id: 'sec-1',
          defaultRevealed: false,
          holders: [
            {
              contentId: 'c1',
              epistemicId: 'sec-1',
              holderEntityId: 'char-ren',
              state: 'unaware' as const,
              perceivedMd: 'baseline unaware',
              observableBehaviorMd: '',
              coverStoryMd: '',
              permittedCluesMd: '',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      ],
    };

    const events: NarrativeLedgerEvent[] = [
      {
        id: 'ev-root-1',
        chatId: 'chat-1',
        sourceId: null,
        sourceHash: null,
        seq: 1,
        kind: 'fact',
        op: 'assert',
        claimId: 'loc-claim',
        supersedesEventId: null,
        status: 'confirmed',
        origin: 'author',
        payload: {
          kind: 'fact',
          factType: 'location',
          locationId: 'loc-harbor',
          textMd: '항구에 도착했다.',
        },
        createdAt: '2026-01-01T00:00:01.000Z',
      },
      {
        id: 'ev-a-1',
        chatId: 'chat-1',
        sourceId: 'src-a',
        sourceHash: hashA,
        seq: 1,
        kind: 'thread',
        op: 'assert',
        claimId: 'thread-key',
        supersedesEventId: null,
        status: 'confirmed',
        origin: 'author',
        payload: {
          kind: 'thread',
          title: '사라진 열쇠',
          summaryMd: '등대 열쇠가 보이지 않는다.',
          entityIds: ['char-mira'],
        },
        createdAt: '2026-01-01T00:01:00.000Z',
      },
      {
        id: 'ev-a-2',
        chatId: 'chat-1',
        sourceId: 'src-a',
        sourceHash: hashA,
        seq: 2,
        kind: 'epistemic',
        op: 'assert',
        claimId: 'ep-ren-suspects',
        supersedesEventId: null,
        status: 'confirmed',
        origin: 'author',
        payload: {
          kind: 'epistemic',
          epistemicId: 'sec-1',
          holderEntityId: 'char-ren',
          state: 'suspects',
          perceivedMd: '계단 아래가 수상하다.',
        },
        createdAt: '2026-01-01T00:01:01.000Z',
      },
      {
        id: 'ev-b-1',
        chatId: 'chat-1',
        sourceId: 'src-b',
        sourceHash: hashB,
        seq: 1,
        kind: 'fact',
        op: 'supersede',
        claimId: 'loc-claim',
        supersedesEventId: 'missing-event-id',
        status: 'confirmed',
        origin: 'author',
        payload: {
          kind: 'fact',
          factType: 'location',
          locationId: 'loc-lighthouse',
          textMd: '등대 꼭대기로 올라갔다.',
        },
        createdAt: '2026-01-01T00:02:00.000Z',
      },
      {
        id: 'ev-b-2',
        chatId: 'chat-1',
        sourceId: 'src-b',
        sourceHash: hashB,
        seq: 2,
        kind: 'thread',
        op: 'resolve',
        claimId: 'thread-key',
        supersedesEventId: 'ev-a-1',
        status: 'confirmed',
        origin: 'author',
        payload: {
          kind: 'thread',
          title: '',
          summaryMd: '',
          resolutionMd: '계단 밑에서 열쇠를 찾았다.',
        },
        createdAt: '2026-01-01T00:02:01.000Z',
      },
      {
        id: 'ev-b-3',
        chatId: 'chat-1',
        sourceId: 'src-b',
        sourceHash: hashB,
        seq: 3,
        kind: 'epistemic',
        op: 'retract',
        claimId: 'ep-ren-suspects',
        supersedesEventId: 'ev-a-2',
        status: 'confirmed',
        origin: 'author',
        payload: {
          kind: 'epistemic',
          epistemicId: 'sec-1',
          holderEntityId: 'char-ren',
          state: 'suspects',
        },
        createdAt: '2026-01-01T00:02:02.000Z',
      },
      // Sibling event outside active ancestry must be ignored
      {
        id: 'ev-sibling',
        chatId: 'chat-1',
        sourceId: 'src-sibling',
        sourceHash: hashB,
        seq: 1,
        kind: 'fact',
        op: 'assert',
        claimId: 'sibling-only',
        supersedesEventId: null,
        status: 'confirmed',
        origin: 'author',
        payload: { kind: 'fact', factType: 'event', textMd: '다른 분기의 사건' },
        createdAt: '2026-01-01T00:03:00.000Z',
      },
    ];

    const state = replayNarrativeLedger(
      baseline,
      [
        { revision: 'src-a', contentHash: hashA },
        { revision: 'src-b', contentHash: hashB },
      ],
      events
    );

    expect(state.facts).toHaveLength(1);
    expect(state.facts[0]?.locationId).toBe('loc-lighthouse');
    expect(state.currentLocationId).toBe('loc-lighthouse');
    expect(state.openThreads).toEqual([]);
    expect(state.resolvedThreads).toHaveLength(1);
    expect(state.resolvedThreads[0]?.title).toBe('사라진 열쇠');
    expect(state.resolvedThreads[0]?.resolutionMd).toBe('계단 밑에서 열쇠를 찾았다.');
    // Retracting the only epistemic claim reverts cleanly to static baseline
    expect(state.epistemicStates['sec-1']?.['char-ren']?.state).toBe('unaware');
    expect(state.epistemicStates['sec-1']?.['char-ren']?.eventId).toBeNull();
    expect(state.orphanReferences).toEqual([
      { eventId: 'ev-b-1', missingEventId: 'missing-event-id' },
    ]);
    expect(state.appliedEventCount).toBe(6);

    // Only imported data may use retired authoring fields.
    for (const key of ['includeIds', 'excludeIds', 'locationId', 'perspective', 'situationTags']) {
      expect(() => validateTurnDirection({ [key]: [] })).toThrow(/TURN_DIRECTION_FIELDS/);
    }
    for (const key of ['defaultPerspective', 'creativeOverrides']) {
      expect(() => validateChatNarrativeDefaults({ [key]: {} })).toThrow(
        /NARRATIVE_DEFAULTS_FIELDS/
      );
    }
    expect(() =>
      validateTurnDirection({
        revealAuthorizations: [{ secretId: 'sec-1', scope: 'permanent' }],
      })
    ).toThrow(/TURN_DIRECTION_REVEAL_SCOPE/);
    expect(() =>
      validateLedgerPayload('fact', 'assert', { kind: 'thread', title: 'x', summaryMd: 'y' })
    ).toThrow(/LEDGER_FACT_FIELDS|LEDGER_PAYLOAD_KIND_MISMATCH/);
  });

  test('direction canonicalization keeps the byte order of surviving fields and resolves clears independently', () => {
    const grant = (secretId: string, intendedRecipients?: string[]) => ({
      secretId,
      ...(intendedRecipients ? { intendedRecipients } : {}),
      scope: 'next-generation' as const,
    });
    const timeAnchor = { sourceId: 'sceneA', sourceHash: 'a'.repeat(64) };
    const staged = validateTurnDirection({
      timeAnchor: { ...timeAnchor, sourceHash: timeAnchor.sourceHash.toUpperCase() },
      revealAuthorizations: [
        grant('s2', ['z']),
        grant('s1', ['b', 'b']),
        grant('s2'),
        grant('s1', ['a']),
      ],
    });
    const revealAuthorizations = [grant('s1', ['a', 'b']), grant('s2')];
    expect(JSON.stringify(staged)).toBe(JSON.stringify({ revealAuthorizations, timeAnchor }));
    expect(mergeTurnDirections(staged, {})).toEqual(staged);
    expect(mergeTurnDirections(staged, { timeAnchor: null })).toEqual({ revealAuthorizations });
    expect(mergeTurnDirections(staged, { revealAuthorizations: [] })).toEqual({ timeAnchor });
    expect(mergeTurnDirections(staged, { revealAuthorizations: [], timeAnchor: null })).toBeNull();
    // Do not persist a combined recipient list that would fail on the next read.
    const recipients = Array.from({ length: 50 }, (_, i) => 'r' + i);
    expect(() =>
      validateTurnDirection({
        revealAuthorizations: [grant('s1', recipients), grant('s1', ['r50'])],
      })
    ).toThrow(/TURN_DIRECTION_REVEAL_RECIPIENTS/);
  });

  test('2. branch isolation: switching and rewinding branches has zero cross-branch leakage', () => {
    const store = makeStore();
    const { chat, mira, lighthouse, harbor } = seedNativeWorkWithGraph(store);

    const sA = completedSource(store, chat.id, '장면 A: 항구에 도착했다.');
    const sB = completedSource(store, chat.id, '장면 B: 등대 문을 열었다.');
    const sC = completedSource(store, chat.id, '장면 C: 등대 꼭대기에 올랐다.');

    // Rewind to A and create sibling branch D
    rewindChatBranch(store, chat.id, { toSourceId: sA.id, expectedHeadRevision: sC.id });
    const sD = completedSource(store, chat.id, '장면 D: 주점으로 향했다.');

    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'fact',
      op: 'assert',
      claimId: 'root-fact',
      payload: { kind: 'fact', factType: 'world', textMd: '폭풍 경보 발령' },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sA.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'loc',
      payload: { kind: 'fact', factType: 'location', locationId: harbor.id, textMd: '부두' },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sB.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'b-key',
      payload: {
        kind: 'fact',
        factType: 'possession',
        subjectEntityId: mira.id,
        textMd: '황동 열쇠를 주웠다.',
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sC.id,
      kind: 'fact',
      op: 'supersede',
      claimId: 'loc',
      payload: { kind: 'fact', factType: 'location', locationId: lighthouse.id, textMd: '등대' },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sD.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'd-tavern',
      payload: { kind: 'fact', factType: 'event', textMd: '주점 주인과 대화했다.' },
    });

    // At head D: sees root + A + D, zero B/C
    const atD = store.narrativeLedger.readReplayedState(chat.id);
    expect(atD.state.facts.map((f) => f.claimId)).toEqual(['root-fact', 'loc', 'd-tavern']);
    expect(atD.state.currentLocationId).toBe(harbor.id);

    // Switch head to branch C
    selectChatBranch(store, chat.id, { targetHeadRevision: sC.id, expectedHeadRevision: sD.id });
    const atC = store.narrativeLedger.readReplayedState(chat.id);
    expect(atC.state.facts.map((f) => f.claimId)).toEqual(['root-fact', 'b-key', 'loc']);
    expect(atC.state.currentLocationId).toBe(lighthouse.id);

    // Rewind to A: sees ONLY root + A
    rewindChatBranch(store, chat.id, { toSourceId: sA.id, expectedHeadRevision: sC.id });
    const atA = store.narrativeLedger.readReplayedState(chat.id);
    expect(atA.state.facts.map((f) => f.claimId)).toEqual(['root-fact', 'loc']);
  });

  test('3. Lia R1: scope=only deletion clones events to EACH direct child as reanchored before child seq, zero sibling pollution, excluded from edit-stale', async () => {
    const store = makeStore();
    const { chat, mira, lighthouse } = seedNativeWorkWithGraph(store);

    // Build A -> B -> C1 -> G1, B -> C2, and sibling A -> D
    const sA = completedSource(store, chat.id, '장면 A');
    const sB = completedSource(store, chat.id, '장면 B');
    const sC1 = completedSource(store, chat.id, '장면 C1');
    const sG1 = completedSource(store, chat.id, '장면 G1 (손자 장면)');
    rewindChatBranch(store, chat.id, { toSourceId: sB.id, expectedHeadRevision: sG1.id });
    const sC2 = completedSource(store, chat.id, '장면 C2');
    rewindChatBranch(store, chat.id, { toSourceId: sA.id, expectedHeadRevision: sC2.id });
    const sD = completedSource(store, chat.id, '장면 D (형제 분기)');
    selectChatBranch(store, chat.id, { targetHeadRevision: sG1.id, expectedHeadRevision: sD.id });

    // Legacy chat with 0 ledger events omits affectedLedgerEventCount
    const legacyChat = createFixtureChat(store, 'Legacy Delete');
    const legacyScene = completedSource(store, legacyChat.id, 'Legacy Scene');
    const legacyImpact = sceneDeletionImpact(store, legacyChat.id, legacyScene.id);
    expect(legacyImpact.affectedLedgerEventCount).toBeUndefined();

    // Seed 2 events on B (with intra-scene supersedes), 3 events on C1 (seq 1,2,3 referencing B's ev2), 1 on C2, 1 on D
    const bEv1 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sB.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'b-claim',
      payload: { kind: 'fact', factType: 'status', subjectEntityId: mira.id, textMd: '초기 상태' },
    });
    const bEv2 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sB.id,
      kind: 'fact',
      op: 'supersede',
      claimId: 'b-claim',
      supersedesEventId: bEv1.id,
      payload: { kind: 'fact', factType: 'status', subjectEntityId: mira.id, textMd: '확정 상태' },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sC1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'c1-1',
      payload: {
        kind: 'fact',
        factType: 'location',
        locationId: lighthouse.id,
        textMd: '등대 진입',
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sC1.id,
      kind: 'fact',
      op: 'supersede',
      claimId: 'b-claim',
      supersedesEventId: bEv2.id,
      payload: {
        kind: 'fact',
        factType: 'status',
        subjectEntityId: mira.id,
        textMd: 'C1 후속 상태',
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sC1.id,
      kind: 'thread',
      op: 'assert',
      claimId: 'c1-thread',
      payload: { kind: 'thread', title: 'C1 복선', summaryMd: '등대 불빛이 꺼졌다.' },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sG1.id,
      kind: 'fact',
      op: 'supersede',
      claimId: 'b-claim',
      supersedesEventId: bEv2.id,
      payload: {
        kind: 'fact',
        factType: 'status',
        subjectEntityId: mira.id,
        textMd: 'G1 최종 상태',
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sC2.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'c2-fact',
      payload: { kind: 'fact', factType: 'event', textMd: 'C2만의 사건' },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sD.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'd-fact',
      payload: { kind: 'fact', factType: 'event', textMd: 'D만의 사건' },
    });

    // Hiding A is durable across deletes elsewhere in the branch.
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: { sceneOverrides: { [sA.id]: { kind: 'omitted' } } },
    });

    const digestC1Before = store.narrativeLedger.readReplayedState(chat.id, sC1.id).state.digest;
    const digestC2Before = store.narrativeLedger.readReplayedState(chat.id, sC2.id).state.digest;

    const impact = sceneDeletionImpact(store, chat.id, sB.id);
    expect(impact.affectedLedgerEventCount).toEqual({
      only: 2,
      following: 7,
      reanchoredChildCount: 2,
    });

    await deleteScenes(store, chat.id, sB.id, {
      ...impact.request,
      scope: 'only',
      idempotencyKey: 'delete-b-only',
    });

    // Verify C1 has 5 events: 2 reanchored (seq 1, 2) + 3 original (seq 3, 4, 5), zero orphans
    const c1Events = store.narrativeLedger.listSourceEvents(chat.id, sC1.id);
    expect(c1Events.map((e) => [e.seq, e.origin, e.claimId])).toEqual([
      [1, 'reanchored', 'b-claim'],
      [2, 'reanchored', 'b-claim'],
      [3, 'author', 'c1-1'],
      [4, 'author', 'b-claim'],
      [5, 'author', 'c1-thread'],
    ]);
    expect(c1Events[0]?.sourceHash).toBeNull();
    expect(c1Events[1]?.supersedesEventId).toBe(c1Events[0]?.id);
    expect(c1Events[3]?.supersedesEventId).toBe(c1Events[1]?.id);

    const replayC1After = store.narrativeLedger.readReplayedState(chat.id, sC1.id);
    expect(replayC1After.state.orphanReferences).toEqual([]);
    expect(replayC1After.state.digest).toBe(digestC1Before);
    // Grandchild G1 referencing B's bEv2 was also cleanly remapped -> ZERO orphan references!
    const replayG1After = store.narrativeLedger.readReplayedState(chat.id, sG1.id);
    expect(replayG1After.state.orphanReferences).toEqual([]);
    expect(replayG1After.state.facts.find((f) => f.claimId === 'b-claim')?.textMd).toBe(
      'G1 최종 상태'
    );

    // Verify C2 also received independent reanchored clones and matches pre-delete digest
    const c2Events = store.narrativeLedger.listSourceEvents(chat.id, sC2.id);
    expect(c2Events.map((e) => [e.seq, e.origin, e.claimId])).toEqual([
      [1, 'reanchored', 'b-claim'],
      [2, 'reanchored', 'b-claim'],
      [3, 'author', 'c2-fact'],
    ]);
    expect(store.narrativeLedger.readReplayedState(chat.id, sC2.id).state.digest).toBe(
      digestC2Before
    );

    // Verify sibling D has ZERO leaked events from B!
    const dEvents = store.narrativeLedger.listSourceEvents(chat.id, sD.id);
    expect(dEvents.map((e) => e.claimId)).toEqual(['d-fact']);
    expect(
      store.narrativeLedger.readReplayedState(chat.id, sD.id).state.facts.map((f) => f.claimId)
    ).toEqual(['d-fact']);

    // Lia R1 + R4: Editing C1 marks C1's author events stale while EXCLUDING reanchored events!
    editSource(store, sC1.id, { text: '장면 C1 (수정된 본문)', expectedRevision: 0 });
    const afterEdit = store.narrativeLedger.readReplayedState(chat.id, sC1.id);
    const reanchoredIds = c1Events.filter((e) => e.origin === 'reanchored').map((e) => e.id);
    const authorIds = c1Events.filter((e) => e.origin === 'author').map((e) => e.id);
    for (const id of reanchoredIds) {
      expect(afterEdit.state.staleAuthorEventIds).not.toContain(id);
    }
    for (const id of authorIds) {
      expect(afterEdit.state.staleAuthorEventIds).toContain(id);
    }
    // Author authority is preserved even when flagged stale
    expect(afterEdit.state.facts.find((f) => f.claimId === 'b-claim')?.textMd).toBe('C1 후속 상태');

    // Stage direction on G1 (leaf), then delete G1 with scope='only' -> direction cleared, defaults kept, leaf events cascaded
    store.narrativeLedger.updateFrame(chat.id, {
      direction: { timeAnchor: { sourceId: sA.id, sourceHash: sA.hash } },
    });
    const leafImpact = sceneDeletionImpact(store, chat.id, sG1.id);
    await deleteScenes(store, chat.id, sG1.id, {
      ...leafImpact.request,
      scope: 'only',
      idempotencyKey: 'delete-g1-leaf',
    });
    expect(
      store.db
        .prepare('SELECT COUNT(*) AS n FROM narrative_ledger_events WHERE source_id=?')
        .get(sG1.id)
    ).toEqual({ n: 0 });
    const frameAfterLeafDelete = store.narrativeLedger.readFrame(chat.id);
    expect(frameAfterLeafDelete.direction).toBeNull();
    expect(frameAfterLeafDelete.defaults).toEqual({});
    expect(readSceneContext(store.db, sA.id).sceneEnabled).toBe(false);

    // Delete A with scope='following' -> cascades remaining subtree (A, C2, D) cleanly
    const followingImpact = sceneDeletionImpact(store, chat.id, sA.id);
    await deleteScenes(store, chat.id, sA.id, {
      ...followingImpact.request,
      scope: 'following',
      idempotencyKey: 'delete-a-following',
    });
    expect(
      store.db
        .prepare(
          'SELECT COUNT(*) AS n FROM narrative_ledger_events WHERE chat_id=? AND source_id IS NOT NULL'
        )
        .get(chat.id)
    ).toEqual({ n: 0 });
  });

  test('4. Lia L3: head-bound 1-shot TurnDirection, preview peek+staleness, atomic consumption, zero truth_md in receipts, and retry/fork-retry policies', async () => {
    const store = makeStore();
    const { chat, work, mira, ren, secret } = seedNativeWorkWithGraph(store);
    const setFocus = (focalEntityId: string) => {
      const current = store.product.stored('content', work.id) as NativeWorkContent;
      store.product.content(
        {
          kind: current.kind,
          format: current.format,
          title: current.title,
          description: current.description,
          expectedRevision: current.revision,
          work: {
            ...current.work,
            policy: { perspective: { person: 'third', distance: 'deep', focalEntityId } },
          },
        },
        current.id
      );
    };
    setFocus(mira.id);
    configureMainModelForPreview(store, chat.id);

    const s0 = completedSource(store, chat.id, '장면 0');
    const s1 = completedSource(store, chat.id, '장면 1');

    // Stage durable defaults + volatile 1-shot direction with revealAuthorizations at head S1
    const staged = store.narrativeLedger.updateFrame(chat.id, {
      defaults: { sceneOverrides: { [s0.id]: { kind: 'omitted' } } },
      direction: {
        revealAuthorizations: [
          { secretId: secret.id, intendedRecipients: [ren.id], scope: 'next-generation' },
        ],
      },
    });
    expect(staged.directionActiveForHead).toBe(true);
    expect(staged.headSourceId).toBe(s1.id);

    // Preview peeks WITHOUT consuming direction_json and never exposes truth_md
    const preview = await previewNextRequest(store, chat.id, '다음 장면을 이어가 주세요.');
    expect(preview.snapshot.stale).toBe(false);
    expect(preview.narrative).toMatchObject({
      frameRevision: staged.revision,
      ledgerEventCount: 0,
      authorizedSecretCount: 1,
      effectivePerspective: { person: 'third', distance: 'deep', focalEntityId: mira.id },
    });
    expect(JSON.stringify(preview)).not.toContain(CANARY_TRUTH);
    expect(store.narrativeLedger.readFrame(chat.id).direction).not.toBeNull();

    // Preview detects staleness when frame or ledger changes mid-preview
    const previewPromise = previewNextRequest(store, chat.id, '스탈 체크');
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      payload: { kind: 'fact', factType: 'event', textMd: '중간에 기록된 사건' },
    });
    const stalePreview = await previewPromise;
    expect(stalePreview.snapshot.stale).toBe(true);
    expect(stalePreview.caveats).toContain('SNAPSHOT_CHANGED');

    // Rewind to S0: direction bound to S1 is NOT active and NOT consumed on S0, while defaults survive
    rewindChatBranch(store, chat.id, { toSourceId: s0.id, expectedHeadRevision: s1.id });
    const frameAtS0 = store.narrativeLedger.readFrame(chat.id);
    expect(frameAtS0.directionActiveForHead).toBe(false);
    expect(frameAtS0.defaults).toEqual(staged.defaults);

    const runOnS0 = queued(store, chat.id, 'S0에서 실행');
    expect(runOnS0.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([]);
    expect(runOnS0.snapshot.narrativeReceipt?.consumedDirection).toBeUndefined();
    expect(runOnS0.snapshot.narrativeReceipt?.effectivePerspective?.focalEntityId).toBe(mira.id);
    store.finishRun(runOnS0.id, 'cancelled', 'cancel s0');

    // Switch back to S1: S1's staged direction is still intact and active!
    selectChatBranch(store, chat.id, { targetHeadRevision: s1.id, expectedHeadRevision: s0.id });
    expect(store.narrativeLedger.readFrame(chat.id).directionActiveForHead).toBe(true);

    // Create run at S1 -> atomically consumes direction_json in tx
    const runOnS1 = queued(store, chat.id, 'S1에서 실행');
    expect(store.narrativeLedger.readFrame(chat.id).direction).toBeNull();
    expect(runOnS1.snapshot.turnDirection).toBeUndefined();
    expect(runOnS1.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([secret.id]);
    expect(runOnS1.snapshot.narrativeReceipt?.consumedDirection).toEqual(staged.direction);
    // ZERO truth_md in narrativeReceipt! (While queued, mira knows the secret and authorized it
    // for this turn, so only the live writer turnFrameMd carries it; settled/ended snapshots strip it.)
    expect(JSON.stringify(runOnS1.snapshot.narrativeReceipt)).not.toContain(CANARY_TRUTH);

    // Failed run preserves narrativeReceipt through releaseEndedSnapshot and strips live narrative;
    // in-place retry inherits consumedDirection (including revealAuthorizations)
    store.startRun(runOnS1.id);
    const failedRun = store.finishRun(runOnS1.id, 'failed', 'synthetic network error');
    expect(failedRun.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([secret.id]);
    const rawFailedSnapshot = store.db
      .prepare('SELECT snapshot FROM runs WHERE id=?')
      .get(runOnS1.id) as { snapshot: string };
    expect(rawFailedSnapshot.snapshot).not.toContain(CANARY_TRUTH);

    const retriedInPlace = store.retryRun(failedRun.id, 'retry-inplace-1').run;
    expect(retriedInPlace.chatId).toBe(chat.id);
    expect(retriedInPlace.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([secret.id]);
    expect(retriedInPlace.snapshot.narrativeReceipt?.consumedDirection).toEqual(staged.direction);

    // Completed retried run -> settleSnapshot preserves narrativeReceipt; next run at S2 has empty authorizedSecretIds
    // First test: if author stages a brand-new direction at parentRevision before retrying failed run, new direction wins over old consumedDirection
    store.startRun(retriedInPlace.id);
    const failedRun2 = store.finishRun(retriedInPlace.id, 'failed', 'synthetic failure 2');
    store.narrativeLedger.updateFrame(chat.id, {
      direction: { timeAnchor: { sourceId: s1.id, sourceHash: s1.hash } },
    });
    const retriedWithFreshStaged = store.retryRun(failedRun2.id, 'retry-fresh-staged').run;
    expect(retriedWithFreshStaged.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([]);
    expect(retriedWithFreshStaged.snapshot.narrativeReceipt?.consumedDirection).toEqual({
      timeAnchor: { sourceId: s1.id, sourceHash: s1.hash },
    });
    store.startRun(retriedWithFreshStaged.id);
    store.finishRun(retriedWithFreshStaged.id, 'cancelled', 'cancel fresh');

    // Retry failedRun (without new staged direction) and complete it to test settled/replace/copy
    const retriedForComplete = store.retryRun(failedRun.id, 'retry-inplace-complete').run;
    expect(retriedForComplete.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([secret.id]);
    store.startRun(retriedForComplete.id);
    const s2 = store.completeRun(retriedForComplete.id, '장면 2: 열쇠의 비밀이 드러났다.', {
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0,
    });
    const settledRun = store.run(retriedForComplete.id);
    expect(settledRun.snapshot.settled).toBe(true);
    expect(settledRun.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([secret.id]);
    const rawSettledSnapshot = store.db
      .prepare('SELECT snapshot FROM runs WHERE id=?')
      .get(retriedForComplete.id) as { snapshot: string };
    expect(rawSettledSnapshot.snapshot).not.toContain(CANARY_TRUTH);

    // mode='replace' regeneration at S2 inherits consumedDirection (including revealAuthorizations)
    const replaceRetry = store.retryRun(
      settledRun.id,
      'retry-replace-s2',
      undefined,
      undefined,
      'replace'
    ).run;
    expect(replaceRetry.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([secret.id]);
    store.finishRun(replaceRetry.id, 'cancelled', 'cancel replace');

    // A copied retry never inherits an authorization to reveal the secret.
    const copyRetry = store.retryRun(
      settledRun.id,
      'retry-copy-s2',
      undefined,
      undefined,
      'copy'
    ).run;
    expect(copyRetry.chatId).not.toBe(chat.id);
    expect(copyRetry.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([]);
    expect(copyRetry.snapshot.narrativeReceipt?.consumedDirection).toBeUndefined();

    // Next turn on S2 sees empty authorizedSecretIds (1-shot already consumed)
    expect(store.chat(chat.id).headRevision).toBe(s2.id);
    const runOnS2 = queued(store, chat.id, 'S2 이후 다음 장면');
    expect(runOnS2.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([]);
    expect(runOnS2.snapshot.narrativeReceipt?.consumedDirection).toBeUndefined();
    store.finishRun(runOnS2.id, 'cancelled', 'cancel s2');

    // Unaware focal entity (ren) has ZERO truth_md even inside the live queued runs.snapshot!
    setFocus(ren.id);
    const unawareRun = queued(store, chat.id, '렌 시점 실행');
    const rawUnawareSnapshot = store.db
      .prepare('SELECT snapshot FROM runs WHERE id=?')
      .get(unawareRun.id) as { snapshot: string };
    expect(rawUnawareSnapshot.snapshot).not.toContain(CANARY_TRUTH);
  });

  test('a grant staged during a flashback stays on its old branch and narrows as recipients disappear', () => {
    const store = makeStore();
    const { work, chat, mira, ren, lighthouse, secret } = seedNativeWorkWithGraph(store);
    const past = completedSource(store, chat.id, '지난밤');
    const present = completedSource(store, chat.id, '다음 날');
    const timeAnchor = { sourceId: past.id, sourceHash: past.hash };
    store.narrativeLedger.updateFrame(chat.id, { direction: { timeAnchor } });
    const run = queued(store, chat.id, '지난밤에 생긴 일');
    store.startRun(run.id);
    const grant = { secretId: secret.id, scope: 'next-generation' };
    const staged = store.narrativeLedger.updateFrame(chat.id, {
      direction: {
        timeAnchor,
        revealAuthorizations: [{ ...grant, intendedRecipients: [mira.id, ren.id] }],
      },
    });
    const flashback = store.completeRun(run.id, '안개가 내렸다.', {
      modelCalls: 0,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
    });
    const frame = () => store.narrativeLedger.readFrame(chat.id);
    expect(readSceneContext(store.db, flashback.id).sceneEnabled).toBe(false);
    expect(frame()).toMatchObject({
      revision: staged.revision,
      direction: staged.direction,
      defaults: {},
      headSourceId: present.id,
      directionActiveForHead: false,
    });

    deleteEntity(store, work.id, lighthouse.id);
    expect(frame().revision).toBe(staged.revision);
    deleteEntity(store, work.id, ren.id);
    expect(frame().direction).toEqual({
      timeAnchor,
      revealAuthorizations: [{ ...grant, intendedRecipients: [mira.id] }],
    });
    deleteEntity(store, work.id, mira.id);
    expect(frame().direction).toEqual({ timeAnchor });
    expect(frame().defaults).toEqual({});
    expect(readSceneContext(store.db, flashback.id).sceneEnabled).toBe(false);
    expect(frame().revision).toBe(staged.revision + 2);
  });

  test('5. Lia R3: conditional commandIdentity preserves legacy byte-identity and protects 1-shot retries from spurious 409', async () => {
    const store = makeStore();
    // Legacy chat (legacy Risu bot, zero frame, zero ledger, zero graph)
    const legacyChat = createFixtureChat(store, 'Legacy Parity');
    const legacyRun = queued(store, legacyChat.id, 'Hello legacy');
    expect(legacyRun.snapshot.narrativeReceipt).toBeUndefined();
    const legacyCmd = store.db.prepare('SELECT command FROM runs WHERE id=?').get(legacyRun.id) as {
      command: string;
    };
    expect(legacyCmd.command).not.toContain('expectedNarrativeFrameRevision');
    expect(legacyCmd.command).not.toContain('turnDirection');
    const legacyPreview = await previewNextRequest(store, legacyChat.id, 'Preview legacy');
    expect(legacyPreview.narrative).toBeUndefined();
    const legacyCopy = captureChatCopy(store, legacyChat.id);
    expect('narrativeLedger' in legacyCopy.state).toBe(false);
    expect('narrativeDefaults' in legacyCopy.state).toBe(false);

    // Native chat admission & idempotency checks
    const { chat, mira, ren, secret } = seedNativeWorkWithGraph(store);
    const grant = { secretId: secret.id, scope: 'next-generation' as const };
    const staged = store.narrativeLedger.updateFrame(chat.id, {
      direction: { revealAuthorizations: [grant] },
    });

    const createCmd = (overrides: Record<string, unknown> = {}) => {
      const current = store.chat(chat.id);
      return {
        request: '진행해 주세요',
        expectedRevision: current.headRevision,
        expectedSettingsRevision: current.settingsRevision,
        idempotencyKey: 'key-frame-1',
        expectedNarrativeFrameRevision: staged.revision,
        turnDirection: {
          revealAuthorizations: [{ ...grant, intendedRecipients: [mira.id, ren.id, mira.id] }],
        },
        ...overrides,
      };
    };

    const mkSnapshot = (c: ReturnType<Store['chat']>) => ({
      chatId: c.id,
      parentRevision: c.headRevision,
      settingsRevision: c.settingsRevision,
      settings: c.settings,
      request: '진행해 주세요',
      history: store.history(c.headRevision),
      resources: [],
    });

    const first = store.createRun(chat.id, createCmd(), mkSnapshot);
    expect(first.created).toBe(true);
    // 1-shot consumption bumped frame revision from 1 -> 2!
    expect(store.narrativeLedger.readFrameRevision(chat.id)).toBe(staged.revision + 1);

    // Exact network retry with original expectedNarrativeFrameRevision AFTER 1-shot consumption returns existing run cleanly (NO spurious 409!)
    const retryExact = store.createRun(chat.id, createCmd(), mkSnapshot);
    expect(retryExact.created).toBe(false);
    expect(retryExact.run.id).toBe(first.run.id);

    // Changing array order or splitting one grant must still find that same paid run.
    const retryReordered = store.createRun(
      chat.id,
      createCmd({
        turnDirection: {
          revealAuthorizations: [
            { ...grant, intendedRecipients: [ren.id] },
            { ...grant, intendedRecipients: [mira.id] },
          ],
        },
      }),
      mkSnapshot
    );
    expect(retryReordered).toMatchObject({ created: false, run: { id: first.run.id } });

    // Same idempotencyKey with different turnDirection -> 409
    expect(() =>
      store.createRun(
        chat.id,
        createCmd({
          turnDirection: { revealAuthorizations: [{ ...grant, intendedRecipients: [ren.id] }] },
        }),
        mkSnapshot
      )
    ).toThrow(/Idempotency key reused with different command/);

    // Same idempotencyKey with different expectedNarrativeFrameRevision -> 409
    expect(() =>
      store.createRun(
        chat.id,
        createCmd({ expectedNarrativeFrameRevision: staged.revision + 1 }),
        mkSnapshot
      )
    ).toThrow(/Idempotency key reused with different command/);

    // Cancel active run so admission reaches revision check
    store.finishRun(first.run.id, 'cancelled', 'done');

    // Stale expectedNarrativeFrameRevision with a NEW idempotencyKey -> 409 REVISION_CONFLICT
    expect(() =>
      store.createRun(chat.id, createCmd({ idempotencyKey: 'key-frame-2' }), mkSnapshot)
    ).toThrow(/REVISION_CONFLICT/);
  });

  test('6. Lia S2: forkChat, .chat.uimori archive & JSON backup round-trip with slug-matched UUID remap, handover carryover, and chat deletion', async () => {
    const store = makeStore();
    const { work, mira, ren, lighthouse, harbor, secret, chat } = seedNativeWorkWithGraph(store);

    const sA = completedSource(store, chat.id, '장면 A: 항구');
    const sB = completedSource(store, chat.id, '장면 B: 등대');
    const sC = completedSource(store, chat.id, '장면 C: 미래 장면');
    rewindChatBranch(store, chat.id, { toSourceId: sA.id, expectedHeadRevision: sC.id });
    const sD = completedSource(store, chat.id, '장면 D: 다른 분기');
    selectChatBranch(store, chat.id, { targetHeadRevision: sC.id, expectedHeadRevision: sD.id });

    // Record durable defaults + volatile direction (direction must NOT be copied/exported!)
    store.narrativeLedger.updateFrame(chat.id, {
      defaults: {
        sceneOverrides: {
          [sA.id]: { kind: 'omitted' },
          [sC.id]: { kind: 'omitted' },
          [sD.id]: { kind: 'omitted' },
        },
      },
      direction: {
        revealAuthorizations: [
          { secretId: secret.id, intendedRecipients: [ren.id], scope: 'next-generation' },
        ],
      },
    });

    const rootEv = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'fact',
      op: 'assert',
      claimId: 'world-fog',
      payload: { kind: 'fact', factType: 'world', locationId: harbor.id, textMd: '짙은 안개' },
    });
    const evA = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sA.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'key-owner',
      payload: {
        kind: 'fact',
        factType: 'possession',
        subjectEntityId: mira.id,
        entityIds: [mira.id],
        textMd: '미라가 열쇠를 보관 중이다.',
        visibility: { kind: 'requires-secret', secretId: secret.id },
      },
    });
    const evB = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sB.id,
      kind: 'fact',
      op: 'supersede',
      claimId: 'key-owner',
      supersedesEventId: evA.id,
      payload: {
        kind: 'fact',
        factType: 'possession',
        subjectEntityId: ren.id,
        entityIds: [mira.id, ren.id],
        locationId: lighthouse.id,
        textMd: '렌에게 열쇠를 건넸다.',
        visibility: { kind: 'known-by', entityIds: [mira.id, ren.id] },
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sB.id,
      kind: 'epistemic',
      op: 'assert',
      claimId: 'ren-learns',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: ren.id,
        state: 'knows',
        perceivedMd: '진실을 직접 목격했다.',
      },
    });
    const thOpen = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sB.id,
      kind: 'thread',
      op: 'assert',
      claimId: 'open-mystery',
      payload: {
        kind: 'thread',
        title: '안개 속 선박',
        summaryMd: '정체불명의 배가 항구에 정박했다.',
        entityIds: [ren.id],
      },
    });
    const thResolved = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sA.id,
      kind: 'thread',
      op: 'assert',
      claimId: 'closed-mystery',
      payload: { kind: 'thread', title: '고장난 등불', summaryMd: '등불이 꺼져 있다.' },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sB.id,
      kind: 'thread',
      op: 'resolve',
      claimId: 'closed-mystery',
      supersedesEventId: thResolved.id,
      payload: { kind: 'thread', title: '', summaryMd: '', resolutionMd: '등불을 수리했다.' },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sC.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'future-c',
      payload: { kind: 'fact', factType: 'event', textMd: 'C에서만 일어난 일' },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sD.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'sibling-d',
      payload: { kind: 'fact', factType: 'event', textMd: 'D에서만 일어난 일' },
    });
    expect(rootEv.id).toBeTruthy();
    expect(evB.id).toBeTruthy();
    expect(thOpen.id).toBeTruthy();

    // (a) forkChat from sB copies ONLY root + A + B + defaults, drops C, D, and volatile direction
    const forked = forkChat(store, chat.id, {
      fromRevision: sB.id,
      idempotencyKey: 'fork-at-b',
    });
    const forkedState = store.narrativeLedger.readReplayedState(forked.id);
    expect(forkedState.state.facts.map((f) => f.claimId)).toEqual(['world-fog', 'key-owner']);
    expect(forkedState.state.openThreads.map((t) => t.claimId)).toEqual(['open-mystery']);
    expect(forkedState.state.resolvedThreads.map((t) => t.claimId)).toEqual(['closed-mystery']);
    expect(forkedState.state.epistemicStates[secret.id]?.[ren.id]?.state).toBe('knows');
    expect(forkedState.state.orphanReferences).toEqual([]);
    const forkedFrame = store.narrativeLedger.readFrame(forked.id);
    const forkedHistory = store.history(forked.headRevision);
    expect(forkedFrame.defaults).toEqual({});
    expect(readSceneContext(store.db, forkedHistory[0]!.revision).sceneEnabled).toBe(false);
    expect(readSceneContext(store.db, forkedHistory[1]!.revision).sceneEnabled).toBe(true);
    expect(forkedFrame.direction).toBeNull();

    // Edit sA on original chat before backup to confirm staleness round-trips
    editSource(store, sA.id, { text: '장면 A: 항구 (수정본)', expectedRevision: 0 });

    // (b) .chat.uimori ZIP archive export + import into a brand-new Store (remaps entity & epistemic UUIDs by slug!)
    const archiveBytes = await readStreamBytes(exportChatBackupArchive(store, chat.id));
    const archiveTarget = makeStore();
    const uploadId = stageUpload(archiveTarget, archiveBytes);
    const prepared = await prepareNativeArchive(archiveTarget, uploadId, 'chat');
    const restoredArchive = importChatBackupArchiveRequest(archiveTarget, {
      preparedId: prepared.preparedId,
      digest: prepared.digest,
      idempotencyKey: 'restore-archive-ledger',
    });
    const importedGraph = readNarrativeGraph(archiveTarget.db, restoredArchive.chat.botId);
    const importedMira = importedGraph.entities.find((e) => e.slug === 'mira')!;
    const importedRen = importedGraph.entities.find((e) => e.slug === 'ren')!;
    const importedSecret = importedGraph.epistemics.find((ep) => ep.slug === 'hidden-ledger-key')!;
    expect(importedMira.id).not.toBe(mira.id);
    expect(importedSecret.id).not.toBe(secret.id);

    const restoredFrame = archiveTarget.narrativeLedger.readFrame(restoredArchive.chat.id);
    const restoredHistory = archiveTarget.history(restoredArchive.chat.headRevision);
    expect(restoredFrame.defaults).toEqual({});
    expect(readSceneContext(archiveTarget.db, restoredHistory[0]!.revision).sceneEnabled).toBe(
      false
    );
    expect(readSceneContext(archiveTarget.db, restoredHistory[1]!.revision).sceneEnabled).toBe(
      true
    );
    expect(readSceneContext(archiveTarget.db, restoredHistory[2]!.revision).sceneEnabled).toBe(
      false
    );
    expect(restoredFrame.direction).toBeNull();

    const restoredReplay = archiveTarget.narrativeLedger.readReplayedState(restoredArchive.chat.id);
    expect(restoredReplay.state.orphanReferences).toEqual([]);
    expect(restoredReplay.state.facts.map((f) => f.claimId)).toEqual([
      'world-fog',
      'key-owner',
      'future-c',
    ]);
    const restoredKeyOwner = restoredReplay.state.facts.find((f) => f.claimId === 'key-owner')!;
    expect(restoredKeyOwner.subjectEntityId).toBe(importedRen.id);
    expect(restoredKeyOwner.visibility).toEqual({
      kind: 'known-by',
      entityIds: [importedMira.id, importedRen.id],
    });
    expect(restoredReplay.state.epistemicStates[importedSecret.id]?.[importedRen.id]?.state).toBe(
      'knows'
    );
    // Edit staleness on scene A preserved across backup/restore
    expect(restoredReplay.state.staleAuthorEventIds.length).toBeGreaterThanOrEqual(2);

    // (c) Crafted chat archive round-trip + invalid narrativeLedger rejection (400 CHAT_BACKUP_INVALID)
    const copy = captureChatCopy(store, chat.id, undefined, true);
    expect(copy.state.narrativeSceneOverrides).toBeUndefined();
    expect(copy.transcript.entries[0]!.sceneContext?.sceneEnabled).toBe(false);
    expect(copy.transcript.entries[1]!.sceneContext?.sceneEnabled).not.toBe(false);
    expect(copy.transcript.entries[2]!.sceneContext?.sceneEnabled).toBe(false);
    expect(copy.state).not.toHaveProperty('narrativeDefaults');
    const resources = captureResourceBundle(store, [{ kind: 'content', id: work.id }], 'preserve');
    const archiveBackup = {
      format: CHAT_BACKUP_FORMAT,
      version: CHAT_BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      title: chat.title,
      chats: [copy],
    };
    const craftedTarget = makeStore();
    const restoredCrafted = await importCraftedChatArchive(
      craftedTarget,
      { source: store, resources, backup: archiveBackup },
      'restore-crafted-ledger'
    );
    expect(
      craftedTarget.narrativeLedger
        .readReplayedState(restoredCrafted.chat.id)
        .state.facts.map((f) => f.claimId)
    ).toEqual(['world-fog', 'key-owner', 'future-c']);

    const invalidBackup = structuredClone(archiveBackup);
    invalidBackup.chats[0]!.state.narrativeLedger![0]!.atSceneIndex = 999;
    await expect(
      importCraftedChatArchive(
        craftedTarget,
        { source: store, resources, backup: invalidBackup },
        'invalid-ledger-1'
      )
    ).rejects.toMatchObject({ code: 'CHAT_BACKUP_INVALID' });

    const dupSeqBackup = structuredClone(archiveBackup);
    dupSeqBackup.chats[0]!.state.narrativeLedger!.push({
      ...dupSeqBackup.chats[0]!.state.narrativeLedger![0]!,
      claimId: 'dup-seq',
    });
    await expect(
      importCraftedChatArchive(
        craftedTarget,
        { source: store, resources, backup: dupSeqBackup },
        'invalid-ledger-2'
      )
    ).rejects.toMatchObject({ code: 'CHAT_BACKUP_INVALID' });

    // (d) deleteChat cleans up narrative_ledger_events and chat_turn_frame cleanly
    deleteChat(store, forked.id);
    expect(
      store.db
        .prepare('SELECT COUNT(*) AS n FROM narrative_ledger_events WHERE chat_id=?')
        .get(forked.id)
    ).toEqual({ n: 0 });
    expect(
      store.db.prepare('SELECT COUNT(*) AS n FROM chat_turn_frame WHERE chat_id=?').get(forked.id)
    ).toEqual({ n: 0 });
  });

  test('7. HTTP narrative ledger & turn frame endpoints + MCP context_notes actions & delete permission gates', async () => {
    const { app, store } = await makeApp();
    const { chat, mira, secret } = seedNativeWorkWithGraph(store);
    const s1 = completedSource(store, chat.id, '장면 1: 안개 낀 밤');

    // HTTP POST /api/chats/:chatId/narrative-ledger/events
    const postRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/events`,
      payload: {
        sourceId: s1.id,
        kind: 'fact',
        op: 'assert',
        claimId: 'http-fact',
        payload: {
          kind: 'fact',
          factType: 'status',
          subjectEntityId: mira.id,
          textMd: '손에 랜턴을 들었다.',
        },
      },
    });
    expect(postRes.statusCode, postRes.body).toBe(200);
    const createdEvent = postRes.json().event as NarrativeLedgerEvent;
    expect(createdEvent.origin).toBe('author');

    // HTTP GET /api/chats/:chatId/narrative-ledger
    const getLedgerRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/narrative-ledger`,
    });
    expect(getLedgerRes.statusCode, getLedgerRes.body).toBe(200);
    expect(getLedgerRes.json().state.facts).toHaveLength(1);

    // HTTP GET /api/chats/:chatId/sources/:sourceId/narrative-events
    const sourceEventsRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/sources/${s1.id}/narrative-events`,
    });
    expect(sourceEventsRes.statusCode, sourceEventsRes.body).toBe(200);
    expect(sourceEventsRes.json().events).toHaveLength(1);

    // HTTP PATCH /api/chats/:chatId/narrative-ledger/events/:eventId (no expectedRevision required!)
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/narrative-ledger/events/${createdEvent.id}`,
      payload: {
        payload: {
          kind: 'fact',
          factType: 'status',
          subjectEntityId: mira.id,
          textMd: '꺼진 랜턴을 들고 있다.',
        },
      },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);
    expect(patchRes.json().event.payload.textMd).toBe('꺼진 랜턴을 들고 있다.');

    // HTTP PUT & GET /api/chats/:chatId/narrative-frame
    const putFrameRes = await app.inject({
      method: 'PUT',
      url: `/api/chats/${chat.id}/narrative-frame`,
      payload: {
        defaults: { sceneOverrides: { [s1.id]: { kind: 'omitted' } } },
        direction: {
          revealAuthorizations: [{ secretId: secret.id, scope: 'next-generation' }],
        },
      },
    });
    expect(putFrameRes.statusCode, putFrameRes.body).toBe(200);
    expect(putFrameRes.json().directionActiveForHead).toBe(true);

    for (const payload of [
      { defaults: { defaultPerspective: { person: 'first' } } },
      { defaults: { creativeOverrides: { mode: 'novel' } } },
      { direction: { includeIds: [mira.id] } },
      { direction: { perspective: { distance: 'deep' } } },
    ]) {
      const rejected = await app.inject({
        method: 'PUT',
        url: `/api/chats/${chat.id}/narrative-frame`,
        payload,
      });
      expect(rejected.statusCode, rejected.body).toBe(400);
    }
    const badEmptyRecipientsRes = await app.inject({
      method: 'PUT',
      url: `/api/chats/${chat.id}/narrative-frame`,
      payload: {
        direction: {
          revealAuthorizations: [
            { secretId: secret.id, intendedRecipients: [], scope: 'next-generation' },
          ],
        },
      },
    });
    expect(badEmptyRecipientsRes.statusCode).toBe(400);

    const getFrameRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/narrative-frame`,
    });
    expect(getFrameRes.statusCode, getFrameRes.body).toBe(200);
    expect(getFrameRes.json().revision).toBe(putFrameRes.json().revision);

    // HTTP POST /api/chats/:chatId/runs with expectedNarrativeFrameRevision + turnDirection (and exact network retry after 1-shot consumption!)
    configureMainModelForPreview(store, chat.id);
    const frameBeforeRun = store.narrativeLedger.readFrame(chat.id);
    const currentChat = store.chat(chat.id);
    const runBody = {
      request: '등대로 들어가 본다.',
      expectedRevision: currentChat.headRevision,
      expectedSettingsRevision: currentChat.settingsRevision,
      idempotencyKey: 'http-run-frame-1',
      expectedNarrativeFrameRevision: frameBeforeRun.revision,
      turnDirection: {
        revealAuthorizations: [
          { secretId: secret.id, intendedRecipients: [mira.id], scope: 'next-generation' as const },
        ],
      },
    };
    const runRes1 = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/runs`,
      payload: runBody,
    });
    expect(runRes1.statusCode, runRes1.body).toBe(200);
    const createdRunId = String(runRes1.json().id);
    expect(store.run(createdRunId).snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([
      secret.id,
    ]);
    // Exact network retry returns the same run without spurious 409
    const runResRetry = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/runs`,
      payload: runBody,
    });
    expect(runResRetry.statusCode, runResRetry.body).toBe(200);
    expect(runResRetry.json().id).toBe(createdRunId);
    // Cancel queued run via HTTP endpoint so background controller aborts cleanly
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/runs/${createdRunId}/cancel`,
    });
    expect(cancelRes.statusCode).toBe(200);
    store.narrativeLedger.updateFrame(chat.id, {
      direction: { timeAnchor: { sourceId: s1.id, sourceHash: s1.hash } },
    });
    const staleRunRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/runs`,
      payload: { ...runBody, idempotencyKey: 'http-run-frame-stale' },
    });
    expect(staleRunRes.statusCode).toBe(409);
    expect(staleRunRes.json().code).toBe('REVISION_CONFLICT');
    // Invalid entity reference in inline turnDirection fails with 404 NARRATIVE_ENTITY_NOT_FOUND
    const badEntityRunRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/runs`,
      payload: {
        ...runBody,
        idempotencyKey: 'http-run-bad-entity',
        expectedNarrativeFrameRevision: store.narrativeLedger.readFrameRevision(chat.id),
        turnDirection: {
          revealAuthorizations: [
            {
              secretId: secret.id,
              intendedRecipients: ['missing-entity-id'],
              scope: 'next-generation',
            },
          ],
        },
      },
    });
    expect(badEntityRunRes.statusCode).toBe(404);
    expect(badEntityRunRes.json().code).toBe('NARRATIVE_ENTITY_NOT_FOUND');

    // HTTP DELETE /api/chats/:chatId/narrative-ledger/events/:eventId
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/chats/${chat.id}/narrative-ledger/events/${createdEvent.id}`,
    });
    expect(delRes.statusCode, delRes.body).toBe(200);
    expect(delRes.json()).toEqual({ deleted: true, id: createdEvent.id });

    // MCP context_notes: ledger_write (append/update/delete), ledger_read, frame_update
    const callMcp = async (args: Record<string, unknown>) => {
      const response = await executeMcpTool('context_notes', args, {
        store,
        signal: new AbortController().signal,
        chatChanged: () => {},
        chatDeleted: () => {},
        sceneChanged: () => {},
      });
      const parsed = JSON.parse((response.content[0] as { text: string }).text);
      return { isError: response.isError === true, body: parsed };
    };

    const mcpAppend = await callMcp({
      action: 'ledger_write',
      chatId: chat.id,
      kind: 'thread',
      op: 'assert',
      claimId: 'mcp-thread',
      payload: { kind: 'thread', title: 'MCP 복선', summaryMd: '항구 종소리가 울렸다.' },
    });
    expect(mcpAppend.isError, JSON.stringify(mcpAppend.body)).toBe(false);
    expect(mcpAppend.body.event.origin).toBe('mcp');
    expect(mcpAppend.body.event.status).toBe('confirmed');
    const mcpEventId = String(mcpAppend.body.event.id);

    const mcpUpdate = await callMcp({
      action: 'ledger_write',
      chatId: chat.id,
      ledgerOp: 'update',
      eventId: mcpEventId,
      op: 'resolve',
      status: 'confirmed',
      payload: {
        kind: 'thread',
        title: 'MCP 복선',
        summaryMd: '종소리 확인',
        resolutionMd: '정기선 도착',
      },
    });
    expect(mcpUpdate.isError, JSON.stringify(mcpUpdate.body)).toBe(false);
    expect(mcpUpdate.body.event.op).toBe('resolve');
    expect(mcpUpdate.body.event.status).toBe('confirmed');

    const mcpFrame = await callMcp({
      action: 'frame_update',
      chatId: chat.id,
      direction: null,
      defaults: { sceneOverrides: { [s1.id]: { kind: 'omitted' } } },
    });
    expect(mcpFrame.isError, JSON.stringify(mcpFrame.body)).toBe(false);
    expect(mcpFrame.body.direction).toBeNull();
    expect(mcpFrame.body.defaults).toEqual({});
    expect(readSceneContext(store.db, s1.id).sceneEnabled).toBe(false);
    expect(mcpFrame.body).not.toHaveProperty('inheritedPerspective');

    const mcpRead = await callMcp({ action: 'ledger_read', chatId: chat.id, limit: 10 });
    expect(mcpRead.isError, JSON.stringify(mcpRead.body)).toBe(false);
    expect(mcpRead.body.state.resolvedThreads).toHaveLength(1);
    expect(mcpRead.body.frame.defaults).toEqual(mcpFrame.body.defaults);

    const mcpSourceRead = await callMcp({
      action: 'ledger_read',
      chatId: chat.id,
      sourceId: s1.id,
    });
    expect(mcpSourceRead.isError, JSON.stringify(mcpSourceRead.body)).toBe(false);
    expect(mcpSourceRead.body.events).toHaveLength(1);

    // MCP delete guard: blocked when mcpAllowDelete=false, allowed when true
    updateAgentPermissions(store, { mcpAllowDelete: false });
    const mcpDeleteBlocked = await callMcp({
      action: 'ledger_write',
      chatId: chat.id,
      ledgerOp: 'delete',
      eventId: mcpEventId,
    });
    expect(mcpDeleteBlocked.isError).toBe(true);
    expect(mcpDeleteBlocked.body.code).toBe('MCP_DELETE_DISABLED');

    // ACP permission gate matches conditional delete
    const appendDecision = evaluateAcpPermission(store, {
      toolCall: {
        name: 'mcp_uimori_context_notes',
        rawInput: { action: 'ledger_write', chatId: chat.id, ledgerOp: 'append' },
      },
    });
    expect(appendDecision.outcome).toBe('allow');
    const deleteDecision = evaluateAcpPermission(store, {
      toolCall: {
        name: 'mcp_uimori_context_notes',
        rawInput: {
          action: 'ledger_write',
          chatId: chat.id,
          ledgerOp: 'delete',
          eventId: mcpEventId,
        },
      },
    });
    expect(deleteDecision).toMatchObject({ outcome: 'ask', risk: 'delete' });

    updateAgentPermissions(store, { mcpAllowDelete: true });
    const mcpDeleteAllowed = await callMcp({
      action: 'ledger_write',
      chatId: chat.id,
      ledgerOp: 'delete',
      eventId: mcpEventId,
    });
    expect(mcpDeleteAllowed.isError, JSON.stringify(mcpDeleteAllowed.body)).toBe(false);
    expect(mcpDeleteAllowed.body).toEqual({ deleted: true, id: mcpEventId });
  });

  test('8. verifier regressions: archive ledger blob round-trip + WebP rewrite, chat media promotion, updateEvent source_hash refresh, duplicate originalEventId rejection, and post-delete retry pruning', async () => {
    const store = makeStore();
    const { work, mira, ren, lighthouse, secret, chat } = seedNativeWorkWithGraph(store);
    const s1 = completedSource(store, chat.id, '장면 1: 기록 원본');

    // (1) Archive export & prepare round-trip for a ledger-only PNG image blob (rewritten to WebP hash) + unknown dummy hash tolerance
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
      'base64'
    );
    const pngHash = createHash('sha256').update(pngBytes).digest('hex');
    const convertedWebp = await processImage(pngBytes);
    const expectedWebpHash = createHash('sha256').update(convertedWebp.bytes).digest('hex');
    expect(expectedWebpHash).not.toBe(pngHash);
    storeImage(store.db, { hash: pngHash, mime: 'image/png', bytes: pngBytes });
    const dummyMissingHash = '0'.repeat(64);

    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'ledger-image-fact',
      payload: {
        kind: 'fact',
        factType: 'event',
        textMd: `단서 그림 ![clue](/api/package-image-blobs/${pngHash}) 및 미존재 ![missing](/api/package-image-blobs/${dummyMissingHash})`,
      },
    });

    const archiveBytes = await readStreamBytes(exportChatBackupArchive(store, chat.id));
    const archiveTarget = makeStore();
    const uploadId = stageUpload(archiveTarget, archiveBytes);
    const prepared = await prepareNativeArchive(archiveTarget, uploadId, 'chat');
    const restoredArchive = importChatBackupArchiveRequest(archiveTarget, {
      preparedId: prepared.preparedId,
      digest: prepared.digest,
      idempotencyKey: 'restore-ledger-blob-archive',
    });
    const restoredFacts = archiveTarget.narrativeLedger.readReplayedState(restoredArchive.chat.id)
      .state.facts;
    const restoredImageFact = restoredFacts.find((f) => f.claimId === 'ledger-image-fact')!;
    expect(restoredImageFact.textMd).toContain(`/api/package-image-blobs/${expectedWebpHash}`);
    expect(restoredImageFact.textMd).not.toContain(`/api/package-image-blobs/${pngHash}`);
    expect(restoredImageFact.textMd).toContain(`/api/package-image-blobs/${dummyMissingHash}`);
    expect(readImage(archiveTarget.db, expectedWebpHash).mime).toBe('image/webp');

    // (2) appendEvent & updateEvent promote chat asset URLs via independentTextMedia so deleting source chat + GC retains blob
    const chatA = createFixtureChat(store, 'Chat A (Asset Owner)', { botId: work.id });
    const assetBytes = Buffer.from('chat-a-asset-payload');
    const assetHash = createHash('sha256').update(assetBytes).digest('hex');
    storeImage(store.db, { hash: assetHash, mime: 'image/webp', bytes: assetBytes });
    store.db
      .prepare('INSERT INTO assets(id,chat_id,body,hash) VALUES(?,?,?,?)')
      .run(
        'asset-a-1',
        chatA.id,
        JSON.stringify({ id: 'asset-a-1', mime: 'image/webp' }),
        assetHash
      );

    const promotedAppend = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'promoted-asset',
      payload: {
        kind: 'fact',
        factType: 'event',
        textMd: '참조 ![a](/api/assets/asset-a-1)',
      },
    });
    expect(promotedAppend.payload.kind === 'fact' && promotedAppend.payload.textMd).toBe(
      `참조 ![a](/api/package-image-blobs/${assetHash})`
    );
    const promotedUpdate = store.narrativeLedger.updateEvent(chat.id, promotedAppend.id, {
      payload: {
        kind: 'fact',
        factType: 'event',
        textMd: '갱신 ![a](/api/assets/asset-a-1)',
      },
    });
    expect(promotedUpdate.payload.kind === 'fact' && promotedUpdate.payload.textMd).toBe(
      `갱신 ![a](/api/package-image-blobs/${assetHash})`
    );
    deleteChat(store, chatA.id);
    await flushPendingImageCleanup(store.db);
    expect(store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(assetHash)).toBeTruthy();

    // (3) updateEvent refreshes source_hash on anchored non-reanchored events to clear edit-staleness
    const anchorEv = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'stale-check-fact',
      payload: { kind: 'fact', factType: 'status', textMd: '초기 기록' },
    });
    editSource(store, s1.id, { text: '장면 1: 수정된 본문', expectedRevision: 0 });
    expect(store.narrativeLedger.readReplayedState(chat.id).state.staleAuthorEventIds).toContain(
      anchorEv.id
    );
    const reconciled = store.narrativeLedger.updateEvent(chat.id, anchorEv.id, {
      payload: { kind: 'fact', factType: 'status', textMd: '본문 수정에 맞춘 갱신 기록' },
    });
    expect(reconciled.sourceHash).toBe(store.sourceMetadata(s1.id).hash);
    expect(
      store.narrativeLedger.readReplayedState(chat.id).state.staleAuthorEventIds
    ).not.toContain(anchorEv.id);

    // (4) Duplicate originalEventId in .chat.uimori backup returns 400 CHAT_BACKUP_INVALID (never 500 PK error)
    const copyWithDupOrig = captureChatCopy(store, chat.id);
    copyWithDupOrig.state.narrativeLedger = [
      {
        atSceneIndex: 0,
        seq: 1,
        kind: 'fact',
        op: 'assert',
        claimId: 'dup-orig-1',
        status: 'confirmed',
        origin: 'author',
        payload: { kind: 'fact', factType: 'event', textMd: 'one' },
        createdAt: '2026-01-01T00:00:00.000Z',
        originalEventId: 'same-orig-id',
      },
      {
        atSceneIndex: 0,
        seq: 2,
        kind: 'fact',
        op: 'assert',
        claimId: 'dup-orig-2',
        status: 'confirmed',
        origin: 'author',
        payload: { kind: 'fact', factType: 'event', textMd: 'two' },
        createdAt: '2026-01-01T00:00:01.000Z',
        originalEventId: 'same-orig-id',
      },
    ];
    const dupTarget = makeStore();
    await expect(
      importCraftedChatArchive(
        dupTarget,
        {
          source: store,
          resources: captureResourceBundle(store, [{ kind: 'content', id: work.id }], 'preserve'),
          backup: {
            format: CHAT_BACKUP_FORMAT,
            version: CHAT_BACKUP_VERSION,
            createdAt: new Date().toISOString(),
            title: chat.title,
            chats: [copyWithDupOrig],
          },
        },
        'dup-orig-id-backup'
      )
    ).rejects.toMatchObject({ statusCode: 400, code: 'CHAT_BACKUP_INVALID' });

    // (5) Retry & fork-retry survive entity deletion by pruning dead entity/epistemic refs (never 404 or broadening scoped reveals)
    const timeAnchor = { sourceId: s1.id, sourceHash: store.sourceMetadata(s1.id).hash };
    store.narrativeLedger.updateFrame(chat.id, {
      direction: {
        timeAnchor,
        revealAuthorizations: [
          { secretId: secret.id, intendedRecipients: [ren.id], scope: 'next-generation' },
        ],
      },
    });
    const runWithRen = queued(store, chat.id, '렌과 함께 진행');
    store.startRun(runWithRen.id);
    const failedWithRen = store.finishRun(runWithRen.id, 'failed', 'transient error');

    // Simulate a receipt captured before retirement of the cast and POV slots.
    store.db
      .prepare(
        "UPDATE runs SET snapshot=json_set(snapshot, '$.narrativeReceipt.consumedDirection', json(?)) WHERE id=?"
      )
      .run(
        JSON.stringify({
          ...failedWithRen.snapshot.narrativeReceipt!.consumedDirection,
          includeIds: [mira.id, ren.id],
          locationId: lighthouse.id,
          perspective: { distance: 'deep', focalEntityId: ren.id },
          situationTags: ['storm'],
        }),
        failedWithRen.id
      );
    // Delete ren and lighthouse from the narrative graph
    deleteEntity(store, work.id, ren.id);
    deleteEntity(store, work.id, lighthouse.id);

    // In-place retry prunes dead refs & drops scoped reveal whose sole recipient (ren) was deleted
    const retriedAfterDelete = store.retryRun(failedWithRen.id, 'retry-after-entity-delete').run;
    expect(retriedAfterDelete.snapshot.narrativeReceipt?.consumedDirection).toEqual({ timeAnchor });
    expect(retriedAfterDelete.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([]);

    // Complete run and test fork-retry (mode='copy') when an earlier run had deleted refs
    store.startRun(retriedAfterDelete.id);
    store.completeRun(retriedAfterDelete.id, '장면 2: 폭풍이 지나갔다.', {
      modelCalls: 1,
      inputTokens: 5,
      outputTokens: 5,
      costUsd: 0,
    });
    const forkRetryAfterDelete = store.retryRun(
      failedWithRen.id,
      'fork-retry-after-entity-delete',
      undefined,
      undefined,
      'copy'
    ).run;
    expect(forkRetryAfterDelete.chatId).not.toBe(chat.id);
    expect(forkRetryAfterDelete.snapshot.narrativeReceipt?.consumedDirection).toEqual({
      timeAnchor: {
        sourceId: forkRetryAfterDelete.parentRevision,
        sourceHash: timeAnchor.sourceHash,
      },
    });
    expect(forkRetryAfterDelete.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([]);
  });

  test('9. Sia & Lia P1 regressions: supersedesEventId claim inheritance + ancestry guard, fail-closed intendedRecipients + revealAuthorizations:[] clear, edited replace retry strips reveals, and >10k lossless ledger validation', async () => {
    const store = makeStore();
    const { mira, ren, secret, chat } = seedNativeWorkWithGraph(store);
    const sA = completedSource(store, chat.id, '장면 A');
    const sB = completedSource(store, chat.id, '장면 B');
    rewindChatBranch(store, chat.id, { toSourceId: sA.id, expectedHeadRevision: sB.id });
    const sSibling = completedSource(store, chat.id, '장면 D (형제)');
    selectChatBranch(store, chat.id, {
      targetHeadRevision: sB.id,
      expectedHeadRevision: sSibling.id,
    });

    // (P1 #1a) fact assert -> supersede -> retract using ONLY supersedesEventId (no claimId!)
    const f1 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sA.id,
      kind: 'fact',
      op: 'assert',
      payload: {
        kind: 'fact',
        factType: 'possession',
        subjectEntityId: mira.id,
        textMd: '열쇠는 미라에게',
      },
    });
    const f2 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sB.id,
      kind: 'fact',
      op: 'supersede',
      supersedesEventId: f1.id,
      payload: {
        kind: 'fact',
        factType: 'possession',
        subjectEntityId: ren.id,
        textMd: '열쇠는 렌에게',
      },
    });
    expect(f2.claimId).toBe(f1.claimId);
    const afterSupersede = store.narrativeLedger.readReplayedState(chat.id);
    expect(afterSupersede.state.facts).toHaveLength(1);
    expect(afterSupersede.state.facts[0]?.textMd).toBe('열쇠는 렌에게');

    const f3 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sB.id,
      kind: 'fact',
      op: 'retract',
      supersedesEventId: f2.id,
      payload: { kind: 'fact', factType: 'possession', textMd: '' },
    });
    expect(f3.claimId).toBe(f1.claimId);
    expect(store.narrativeLedger.readReplayedState(chat.id).state.facts).toEqual([]);

    // (P1 #1b) thread assert -> resolve using ONLY supersedesEventId
    const t1 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sA.id,
      kind: 'thread',
      op: 'assert',
      payload: { kind: 'thread', title: '잠긴 지하실', summaryMd: '문이 잠겨 있다.' },
    });
    const t2 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sB.id,
      kind: 'thread',
      op: 'resolve',
      supersedesEventId: t1.id,
      payload: { kind: 'thread', title: '', summaryMd: '', resolutionMd: '열쇠로 열었다.' },
    });
    expect(t2.claimId).toBe(t1.claimId);
    const afterResolve = store.narrativeLedger.readReplayedState(chat.id);
    expect(afterResolve.state.openThreads).toEqual([]);
    expect(afterResolve.state.resolvedThreads).toHaveLength(1);
    expect(afterResolve.state.resolvedThreads[0]?.title).toBe('잠긴 지하실');

    // (P1 #1c) epistemic assert -> supersede using ONLY supersedesEventId, and reject mismatched (epistemicId, holderEntityId)
    const ep1 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sA.id,
      kind: 'epistemic',
      op: 'assert',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: ren.id,
        state: 'suspects',
      },
    });
    const ep2 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sB.id,
      kind: 'epistemic',
      op: 'supersede',
      supersedesEventId: ep1.id,
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: ren.id,
        state: 'knows',
      },
    });
    expect(ep2.claimId).toBe(ep1.claimId);
    expect(
      store.narrativeLedger.readReplayedState(chat.id).state.epistemicStates[secret.id]?.[ren.id]
        ?.state
    ).toBe('knows');

    expect(() =>
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: sB.id,
        kind: 'epistemic',
        op: 'supersede',
        supersedesEventId: ep1.id,
        payload: {
          kind: 'epistemic',
          epistemicId: secret.id,
          holderEntityId: mira.id,
          state: 'knows',
        },
      })
    ).toThrow(/NARRATIVE_LEDGER_INVALID/);

    // (P1 #1d) Guards: op !== 'assert' without claimId or supersedesEventId, kind mismatch, claimId mismatch, sibling-branch ref, root->scene ref
    expect(() =>
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: sB.id,
        kind: 'fact',
        op: 'retract',
        payload: { kind: 'fact', factType: 'event', textMd: '' },
      })
    ).toThrow(/NARRATIVE_LEDGER_INVALID/);
    expect(() =>
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: sB.id,
        kind: 'thread',
        op: 'supersede',
        supersedesEventId: f1.id,
        payload: { kind: 'thread', title: 'wrong kind', summaryMd: 'mismatch' },
      })
    ).toThrow(/NARRATIVE_LEDGER_INVALID/);
    expect(() =>
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: sB.id,
        kind: 'fact',
        op: 'supersede',
        claimId: 'different-claim',
        supersedesEventId: f1.id,
        payload: { kind: 'fact', factType: 'event', textMd: 'mismatch' },
      })
    ).toThrow(/NARRATIVE_LEDGER_INVALID/);
    const siblingEv = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: sSibling.id,
      kind: 'fact',
      op: 'assert',
      payload: { kind: 'fact', factType: 'event', textMd: '형제 분기 사건' },
    });
    expect(() =>
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: sB.id,
        kind: 'fact',
        op: 'supersede',
        supersedesEventId: siblingEv.id,
        payload: { kind: 'fact', factType: 'event', textMd: '교차 참조 시도' },
      })
    ).toThrow(/NARRATIVE_LEDGER_INVALID/);
    expect(() =>
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: null,
        kind: 'fact',
        op: 'supersede',
        supersedesEventId: f1.id,
        payload: { kind: 'fact', factType: 'event', textMd: '루트에서 장면 참조 시도' },
      })
    ).toThrow(/NARRATIVE_LEDGER_INVALID/);

    // (P1 #2) Fail-closed intendedRecipients: [] AND inline revealAuthorizations: [] clears staged authorizations
    expect(() =>
      validateTurnDirection({
        revealAuthorizations: [
          { secretId: secret.id, intendedRecipients: [], scope: 'next-generation' },
        ],
      })
    ).toThrow(/TURN_DIRECTION_REVEAL_RECIPIENTS_EMPTY/);

    const timeAnchor = { sourceId: sA.id, sourceHash: sA.hash };
    store.narrativeLedger.updateFrame(chat.id, {
      direction: {
        timeAnchor,
        revealAuthorizations: [{ secretId: secret.id, scope: 'next-generation' }],
      },
    });
    const currentChat1 = store.chat(chat.id);
    const clearedRun = store.createRun(
      chat.id,
      {
        request: '공개 허가 해제',
        expectedRevision: currentChat1.headRevision,
        expectedSettingsRevision: currentChat1.settingsRevision,
        idempotencyKey: 'clear-reveal-1',
        turnDirection: { revealAuthorizations: [] },
      },
      (c) => ({
        chatId: c.id,
        parentRevision: c.headRevision,
        settingsRevision: c.settingsRevision,
        settings: c.settings,
        request: '공개 허가 해제',
        history: store.history(c.headRevision),
        resources: [],
      })
    ).run;
    expect(clearedRun.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([]);
    expect(clearedRun.snapshot.narrativeReceipt?.consumedDirection).toEqual({
      timeAnchor,
    });
    // Same idempotencyKey with {} vs { revealAuthorizations: [] } must fail 409 (distinct commandIdentity)
    expect(() =>
      store.createRun(
        chat.id,
        {
          request: '공개 허가 해제',
          expectedRevision: currentChat1.headRevision,
          expectedSettingsRevision: currentChat1.settingsRevision,
          idempotencyKey: 'clear-reveal-1',
          turnDirection: {},
        },
        (c) => ({
          chatId: c.id,
          parentRevision: c.headRevision,
          settingsRevision: c.settingsRevision,
          settings: c.settings,
          request: '공개 허가 해제',
          history: store.history(c.headRevision),
          resources: [],
        })
      )
    ).toThrow(/Idempotency key reused with different command/);
    store.finishRun(clearedRun.id, 'cancelled', 'cleanup');

    // Staged ONLY revealAuthorizations cleared by inline { revealAuthorizations: [] } -> consumedDirection undefined
    store.narrativeLedger.updateFrame(chat.id, {
      direction: { revealAuthorizations: [{ secretId: secret.id, scope: 'next-generation' }] },
    });
    const currentChat2 = store.chat(chat.id);
    const clearedOnlyRevealRun = store.createRun(
      chat.id,
      {
        request: '단독 허가 해제',
        expectedRevision: currentChat2.headRevision,
        expectedSettingsRevision: currentChat2.settingsRevision,
        idempotencyKey: 'clear-reveal-2',
        turnDirection: { revealAuthorizations: [] },
      },
      (c) => ({
        chatId: c.id,
        parentRevision: c.headRevision,
        settingsRevision: c.settingsRevision,
        settings: c.settings,
        request: '단독 허가 해제',
        history: store.history(c.headRevision),
        resources: [],
      })
    ).run;
    expect(clearedOnlyRevealRun.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([]);
    expect(clearedOnlyRevealRun.snapshot.narrativeReceipt?.consumedDirection).toBeUndefined();
    store.finishRun(clearedOnlyRevealRun.id, 'cancelled', 'cleanup');

    // (P1 #3) Edited-request mode='replace' retry strips revealAuthorizations while keeping non-reveal fields; same-request keeps reveals
    store.narrativeLedger.updateFrame(chat.id, {
      direction: {
        timeAnchor,
        revealAuthorizations: [{ secretId: secret.id, scope: 'next-generation' }],
      },
    });
    const origRun = queued(store, chat.id, '원래 요청');
    store.startRun(origRun.id);
    store.completeRun(origRun.id, '완료 장면', {
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0,
    });

    const editedReplace = store.retryRun(
      origRun.id,
      'replace-edited-request',
      undefined,
      '완전히 수정된 새 요청',
      'replace'
    ).run;
    expect(editedReplace.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([]);
    expect(editedReplace.snapshot.narrativeReceipt?.consumedDirection).toEqual({
      timeAnchor,
    });
    store.finishRun(editedReplace.id, 'cancelled', 'cleanup');

    const sameReplace = store.retryRun(
      origRun.id,
      'replace-same-request',
      undefined,
      '원래 요청',
      'replace'
    ).run;
    expect(sameReplace.snapshot.narrativeReceipt?.authorizedSecretIds).toEqual([secret.id]);
    store.finishRun(sameReplace.id, 'cancelled', 'cleanup');

    // (P1 #4) Portable ledger validation imposes no mismatched 10,000-row reject ceiling (lossless round-trip)
    const manyEvents = Array.from({ length: 10_005 }, (_, i) => ({
      atSceneIndex: 0,
      seq: i + 1,
      kind: 'fact',
      op: 'assert',
      claimId: `claim_${i + 1}`,
      status: 'confirmed',
      origin: 'author',
      payload: { kind: 'fact', factType: 'event', textMd: `event ${i + 1}` },
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    expect(validatePortableNarrativeLedger(manyEvents, 1)).toHaveLength(10_005);
  });
});
