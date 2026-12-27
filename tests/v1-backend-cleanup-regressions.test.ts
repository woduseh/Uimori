import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test } from 'vitest';
import { SOURCE_TEXT_MAX_CHARS } from '../core/content-limits.js';
import {
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
  type NativePersonaContent,
} from '../core/content-model.js';
import { createEmptyNativePersona } from '../core/native-persona.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { createChatAsync } from '../server/chat/chat-creation.js';
import { initializeDatabaseSchema } from '../server/db/database-schema.js';
import { createCanonicalSchema } from '../server/db/schema-ddl.js';
import { saveContentWithUnifiedGraph } from '../server/helper/helper-content-save.js';
import { updateNativeContentImageMetadataInTransaction } from '../server/helper/helper-image-metadata.js';
import { saveHelperPalette } from '../server/helper/helper-presentation-tools.js';
import { storeImage } from '../server/illustration/image-storage.js';
import {
  createEntity,
  createEpistemic,
  readNarrativeGraph,
  replaceNarrativeGraphInTransaction,
} from '../server/library/narrative-graph-store.js';
import { undoResource } from '../server/library/resource-service.js';
import { readPalette, savePalette } from '../server/library/themes.js';
import { Store } from '../server/store.js';

const directories: string[] = [];
const stores: Store[] = [];
const rawDbs: DatabaseSync[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const db of rawDbs.splice(0)) db.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function memoryStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v1-cleanup-'));
  directories.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

function seedTinyImage(store: Store): { hash: string; mime: 'image/png' } {
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
    'base64'
  );
  const hash = createHash('sha256').update(bytes).digest('hex');
  storeImage(store.db, { hash, mime: 'image/png', bytes });
  return { hash, mime: 'image/png' };
}

