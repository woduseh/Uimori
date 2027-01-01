import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION } from '../core/chat-backup.js';
import {
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
} from '../core/content-model.js';
import { createEmptyNativeCreativeProgram } from '../core/creative-preset.js';
import { createEmptyNativeModule } from '../core/native-module.js';
import { createEmptyNativePersona } from '../core/native-persona.js';
import {
  NATIVE_ARCHIVE_FORMAT,
  NATIVE_TRANSFER_FORMAT,
  NATIVE_TRANSFER_MAX_VERSION,
  NATIVE_TRANSFER_VERSION,
  NATIVE_TRANSFER_VERSION_V2,
  NATIVE_TRANSFER_VERSION_V3,
  NATIVE_TRANSFER_VERSION_V4,
  NATIVE_TRANSFER_VERSION_V5,
  NATIVE_TRANSFER_VERSION_V6,
  NATIVE_TRANSFER_VERSION_V7,
  NATIVE_TRANSFER_VERSION_V8,
  NATIVE_TRANSFER_VERSION_V9,
} from '../core/native-transfer.js';
import { inspectTransferRequirements } from '../core/native-transfer-requirements.js';
import { validateNativeTransfer } from '../core/native-transfer-validation.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { AppError, asAppError } from '../server/app-errors.js';
import { exportChatBackupArchive } from '../server/chat/chat-backup.js';
import { importCraftedChatArchive } from './fixtures/chat-archive.js';
import { captureChatCopy } from '../server/chat/chat-copy.js';
import { createChatAsync } from '../server/chat/chat-creation.js';
import { prepareNativeArchive } from '../server/library/native-transfer-archive.js';
import { nativeArchiveStream } from '../server/library/native-transfer-archive-codec.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { Store } from '../server/store.js';

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-transfer-version-'));
  directories.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return { dir, store };
}

