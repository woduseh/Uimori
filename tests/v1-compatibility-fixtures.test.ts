import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, test } from 'vitest';
import {
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  type NativeWorkContent,
} from '../core/content-model.js';
import { sha256Hex } from '../core/sha256.js';
import { WORK_SCRIPT_HOST_API_VERSION } from '../core/work-script-types.js';
import {
  exportChatBackupArchive,
  importChatBackupArchiveRequest,
} from '../server/chat/chat-backup.js';
import { listBookmarks } from '../server/chat/reading-state.js';
import { sceneTitles } from '../server/chat/scene-titles.js';
import {
  readSceneCheckpoint,
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointRow,
} from '../server/chat/scene-tree.js';
import { databaseBackupStream } from '../server/db/database-backup.js';
import { DATABASE_SCHEMA_VERSION } from '../server/db/database-schema.js';
import { restoreBackup } from '../server/db/restore-backup.js';
import { readStoredRunSnapshot } from '../server/execution/run-projections.js';
import { DEFAULT_READ_FIT } from '../server/helper/helper-read-fit.js';
import { readHelperResource } from '../server/helper/helper-resource-reading.js';
import { readImage } from '../server/illustration/image-storage.js';
import { readNarrativeGraph } from '../server/library/narrative-graph-store.js';
import {
  applyNativeArchive,
  exportNativeArchive,
  prepareNativeArchive,
} from '../server/library/native-transfer-archive.js';
import { readMediaBlob } from '../server/library/package-media.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { Store } from '../server/store.js';
import {
  compileAndInspectWorkScripts,
  runWorkScriptActionHook,
  runWorkScriptProjectContext,
  runWorkScriptRenderOpening,
  runWorkScriptRenderView,
} from '../server/work-scripts/work-script-runtime.js';

