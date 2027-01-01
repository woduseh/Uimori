import { createCipheriv, createHash } from 'node:crypto';
import { deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import { pack } from '../core/msgpack.js';
import { expect, test, vi } from 'vitest';
import { RISU_IMPORT_MAX_BYTES } from '../core/risu-import.js';
import { readRisuPresetFile } from '../server/risu/risu-preset-file.js';
import {
  isLikelyRisuPresetJson,
  prepareUnifiedSingleFile,
} from '../web/features/library/risu-batch-import.js';
import { zip } from './fixtures/zip.js';
import { encodeRPack } from '../server/risu/compat/rpack.js';

const document = () => ({
  name: 'Synthetic preset',
  promptTemplate: [{ type: 'plain', role: 'system', text: 'Keep the story.' }],
  customPromptTemplateToggle: 'style=Style',
  templateDefaultVariables: 'style=1',
  regex: [{ type: 'editprocess', in: 'old', out: 'new' }],
});
const file = (bytes: Buffer, name = 'preset.json') => ({
  name,
  base64: bytes.toString('base64'),
});
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));

test('raw JSON and the explicit RisuToki document envelope preserve preset fields and source bytes', () => {
  const preset = document();
  for (const value of [preset, { _fileType: 'risup', _presetData: preset }]) {
    const bytes = encode(value);
    const source = file(bytes);
    expect(readRisuPresetFile(source)).toEqual({
      preset,
      source,
      hash: createHash('sha256').update(bytes).digest('hex'),
      format: 'risu-preset-json',
    });
  }
});

test('project ZIP archives are rejected as unsupported preset files', () => {
  const source = file(
    zip([
      ['sample/preset.json', encode(document())],
      ['sample/manifest.json', encode({ 'mainPrompt.md': 'mainPrompt' })],
      ['sample/.risutoki/workspace.json', encode({ version: 1, sourceFileType: 'risup' })],
      ['sample/mainPrompt.md', Buffer.from('Main prompt')],
    ]),
    'project.zip'
  );
  expect(() => readRisuPresetFile(source)).toThrow('RISU_PRESET_INVALID_FILE');
});

test('file validation rejects malformed names, base64, UTF-8, JSON shapes and foreign documents', () => {
  const valid = file(encode(document()));
  for (const name of ['../preset.json', 'preset.json\0', 'preset.txt'])
    expect(() => readRisuPresetFile({ ...valid, name })).toThrow();
  expect(() => readRisuPresetFile({ ...valid, base64: `${valid.base64}\n` })).toThrow();
  for (const value of [
    [],
    { name: 'card', spec: 'chara_card_v3' },
    { name: 'module', type: 'risuModule' },
    { _fileType: 'risum', _presetData: document() },
    { name: 'bad', promptTemplate: [null] },
  ])
    expect(() => readRisuPresetFile(file(encode(value)))).toThrow('RISU_PRESET_INVALID_FILE');
  const malformed = Buffer.concat([
    Buffer.from('{"name":"'),
    Buffer.from([0xff]),
    Buffer.from('"}'),
  ]);
  expect(() => readRisuPresetFile(file(malformed))).toThrow('RISU_PRESET_INVALID_FILE');
  expect(() =>
    readRisuPresetFile(file(Buffer.from('\ufeff' + JSON.stringify(document()))))
  ).not.toThrow();
});

function binaryFixture(payload: Uint8Array, version = 2, field = 'preset') {
  const cipher = createCipheriv(
    'aes-256-gcm',
    createHash('sha256').update('risupreset').digest(),
    Buffer.alloc(12)
  );
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
  return pack({ type: 'preset', presetVersion: version, [field]: encrypted });
}

test('binary preset versions and compression formats decode through the RPack and AES container', () => {
  for (const compress of [gzipSync, deflateSync, deflateRawSync]) {
    for (const version of [0, 2]) {
      const compressed = compress(
        binaryFixture(pack(document()), version, version === 0 ? 'pres' : 'preset')
      );
      for (const [name, bytes] of [
        ['sample.risup', encodeRPack(compressed)],
        ['sample.risupreset', compressed],
      ] as const) {
        const source = file(bytes, name);
        expect(readRisuPresetFile(source)).toEqual({
          preset: document(),
          source,
          format: 'risu-preset-binary',
          hash: createHash('sha256').update(bytes).digest('hex'),
        });
      }
    }
  }
});

