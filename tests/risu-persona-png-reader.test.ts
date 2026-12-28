import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { expect, onTestFinished, test } from 'vitest';
import { RESOURCE_TITLE_MAX_CHARS, SOURCE_TEXT_MAX_CHARS } from '../core/content-limits.js';
import { isNativePersonaContent } from '../core/content-model.js';
import {
  NATIVE_PERSONA_NOTE_MAX_CHARS,
  projectNativePersonaAttachmentPackage,
} from '../core/native-persona.js';
import { validatePreparedNativeTransfer } from '../core/native-transfer-validation.js';
import type { RisuImportKind } from '../core/risu-import.js';
import { readCharacterCard, readCharacterCardPath } from '../server/risu/character-card-file.js';
import { applyRisuImport, prepareRisuImport } from '../server/risu/risu-import.js';
import { prepareStoredRisuImport } from '../server/risu/risu-import-prepared.js';
import {
  applyNativeArchive,
  exportNativeArchive,
  prepareNativeArchive,
} from '../server/library/native-transfer-archive.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { createTestStore } from './fixtures/story.js';

const icon = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNI293xHwAF3QKpuamA4gAAAABJRU5ErkJggg==',
  'base64'
);
const persona = {
  name: '초록',
  personaPrompt: '기차를 타고 왔다.\n낮에는 여행을 한다.',
  note: '여행자 2',
};
const png = (...chunks: Buffer[]) =>
  Buffer.concat([icon.subarray(0, -12), ...chunks, icon.subarray(-12)]);

