import { describe, expect, test } from 'vitest';
import { narrativeOperations } from '#contracts/operations';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { patchHelperResources } from '../server/helper/helper-resource-batch-patch.js';
import { patchHelperResource } from '../server/helper/helper-resource-editing.js';
import { saveHelperResource } from '../server/helper/helper-resource-tools.js';
import { readNarrativeGraph } from '../server/library/narrative-graph-store.js';
import {
  captureResourceBundle,
  importResourceBundle,
  prepareBundle,
} from '../server/library/resource-bundle.js';
import { undoResource } from '../server/library/resource-service.js';
import {
  enrichTurnFrameWithPerspective,
  resolveNarrativeContext,
} from '../server/story/narrative-context.js';
import { createTestStore } from './fixtures/story.js';

function fixture() {
  const store = createTestStore();
  const { id } = saveHelperResource(store, {
    kind: 'content',
    model: {
      format: NATIVE_WORK_FORMAT,
      title: '연결된 작품',
      work: { premiseMd: '기억을 보관하는 시계탑' },
      entities: [
        { slug: 'alice', name: '앨리스' },
        { slug: 'bob', name: '밥' },
      ],
      epistemics: [{ slug: 'key', title: '열쇠', truthMd: '시계 안에 있다.' }],
    },
  });
  const current = () => store.product.stored('content', id) as NativeWorkContent;
  const graph = () => readNarrativeGraph(store.db, id);
  const alice = graph().entities.find((e) => e.slug === 'alice')!;
  const bob = graph().entities.find((e) => e.slug === 'bob')!;
  const secret = graph().epistemics[0]!;
  const chat = store.createChat('다음 장면', { botId: id });
  store.narrativeLedger.updateFrame(chat.id, {
    direction: {
      revealAuthorizations: [
        { secretId: secret.id, intendedRecipients: [alice.id], scope: 'next-generation' },
      ],
    },
  });
  const frame = () => store.narrativeLedger.readFrame(chat.id);
  const model = () => ({
    format: NATIVE_WORK_FORMAT,
    title: current().title,
    work: current().work,
  });
  const save = (input: Record<string, unknown>) =>
    saveHelperResource(store, { kind: 'content', id, model: model(), ...input });
  const patch = (changes: unknown[], dryRun = false) =>
    patchHelperResource(store, 'content', id, undefined, changes, { dryRun });
  const state = () => ({
    current: current(),
    graph: graph(),
    frame: frame(),
    undo: store.db
      .prepare("SELECT seq FROM resource_undo_entries WHERE kind='content' AND id=? ORDER BY seq")
      .all(id),
  });
  return { store, id, current, graph, alice, bob, secret, chat, frame, model, save, patch, state };
}

const set = (path: string, value: unknown) => ({ op: 'set', path, value });