async function collectStream(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('transfer format version unification & future-version diagnostics', () => {
  test('inspectTransferRequirements matches export versions across v2..v9', () => {
    const { store } = createStore();

    const plainWork = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: 'v2 작품',
      description: '',
      work: createEmptyNativeWork(),
    });
    const b2 = captureResourceBundle(store, [{ kind: 'content', id: plainWork.id }], 'preserve');
    expect(b2.version).toBe(NATIVE_TRANSFER_VERSION_V2);
    expect(inspectTransferRequirements(b2).minimumVersion).toBe(NATIVE_TRANSFER_VERSION_V2);

    const v4Work = createEmptyNativeWork();
    v4Work.defaultOpeningId = null;
    const savedV4 = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: 'v4 작품',
      description: '',
      work: v4Work,
    });
    expect(
      captureResourceBundle(store, [{ kind: 'content', id: savedV4.id }], 'preserve').version
    ).toBe(NATIVE_TRANSFER_VERSION_V4);

    const v5Work = createEmptyNativeWork();
    v5Work.documents = [
      { id: 'doc-1', title: '설정', textMd: '배경', visibility: { kind: 'author-only' } },
    ];
    const savedV5 = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: 'v5 작품',
      description: '',
      work: v5Work,
    });
    expect(
      captureResourceBundle(store, [{ kind: 'content', id: savedV5.id }], 'preserve').version
    ).toBe(NATIVE_TRANSFER_VERSION_V5);

    const v6Work = createEmptyNativeWork();
    v6Work.presentation = { css: { readerCss: '.prose { line-height: 1.8; }' } };
    const savedV6 = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: 'v6 작품',
      description: '',
      work: v6Work,
    });
    expect(
      captureResourceBundle(store, [{ kind: 'content', id: savedV6.id }], 'preserve').version
    ).toBe(NATIVE_TRANSFER_VERSION_V6);

    const v7Work = createEmptyNativeWork();
    v7Work.scripts = { entry: 'main.js', modules: [{ id: 'main.js', source: 'export {};' }] };
    const savedV7 = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: 'v7 작품',
      description: '',
      work: v7Work,
    });
    expect(
      captureResourceBundle(store, [{ kind: 'content', id: savedV7.id }], 'preserve').version
    ).toBe(NATIVE_TRANSFER_VERSION_V7);

    const persona = store.product.content({
      kind: 'persona',
      format: NATIVE_PERSONA_FORMAT,
      title: 'v8 페르소나',
      description: '',
      persona: createEmptyNativePersona(),
    });
    expect(
      captureResourceBundle(store, [{ kind: 'content', id: persona.id }], 'preserve').version
    ).toBe(NATIVE_TRANSFER_VERSION_V8);

    const mod = store.product.content({
      kind: 'module',
      format: NATIVE_MODULE_FORMAT,
      title: 'v8 모듈',
      description: '',
      module: createEmptyNativeModule(),
    });
    const v9Work = createEmptyNativeWork();
    v9Work.modules = [{ id: mod.id, revision: mod.revision }];
    const savedV9 = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: 'v9 모듈 작품',
      description: '',
      work: v9Work,
    });
    const b9 = captureResourceBundle(store, [{ kind: 'content', id: savedV9.id }], 'preserve');
    expect(b9.version).toBe(NATIVE_TRANSFER_VERSION_V9);
    expect(inspectTransferRequirements(b9).features).toContain('work-v9-modules');
    expect(
      inspectTransferRequirements({ contents: [], prompts: [], media: [] }).minimumVersion
    ).toBe(NATIVE_TRANSFER_VERSION_V6);
    expect(inspectTransferRequirements({ contents: [], prompts: [] }).minimumVersion).toBe(
      NATIVE_TRANSFER_VERSION
    );
    expect(
      inspectTransferRequirements({
        contents: [],
        prompts: [
          {
            source: {
              id: 'p1',
              revision: 1,
              title: 'P',
              role: 'main',
              program: createEmptyNativeCreativeProgram(),
              values: {},
            },
          },
        ],
      }).minimumVersion
    ).toBe(NATIVE_TRANSFER_VERSION_V3);
  });

  test('future transfer, archive, and chat backup versions fail with NATIVE_TRANSFER_UNSUPPORTED_VERSION', async () => {
    // 1. Future .uimori transfer JSON version (> 9), even with unknown future top-level fields
    let caught: unknown;
    try {
      validateNativeTransfer({
        format: NATIVE_TRANSFER_FORMAT,
        version: NATIVE_TRANSFER_MAX_VERSION + 1,
        futureExtensions: { nextGen: true },
        roots: [],
        contents: [],
        prompts: [],
        images: [],
      });
    } catch (error) {
      caught = error;
    }
    const mapped = asAppError(caught);
    expect(mapped).toBeInstanceOf(AppError);
    expect((mapped as AppError).code).toBe('NATIVE_TRANSFER_UNSUPPORTED_VERSION');

    // Invalid (<= 0) version still fails with NATIVE_TRANSFER_FORMAT
    expect(() =>
      validateNativeTransfer({
        format: NATIVE_TRANSFER_FORMAT,
        version: 0,
        roots: [],
        contents: [],
        prompts: [],
        images: [],
      })
    ).toThrow('NATIVE_TRANSFER_FORMAT');

    // 2. Future uimori-archive envelope version (> 1)
    const { store } = createStore();
    const futureArchiveZip = await collectStream(
      nativeArchiveStream([
        {
          name: 'manifest.json',
          read: () =>
            Buffer.from(
              JSON.stringify({
                format: NATIVE_ARCHIVE_FORMAT,
                version: 2,
                kind: 'resources',
                resources: {
                  format: NATIVE_TRANSFER_FORMAT,
                  version: NATIVE_TRANSFER_VERSION,
                  roots: [],
                  contents: [],
                  prompts: [],
                  images: [],
                },
                images: [],
              })
            ),
        },
      ])
    );
    const uploadsDir = uploadDirectory(store.path);
    mkdirSync(uploadsDir, { recursive: true });
    const uploadId = randomBytes(16).toString('hex');
    writeFileSync(join(uploadsDir, `${uploadId}.bin`), futureArchiveZip);
    await expect(prepareNativeArchive(store, uploadId, 'resources')).rejects.toMatchObject({
      code: 'NATIVE_TRANSFER_UNSUPPORTED_VERSION',
    });

    // 3. Future chat backup archive version (> 1)
    await expect(
      importCraftedChatArchive(
        store,
        {
          resources: {
            format: NATIVE_TRANSFER_FORMAT,
            version: NATIVE_TRANSFER_VERSION,
            roots: [],
            contents: [],
            prompts: [],
            images: [],
          },
          backup: {
            format: CHAT_BACKUP_FORMAT,
            version: CHAT_BACKUP_VERSION + 1,
            createdAt: new Date().toISOString(),
            title: '미래 채팅 백업',
            chats: [],
          },
        },
        `future-chat-${randomUUID()}`
      )
    ).rejects.toMatchObject({
      code: 'NATIVE_TRANSFER_UNSUPPORTED_VERSION',
    });
  });

  test('chat authoring export omits dead empty lore array while tolerating legacy lore on restore', async () => {
    const { store } = createStore();
    const bot = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '작품',
      description: '',
      work: createEmptyNativeWork(),
    });
    const { chat } = await createChatAsync(store, { title: '채팅', botId: bot.id });

    const copy = captureChatCopy(store, chat.id);
    expect(copy.state.authoring).toBeDefined();
    expect('lore' in (copy.state.authoring ?? {})).toBe(false);

    // Ensure archive export still succeeds cleanly
    const zip = await collectStream(exportChatBackupArchive(store, chat.id));
    expect(zip.byteLength).toBeGreaterThan(0);

    // Ensure legacy chat archive with authoring.lore still imports cleanly
    const resources = captureResourceBundle(store, [{ kind: 'content', id: bot.id }], 'preserve');
    const imported = await importCraftedChatArchive(
      store,
      {
        source: store,
        resources,
        backup: {
          format: CHAT_BACKUP_FORMAT,
          version: CHAT_BACKUP_VERSION,
          createdAt: new Date().toISOString(),
          title: chat.title,
          chats: [
            {
              ...copy,
              state: {
                ...copy.state,
                authoring: { options: {}, lore: [{ legacy: true }] },
              },
            },
          ],
        },
      },
      `legacy-lore-${randomUUID()}`
    );
    expect(imported.created).toBe(true);
  });
});