const FIXTURE_DIR = join(process.cwd(), 'fixtures', 'compatibility', 'v1.0.0');
const EXPECTED = JSON.parse(readFileSync(join(FIXTURE_DIR, 'expected.json'), 'utf8')) as {
  baselineVersion: string;
  schemaVersion: number;
  nativeWork: {
    title: string;
    moduleTitle: string;
    personaTitle: string;
    transferVersion: number;
    scriptHooks: string[];
    entitySlugs: string[];
    epistemicSlugs: string[];
    imageSha256: string;
    fontSha256: string;
  };
  risuCard: {
    title: string;
    transferVersion: number;
  };
  chat: {
    title: string;
    sceneCount: number;
    scene1Text: string;
    scene2Text: string;
    scene1Title: string;
    bookmarkLabel: string;
    ledgerClaimId: string;
    rootWorkStateClues: number;
    scene1WorkStateClues: number;
    scene2ReadScopeMode: string;
  };
};

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempDir(prefix = 'uimori-v1-compat-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

function createEmptyStore(): { dir: string; store: Store } {
  const dir = createTempDir();
  const store = new Store(join(dir, 'uimori.sqlite'));
  stores.push(store);
  return { dir, store };
}

async function collectStream(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function stageArchiveUpload(store: Store, bytes: Buffer): string {
  const uploadId = randomBytes(16).toString('hex');
  const dir = uploadDirectory(store.path);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${uploadId}.bin`), bytes);
  return uploadId;
}

describe('v1.0.0 permanent compatibility fixtures', () => {
  test('restores frozen v1.0.0 workspace backup, executes zero-cost previews, edits, re-exports, and re-restores cleanly', async () => {
    const tempDir = createTempDir('uimori-v1-ws-restore-');
    const sqliteInput = join(tempDir, 'v1-workspace.sqlite');
    writeFileSync(
      sqliteInput,
      gunzipSync(readFileSync(join(FIXTURE_DIR, 'workspace-backup.db.gz')))
    );

    const restoredDir = join(tempDir, 'restored');
    const restoredMeta = await restoreBackup(sqliteInput, restoredDir);
    expect(restoredMeta.schema).toBe(EXPECTED.schemaVersion);
    expect(DATABASE_SCHEMA_VERSION).toBeGreaterThanOrEqual(restoredMeta.schema);

    const store = new Store(restoredMeta.file);
    stores.push(store);

    // 1. Verify library contents (Native Work, Module, Persona, Legacy Risu card)
    const contents = store.product.all('content');
    const workContent = contents.find(
      (item): item is NativeWorkContent =>
        isNativeWorkContent(item) && item.title === EXPECTED.nativeWork.title
    );
    expect(workContent).toBeDefined();
    // This work stored only the auto-filled v1.0.0 novel defaults.
    expect(workContent!.work).not.toHaveProperty('defaultPolicy');
    expect(workContent!.work).not.toHaveProperty('policyInheritance');
    expect(workContent!.work).not.toHaveProperty('policy');
    expect(
      contents.some(
        (item) => isNativeModuleContent(item) && item.title === EXPECTED.nativeWork.moduleTitle
      )
    ).toBe(true);
    expect(
      contents.some(
        (item) => isNativePersonaContent(item) && item.title === EXPECTED.nativeWork.personaTitle
      )
    ).toBe(true);
    expect(
      contents.some((item) => isLegacyRisuContent(item) && item.title === EXPECTED.risuCard.title)
    ).toBe(true);

    // 2. Verify binary media integrity (image + WOFF2 font)
    const restoredImg = readImage(store.db, EXPECTED.nativeWork.imageSha256);
    expect(sha256Hex(restoredImg.bytes)).toBe(EXPECTED.nativeWork.imageSha256);
    const restoredFont = readMediaBlob(store.db, EXPECTED.nativeWork.fontSha256);
    expect(restoredFont.hash).toBe(EXPECTED.nativeWork.fontSha256);

    // 3. Verify Narrative Graph parity
    const graph = readNarrativeGraph(store.db, workContent!.id);
    expect(graph.entities.map((e) => e.slug).sort()).toEqual(
      [...EXPECTED.nativeWork.entitySlugs].sort()
    );
    expect(graph.epistemics.map((ep) => ep.slug)).toEqual(EXPECTED.nativeWork.epistemicSlugs);
    expect(graph.relations).toHaveLength(1);
    expect(graph.voiceSeeds).toHaveLength(1);

    // 4. Verify chat prose, checkpoints, titles, bookmarks, ledger, and flashback readScope
    const chats = store.chats();
    const chat = chats.find((c) => c.title === EXPECTED.chat.title);
    expect(chat).toBeDefined();
    const history = store.history(chat!.headRevision);
    expect(history).toHaveLength(EXPECTED.chat.sceneCount);
    expect(history[1]!.text).toBe(EXPECTED.chat.scene1Text);
    expect(history[2]!.text).toBe(EXPECTED.chat.scene2Text);

    const rootCp = readSceneCheckpoint(store, chat!.id, ROOT_SCENE_CHECKPOINT_ID);
    expect(rootCp?.workState?.clues).toBe(EXPECTED.chat.rootWorkStateClues);
    expect(rootCp?.workState?.evidencePreview).toBe(
      `/api/package-image-blobs/${EXPECTED.nativeWork.imageSha256}`
    );

    const scene1Cp = readSceneCheckpoint(store, chat!.id, history[1]!.revision);
    expect(scene1Cp?.workState?.clues).toBe(EXPECTED.chat.scene1WorkStateClues);
    expect(sceneTitles(store, chat!.id).get(history[1]!.revision)).toBe(EXPECTED.chat.scene1Title);
    expect(
      listBookmarks(store, chat!.id).some((b) => b.title === EXPECTED.chat.bookmarkLabel)
    ).toBe(true);
    const ledgerEvents = store.narrativeLedger.listAncestryEvents(chat!.id, chat!.headRevision);
    expect(ledgerEvents.some((ev) => ev.claimId === EXPECTED.chat.ledgerClaimId)).toBe(true);

    const scene2Source = store.source(history[2]!.revision);
    expect(readStoredRunSnapshot(store, scene2Source.runId!).readScope?.mode).toBe(
      EXPECTED.chat.scene2ReadScopeMode
    );

    // 5. Execute zero-cost previews & Work Script contract checks (zero paid LLM calls)
    const inspected = await compileAndInspectWorkScripts(workContent!.work.scripts!);
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(inspected.hooks.sort()).toEqual([...EXPECTED.nativeWork.scriptHooks].sort());
    }
    const actionOutcome = await runWorkScriptActionHook(store, {
      content: workContent!,
      chatId: chat!.id,
      sourceId: history[1]!.revision,
      actionName: 'add-clue',
      workState: rootCp!.workState!,
      workControls: rootCp!.workControls ?? null,
      canChangeOpening: false,
      openingId: 'harbor-arrival',
      openingTitle: '안개 낀 부두 도착',
      userName: '기록관 에드워드',
      sceneCount: history.length,
      turnNumber: 2,
    });
    expect(actionOutcome.ok).toBe(true);
    if (actionOutcome.ok) {
      expect(actionOutcome.nextState.clues).toBe(2);
      expect(actionOutcome.nextState.lastHostApi).toBe(WORK_SCRIPT_HOST_API_VERSION);
      expect('transientHint' in actionOutcome.nextState).toBe(false);
    }

    const viewOutcome = await runWorkScriptRenderView(store, {
      content: workContent!,
      tag: 'clue-hud',
      placement: 'stage',
      props: {},
      slots: {},
      workState: { clues: 2 },
      workControls: {},
      openingId: 'harbor-arrival',
      openingTitle: '안개 낀 부두 도착',
      userName: '기록관 에드워드',
      sceneCount: history.length,
      turnNumber: 2,
      allowBotAssets: true,
    });
    expect(viewOutcome.ok).toBe(true);
    if (viewOutcome.ok) expect(viewOutcome.html).toContain(`[${WORK_SCRIPT_HOST_API_VERSION}]`);

    const contextOutcome = await runWorkScriptProjectContext(store, {
      content: workContent!,
      chatId: chat!.id,
      sourceId: chat!.headRevision,
      workState: { clues: 2 },
      workControls: null,
      requestText: '다음 단서를 찾는다.',
      turnNumber: 3,
      sceneCount: history.length,
      userName: '기록관 에드워드',
      openingId: 'harbor-arrival',
      openingTitle: '안개 낀 부두 도착',
      recentTurns: [],
      allowBotAssets: true,
    });
    expect(contextOutcome.ok).toBe(true);
    expect(contextOutcome.briefingMd).toContain(WORK_SCRIPT_HOST_API_VERSION);

    const previewOpening = await runWorkScriptRenderOpening(store, {
      content: workContent!,
      opening: workContent!.work.openings[0]!,
      mode: 'preview',
    });
    expect(previewOpening.usedScript).toBe(true);
    expect(previewOpening.textMd).toContain(`host:${WORK_SCRIPT_HOST_API_VERSION}`);
    expect(previewOpening.statePatch).toBeUndefined();

    // Verify RFC 6901 JSON Pointer read on nested script module `lib/helper.js`
    const helperRead = readHelperResource(
      store,
      'content',
      workContent!.id,
      { path: '/work/scripts/modules/lib~1helper.js/source' },
      DEFAULT_READ_FIT
    ) as Record<string, unknown>;
    expect(String(helperRead.text)).toContain('formatBadge');

    // 6. Edit restored workspace -> Re-export -> Re-restore into brand-new empty workspace
    writeSceneCheckpointRow(store, chat!.id, ROOT_SCENE_CHECKPOINT_ID, {
      ...rootCp!,
      workState: { ...rootCp!.workState, clues: 99 },
      workStateRevision: (rootCp?.workStateRevision ?? 0) + 1,
      capturedAt: new Date().toISOString(),
    });
    const reexportedSqlite = await collectStream(await databaseBackupStream(store));
    const reexportedPath = join(tempDir, 'reexported.sqlite');
    writeFileSync(reexportedPath, reexportedSqlite);
    const reRestoredMeta = await restoreBackup(reexportedPath, join(tempDir, 're-restored'));
    const reRestoredStore = new Store(reRestoredMeta.file);
    stores.push(reRestoredStore);

    const reRestoredChat = reRestoredStore.chats().find((c) => c.title === EXPECTED.chat.title);
    expect(reRestoredChat).toBeDefined();
    expect(
      readSceneCheckpoint(reRestoredStore, reRestoredChat!.id, ROOT_SCENE_CHECKPOINT_ID)?.workState
        ?.clues
    ).toBe(99);
    expect(sha256Hex(readImage(reRestoredStore.db, EXPECTED.nativeWork.imageSha256).bytes)).toBe(
      EXPECTED.nativeWork.imageSha256
    );
    expect(readMediaBlob(reRestoredStore.db, EXPECTED.nativeWork.fontSha256).hash).toBe(
      EXPECTED.nativeWork.fontSha256
    );
  });

  test('imports frozen v1.0.0 .uimori (v9 native + v1 Risu) bundles into empty workspaces and round-trips cleanly', async () => {
    const { store: dst } = createEmptyStore();

    // 1. Native v9 bundle (Work + Module + Persona + Graph + PNG + WOFF2)
    const nativeZipBytes = readFileSync(join(FIXTURE_DIR, 'native-work-bundle.uimori'));
    const nativePrepared = await prepareNativeArchive(
      dst,
      stageArchiveUpload(dst, nativeZipBytes),
      'resources'
    );
    const nativeReceipt = applyNativeArchive(dst, {
      preparedId: nativePrepared.preparedId,
      digest: nativePrepared.digest,
      idempotencyKey: `compat-native-${randomUUID()}`,
    });
    expect(nativeReceipt.created).toBe(true);

    const importedWork = dst.product
      .all('content')
      .find(
        (item): item is NativeWorkContent =>
          isNativeWorkContent(item) && item.title === EXPECTED.nativeWork.title
      );
    expect(importedWork).toBeDefined();
    expect(importedWork!.work.modules).toHaveLength(1);
    expect(readNarrativeGraph(dst.db, importedWork!.id).entities).toHaveLength(2);
    expect(readMediaBlob(dst.db, EXPECTED.nativeWork.fontSha256).hash).toBe(
      EXPECTED.nativeWork.fontSha256
    );

    // Re-export imported Native Work and re-import into a second empty workspace
    const reBundle = captureResourceBundle(
      dst,
      [{ kind: 'content', id: importedWork!.id }],
      'preserve'
    );
    expect(reBundle.version).toBe(EXPECTED.nativeWork.transferVersion);
    const reZip = await collectStream(exportNativeArchive(dst, reBundle));
    const { store: dst2 } = createEmptyStore();
    const rePrepared = await prepareNativeArchive(
      dst2,
      stageArchiveUpload(dst2, reZip),
      'resources'
    );
    const reReceipt = applyNativeArchive(dst2, {
      preparedId: rePrepared.preparedId,
      digest: rePrepared.digest,
      idempotencyKey: `compat-native-reimport-${randomUUID()}`,
    });
    expect(reReceipt.created).toBe(true);
    expect(
      dst2.product
        .all('content')
        .some((item) => isNativeWorkContent(item) && item.title === EXPECTED.nativeWork.title)
    ).toBe(true);

    // 2. Legacy Risu v1 bundle (import + re-export + re-import into a fresh workspace)
    const { store: risuDst } = createEmptyStore();
    const risuZipBytes = readFileSync(join(FIXTURE_DIR, 'risu-card-bundle.uimori'));
    const risuPrepared = await prepareNativeArchive(
      risuDst,
      stageArchiveUpload(risuDst, risuZipBytes),
      'resources'
    );
    const risuReceipt = applyNativeArchive(risuDst, {
      preparedId: risuPrepared.preparedId,
      digest: risuPrepared.digest,
      idempotencyKey: `compat-risu-${randomUUID()}`,
    });
    expect(risuReceipt.created).toBe(true);
    const importedRisu = risuDst.product
      .all('content')
      .find((item) => isLegacyRisuContent(item) && item.title === EXPECTED.risuCard.title);
    expect(importedRisu).toBeDefined();

    const reRisuBundle = captureResourceBundle(
      risuDst,
      [{ kind: 'content', id: importedRisu!.id }],
      'preserve'
    );
    expect(reRisuBundle.version).toBe(EXPECTED.risuCard.transferVersion);
    const reRisuZip = await collectStream(exportNativeArchive(risuDst, reRisuBundle));
    const { store: risuDst2 } = createEmptyStore();
    const reRisuPrepared = await prepareNativeArchive(
      risuDst2,
      stageArchiveUpload(risuDst2, reRisuZip),
      'resources'
    );
    const reRisuReceipt = applyNativeArchive(risuDst2, {
      preparedId: reRisuPrepared.preparedId,
      digest: reRisuPrepared.digest,
      idempotencyKey: `compat-risu-reimport-${randomUUID()}`,
    });
    expect(reRisuReceipt.created).toBe(true);
    expect(
      risuDst2.product
        .all('content')
        .some((item) => isLegacyRisuContent(item) && item.title === EXPECTED.risuCard.title)
    ).toBe(true);
  });

  test('imports frozen v1.0.0 .chat.uimori archive into an empty workspace with state image, ledger, and flashback scope intact', async () => {
    const { store: dst } = createEmptyStore();
    const chatZipBytes = readFileSync(join(FIXTURE_DIR, 'native-chat-backup.chat.uimori'));
    const prepared = await prepareNativeArchive(dst, stageArchiveUpload(dst, chatZipBytes), 'chat');
    const imported = importChatBackupArchiveRequest(dst, {
      preparedId: prepared.preparedId,
      digest: prepared.digest,
      idempotencyKey: `compat-chat-${randomUUID()}`,
    });
    expect(imported.created).toBe(true);

    const history = dst.history(imported.chat.headRevision);
    expect(history).toHaveLength(EXPECTED.chat.sceneCount);
    expect(history[1]!.text).toBe(EXPECTED.chat.scene1Text);
    expect(history[2]!.text).toBe(EXPECTED.chat.scene2Text);

    // Root workState image ref is remapped to the imported (WebP-normalized) image blob and readable!
    const rootCp = readSceneCheckpoint(dst, imported.chat.id, ROOT_SCENE_CHECKPOINT_ID);
    expect(rootCp?.workState?.clues).toBe(EXPECTED.chat.rootWorkStateClues);
    const remappedUrl = String(rootCp?.workState?.evidencePreview ?? '');
    const hashMatch = /^\/api\/package-image-blobs\/([a-f0-9]{64})$/u.exec(remappedUrl);
    expect(hashMatch).not.toBeNull();
    expect(readImage(dst.db, hashMatch![1]!).bytes.byteLength).toBeGreaterThan(0);

    // Scene 1 title, bookmark, ledger, and Scene 2 flashback readScope all survive
    expect(sceneTitles(dst, imported.chat.id).get(history[1]!.revision)).toBe(
      EXPECTED.chat.scene1Title
    );
    expect(
      listBookmarks(dst, imported.chat.id).some((b) => b.title === EXPECTED.chat.bookmarkLabel)
    ).toBe(true);
    expect(
      dst.narrativeLedger
        .listAncestryEvents(imported.chat.id, imported.chat.headRevision)
        .some((ev) => ev.claimId === EXPECTED.chat.ledgerClaimId)
    ).toBe(true);
    expect(
      readStoredRunSnapshot(dst, dst.source(history[2]!.revision).runId!).readScope?.mode
    ).toBe(EXPECTED.chat.scene2ReadScopeMode);

    // Re-export imported chat backup and verify re-import into another empty workspace
    const reChatZip = await collectStream(exportChatBackupArchive(dst, imported.chat.id));
    const { store: dst2 } = createEmptyStore();
    const prepared2 = await prepareNativeArchive(dst2, stageArchiveUpload(dst2, reChatZip), 'chat');
    const imported2 = importChatBackupArchiveRequest(dst2, {
      preparedId: prepared2.preparedId,
      digest: prepared2.digest,
      idempotencyKey: `compat-chat-roundtrip-${randomUUID()}`,
    });
    expect(imported2.created).toBe(true);
    expect(dst2.history(imported2.chat.headRevision)).toHaveLength(EXPECTED.chat.sceneCount);
  });
});