describe('helper work and narrative graph integrity', () => {
  test('rejects malformed saves before replacing the body, graph or next-turn grants', () => {
    const { save, model, state } = fixture();
    const before = state();
    expect(() => save({ narrativeGraph: {} })).toThrow(/생략.*\[\]/u);
    expect(state()).toEqual(before);
    for (const broken of [
      { model: { ...model(), work: '잘못된 형식' } },
      { model: { ...model(), work: null } },
      { model: { ...model(), entiites: [] } },
      { model: { format: NATIVE_WORK_FORMAT, title: model().title, wrok: {} } },
      { model: { ...model(), entities: {} } },
      {
        narrativeGraph: { contentId: before.current.id, contentRevision: before.current.revision },
      },
      { narrativeGraph: { entities: {} } },
      { narrativeGraph: { entiites: [] } },
      { narrativeGraph: { entities: [], voiceSeeds: null } },
      { narrativeGraph: { entities: [{ slug: 'alice', name: '앨리스', summaryMdd: '오타' }] } },
    ]) {
      expect(() => save(broken)).toThrow();
      expect(state()).toEqual(before);
    }
  });

  test('dry run and commit reject invalid graph fields even without dependent references', () => {
    const { store, id, patch, state } = fixture();
    const before = state();
    for (const change of [
      set('/entities', { alice: { name: '앨리스' } }),
      set('/epistemics', null),
      set('/entities/alice/id', 'someone-else'),
      set('/epistemics/0/id', 'other-secret'),
      set('/entities/alice/updatedAt', '2026-12-01'),
      set('/entities/alice/summaryMdd', '오타'),
      set('/entities/alice/voiceProfile', '오류'),
      set('/entities/alice/projection', []),
      set('/epistemics/key/holders', {}),
      set('/epistemics/key/holders', [
        { holderEntityId: 'alice', state: 'knows', percievedMd: '오타' },
      ]),
      set('/voiceSeeds/example', { entityId: 'alice', textMd: '반가워', partnerIds: 'bob' }),
      set('/voiceSeeds/example', { entityId: 'alice', textMd: '반가워', visibility: null }),
      set('/relations/friend', {
        fromEntityId: 'alice',
        toEntityId: 'bob',
        relationKind: '친구',
        visiblity: 'secret',
      }),
      set('/defaultCastIds', 'alice'),
      set('/openings/intro', {
        title: '도입',
        textMd: '첫 장면',
        staging: { presentIds: ['alice'], presentId: 'bob' },
      }),
      set('/documents/secret', {
        title: '기록',
        textMd: '비밀',
        visibility: { kind: 'known-by', entityIds: ['alice'], entityId: 'bob' },
      }),
    ]) {
      for (const dryRun of [true, false]) expect(() => patch([change], dryRun)).toThrow();
      expect(state()).toEqual(before);
    }
    const other = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '별도 작품',
      work: createEmptyNativeWork(),
    });
    const batch = [
      { kind: 'content', id: other.id, changes: [set('/title', '이전 작업도 취소')] },
      { kind: 'content', id, changes: [set('/relations', {})] },
    ];
    for (const dryRun of [true, false])
      expect(() => patchHelperResources(store, batch, dryRun)).toThrow();
    expect(store.product.stored('content', other.id).revision).toBe(other.revision);
    expect(state()).toEqual(before);
  });

  test('omitted graph and omitted sections are preserved, while explicit empty lists clear only those sections and are undoable without restoring grants', () => {
    const { store, id, model, save, graph, frame } = fixture();
    const original = graph();
    const originalFrame = frame();
    save({ model: { ...model(), title: '새 제목' } });
    expect(graph()).toEqual(original);
    expect(frame()).toEqual(originalFrame);
    // Clearing only entities keeps epistemics (while pruning removed entity holders)
    save({ narrativeGraph: { entities: [] } });
    expect(graph().entities).toEqual([]);
    expect(graph().epistemics.map((s) => s.id)).toEqual(original.epistemics.map((s) => s.id));
    expect(graph().epistemics[0]?.holders).toEqual([]);
    // Clearing both entities and epistemics clears all and revokes next-turn secret grant
    save({ narrativeGraph: { entities: [], epistemics: [] } });
    expect(graph()).toMatchObject({ entities: [], epistemics: [] });
    expect(frame().direction).toBeNull();
    undoResource(store, 'content', id);
    expect(graph().epistemics[0]?.id).toBe(original.epistemics[0]?.id);
    undoResource(store, 'content', id);
    expect(graph().entities.map((e) => e.id)).toEqual(original.entities.map((e) => e.id));
    expect(graph().epistemics[0]?.id).toBe(original.epistemics[0]?.id);
    expect(frame().direction).toBeNull();
  });

  test('preserves omitted graph sections when saving a subset of sections', () => {
    const { save, model, graph, alice, secret } = fixture();
    save({
      model: { ...model(), entities: [{ slug: alice.slug, name: '이상한 나라의 앨리스' }] },
      narrativeGraph: { epistemics: [{ ...secret, subjectEntityId: 'alice' }] },
    });
    expect(graph().entities).toMatchObject([{ id: alice.id, name: '이상한 나라의 앨리스' }]);
    expect(graph().epistemics).toMatchObject([{ id: secret.id, subjectEntityId: alice.id }]);
    // Saving only entities preserves existing epistemics instead of wiping them
    save({ narrativeGraph: { entities: graph().entities } });
    expect(graph().epistemics).toMatchObject([{ id: secret.id, subjectEntityId: alice.id }]);
    // Explicitly passing epistemics: [] clears only epistemics while preserving entities
    save({ narrativeGraph: { epistemics: [] } });
    expect(graph().entities).toMatchObject([{ id: alice.id, name: '이상한 나라의 앨리스' }]);
    expect(graph().epistemics).toEqual([]);
  });

  test('removing a graph target does not hide malformed edits in rows that would be pruned', () => {
    const { patch, state } = fixture();
    const before = state();
    for (const changes of [
      [set('/entities', []), set('/voiceSeeds/a', { entityId: 'alice', textMd: 1 })],
      [
        set('/entities', []),
        set('/epistemics/key/holders', [{ holderEntityId: 'alice', state: false }]),
      ],
      [
        set('/epistemics', []),
        set('/relations/a', {
          fromEntityId: 'alice',
          toEntityId: 'bob',
          relationKind: '친구',
          epistemicId: 'key',
          visibility: 'typo',
        }),
      ],
      [
        set('/epistemics', []),
        set('/voiceSeeds/a', {
          entityId: 'alice',
          textMd: '안녕',
          visibility: { kind: 'requires-secret', secretId: 'key', typo: true },
        }),
      ],
    ]) {
      for (const dryRun of [true, false]) expect(() => patch(changes, dryRun)).toThrow();
      expect(state()).toEqual(before);
    }
  });

  test('renaming a long slug preserves references and a different ID with that slug never inherits access', () => {
    const { patch, current, graph, frame, alice, bob } = fixture();
    const slug = 'a'.repeat(100);
    patch([set('/entities/alice/slug', slug)]);
    const visibility = { kind: 'known-by', entityIds: [slug] };
    const changes = [
      set('/defaultCastIds', [slug]),
      set('/documents/note', { title: '기록', textMd: '비밀', visibility }),
    ];
    expect(patch(changes, true)).toMatchObject({ valid: true });
    patch(changes);
    expect(current().work.defaultCastIds).toEqual([alice.id]);
    expect(current().work.documents?.[0]?.visibility).toEqual({
      kind: 'known-by',
      entityIds: [alice.id],
    });
    patch([set('/entities', [{ id: 'different', slug, name: '새 인물' }, bob])]);
    expect(graph().entities.some((e) => e.id === 'different')).toBe(true);
    expect(current().work.defaultCastIds).toEqual([]);
    expect(current().work.documents?.[0]?.visibility).toEqual({ kind: 'author-only' });
    expect(frame().direction).toBeNull();
  });

  test.each(['single', 'array'] as const)(
    '%s entity removal revokes dependent document access and retains unrelated graph IDs',
    (mode) => {
      const { store, id, model, save, patch, current, graph, chat, frame, alice, bob, secret } =
        fixture();
      const visibility = { kind: 'known-by', entityIds: [alice.id] };
      save({
        model: {
          ...model(),
          work: {
            ...current().work,
            policy: { perspective: { distance: 'omniscient' } },
            defaultCastIds: [alice.id, bob.id],
            openings: [
              {
                id: 'start',
                title: '시작',
                textMd: '시계탑',
                staging: { presentIds: [alice.id, bob.id] },
              },
            ],
            documents: [
              {
                id: 'canon',
                title: '정경',
                mode: 'canon',
                textMd: 'KNOWN_CANON_TOKEN',
                visibility,
              },
              {
                id: 'ref',
                title: '자료',
                mode: 'on-demand',
                textMd: 'KNOWN_REF_TOKEN',
                visibility,
              },
              {
                id: 'both',
                title: '공동',
                textMd: '공동 자료',
                visibility: { kind: 'known-by', entityIds: [alice.id, bob.id] },
              },
            ],
          },
        },
        narrativeGraph: {
          entities: graph().entities,
          epistemics: [
            {
              ...secret,
              subjectEntityId: alice.id,
              holders: [{ holderEntityId: alice.id, state: 'knows' }],
            },
          ],
          relations: [{ fromEntityId: alice.id, toEntityId: bob.id, relationKind: '친구' }],
          voiceSeeds: [{ entityId: bob.id, partnerIds: [alice.id], textMd: '안녕', visibility }],
        },
      });
      const writer = () =>
        resolveNarrativeContext(
          store,
          {
            chatId: chat.id,
            parentRevision: null,
            settingsRevision: chat.settingsRevision,
            settings: store.chat(chat.id).settings,
            history: [],
            request: '문을 연다.',
            resources: [],
            profile: store.profiles.snapshot(chat.id, 'inspect', null),
          },
          { consumeDirection: false }
        )!.narrative;
      expect(writer().turnFrameMd).toContain('KNOWN_CANON_TOKEN');
      expect(JSON.stringify(writer().visibleResources)).toContain('KNOWN_REF_TOKEN');
      patch([
        mode === 'array'
          ? set('/entities', [{ slug: 'bob', name: '밥' }])
          : { op: 'remove', path: '/entities/alice' },
      ]);
      expect(current().work.defaultCastIds).toEqual([bob.id]);
      expect(current().work.openings[0]?.staging?.presentIds).toEqual([bob.id]);
      expect(current().work.documents?.map((d) => d.visibility)).toEqual([
        { kind: 'author-only' },
        { kind: 'author-only' },
        { kind: 'known-by', entityIds: [bob.id] },
      ]);
      expect(graph()).toMatchObject({
        entities: [{ id: bob.id }],
        relations: [],
        epistemics: [{ id: secret.id, subjectEntityId: null, holders: [] }],
        voiceSeeds: [{ entityId: bob.id, partnerIds: [], visibility: { kind: 'author-only' } }],
      });
      expect(frame().direction).toBeNull();
      expect(writer().turnFrameMd).not.toContain('KNOWN_CANON_TOKEN');
      expect(JSON.stringify(writer().visibleResources)).not.toContain('KNOWN_REF_TOKEN');
      undoResource(store, 'content', id);
      expect(current().work.documents?.[0]?.visibility).toEqual(visibility);
      expect(frame().direction).toBeNull();
    }
  );

  test('replacing the secret list prunes references in the work, relations and voice seeds', () => {
    const { patch, current, graph, frame } = fixture();
    const visibility = { kind: 'requires-secret', secretId: 'key' };
    patch([
      set('/documents/note', { title: '기록', textMd: '문서', visibility }),
      set('/voiceSeeds/hint', { entityId: 'alice', textMd: '열어 봐', visibility }),
      set('/relations/friend', {
        fromEntityId: 'alice',
        toEntityId: 'bob',
        relationKind: '친구',
        visibility: 'known-by',
        epistemicId: 'key',
      }),
    ]);
    patch([set('/epistemics', [])]);
    expect(current().work.documents?.[0]?.visibility).toEqual({ kind: 'author-only' });
    expect(graph().voiceSeeds[0]?.visibility).toEqual({ kind: 'author-only' });
    expect(graph().relations[0]).toMatchObject({ visibility: 'secret', epistemicId: null });
    expect(frame().direction).toBeNull();
  });

  test('new graph IDs must work with the web API and portable archives', () => {
    const { id, store, save, patch, state, graph } = fixture();
    const before = state();
    for (const badId of ['한글', 'bad id', 'x'.repeat(65), '', 123]) {
      expect(() =>
        save({ narrativeGraph: { entities: [{ id: badId, slug: 'alice', name: '앨리스' }] } })
      ).toThrow();
      for (const change of [
        set('/entities/new', { id: badId, name: '신규' }),
        set('/epistemics/new', { id: badId, title: '비밀', truthMd: '설정' }),
        set('/relations', [
          { id: badId, fromEntityId: 'alice', toEntityId: 'bob', relationKind: '친구' },
        ]),
        set('/voiceSeeds', [{ id: badId, entityId: 'alice', textMd: '안녕' }]),
      ]) {
        for (const dryRun of [true, false]) expect(() => patch([change], dryRun)).toThrow();
      }
      expect(state()).toEqual(before);
    }
    const validId = 'a'.repeat(64);
    patch([set('/entities/third', { id: validId, name: '신규' })]);
    expect(graph().entities.some((e) => e.id === validId)).toBe(true);
    expect(
      narrativeOperations.updateEntity.input.safeParse({ id, entityId: validId, name: '바뀐 이름' })
        .success
    ).toBe(true);
    const file = captureResourceBundle(store, [{ kind: 'content', id }], 'preserve');
    const target = createTestStore();
    const imported = importResourceBundle(target, {
      file,
      digest: prepareBundle(file).preview.digest,
      idempotencyKey: 'valid-id-check',
    });
    expect(
      readNarrativeGraph(target.db, imported.items[0]!.id).entities.some((e) => e.slug === 'third')
    ).toBe(true);
  });

  test.each(['body', 'same graph', 'changed graph', 'full save'] as const)(
    'resolves cast, perspective and visibility by slug on %s',
    (mode) => {
      const { store, chat, patch, save, model, current, alice, secret, frame } = fixture();
      const attrs = {
        defaultCastIds: ['alice'],
        policy: { perspective: { distance: 'limited', focalEntityId: 'alice' } },
        documents: [
          {
            id: 'note',
            title: '문서',
            textMd: '설정',
            visibility: { kind: 'requires-secret', secretId: 'key' },
          },
        ],
      };
      if (mode === 'full save') {
        save({ model: { ...model(), work: { ...current().work, ...attrs } } });
      } else {
        const changes = Object.entries(attrs).map(([key, value]) => set('/' + key, value));
        if (mode !== 'body')
          changes.push(set('/entities/alice/name', mode === 'same graph' ? '앨리스' : '주인공'));
        expect(patch(changes, true)).toMatchObject({ valid: true });
        patch(changes);
      }
      expect(current().work.defaultCastIds).toEqual([alice.id]);
      expect(current().work.policy?.perspective?.focalEntityId).toBe(alice.id);
      expect(current().work.documents?.[0]?.visibility).toEqual({
        kind: 'requires-secret',
        secretId: secret.id,
      });
      expect(
        enrichTurnFrameWithPerspective(store, frame()).effectivePerspective?.focalEntityId
      ).toBe(alice.id);
      expect(chat.id).toBe(frame().chatId);
    }
  );
});