describe('v1 backend cleanup regressions', () => {
  test('renaming an image ID on a native persona preserves entity projection references and undo', () => {
    const store = memoryStore();
    const { hash, mime } = seedTinyImage(store);
    const persona = createEmptyNativePersona();
    persona.images = [
      {
        id: 'portrait-old',
        title: '기존 초상',
        description: '',
        blobHash: hash,
        mime,
        allowedUse: 'both',
      },
    ];
    persona.portraitImageId = 'portrait-old';

    const created = store.product.content({
      kind: 'persona',
      format: NATIVE_PERSONA_FORMAT,
      title: '왓슨 페르소나',
      description: '',
      persona,
    }) as NativePersonaContent;

    createEntity(store, created.id, {
      slug: 'watson',
      kind: 'character',
      name: '존 왓슨',
      projection: {
        illustration: {
          referenceImageId: 'portrait-old',
          outfits: [
            { id: 'coat', name: '외투', promptMd: '울 외투', referenceImageId: 'portrait-old' },
          ],
        },
        storyUi: {
          assetAliases: [{ alias: 'watson-main', imageId: 'portrait-old' }],
        },
      },
    });

    const latest = store.product.available('content', created.id) as NativePersonaContent;
    const saved = store.transaction(() =>
      updateNativeContentImageMetadataInTransaction(store, latest, latest.revision, [
        { imageId: 'portrait-old', newImageId: 'portrait-renamed' },
      ])
    ).saved as NativePersonaContent;

    expect(saved.persona.portraitImageId).toBe('portrait-renamed');
    const renamedGraph = readNarrativeGraph(store.db, created.id);
    expect(renamedGraph.entities[0]!.projection.illustration?.referenceImageId).toBe(
      'portrait-renamed'
    );
    expect(renamedGraph.entities[0]!.projection.illustration?.outfits?.[0]?.referenceImageId).toBe(
      'portrait-renamed'
    );
    expect(renamedGraph.entities[0]!.projection.storyUi?.assetAliases?.[0]?.imageId).toBe(
      'portrait-renamed'
    );

    // Undo restores both the image ID and the entity projection references
    undoResource(store, 'content', created.id, saved.revision);
    const undoneGraph = readNarrativeGraph(store.db, created.id);
    expect(undoneGraph.entities[0]!.projection.illustration?.referenceImageId).toBe('portrait-old');
  });

  test('unified work save validates persona image references against the post-patch image list', () => {
    const store = memoryStore();
    const { hash, mime } = seedTinyImage(store);
    const created = store.product.content({
      kind: 'persona',
      format: NATIVE_PERSONA_FORMAT,
      title: '초기 페르소나',
      description: '',
      persona: createEmptyNativePersona(),
    }) as NativePersonaContent;

    const updatedPersona = createEmptyNativePersona();
    updatedPersona.images = [
      {
        id: 'fresh-portrait',
        title: '새 초상',
        description: '',
        blobHash: hash,
        mime,
        allowedUse: 'both',
      },
    ];

    const result = saveContentWithUnifiedGraph(store, {
      id: created.id,
      expectedRevision: created.revision,
      cleanModel: {
        kind: 'persona',
        format: NATIVE_PERSONA_FORMAT,
        title: '이미지 추가 페르소나',
        description: '',
        persona: updatedPersona,
      },
      graphInput: {
        entities: [
          {
            id: 'ent-1',
            slug: 'narrator',
            kind: 'character',
            name: '화자',
            aliases: [],
            summaryMd: '',
            sceneBriefMd: '',
            canonDetailMd: '',
            voiceProfile: {},
            projection: {
              illustration: { referenceImageId: 'fresh-portrait' },
            },
            sortOrder: 0,
            archived: false,
          },
        ],
        relations: [],
        voiceSeeds: [],
        epistemics: [],
      },
    });

    expect(result.graphCounts.entities).toBe(1);
    const graph = readNarrativeGraph(store.db, created.id);
    expect(graph.entities[0]!.projection.illustration?.referenceImageId).toBe('fresh-portrait');
  });

  test('schema v30->v31 migration propagates SQL errors on chat_turn_frame updates instead of silently advancing version', () => {
    const db = new DatabaseSync(':memory:');
    rawDbs.push(db);
    createCanonicalSchema(db);
    db.prepare("INSERT INTO app_metadata VALUES('format', 'uimori-personal-v1')").run();
    db.exec('PRAGMA user_version=30');
    db.prepare(
      "INSERT INTO chats(id,title,head_revision,settings_revision,settings,created_at) VALUES('c1','Test',NULL,1,'{}','2026-01-01T00:00:00.000Z')"
    ).run();
    db.prepare(
      `INSERT INTO chat_turn_frame(chat_id,head_source_id,defaults_json,direction_json,revision,updated_at)
       VALUES('c1',NULL,'{"autoExtract":true}','',1,'2026-01-01T00:00:00.000Z')`
    ).run();
    db.exec(`
      CREATE TRIGGER fail_frame_update BEFORE UPDATE ON chat_turn_frame
      BEGIN
        SELECT RAISE(ABORT, 'INJECTED_UPDATE_FAILURE');
      END;
    `);

    expect(() => initializeDatabaseSchema(db)).toThrow(/INJECTED_UPDATE_FAILURE/u);
    expect(Number(db.prepare('PRAGMA user_version').get()!.user_version)).toBe(30);
  });

  test('batch graph replacement prunes multiple removed entities and epistemics in a single turn-frame revision bump', async () => {
    const store = memoryStore();
    const work = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '배치 프루닝 작품',
      description: '',
      work: createEmptyNativeWork(),
    });
    const { entity: e1 } = createEntity(store, work.id, {
      slug: 'a',
      kind: 'character',
      name: 'A',
    });
    const { entity: e2 } = createEntity(store, work.id, {
      slug: 'b',
      kind: 'character',
      name: 'B',
    });
    const { entity: e3 } = createEntity(store, work.id, {
      slug: 'c',
      kind: 'character',
      name: 'C',
    });
    const { entity: eKeep } = createEntity(store, work.id, {
      slug: 'keep',
      kind: 'character',
      name: 'Keep',
    });
    const { epistemic: s1 } = createEpistemic(store, work.id, {
      slug: 'sec-1',
      title: '비밀 1',
      truthMd: '진실 1',
    });

    const { chat } = await createChatAsync(store, { title: '프레임 테스트', botId: work.id });
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO chat_turn_frame(chat_id,head_source_id,defaults_json,direction_json,revision,updated_at)
         VALUES(?,NULL,?,?,1,?)`
      )
      .run(
        chat.id,
        JSON.stringify({ defaultPerspective: { focalEntityId: e1.id } }),
        JSON.stringify({
          scope: 'next-generation',
          includeIds: [e1.id, e2.id],
          excludeIds: [e3.id],
          revealAuthorizations: [{ secretId: s1.id, intendedRecipients: [eKeep.id] }],
        }),
        now
      );

    store.transaction(() => {
      replaceNarrativeGraphInTransaction(store, work.id, {
        entities: [
          {
            id: eKeep.id,
            slug: eKeep.slug,
            kind: eKeep.kind,
            name: eKeep.name,
            aliases: [],
            summaryMd: '',
            sceneBriefMd: '',
            canonDetailMd: '',
            voiceProfile: {},
            projection: {},
            sortOrder: 0,
            archived: false,
          },
        ],
        relations: [],
        voiceSeeds: [],
        epistemics: [],
      });
    });

    const frame = store.db
      .prepare(
        'SELECT revision, defaults_json, direction_json FROM chat_turn_frame WHERE chat_id=?'
      )
      .get(chat.id) as { revision: number; defaults_json: string; direction_json: string | null };
    expect(frame.revision).toBe(2);
    expect(JSON.parse(frame.defaults_json)).toEqual({});
    expect(frame.direction_json).toBeNull();
  });

  test('palette updates work without expectedRevision while still enforcing conflict when provided', () => {
    const store = memoryStore();
    const baseColors = {
      bg: '#fbfaf7',
      surface: '#ffffff',
      'surface-raised': '#f4f1ea',
      text: '#1f1d1a',
      muted: '#655f56',
      line: '#dfd8cc',
      accent: '#8a5a32',
      'accent-ink': '#ffffff',
    };
    const created = savePalette(store, {
      title: '테스트 팔레트',
      colors: { light: baseColors, dark: baseColors },
    });

    const updatedWithoutRev = saveHelperPalette(store, {
      id: created.id,
      model: {
        title: '수정된 팔레트',
        colors: { light: baseColors, dark: baseColors },
      },
    });
    expect(updatedWithoutRev.revision).toBe(2);
    expect(readPalette(store, created.id).title).toBe('수정된 팔레트');

    expect(() =>
      saveHelperPalette(store, {
        id: created.id,
        expectedRevision: 1,
        model: {
          title: '오래된 리비전 충돌',
          colors: { light: baseColors, dark: baseColors },
        },
      })
    ).toThrow(/REVISION_CONFLICT/u);
  });

  test('validateContentDryRun matches save when media URL promotion expands premiseMd past SOURCE_TEXT_MAX_CHARS', async () => {
    const store = memoryStore();
    const { hash } = seedTinyImage(store);
    const ownerWork = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '자산 소유 작품',
      description: '',
      work: createEmptyNativeWork(),
    });
    const { chat } = await createChatAsync(store, {
      title: '자산 소유 채팅',
      botId: ownerWork.id,
    });
    store.db
      .prepare('INSERT INTO assets(id,chat_id,body,hash) VALUES(?,?,?,?)')
      .run('a', chat.id, '{}', hash);

    const work = createEmptyNativeWork();
    work.premiseMd = `/api/assets/a ${'x'.repeat(SOURCE_TEXT_MAX_CHARS - '/api/assets/a '.length)}`;
    expect(work.premiseMd.length).toBe(SOURCE_TEXT_MAX_CHARS);

    const payload = {
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '길이 초과 사전검증 테스트',
      description: '',
      work,
    };

    expect(() => store.product.validateContentDryRun(payload)).toThrow(/NATIVE_WORK_PREMISE/u);
    expect(() => store.product.content(payload)).toThrow(/NATIVE_WORK_PREMISE/u);
  });
});