function textChunk(key: string, data: string) {
  const body = Buffer.from(`${key}\0${data}`);
  const chunk = Buffer.alloc(body.length + 12);
  chunk.writeUInt32BE(body.length);
  chunk.write('tEXt', 4);
  body.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

const metadata = (key: string, data: unknown) =>
  textChunk(key, Buffer.from(JSON.stringify(data)).toString('base64'));

test('staged persona PNG survives backup without putting its library note in the prompt', async () => {
  const store = createTestStore();
  const raw = { ...persona, personaPrompt: '이름은 {{user}}. {{getvar::example}}' };
  const source = { name: 'persona.png', base64: png(metadata('persona', raw)).toString('base64') };
  const preview = await prepareStoredRisuImport(store.path, { source });
  expect(preview).toMatchObject({
    kind: 'persona',
    personaPng: true,
    nativePersona: true,
    summary: { images: 1 },
  });
  const { preparedId, digest } = preview;
  expect(await prepareStoredRisuImport(store.path, { preparedId, kind: 'persona' })).toEqual(
    preview
  );
  await expect(
    prepareStoredRisuImport(store.path, { preparedId, kind: 'bot' })
  ).rejects.toMatchObject({ code: 'RISU_IMPORT_KIND' });
  const imported = await applyRisuImport(store, {
    source,
    preparedId,
    digest,
    allowPartial: false,
    idempotencyKey: 'persona-png',
  });
  expect(imported.chat).toBeNull();
  const id = imported.receipt.items[0]!.id;
  const bundle = captureResourceBundle(store, [{ kind: 'content', id }], 'library');
  expect(bundle.version).toBe(10);
  expect(() => validatePreparedNativeTransfer({ ...bundle, version: 9 })).toThrow(
    'NATIVE_TRANSFER_FORMAT'
  );
  const chunks: Buffer[] = [];
  for await (const bytes of exportNativeArchive(store, bundle)) chunks.push(Buffer.from(bytes));
  const target = createTestStore();
  const dir = uploadDirectory(target.path);
  mkdirSync(dir, { recursive: true });
  const uploadId = randomBytes(16).toString('hex');
  writeFileSync(join(dir, `${uploadId}.bin`), Buffer.concat(chunks));
  const archive = await prepareNativeArchive(target, uploadId, 'resources');
  const receipt = applyNativeArchive(target, {
    preparedId: archive.preparedId,
    digest: archive.digest,
    idempotencyKey: 'persona-note-archive',
  });
  const saved = target.product.stored('content', receipt.items[0]!.id);
  if (!isNativePersonaContent(saved)) throw new Error('Expected a native persona');
  expect(saved).toMatchObject({
    title: raw.name,
    description: '',
    persona: { note: raw.note, profileMd: raw.personaPrompt, portraitImageId: 'image-0' },
  });
  const projected = projectNativePersonaAttachmentPackage(saved);
  expect(projected.body).toBe(raw.personaPrompt);
  expect(JSON.stringify(projected)).not.toContain(raw.note);
  expect(projected.nativeRisu).toBeUndefined();
});

test('plain imports retain the existing minimum version and authored character fields stay in Risu', async () => {
  const store = createTestStore();
  const source = {
    name: 'plain.png',
    base64: png(metadata('persona', { ...persona, note: '' })).toString('base64'),
  };
  const preview = prepareRisuImport({ source });
  const receipt = await applyRisuImport(store, {
    source,
    digest: preview.digest,
    allowPartial: false,
    idempotencyKey: 'plain',
  });
  expect(
    captureResourceBundle(store, [{ kind: 'content', id: receipt.receipt.items[0]!.id }], 'library')
      .version
  ).toBe(8);
  for (const [field, value] of Object.entries({
    personality: 'reserved',
    scenario: 'indoors',
    first_mes: 'hello',
    post_history_instructions: 'keep time',
    nickname: 'N',
    alternate_greetings: ['hi'],
  })) {
    const data = { name: 'N', description: 'a profile', [field]: value };
    const card = {
      name: 'character.json',
      base64: Buffer.from(JSON.stringify({ spec: 'chara_card_v3', data })).toString('base64'),
    };
    const prepared = prepareRisuImport({ source: card, kind: 'persona' });
    expect(prepared.nativePersona).toBeUndefined();
    const result = await applyRisuImport(store, {
      source: card,
      kind: 'persona',
      digest: prepared.digest,
      allowPartial: false,
      idempotencyKey: field,
    });
    const saved = store.product.stored('content', result.receipt.items[0]!.id);
    expect(saved).toMatchObject({ kind: 'persona', package: { nativeRisu: { card: data } } });
  }
});

async function parse(bytes: Buffer, disk: boolean, kind?: RisuImportKind) {
  const name = 'user_export.png';
  if (!disk) return readCharacterCard({ name, base64: bytes.toString('base64') }, kind);
  const dir = mkdtempSync(join(tmpdir(), 'uimori-persona-png-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, name);
  writeFileSync(file, bytes);
  return readCharacterCardPath(file, name, kind, join(dir, 'prepared'));
}

test.each([false, true])(
  'persona PNG preserves the prompt and isolates the note and icon (disk=%s)',
  async (disk) => {
    const full = { ...persona, personaPrompt: persona.personaPrompt.repeat(2_000) };
    const bytes = png(metadata('persona', full));
    const result = await parse(bytes, disk);
    const card = {
      name: full.name,
      description: full.personaPrompt,
      assets: [{ type: 'icon', name: 'main', ext: 'png', uri: 'embeded://__png_cover__.png' }],
    };
    expect(result.kind).toBe('persona');
    expect(result.format).toBe('character-card-png');
    expect(result).toMatchObject({ personaPng: full });
    expect(result.card).toEqual(card);
    expect(result.nativeCard).toEqual(card);
    expect(result.members?.get('__png_cover__.png')?.()).toEqual(icon);
    const noNote = { name: persona.name, personaPrompt: persona.personaPrompt };
    expect(await parse(png(metadata('persona', noNote)), disk, 'persona')).toMatchObject({
      personaPng: noNote,
    });
    for (const kind of ['bot', 'module'] as const) {
      await expect(parse(bytes, disk, kind)).rejects.toMatchObject({ code: 'RISU_IMPORT_KIND' });
    }
  }
);

test.each([false, true])(
  'a mixed PNG never switches the source card when changing roles (disk=%s)',
  async (disk) => {
    const card = { name: '도시', description: '다른 이야기' };
    const extra = metadata('persona', persona);
    const v2 = metadata('chara', { spec: 'chara_card_v2', data: card });
    const v3 = metadata('ccv3', { spec: 'chara_card_v3', data: card });
    for (const bytes of [png(extra, v2), png(v3, extra)]) {
      for (const kind of [undefined, 'persona'] as const) {
        const result = await parse(bytes, disk, kind);
        expect(result.kind).toBe(kind ?? 'bot');
        expect(result).not.toHaveProperty('personaPng');
        expect(result.card).toMatchObject(card);
        expect(result.members?.get('__png_cover__.png')?.()).toEqual(icon);
      }
    }
  }
);

test.each([false, true])(
  'malformed or oversized persona data is rejected without truncation (disk=%s)',
  async (disk) => {
    const valid = metadata('persona', persona);
    const corrupt = Buffer.from(valid);
    corrupt[corrupt.length - 1] ^= 1;
    const malformedUtf8 = Buffer.concat([
      Buffer.from('{"name":"a","personaPrompt":"'),
      Buffer.from([255]),
      Buffer.from('"}'),
    ]);
    const invalid = { code: 'RISU_IMPORT_INVALID_FILE' };
    for (const bytes of [
      icon,
      png(corrupt),
      png(valid, valid),
      png(textChunk('persona', 'bad-base64!')),
      png(textChunk('persona', malformedUtf8.toString('base64'))),
      png(metadata('persona', { ...persona, name: ' ' })),
      png(metadata('persona', { ...persona, personaPrompt: '' })),
      png(metadata('persona', { ...persona, note: false })),
      png(metadata('persona', { ...persona, name: 'x'.repeat(RESOURCE_TITLE_MAX_CHARS + 1) })),
      png(metadata('persona', { ...persona, note: 'x'.repeat(NATIVE_PERSONA_NOTE_MAX_CHARS + 1) })),
      png(
        metadata('persona', { ...persona, personaPrompt: 'x'.repeat(SOURCE_TEXT_MAX_CHARS + 1) })
      ),
    ]) {
      await expect(parse(bytes, disk)).rejects.toMatchObject(invalid);
    }
  }
);
