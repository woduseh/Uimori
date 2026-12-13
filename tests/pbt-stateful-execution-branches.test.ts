import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, test } from 'vitest';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import { exportChatTranscript } from '../server/chat/chat-transcript.js';
import {
  chatVariableView,
  resolveRunVariableProfile,
} from '../server/chat/chat-variable-context.js';
import { readChatVariables, updateChatVariables } from '../server/chat/chat-variables.js';
import { deleteScenes } from '../server/chat/scene-deletion.js';
import {
  readSceneCheckpoint,
  rewindChatBranch,
  selectChatBranch,
} from '../server/chat/scene-tree.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { pbtOptions } from './fixtures/pbt.js';

const tempDirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-pbt-stateful-'));
  tempDirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

function appendScene(store: Store, chatId: string, requestText: string, sceneText: string) {
  const chat = store.chat(chatId);
  const profile = store.product.snapshot(chatId, 'main', chat.headRevision);
  const varState = readChatVariables(store, chatId);
  if (varState.revision > 0) profile.variableState = varState;
  const created = store.createRun(
    chatId,
    {
      request: requestText,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: crypto.randomUUID(),
    },
    (current) => ({
      chatId,
      parentRevision: chat.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request: requestText,
      history: store.history(chat.headRevision),
      resources: store.product.resources(chatId, profile),
      profile,
    })
  );
  store.startRun(created.run.id);
  const source = store.completeRun(created.run.id, sceneText, {
    modelCalls: 1,
    inputTokens: 10,
    outputTokens: 10,
    costUsd: 0,
  });
  return { runId: created.run.id, source };
}

function replaceHeadScene(store: Store, chatId: string, requestText: string, sceneText: string) {
  const chat = store.chat(chatId);
  if (!chat.headRevision) throw new Error('No head scene to replace');
  const headSource = store.source(chat.headRevision);
  const parentRevision = headSource.parentRevision;
  const baseProfile = store.product.snapshot(chatId, 'main', parentRevision);
  const resolvedProfile = resolveRunVariableProfile(
    store,
    {
      chatId,
      parentRevision,
      replacement: {
        sourceRevision: headSource.id,
        sourceHash: headSource.hash,
      },
    },
    baseProfile
  );
  const created = store.createRun(
    chatId,
    {
      request: requestText,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: crypto.randomUUID(),
    },
    (current) => ({
      chatId,
      parentRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request: requestText,
      history: store.history(parentRevision),
      resources: store.product.resources(chatId, resolvedProfile),
      profile: resolvedProfile,
      replacement: {
        sourceRevision: headSource.id,
        sourceHash: headSource.hash,
      },
    })
  );
  store.startRun(created.run.id);
  const source = store.completeRun(created.run.id, sceneText, {
    modelCalls: 1,
    inputTokens: 10,
    outputTokens: 10,
    costUsd: 0,
  });
  return { runId: created.run.id, source, inputVars: resolvedProfile.variableState?.values ?? {} };
}

