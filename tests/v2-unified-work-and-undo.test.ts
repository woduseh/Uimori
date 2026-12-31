import { afterEach, describe, expect, test } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { defaultCreativePolicy, resolveCreativePolicy } from '../core/creative-policy.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { countTextTokens } from '../core/text-tokens.js';
import { Store } from '../server/store.js';
import { checkEndpointOutputs } from '../server/endpoint.js';
import { resourceRoutes } from '../server/library/resource-routes.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  readNarrativeGraph,
  updateEntity,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { saveResource, undoResource } from '../server/library/resource-service.js';
import { saveHelperResource } from '../server/helper/helper-resource-tools.js';
import { patchHelperResource } from '../server/helper/helper-resource-editing.js';
import { readHelperResource } from '../server/helper/helper-resource-reading.js';
import { entityManageTool } from '../server/helper/actions/entity-actions.js';
import type { AgentActionContext } from '../server/helper/agent-action-types.js';
import { inspectNextRequest } from '../server/execution/request-preview.js';
import { applyHelperSettingsUpdate } from '../server/helper/helper-settings-tools.js';
import { promptWorkspace } from '../server/library/prompt-workspace.js';
import {
  captureResourceBundle,
  importResourceBundle,
  prepareBundle,
} from '../server/library/resource-bundle.js';

const tempDirs: string[] = [];
const openStores: Store[] = [];

function createTestStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v2-work-'));
  tempDirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  openStores.push(store);
  return store;
}

function makeMcpCtx(store: Store, tokenBudget = 120_000): AgentActionContext {
  return {
    store,
    mode: 'mcp',
    readFit: (value: unknown) => countTextTokens(JSON.stringify(value)) <= tokenBudget,
    requireChatId: () => {
      throw new Error('not chat-scoped');
    },
    runMutation: (
      _tool: string,
      _raw: Record<string, unknown>,
      _chatId: string | undefined,
      fn: () => unknown
    ) => fn(),
    effects: {
      chatChanged: () => {},
      sceneChanged: () => {},
    },
    assertImageInputSupported: () => {},
    deliverImage: (v: unknown) => v,
  } as unknown as AgentActionContext;
}

afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('native work policy at the authoring boundary', () => {
  test.each(['roleplay', 'novel'] as const)(
    'HTTP resource save accepts a complete %s work from older authors without pinning generated defaults',
    async (mode) => {
      const store = createTestStore();
      const app = Fastify();
      checkEndpointOutputs(app);
      resourceRoutes(app, store, () => {});
      // Freeze the defaults supplied by v1.2 and Uikobo independently of current prompt defaults.
      const defaultPolicy = {
        mode,
        frame: mode === 'novel' ? 'ensemble' : 'character',
        authorship:
          mode === 'novel'
            ? { userCharacter: 'shared', actionOutcome: 'established', responseUnit: 'manuscript' }
            : { userCharacter: 'reserved', actionOutcome: 'attempt', responseUnit: 'exchange' },
        perspective: { person: 'auto', distance: 'auto', unreliableNarrator: false },
        form: 'prose',
        context: { voice: 'situational', epistemicMode: 'dramatic_irony', preloadActiveCast: true },
      };
      const model = {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '안개 낀 서점',
        description: '',
        work: { ...createEmptyNativeWork(), defaultPolicy },
      };
      const save = async (payload: Record<string, unknown>) => {
        const response = await app.inject({
          method: 'POST',
          url: '/api/resources/save',
          payload: { kind: 'content', ...payload },
        });
        expect(response.statusCode, response.body).toBe(200);
        return response.json<{ saved: NativeWorkContent }>().saved;
      };
      try {
        const created = await save({ model });
        expect(created.work).toEqual(createEmptyNativeWork());
        defaultPolicy.context.epistemicMode = 'strict';
        defaultPolicy.perspective.distance = 'deep';
        defaultPolicy.form = 'epistolary';
        const updated = await save({
          id: created.id,
          expectedRevision: created.revision,
          model: { ...model, work: { ...model.work, policyInheritance: { form: true } } },
        });
        expect(updated.work).toEqual({
          ...createEmptyNativeWork(),
          policy: { context: { epistemicMode: 'strict' }, perspective: { distance: 'deep' } },
        });
        expect(updated.revision).toBe(created.revision + 1);
      } finally {
        await app.close();
      }
    }
  );

  test.each(['http', 'mcp'])(
    '%s full saves keep explicit fields through an old workshop round trip',
    async (via) => {
      const store = createTestStore();
      const app = Fastify();
      checkEndpointOutputs(app);
      resourceRoutes(app, store, () => {});
      const policy = {
        frame: 'ensemble',
        form: 'prose',
        perspective: { person: 'third', distance: 'auto', unreliableNarrator: false },
        context: { voice: 'situational', epistemicMode: 'strict', preloadActiveCast: true },
      } as const;
      const save = async (work: Record<string, unknown>, prior?: NativeWorkContent) => {
        const payload = {
          kind: 'content',
          ...(prior ? { id: prior.id, expectedRevision: prior.revision } : {}),
          model: {
            format: NATIVE_WORK_FORMAT,
            kind: 'bot',
            title: '북쪽 창가',
            description: '',
            work: { ...createEmptyNativeWork(), ...work },
          },
        };
        if (via === 'mcp') {
          const { id } = saveHelperResource(store, payload);
          return store.product.stored('content', id) as NativeWorkContent;
        }
        const response = await app.inject({ method: 'POST', url: '/api/resources/save', payload });
        expect(response.statusCode, response.body).toBe(200);
        return response.json<{ saved: NativeWorkContent }>().saved;
      };
      try {
        // The archive carries both fields. A workshop reader unaware of policy
        // sends only the compatibility projection back with its text edits.
        const defaultPolicy = resolveCreativePolicy(undefined, policy);
        const created = await save({ policy, defaultPolicy });
        expect(created.work.policy).toEqual(policy);
        expect(created.work).not.toHaveProperty('defaultPolicy');
        const updated = await save({ defaultPolicy, worldMd: '낡은 책장이 있는 방.' }, created);
        expect(updated.work.policy).toEqual(policy);
        expect(updated.work.worldMd).toBe('낡은 책장이 있는 방.');

        // There is no such proof for a new work. Resetting a field or
        // selecting inheritance in an old editor also clears that override.
        expect((await save({ defaultPolicy })).work.policy).toEqual({
          perspective: { person: 'third' },
          context: { epistemicMode: 'strict' },
        });
        const edited = await save(
          {
            defaultPolicy: {
              ...defaultPolicy,
              perspective: { ...defaultPolicy.perspective, person: 'auto' },
            },
            policyInheritance: { context: true },
          },
          updated
        );
        expect(edited.work.policy).toEqual({
          frame: 'ensemble',
          form: 'prose',
          perspective: { distance: 'auto', unreliableNarrator: false },
        });
        const cleared = await save({ policy: {}, defaultPolicy }, edited);
        expect(cleared.work.policy).toBeUndefined();
      } finally {
        await app.close();
      }
    }
  );

  test('MCP save and patch normalize legacy work settings before resolving graph references and committing undo', () => {
    const store = createTestStore();
    const defaultPolicy = defaultCreativePolicy('roleplay');
    defaultPolicy.perspective.focalEntityId = 'yujin';
    defaultPolicy.frame = 'ensemble';
    const created = saveHelperResource(store, {
      kind: 'content',
      model: {
        format: NATIVE_WORK_FORMAT,
        title: '시간 여행',
        work: { defaultPolicy },
        entities: [{ slug: 'yujin', kind: 'character', name: '유진' }],
      },
    });
    const { id, revision } = created;
    const current = () => store.product.stored('content', id) as NativeWorkContent;
    const focalEntityId = readNarrativeGraph(store.db, id).entities[0]!.id;
    const initial = { frame: 'ensemble', perspective: { focalEntityId } };
    expect(created).toMatchObject({ warnings: [expect.stringContaining('/work/policy')] });
    expect(current().work.policy).toEqual(initial);

    const retiredOnly = patchHelperResource(store, 'content', id, revision, [
      { op: 'set', path: '/work/defaultPolicy/mode', value: 'novel' },
      { op: 'set', path: '/defaultPolicy/authorship/userCharacter', value: 'shared' },
    ]);
    expect(retiredOnly).toMatchObject({
      revision,
      changedPaths: [],
      warnings: [expect.stringContaining('/work/policy')],
    });
    expect(current().revision).toBe(revision);

    const changes = [
      { op: 'set', path: '/policyInheritance/authorship', value: true },
      { op: 'set', path: '/work/defaultPolicy', value: defaultPolicy },
      { op: 'set', path: '/work/policy/context/preloadActiveCast', value: false },
      { op: 'set', path: '/defaultPolicy/context/voice', value: 'off' },
      { op: 'set', path: '/entities/yujin/summaryMd', value: '시계를 고친다.' },
    ];
    expect(
      patchHelperResource(store, 'content', id, revision, changes, { dryRun: true })
    ).toMatchObject({
      dryRun: true,
      valid: true,
      revision,
    });
    expect(current().work.policy).toEqual(initial);
    patchHelperResource(store, 'content', id, revision, changes);
    expect(current().work).toEqual({
      ...createEmptyNativeWork(),
      policy: {
        perspective: { focalEntityId },
        context: { preloadActiveCast: false, voice: 'off' },
      },
    });
    expect(current().revision).toBe(revision + 1);
    undoResource(store, 'content', id);
    expect(current().work.policy).toEqual(initial);
    expect(readNarrativeGraph(store.db, id).entities[0]!.summaryMd).toBe('');
  });

  test('old leaf edits preserve explicit defaults and cannot smuggle mode into the work policy', () => {
    const store = createTestStore();
    const { id } = saveHelperResource(store, {
      kind: 'content',
      model: { format: NATIVE_WORK_FORMAT, title: '우체국' },
    });
    const current = () => store.product.stored('content', id) as NativeWorkContent;
    const set = (path: string, value: unknown) => ({ op: 'set', path, value });
    patchHelperResource(store, 'content', id, undefined, [
      set('/policy/frame', 'ensemble'),
      set('/policy/perspective/unreliableNarrator', false),
      set('/policy/context/preloadActiveCast', true),
    ]);
    const { revision } = patchHelperResource(store, 'content', id, undefined, [
      set('/work/defaultPolicy/context/voice', 'compact'),
    ]);
    expect(current().work.policy).toEqual({
      frame: 'ensemble',
      perspective: { unreliableNarrator: false },
      context: { preloadActiveCast: true, voice: 'compact' },
    });
    expect(() =>
      patchHelperResource(store, 'content', id, revision, [set('/work/policy/mode', 'roleplay')])
    ).toThrow();
    expect(() =>
      patchHelperResource(store, 'content', id, revision, [
        set('/work/policyInheritance', { context: 'true' }),
      ])
    ).toThrow();
    expect(current().revision).toBe(revision);
    patchHelperResource(store, 'content', id, revision, [
      set('/work/defaultPolicy', defaultCreativePolicy('novel')),
    ]);
    // A full old-editor payload preserves unchanged pins, but a changed
    // non-default (compact -> situational) returns to prompt inheritance.
    expect(current().work.policy).toEqual({
      frame: 'ensemble',
      perspective: { unreliableNarrator: false },
      context: { preloadActiveCast: true },
    });
    patchHelperResource(store, 'content', id, undefined, [
      set('/policy', { frame: 'character', perspective: { person: 'auto' } }),
      set('/defaultPolicy', defaultCreativePolicy('roleplay')),
    ]);
    expect(current().work.policy).toEqual({
      frame: 'character',
      perspective: { person: 'auto' },
    });
    patchHelperResource(store, 'content', id, undefined, [
      set('/work/defaultPolicy', defaultCreativePolicy('roleplay')),
      set('/work/policyInheritance', { authorship: true, perspective: true }),
    ]);
    expect(current().work).toEqual(createEmptyNativeWork());
  });
});