test('binary decoding refuses unsupported versions, damaged authentication, oversized lengths and extensions', () => {
  const read = (bytes: Uint8Array) =>
    readRisuPresetFile(file(gzipSync(bytes), 'sample.risupreset'));
  expect(() => read(binaryFixture(pack(document()), 3))).toThrow('RISU_PRESET_VERSION_UNSUPPORTED');
  const damaged = binaryFixture(pack(document()));
  damaged[damaged.length - 1] ^= 1;
  expect(() => read(damaged)).toThrow('RISU_PRESET_INVALID_FILE');
  expect(() => read(pack({ type: 'preset', presetVersion: 2, preset: 'not bytes' }))).toThrow(
    'RISU_PRESET_INVALID_FILE'
  );
  const protoPayload = Buffer.concat([
    Buffer.from([0x81, 0xa9]),
    Buffer.from('__proto__'),
    Buffer.from([0x81, 0xa7]),
    Buffer.from('pollute'),
    Buffer.from([0xc3]),
  ]);
  for (const payload of [
    Buffer.from([0xdd, 0xff, 0xff, 0xff, 0xff]),
    Buffer.from([0xdf, 0xff, 0xff, 0xff, 0xff]),
    Buffer.from([0xd4, 0x72, 0]),
    Buffer.concat([Buffer.alloc(130, 0x91), Buffer.from([0xc0])]),
    protoPayload,
  ]) {
    expect(() => read(payload)).toThrow('RISU_PRESET_INVALID_FILE');
    expect(() => read(binaryFixture(payload))).toThrow('RISU_PRESET_INVALID_FILE');
  }
  expect(({} as Record<string, unknown>).pollute).toBeUndefined();
  expect(() =>
    read(binaryFixture(pack({ ...document(), custom: Number.POSITIVE_INFINITY })))
  ).toThrow('RISU_PRESET_INVALID_FILE');
  expect(() => read(Buffer.alloc(RISU_IMPORT_MAX_BYTES + 1, 0x61))).toThrow(
    'RISU_IMPORT_TOO_LARGE'
  );
});

test('preset JSON with description is classified as preset (not bot) via preset markers or prompt library preference', async () => {
  const presetWithDescription = {
    name: 'Described Preset',
    description: 'A detailed prompt preset description that looks like a v1 card field',
    promptTemplate: [{ type: 'plain', role: 'system', text: 'Write vividly.' }],
  };
  const wrappedPreset = {
    _fileType: 'risup',
    _presetData: { name: 'Wrapped Preset', description: 'Wrapped description' },
  };
  const cardV1 = { name: 'Mira', description: 'A bot character', first_mes: 'Hello!' };
  const cardV3 = {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: { name: 'Mira', description: 'V3 card' },
  };
  const moduleJson = { type: 'risuModule', name: 'Mod', description: 'Module' };

  expect(isLikelyRisuPresetJson(presetWithDescription)).toBe(true);
  expect(isLikelyRisuPresetJson(wrappedPreset)).toBe(true);
  expect(isLikelyRisuPresetJson(cardV1)).toBe(false);
  expect(isLikelyRisuPresetJson(cardV3)).toBe(false);
  expect(isLikelyRisuPresetJson(moduleJson)).toBe(false);

  const requestedUrls: string[] = [];
  class MockFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onloadend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    abort() {
      this.onabort?.();
      this.onloadend?.();
    }
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((buf) => {
        this.result = `data:application/json;base64,${Buffer.from(buf).toString('base64')}`;
        this.onload?.();
        this.onloadend?.();
      });
    }
  }
  vi.stubGlobal('FileReader', MockFileReader);
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    requestedUrls.push(url);
    if (url.includes('/api/risu-preset-imports/prepare')) {
      return new Response(
        JSON.stringify({
          digest: 'a'.repeat(64),
          title: 'Described Preset',
          format: 'risu-preset-json',
          summary: { blocks: 1, controls: 0, regex: 0 },
          findings: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        preparedId: 'prep-1',
        digest: 'b'.repeat(64),
        kind: 'bot',
        title: 'Misclassified Bot',
        findings: [],
        lore: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  });

  try {
    // 1. Auto mode with description + promptTemplate routes straight to preset parser first.
    const autoFile = new File([JSON.stringify(presetWithDescription)], 'described-preset.json', {
      type: 'application/json',
    });
    const autoResult = await prepareUnifiedSingleFile(autoFile, '', new AbortController().signal);
    expect(autoResult.kind).toBe('preset');
    expect(requestedUrls).toEqual(['/api/risu-preset-imports/prepare']);

    // 2. Prompt library preference ('preset') routes even minimal { name, description } JSON to preset parser first.
    requestedUrls.length = 0;
    const minimalPresetFile = new File(
      [JSON.stringify({ name: 'Minimal Preset', description: 'Prompt notes' })],
      'minimal-preset.json',
      { type: 'application/json' }
    );
    const promptTabResult = await prepareUnifiedSingleFile(
      minimalPresetFile,
      'preset',
      new AbortController().signal
    );
    expect(promptTabResult.kind).toBe('preset');
    expect(requestedUrls).toEqual(['/api/risu-preset-imports/prepare']);

    // 3. Real v1 character card JSON in auto mode still goes to Risu card parser first.
    requestedUrls.length = 0;
    const cardFile = new File([JSON.stringify(cardV1)], 'mira.json', {
      type: 'application/json',
    });
    const cardResult = await prepareUnifiedSingleFile(cardFile, '', new AbortController().signal);
    expect(cardResult.kind).toBe('risu');
    expect(requestedUrls).toEqual(['/api/risu-imports/prepare']);
  } finally {
    fetchSpy.mockRestore();
    vi.unstubAllGlobals();
  }
});