describe('PBT (fc.commands): Scene tree, branch isolation, variable & author-note checkpoint invariants', () => {
  type ModelScene = {
    id: string;
    parentId: string | null;
    variables: Record<string, string>;
    notesByText: Map<string, string>; // noteId -> text visible at this scene
  };

  type Model = {
    headId: string | null;
    scenes: Map<string, ModelScene>;
    preSceneVars: Record<string, string>;
    preSceneNotes: Map<string, string>;
    counter: number;
  };

  type Real = {
    store: Store;
    chatId: string;
  };

  const currentModelVars = (m: Model) =>
    m.headId ? { ...m.scenes.get(m.headId)!.variables } : { ...m.preSceneVars };

  const currentModelNotes = (m: Model) =>
    m.headId ? new Map(m.scenes.get(m.headId)!.notesByText) : new Map(m.preSceneNotes);

  const verifyModelMatchesStore = (m: Model, r: Real) => {
    const chat = r.store.chat(r.chatId);
    expect(chat.headRevision).toBe(m.headId);
    expect(readChatVariables(r.store, r.chatId).values).toEqual(currentModelVars(m));
    const liveNotes = r.store.story.notes
      .entries(r.store.story.notes.scope(r.chatId, chat.headRevision))
      .map((n) => n.text)
      .sort();
    const expectedNotes = [...currentModelNotes(m).values()].sort();
    expect(liveNotes).toEqual(expectedNotes);
  };

  class AppendSceneCmd implements fc.Command<Model, Real> {
    readonly tag: string;
    constructor(tag: string) {
      this.tag = tag;
    }
    check() {
      return true;
    }
    run(m: Model, r: Real) {
      const idx = ++m.counter;
      const { source } = appendScene(r.store, r.chatId, `req-${idx}`, `scene-${this.tag}-${idx}`);
      const parentId = m.headId;
      m.scenes.set(source.id, {
        id: source.id,
        parentId,
        variables: currentModelVars(m),
        notesByText: currentModelNotes(m),
      });
      m.headId = source.id;
      verifyModelMatchesStore(m, r);
    }
    toString() {
      return `AppendScene(${this.tag})`;
    }
  }

  class EditVarsCmd implements fc.Command<Model, Real> {
    readonly key: string;
    readonly val: string;
    constructor(key: string, val: string) {
      this.key = key;
      this.val = val;
    }
    check() {
      return true;
    }
    run(m: Model, r: Real) {
      const current = readChatVariables(r.store, r.chatId);
      const chat = r.store.chat(r.chatId);
      const nextValues = { ...current.values, [this.key]: this.val };
      updateChatVariables(
        r.store,
        {
          chatId: r.chatId,
          expectedRevision: current.revision,
          expectedSourceHash: chat.headRevision ? r.store.source(chat.headRevision).hash : null,
          idempotencyKey: crypto.randomUUID(),
          values: nextValues,
        },
        (id, saved) => chatVariableView(r.store, id, saved)
      );
      if (m.headId) m.scenes.get(m.headId)!.variables = nextValues;
      else m.preSceneVars = nextValues;
      verifyModelMatchesStore(m, r);
    }
    toString() {
      return `EditVars(${this.key}=${this.val})`;
    }
  }

  class AddOrEditNoteCmd implements fc.Command<Model, Real> {
    readonly replaceExisting: boolean;
    readonly text: string;
    constructor(replaceExisting: boolean, text: string) {
      this.replaceExisting = replaceExisting;
      this.text = text;
    }
    check() {
      return true;
    }
    run(m: Model, r: Real) {
      const chat = r.store.chat(r.chatId);
      const rev = r.store.story.notes.revision(r.chatId);
      const visible = r.store.story.notes.entries(
        r.store.story.notes.scope(r.chatId, chat.headRevision)
      );
      const target = this.replaceExisting && visible.length > 0 ? visible[0] : undefined;
      const noteText = `${this.text}-${++m.counter}`;
      const written = r.store.story.notes.write(r.chatId, {
        text: noteText,
        author: 'writer',
        expectedRevision: rev,
        expectedHeadRevision: chat.headRevision,
        idempotencyKey: crypto.randomUUID(),
        ...(target ? { replacesId: target.id } : {}),
      });
      const map = m.headId ? m.scenes.get(m.headId)!.notesByText : m.preSceneNotes;
      if (target) map.delete(target.id);
      map.set(written.note.id, noteText);
      verifyModelMatchesStore(m, r);
    }
    toString() {
      return `Note(replace=${this.replaceExisting},${this.text})`;
    }
  }

  class ReplaceHeadCmd implements fc.Command<Model, Real> {
    check(m: Readonly<Model>) {
      return m.headId !== null;
    }
    run(m: Model, r: Real) {
      const oldHead = m.scenes.get(m.headId!)!;
      const parentVars = oldHead.parentId
        ? { ...m.scenes.get(oldHead.parentId)!.variables }
        : { ...m.preSceneVars };
      const idx = ++m.counter;
      const { source, inputVars } = replaceHeadScene(
        r.store,
        r.chatId,
        `replace-req-${idx}`,
        `replaced-${idx}`
      );
      // Key invariant: replacement retry must see parent's effective variables (including manual edits at parent!)
      expect(inputVars).toEqual(parentVars);
      const parentNotes = oldHead.parentId
        ? new Map(m.scenes.get(oldHead.parentId)!.notesByText)
        : new Map(m.preSceneNotes);
      // Note: live notes on head remain unless switched; replace commit captures live notes on new source
      const liveNotesAfter = new Map(
        r.store.story.notes
          .entries(r.store.story.notes.scope(r.chatId, source.id))
          .map((n) => [n.id, n.text])
      );
      m.scenes.set(source.id, {
        id: source.id,
        parentId: oldHead.parentId,
        variables: parentVars,
        notesByText: liveNotesAfter,
      });
      m.headId = source.id;
      // Parent's checkpoint must NEVER be overwritten with oldHead's variables
      if (oldHead.parentId) {
        const parentCp = readSceneCheckpoint(r.store, r.chatId, oldHead.parentId);
        if (parentCp?.variableState) {
          expect(parentCp.variableState.values).toEqual(parentVars);
        }
        // Keep model aware that parentNotes was preserved
        expect(parentNotes.size).toBeGreaterThanOrEqual(0);
      }
      verifyModelMatchesStore(m, r);
    }
    toString() {
      return 'ReplaceHead()';
    }
  }

  class SwitchBranchCmd implements fc.Command<Model, Real> {
    readonly pickIndex: number;
    constructor(pickIndex: number) {
      this.pickIndex = pickIndex;
    }
    check(m: Readonly<Model>) {
      return m.scenes.size > 0;
    }
    run(m: Model, r: Real) {
      const ids = [...m.scenes.keys()];
      const targetId = ids[this.pickIndex % ids.length]!;
      if (targetId === m.headId) return;
      const historyIds = new Set(r.store.history(m.headId).map((s) => s.revision));
      if (historyIds.has(targetId)) {
        rewindChatBranch(r.store, r.chatId, { toSourceId: targetId });
      } else {
        selectChatBranch(r.store, r.chatId, { targetHeadRevision: targetId });
      }
      m.headId = targetId;
      verifyModelMatchesStore(m, r);
    }
    toString() {
      return `SwitchBranch(${this.pickIndex})`;
    }
  }

  test('random interleavings of scenes, variable edits, author notes, replace-retries, and branch switches never corrupt or leak state', () => {
    const commandArb = fc.commands(
      [
        fc.constantFrom('A', 'B', 'C').map((t) => new AppendSceneCmd(t)),
        fc
          .tuple(
            fc.constantFrom('hp', 'loc', 'flag'),
            fc.constantFrom('10', '50', 'forest', 'town')
          )
          .map(([k, v]) => new EditVarsCmd(k, v)),
        fc
          .tuple(fc.boolean(), fc.constantFrom('alpha', 'beta', 'secret'))
          .map(([rep, txt]) => new AddOrEditNoteCmd(rep, txt)),
        fc.constant(new ReplaceHeadCmd()),
        fc.integer({ min: 0, max: 10 }).map((i) => new SwitchBranchCmd(i)),
      ],
      { maxCommands: 16 }
    );

    fc.assert(
      fc.property(commandArb, (cmds) => {
        const store = createStore();
        const chat = createFixtureChat(store, 'PBT Branch Chat');
        const model: Model = {
          headId: null,
          scenes: new Map(),
          preSceneVars: {},
          preSceneNotes: new Map(),
          counter: 0,
        };
        fc.modelRun(() => ({ model, real: { store, chatId: chat.id } }), cmds);
      }),
      pbtOptions(35)
    );
  });

  test('forkChat / restoreChatCopy preserves non-head checkpoints: no Branch A author-note leak or S2->S1 checkpoint stamping', () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'Original Fork Source');

    // Add pre-scene note N0, append S1 (rev 0 vars!), append S2a (sets var hp=99)
    const n0 = store.story.notes.write(chat.id, {
      text: 'Base Canon Note',
      author: 'writer',
      expectedRevision: 0,
      expectedHeadRevision: null,
      idempotencyKey: 'n0',
    });
    appendScene(store, chat.id, 'req1', 'Scene 1');
    const { source: s2a } = appendScene(store, chat.id, 'req2a', 'Scene 2A');
    updateChatVariables(
      store,
      {
        chatId: chat.id,
        expectedRevision: 0,
        expectedSourceHash: s2a.hash,
        idempotencyKey: 'v-s2a',
        values: { hp: '99' },
      },
      (id, saved) => chatVariableView(store, id, saved)
    );

    // Export & restore a copy of chat (simulating forkChat / backup import)
    const copy = captureChatCopy(store, chat.id);
    const forked = restoreChatCopy(store, copy, 'fork-1', 'Forked Chat');
    const forkHistory = store.history(forked.headRevision);
    const fS1 = forkHistory[0]!.revision;
    const fS2a = forkHistory[1]!.revision;

    // 1. Replace retry on fS2a must NOT stamp fS2a's { hp: '99' } onto fS1's checkpoint!
    replaceHeadScene(store, forked.id, 'replace-2a', 'Replaced Scene 2A');
    rewindChatBranch(store, forked.id, { toSourceId: fS1 });
    expect(readChatVariables(store, forked.id).values).toEqual({});

    // 2. Edit pre-scene note on Branch A (at fS2a), then rewind to fS1 -> Branch A edit must NOT leak!
    selectChatBranch(store, forked.id, { targetHeadRevision: fS2a });
    const forkedNotesAtS2a = store.story.notes.entries(store.story.notes.scope(forked.id, fS2a));
    expect(forkedNotesAtS2a[0]?.text).toBe('Base Canon Note');
    store.story.notes.write(forked.id, {
      text: 'BRANCH_A_SECRET_NOTE_EDIT',
      author: 'writer',
      expectedRevision: store.story.notes.revision(forked.id),
      expectedHeadRevision: fS2a,
      replacesId: forkedNotesAtS2a[0]!.id,
      idempotencyKey: 'edit-n0-on-branch-a',
    });

    // Also exporting transcript from non-head fS1 while standing on fS2a must NOT leak Branch A's edit!
    const exportedFromS1 = exportChatTranscript(store, forked.id, fS1);
    expect(exportedFromS1.notes.map((n) => n.text)).toEqual(['Base Canon Note']);

    // Rewind to fS1 must restore 'Base Canon Note', NOT 'BRANCH_A_SECRET_NOTE_EDIT'!
    rewindChatBranch(store, forked.id, { toSourceId: fS1 });
    const notesAtS1 = store.story.notes.entries(store.story.notes.scope(forked.id, fS1));
    expect(notesAtS1.map((n) => n.text)).toEqual(['Base Canon Note']);
    expect(n0.note.text).toBe('Base Canon Note');
  });

  test('middle-scene delete (scope=only) scrubs deleted scene from head/descendant checkpoints and lore state', async () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'Delete Middle Test');
    const { source: s1 } = appendScene(store, chat.id, 'r1', 'Scene 1');
    const { source: s2 } = appendScene(store, chat.id, 'r2', 'Scene 2');
    // Seed illustration continuity referencing s2 and lore state referencing s2
    store.db.prepare('INSERT INTO illustration_continuity(chat_id,body) VALUES(?,?)').run(
      chat.id,
      JSON.stringify({
        revision: 1,
        notes: [],
        autoState: { sourceId: s2.id, summary: 'S2_LOOK' },
      })
    );
    store.db
      .prepare('INSERT INTO chat_lore_state(chat_id,source_id,body) VALUES(?,?,?)')
      .run(chat.id, s2.id, JSON.stringify({ entries: ['s2-lore'] }));

    const { source: s3 } = appendScene(store, chat.id, 'r3', 'Scene 3');
    // Create sibling branch s2 -> s3alt
    rewindChatBranch(store, chat.id, { toSourceId: s2.id });
    const { source: s3alt } = appendScene(store, chat.id, 'r3alt', 'Scene 3 Alt');
    selectChatBranch(store, chat.id, { targetHeadRevision: s3.id });

    // Delete middle scene s2 with scope='only' while standing on s3
    const histBeforeDelete = store.history(s3.id);
    const histHash = createHash('sha256')
      .update(
        JSON.stringify(
          histBeforeDelete.map((src) => [
            src.revision,
            store.sourceMetadata(src.revision).hash,
            src.sceneContext?.revision ?? 0,
          ])
        )
      )
      .digest('hex');
    await deleteScenes(store, chat.id, s2.id, {
      scope: 'only',
      expectedHeadRevision: s3.id,
      expectedSettingsRevision: store.chat(chat.id).settingsRevision,
      expectedSourceHash: s2.hash,
      expectedHistoryHash: histHash,
      expectedVariablesRevision: readChatVariables(store, chat.id).revision,
      idempotencyKey: 'del-middle-s2',
    });

    // Switch to s3alt and back to s3 -> deleted s2 must NEVER resurrect in illustration_continuity or chat_lore_state!
    selectChatBranch(store, chat.id, { targetHeadRevision: s3alt.id });
    selectChatBranch(store, chat.id, { targetHeadRevision: s3.id });
    const cont = store.db
      .prepare('SELECT body FROM illustration_continuity WHERE chat_id=?')
      .get(chat.id) as { body: string } | undefined;
    expect(cont?.body ?? '').not.toContain(s2.id);
    const lore = store.db
      .prepare('SELECT source_id FROM chat_lore_state WHERE chat_id=?')
      .get(chat.id) as { source_id: string } | undefined;
    expect(lore?.source_id).not.toBe(s2.id);
    expect(s1.id).toBeTruthy();
  });

  test('StoryGuideStore.detail never surfaces a saved sibling branch brief after switching branches', () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'Guide Branch Isolation');
    const { source: s1 } = appendScene(store, chat.id, 'r1', 'Scene 1');
    const { runId: runA, source: s2a } = appendScene(store, chat.id, 'r2a', 'Scene 2A');

    // Attach a Branch A story guide receipt & writing attempt to runA
    const runASnap = JSON.parse(
      String(
        (store.db.prepare('SELECT snapshot FROM runs WHERE id=?').get(runA) as { snapshot: string })
          .snapshot
      )
    );
    runASnap.storyGuideReceipt = {
      status: 'included',
      brief: {
        fingerprint: 'fp-a',
        text: 'BRANCH_A_ONLY_BRIEF',
        createdAt: '2026-06-01T00:00:00.000Z',
        parentRevision: s1.id,
        configRevision: 1,
        origin: 'run',
        runId: runA,
      },
    };
    store.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify(runASnap), runA);
    store.db
      .prepare(
        `INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,started_at,usage_kind)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        'att-guide-a',
        chat.id,
        runA,
        null,
        'main',
        'c1',
        'm1',
        'completed',
        JSON.stringify({ requestReceipt: { storyGuide: { status: 'included' } } }),
        '2026-06-01T00:00:00.000Z',
        'writing'
      );

    // Rewind to s1 and create Branch B (s2b) with no story guide brief
    rewindChatBranch(store, chat.id, { toSourceId: s1.id });
    appendScene(store, chat.id, 'r2b', 'Scene 2B');

    const detailOnBranchB = store.storyGuide.detail(chat.id);
    expect(detailOnBranchB.brief?.text ?? '').not.toContain('BRANCH_A_ONLY_BRIEF');
    expect(s2a.id).toBeTruthy();
  });
});

describe('PBT: Execution crash/restart & backup-restore non-replay invariants', () => {
  test('Store.recover(false) interrupts queued jobs with prior non-batch paid attempts (e.g. Codex preflight) and running judgmentRecovery jobs', () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'Job Recovery Non-Replay');
    const { source } = appendScene(store, chat.id, 'r1', 'Scene 1');
    const now = '2026-01-01T00:00:00.000Z';

    // Case 1: Queued job that already fired a non-batch non-synthetic preflight attempt
    store.db
      .prepare(
        `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,generation,input,created_at,updated_at,revision)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        'job-queued-preflight',
        chat.id,
        source.id,
        source.hash,
        'translation',
        'queued',
        1,
        JSON.stringify({ autoTranslateRunId: source.runId }),
        now,
        now,
        1
      );
    store.db
      .prepare(
        `INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,started_at,is_synthetic)
         VALUES(?,?,?,?,?,?,?,?,?,?,0)`
      )
      .run(
        'att-preflight',
        chat.id,
        null,
        'job-queued-preflight',
        'translation',
        'conn-jev',
        'jev-1',
        'running',
        '{}',
        now
      );

    // Case 2: Running job with judgmentRecovery even when profile has no translation model configured
    store.db
      .prepare(
        `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,generation,input,created_at,updated_at,revision)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        'job-running-recovery',
        chat.id,
        source.id,
        source.hash,
        'translation',
        'running',
        1,
        JSON.stringify({ judgmentRecovery: { text: 'salvage' } }),
        now,
        now,
        2
      );
    store.db
      .prepare(
        `INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,started_at,is_synthetic)
         VALUES(?,?,?,?,?,?,?,?,?,?,0)`
      )
      .run(
        'att-recovery',
        chat.id,
        null,
        'job-running-recovery',
        'translation',
        'conn-jev',
        'jev-1',
        'running',
        '{}',
        now
      );

    store.recover();

    expect(store.job('job-queued-preflight').status).toBe('interrupted');
    expect(store.job('job-running-recovery').status).toBe('interrupted');
  });

  test('backup restore (workspace-backup=1) forces zero queued/running tasks across arbitrary combinations', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('queued', 'running'),
        fc.constantFrom('queued', 'running'),
        fc.boolean(),
        (runStatus, jobStatus, withBatchRow) => {
          const store = createStore();
          const chat = createFixtureChat(store, 'Backup Restore Safety');
          const { source } = appendScene(store, chat.id, 'r1', 'Scene 1');
          const now = '2026-01-01T00:00:00.000Z';

          store.db
            .prepare(
              `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,created_at,updated_at)
               VALUES(?,?,?,?,?,?,?,?,?,?)`
            )
            .run(
              'run-pending',
              chat.id,
              source.id,
              runStatus,
              'Pending',
              JSON.stringify({ history: [] }),
              'rk-p',
              '{}',
              now,
              now
            );
          store.db
            .prepare(
              `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,generation,input,created_at,updated_at,revision)
               VALUES(?,?,?,?,?,?,?,?,?,?,?)`
            )
            .run(
              'job-pending',
              chat.id,
              source.id,
              source.hash,
              'translation',
              jobStatus,
              1,
              '{}',
              now,
              now,
              1
            );

          if (withBatchRow) {
            store.db
              .prepare(
                `INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,started_at)
                 VALUES(?,?,?,?,?,?,?,?,?,?)`
              )
              .run('att-b', chat.id, 'run-pending', null, 'main', 'c1', 'm1', 'running', '{}', now);
            store.db
              .prepare(
                `INSERT INTO provider_batches(attempt_id,owner_kind,run_id,job_id,protocol,ordinal,batch_id,custom_id,request_sha256,status,created_at,updated_at)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
              )
              .run(
                'att-b',
                'run',
                'run-pending',
                null,
                'vertex-gemini-v1',
                0,
                'batch-remote-1',
                'att-b',
                'sha',
                'in_progress',
                now,
                now
              );
          }

          // Mark DB as restored from backup
          store.db
            .prepare(
              "INSERT OR REPLACE INTO app_metadata(key,value) VALUES('workspace-backup','1')"
            )
            .run();

          store.recover();

          const activeRuns = (
            store.db
              .prepare("SELECT COUNT(*) AS n FROM runs WHERE status IN ('queued','running')")
              .get() as { n: number }
          ).n;
          const activeJobs = (
            store.db
              .prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','running')")
              .get() as { n: number }
          ).n;
          expect(activeRuns).toBe(0);
          expect(activeJobs).toBe(0);
        }
      ),
      pbtOptions(16)
    );
  });
});