describe('v2 unified Work document, partial subfield preservation, atomic Undo, bounded graph_read, and free-form documents', () => {
  test('Sia repro #1: partial voiceProfile / projection / holder patch preserves omitted subfields, and Undo restores graph + work body atomically', () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '시아 재현 작품',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        worldMd: '세계관 A',
      },
    }) as NativeWorkContent;

    const yujin = createEntity(store, work.id, {
      slug: 'yujin',
      kind: 'character',
      name: '유진',
      summaryMd: '사서',
      voiceProfile: {
        baselineMd: '차분한 말투.',
        avoidanceMd: '존대 금지',
        interiorityMd: '속마음을 잘 숨긴다.',
      },
      projection: {
        translation: { note: 'Yujin', registerMd: 'casual' },
        illustration: { appearanceMd: 'short dark hair', gender: 'girl' },
      },
    }).entity;

    const secret = createEpistemic(store, work.id, {
      slug: 'archive-key',
      subjectEntityId: yujin.id,
      title: '서고 열쇠',
      truthMd: '유진이 지하 열쇠를 갖고 있다.',
    }).epistemic;

    upsertEpistemicHolder(store, work.id, secret.id, yujin.id, {
      state: 'knows',
      perceivedMd: '내가 열쇠를 보관 중이다.',
      coverStoryMd: '열쇠는 잃어버렸다고 말한다.',
    });

    // Step 1: Save work body (세계관 A -> 세계관 B)
    const beforeBodyEdit = store.product.stored('content', work.id) as NativeWorkContent;
    saveResource(store, {
      kind: 'content',
      id: work.id,
      expectedRevision: beforeBodyEdit.revision,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: beforeBodyEdit.title,
        description: beforeBodyEdit.description,
        work: { ...beforeBodyEdit.work, worldMd: '세계관 B' },
      },
    });

    // Step 2: Partial entity update (job -> 기관사, baselineMd only) — avoidanceMd & projection MUST survive!
    updateEntity(store, work.id, yujin.id, {
      summaryMd: '기관사',
      voiceProfile: { baselineMd: '짧고 단호하게 말한다.' },
      projection: { illustration: { appearanceMd: 'engineer coat, short dark hair' } },
    });

    const afterPartial = readNarrativeGraph(store.db, work.id).entities[0]!;
    expect(afterPartial.summaryMd).toBe('기관사');
    expect(afterPartial.voiceProfile.baselineMd).toBe('짧고 단호하게 말한다.');
    expect(afterPartial.voiceProfile.avoidanceMd).toBe('존대 금지');
    expect(afterPartial.voiceProfile.interiorityMd).toBe('속마음을 잘 숨긴다.');
    expect(afterPartial.projection.translation).toEqual({ note: 'Yujin', registerMd: 'casual' });
    expect(afterPartial.projection.illustration?.gender).toBe('girl');

    // Partial holder state update preserves omitted coverStoryMd & perceivedMd
    const holderRes = upsertEpistemicHolder(store, work.id, secret.id, yujin.id, {
      state: 'suspects',
    });
    expect(holderRes.holder.coverStoryMd).toBe('열쇠는 잃어버렸다고 말한다.');
    expect(holderRes.holder.perceivedMd).toBe('내가 열쇠를 보관 중이다.');

    // Step 3: Undo sequence restores holder -> entity (기관사 -> 사서) -> work body (세계관 B -> 세계관 A)
    const u1 = undoResource(store, 'content', work.id);
    expect(readNarrativeGraph(store.db, work.id).epistemics[0]!.holders[0]!.state).toBe('knows');

    const u2 = undoResource(store, 'content', work.id, u1.saved.revision);
    const restoredEntity = readNarrativeGraph(store.db, work.id).entities[0]!;
    expect(restoredEntity.summaryMd).toBe('사서');
    expect(restoredEntity.voiceProfile.baselineMd).toBe('차분한 말투.');
    expect(restoredEntity.voiceProfile.avoidanceMd).toBe('존대 금지');

    const u3 = undoResource(store, 'content', work.id, u2.saved.revision);
    expect((u3.saved as NativeWorkContent).work.worldMd).toBe('세계관 A');
  });

  test('Sia repro #2: unified resource_patch edits body, openings, documents, entities, relations, and secrets by stable ID/slug in one transaction with dryRun and single-step Undo', () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '여름 기차역',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '유진은 주인공의 여동생이다.',
        openings: [
          {
            id: 'summer',
            title: '여름 플랫폼',
            textMd: '여동생 유진이 개찰구 앞에서 손을 흔들었다.',
          },
        ],
      },
    }) as NativeWorkContent;

    const protagonist = createEntity(store, work.id, {
      slug: 'minho',
      kind: 'character',
      name: '민호',
    }).entity;
    const yujin = createEntity(store, work.id, {
      slug: 'yujin',
      kind: 'character',
      name: '유진',
      voiceProfile: { baselineMd: '오빠라고 부른다.', avoidanceMd: '격식체 금지' },
    }).entity;
    const rel = createRelation(store, work.id, {
      fromEntityId: yujin.id,
      toEntityId: protagonist.id,
      relationKind: '남매',
      summaryMd: '두 살 터울의 여동생.',
    }).relation;

    const revBeforeBatch = store.product.stored('content', work.id).revision;

    // 1. Atomic rollback check: invalid relation entity reference rejects entire batch without mutating anything
    expect(() =>
      patchHelperResource(store, 'content', work.id, undefined, [
        { op: 'set', path: '/premiseMd', value: '이 변경은 저장되면 안 된다.' },
        {
          op: 'set',
          path: `/relations/${rel.id}/toEntityId`,
          value: 'nonexistent-entity',
        },
      ])
    ).toThrow();
    expect((store.product.stored('content', work.id) as NativeWorkContent).work.premiseMd).toBe(
      '유진은 주인공의 여동생이다.'
    );

    const unifiedChanges = [
      {
        op: 'set',
        path: '/premiseMd',
        value: '유진은 주인공과 열 살 때부터 함께 자란 소꿉친구다.',
      },
      {
        op: 'set',
        path: '/entities/yujin/voiceProfile/baselineMd',
        value: '오랜 친구에게만 반말을 쓴다.',
      },
      { op: 'set', path: `/relations/${rel.id}/relationKind`, value: '소꿉친구' },
      {
        op: 'set',
        path: `/relations/${rel.id}/summaryMd`,
        value: '열 살 무렵부터 함께 자란 소꿉친구.',
      },
      {
        op: 'replaceText',
        path: '/openings/summer/textMd',
        oldText: '여동생 유진이',
        newText: '소꿉친구 유진이',
      },
      {
        op: 'set',
        path: '/documents/memory-rule',
        value: {
          title: '초자연적 기억 전승 규칙',
          summary: '여름마다 전승되는 기억의 법칙',
          mode: 'on-demand',
          entityIds: ['yujin'],
          textMd: '매년 하지 정오에 가장 오래된 약속 하나가 꿈으로 전승된다.',
        },
      },
    ];

    // 2. dryRun validates without bumping revision or writing to DB
    const previewRes = patchHelperResource(store, 'content', work.id, undefined, unifiedChanges, {
      dryRun: true,
    });
    expect(previewRes).toMatchObject({ dryRun: true, valid: true, revision: revBeforeBatch });
    expect(store.product.stored('content', work.id).revision).toBe(revBeforeBatch);

    // 3. Commit unified patch in 1 transaction -> revision increments by +1 total!
    const committed = patchHelperResource(store, 'content', work.id, undefined, unifiedChanges);
    expect(committed.revision).toBe(revBeforeBatch + 1);

    // Read back via unified resource_read ID/slug paths
    const readVoice = readHelperResource(store, 'content', work.id, {
      path: '/entities/yujin/voiceProfile/baselineMd',
    }) as { text: string };
    expect(readVoice.text).toBe('오랜 친구에게만 반말을 쓴다.');
    // Omitted avoidanceMd was preserved!
    expect(
      readNarrativeGraph(store.db, work.id).entities.find((e) => e.slug === 'yujin')?.voiceProfile
        .avoidanceMd
    ).toBe('격식체 금지');
    const readDoc = readHelperResource(store, 'content', work.id, {
      path: '/documents/memory-rule/textMd',
    }) as { text: string };
    expect(readDoc.text).toContain('하지 정오');
    // Slug 'yujin' inside documents.entityIds was resolved to yujin.id!
    const storedAfterCommit = store.product.stored('content', work.id) as NativeWorkContent;
    expect(storedAfterCommit.work.documents?.[0]?.entityIds).toEqual([yujin.id]);

    // 4. Single undoResource reverts premiseMd, opening, document, entity voiceProfile, AND relation together!
    const undone = undoResource(store, 'content', work.id);
    expect(undone.saved.revision).toBe(revBeforeBatch + 2);
    const restoredWork = (undone.saved as NativeWorkContent).work;
    expect(restoredWork.premiseMd).toBe('유진은 주인공의 여동생이다.');
    expect(restoredWork.openings[0]!.textMd).toBe('여동생 유진이 개찰구 앞에서 손을 흔들었다.');
    expect(restoredWork.documents).toBeUndefined();
    const restoredGraph = readNarrativeGraph(store.db, work.id);
    expect(restoredGraph.entities.find((e) => e.slug === 'yujin')?.voiceProfile.baselineMd).toBe(
      '오빠라고 부른다.'
    );
    expect(restoredGraph.relations[0]!.relationKind).toBe('남매');
    expect(restoredGraph.relations[0]!.summaryMd).toBe('두 살 터울의 여동생.');
  });

  test('Sia repro #3: 120-secret large work graph_read respects limit, auto-fits includeSecrets within token budget, scopes query, and supports epistemic_read by slug', () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '대규모 비밀 그래프 테스트',
      description: '',
      work: createEmptyNativeWork(),
    }) as NativeWorkContent;

    const yujin = createEntity(store, work.id, {
      slug: 'yujin',
      kind: 'character',
      name: '유진',
    }).entity;
    createEntity(store, work.id, {
      slug: 'seoha',
      kind: 'character',
      name: '서하',
    });

    const filler = '매우 긴 비밀 진실 본문입니다. '.repeat(260); // ~1,100+ tokens per secret -> >130k tokens across 120 secrets
    for (let i = 0; i < 120; i++) {
      createEpistemic(store, work.id, {
        slug: `secret-${i}`,
        subjectEntityId: i === 0 ? yujin.id : null,
        title: i === 0 ? '유진의 핵심 비밀' : `배경 비밀 ${i}`,
        truthMd: `${i}번 비밀: ${filler}`,
        revealConditionMd: `공개 조건 ${i}: ${'조건 설명 '.repeat(60)}`,
      });
    }

    const ctx = makeMcpCtx(store, 120_000);
    const runGraph = (args: Record<string, unknown>) =>
      entityManageTool.actions.graph_read.handler(
        entityManageTool.schema.parse({ action: 'graph_read', contentId: work.id, ...args }),
        ctx,
        args
      ) as Record<string, unknown>;

    // Case 1: limit: 1 returns 1 entity and 1 epistemic (not 120!)
    const page1 = runGraph({ limit: 1 });
    expect((page1.entities as unknown[]).length).toBe(1);
    expect((page1.epistemics as unknown[]).length).toBe(1);
    expect(page1.totalEpistemics).toBe(120);
    expect(page1.nextSecretOffset).toBe(1);

    // Case 2: limit: 50, includeSecrets: true auto-fits within 120K token budget without throwing 413!
    const secretPage = runGraph({ limit: 50, includeSecrets: true });
    expect((secretPage.epistemics as unknown[]).length).toBeGreaterThan(0);
    expect((secretPage.epistemics as unknown[]).length).toBeLessThan(120);
    expect(secretPage.nextSecretOffset).toBe((secretPage.epistemics as unknown[]).length);
    expect(countTextTokens(JSON.stringify(secretPage))).toBeLessThanOrEqual(120_000);

    // Case 3: query: '유진', limit: 1, includeSecrets: true returns ONLY yujin & yujin's secret!
    const queried = runGraph({ query: '유진', limit: 1, includeSecrets: true });
    expect((queried.entities as unknown[]).length).toBe(1);
    expect((queried.epistemics as unknown[]).length).toBe(1);

    // Direct epistemic_read by slug
    const singleSecret = entityManageTool.actions.epistemic_read.handler(
      entityManageTool.schema.parse({
        action: 'epistemic_read',
        contentId: work.id,
        slug: 'secret-0',
      }),
      ctx,
      {}
    ) as { epistemic: { title: string; truthMd: string } };
    expect(singleSecret.epistemic.title).toBe('유진의 핵심 비밀');
    expect(singleSecret.epistemic.truthMd).toContain('0번 비밀');
  });

  test('free-form NativeWork.documents projects canon & on-demand documents with visibility rules and round-trips through .uimori bundles', async () => {
    const store = createTestStore();
    const conn = store.product.connection({
      title: 'OpenAI',
      protocol: 'openai-responses-v1',
      endpoint: 'https://api.openai.com/v1',
      credentialRef: null,
      enabled: true,
    });
    const model = store.product.model({
      title: 'Astra',
      connectionId: conn.id,
      modelId: 'gpt-6.2-astra',
      maxOutputTokens: 8192,
      temperature: null,
      enabled: true,
    });
    applyHelperSettingsUpdate(store, {
      setting: 'global.mainModel',
      expectedRevision: promptWorkspace(store).revision,
      value: model.id,
    });

    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '자유 문서 테스트 작품',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '기억이 계절마다 전승되는 섬의 이야기.',
        documents: [
          {
            id: 'island-calendar',
            title: '섬의 계절력',
            mode: 'canon',
            textMd: '이 섬의 1년은 안개철과 해풍철 두 계절로 나뉜다.',
          },
          {
            id: 'bell-protocol',
            title: '종탑 신호 규약',
            summary: '등대와 종탑 사이의 타종 신호표',
            tags: ['규칙', '종탑'],
            mode: 'on-demand',
            textMd: '종을 세 번 울리면 외항선이 정박했다는 뜻이다.',
          },
        ],
      },
    }) as NativeWorkContent;

    const chat = store.createChat('자유 문서 채팅', { botId: work.id });
    const inspected = await inspectNextRequest(store, chat.id, '첫 장면을 시작해 줘.');
    const serialized = JSON.stringify(inspected);
    // Canon document appears directly in Zone 2 <work_documents>
    expect(serialized).toContain('<work_documents>');
    expect(serialized).toContain('이 섬의 1년은 안개철과 해풍철 두 계절로 나뉜다.');
    // On-demand document is listed in catalog/discoverable references without bloating canon
    expect(serialized).toContain('종탑 신호 규약');

    // Portable .uimori v5 bundle round-trip preserves documents
    const bundle = captureResourceBundle(store, [{ kind: 'content', id: work.id }], 'preserve');
    const prepared = prepareBundle(bundle);
    const targetStore = createTestStore();
    const applied = importResourceBundle(targetStore, {
      file: bundle,
      digest: prepared.preview.digest,
      idempotencyKey: 'doc-bundle-1',
    });
    const importedWork = targetStore.product.stored(
      'content',
      applied.items[0]!.id
    ) as NativeWorkContent;
    expect(importedWork.work.documents).toHaveLength(2);
    expect(importedWork.work.documents?.[1]?.title).toBe('종탑 신호 규약');
  });

  test('Audit regressions: keyed set without id preserves existing entity/epistemic UUIDs, and dryRun validates top-level metadata and non-content resources', () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '키 보존 및 드라이런 검증 작품',
      description: '',
      work: createEmptyNativeWork(),
    }) as NativeWorkContent;

    const alice = createEntity(store, work.id, {
      kind: 'character',
      name: '앨리스',
      slug: 'alice',
      summaryMd: '원래 요약',
    }).entity;
    const bob = createEntity(store, work.id, {
      kind: 'character',
      name: '밥',
      slug: 'bob',
      summaryMd: '동료',
    }).entity;
    createRelation(store, work.id, {
      fromEntityId: alice.id,
      toEntityId: bob.id,
      relationKind: '동료',
      summaryMd: '오랜 파트너',
    });
    const secret = createEpistemic(store, work.id, {
      slug: 'clock-key',
      title: '시계탑 열쇠의 진실',
      truthMd: '열쇠는 회중시계 안에 있다.',
    }).epistemic;
    upsertEpistemicHolder(store, work.id, secret.id, alice.id, {
      state: 'knows',
    });

    // Replace /entities/alice and /epistemics/clock-key via op: 'set' WITHOUT passing id
    patchHelperResource(store, 'content', work.id, undefined, [
      {
        op: 'set',
        path: '/entities/alice',
        value: {
          kind: 'character',
          name: '앨리스 리델',
          summaryMd: '수정한 요약',
        },
      },
      {
        op: 'set',
        path: '/epistemics/clock-key',
        value: {
          title: '시계탑 열쇠의 진짜 위치',
          truthMd: '열쇠는 은빛 회중시계 뚜껑 안쪽에 숨겨져 있다.',
          holders: [{ holderEntityId: 'alice', state: 'knows' }],
        },
      },
    ]);

    const graph = readNarrativeGraph(store.db, work.id);
    const updatedAlice = graph.entities.find((e) => e.slug === 'alice');
    const updatedSecret = graph.epistemics.find((ep) => ep.slug === 'clock-key');
    expect(updatedAlice?.id).toBe(alice.id);
    expect(updatedAlice?.name).toBe('앨리스 리델');
    expect(updatedSecret?.id).toBe(secret.id);
    expect(graph.relations[0]?.fromEntityId).toBe(alice.id);

    // dryRun: true catches blank top-level title on NativeWork instead of returning false valid: true
    expect(() =>
      patchHelperResource(
        store,
        'content',
        work.id,
        undefined,
        [{ op: 'set', path: '/title', value: '   ' }],
        { dryRun: true }
      )
    ).toThrow();
  });
});
