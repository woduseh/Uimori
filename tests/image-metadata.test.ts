import { gzipSync, deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { afterEach, describe, expect, test } from 'vitest';
import {
  buildPresetDraftFromMetadata,
  buildProfileDraftsFromMetadata,
  inspectImageMetadata,
} from '../server/illustration/image-metadata.js';
import { processImage } from '../server/illustration/image-processing.js';
import {
  readImageMetadata,
  storedImageMetadataHashes,
  storeImage,
} from '../server/illustration/image-storage.js';
import { pruneUnusedData } from '../server/db/unused-data.js';
import { illustrationDatabases } from './fixtures/illustration.js';

const databases = illustrationDatabases('uimori-image-meta-');
afterEach(() => databases.cleanup());

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function injectPngChunks(png: Buffer, chunks: { type: string; data: Buffer }[]): Buffer {
  const iendPos = png.lastIndexOf(Buffer.from('IEND', 'ascii')) - 4;
  return Buffer.concat([
    png.subarray(0, iendPos),
    ...chunks.map((c) => makePngChunk(c.type, c.data)),
    png.subarray(iendPos),
  ]);
}

async function createStealthPngComp(payloadJson: Record<string, unknown>): Promise<Buffer> {
  const width = 64;
  const height = 64;
  const raw = Buffer.alloc(width * height * 4, 255);
  const gz = gzipSync(Buffer.from(JSON.stringify(payloadJson), 'utf8'));
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(gz.length * 8, 0);
  const stream = Buffer.concat([Buffer.from('stealth_pngcomp', 'ascii'), lenBuf, gz]);
  for (let byteIdx = 0; byteIdx < stream.length; byteIdx++) {
    const byte = stream[byteIdx]!;
    for (let bit = 0; bit < 8; bit++) {
      const bitVal = (byte >> (7 - bit)) & 1;
      const c = byteIdx * 8 + bit;
      const x = Math.floor(c / height);
      const y = c % height;
      const offset = (y * width + x) * 4 + 3;
      raw[offset] = (raw[offset]! & 0xfe) | bitVal;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

describe('deterministic image metadata extraction', () => {
  test('extracts NovelAI V5 PNG chunks, builds preset overrides, and extracts character profiles', async () => {
    const basePng = await sharp({
      create: { width: 64, height: 96, channels: 3, background: '#445577' },
    })
      .png()
      .toBuffer();
    const comment = {
      prompt: '1girl, cafe, high complexity, year 2025, 0.7::artist:sample_artist ::',
      uc: 'lowres, bad anatomy, blurry',
      steps: 28,
      scale: 5.5,
      cfg_rescale: 0.35,
      sampler: 'k_euler_ancestral',
      noise_schedule: 'karras',
      qualityToggle: true,
      ucPreset: 0,
      skip_cfg_above_sigma: 19,
      seed: 987654,
      v4_prompt: {
        caption: {
          base_caption:
            '1girl, cafe, warm lamp light, high complexity, year 2025, 0.7::artist:sample_artist ::',
          char_captions: [
            {
              char_caption: 'girl, silver hair, emerald eyes, navy blazer, gentle smile',
              centers: [{ x: 0.5, y: 0.5 }],
            },
          ],
        },
      },
      v4_negative_prompt: {
        caption: {
          base_caption: 'lowres, bad anatomy, blurry',
          char_captions: [{ char_caption: 'glasses', centers: [{ x: 0.5, y: 0.5 }] }],
        },
      },
    };
    const naiPng = injectPngChunks(basePng, [
      { type: 'tEXt', data: Buffer.from('Software\0NovelAI', 'latin1') },
      { type: 'tEXt', data: Buffer.from('Source\0NovelAI Diffusion V5 Full', 'latin1') },
      {
        type: 'zTXt',
        data: Buffer.concat([
          Buffer.from('Comment\0', 'latin1'),
          Buffer.from([0]),
          deflateSync(Buffer.from(JSON.stringify(comment), 'utf8')),
        ]),
      },
    ]);

    const report = await inspectImageMetadata(naiPng);
    expect(report).toMatchObject({
      format: 'png',
      sourceKind: 'png_chunks',
      generator: 'novelai',
      inferredModel: 'nai-diffusion-5-full',
      steps: 28,
      scale: 5.5,
      cfgRescale: 0.35,
      sampler: 'k_euler_ancestral',
      noiseSchedule: 'karras',
      qualityToggle: true,
      ucPreset: 0,
      varietyPlus: true,
      seed: 987654,
      artistTags: ['0.7::artist:sample_artist ::'],
      styleTags: ['high complexity', 'year 2025'],
    });
    expect(report.characters).toHaveLength(1);

    const preset = buildPresetDraftFromMetadata(report, 'mira_cafe.png');
    expect(preset).toMatchObject({
      title: 'mira cafe 화풍',
      generator: 'novelai',
      novelai: {
        fixedPositiveSuffix: 'high complexity, year 2025, 0.7::artist:sample_artist ::',
        fixedNegative: 'lowres, bad anatomy, blurry',
        renderOverrides: {
          model: 'nai-diffusion-5-full',
          steps: 28,
          scale: 5.5,
          cfgRescale: 0.35,
          sampler: 'k_euler_ancestral',
          noiseSchedule: 'karras',
          qualityToggle: true,
          ucPreset: 0,
          varietyPlus: true,
        },
      },
    });

    const profiles = buildProfileDraftsFromMetadata(report, 'Mira.png');
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({
      name: 'Mira',
      gender: 'girl',
      appearance: 'silver hair, emerald eyes, navy blazer, gentle smile',
    });
  });

  test('decodes NovelAI stealth_pngcomp alpha LSB metadata even after PNG chunks are stripped', async () => {
    const stealthPng = await createStealthPngComp({
      Software: 'NovelAI',
      Source: 'NovelAI Diffusion V5 Full',
      Comment: JSON.stringify({
        steps: 24,
        scale: 5.0,
        sampler: 'k_euler_ancestral',
        v4_prompt: {
          caption: {
            base_caption: '1girl, starry sky, very aesthetic, artist:stealth_painter',
            char_captions: [{ char_caption: 'girl, blonde hair, blue eyes, white dress' }],
          },
        },
        v4_negative_prompt: { caption: { base_caption: 'lowres, blurry', char_captions: [] } },
      }),
    });

    const report = await inspectImageMetadata(stealthPng);
    expect(report.sourceKind).toBe('stealth_pngcomp');
    expect(report.generator).toBe('novelai');
    expect(report.inferredModel).toBe('nai-diffusion-5-full');
    expect(report.artistTags).toEqual(['artist:stealth_painter']);
    expect(report.styleTags).toEqual(['very aesthetic']);
    expect(report.characters[0]?.prompt).toBe('girl, blonde hair, blue eyes, white dress');
  });

  test('extracts ComfyUI prompt graph and A1111 parameters deterministically', async () => {
    const basePng = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#223344' },
    })
      .png()
      .toBuffer();

    const comfyGraph = {
      '1': { class_type: 'UNETLoader', inputs: { unet_name: 'anima-preview-2.safetensors' } },
      '2': {
        class_type: 'CLIPTextEncode',
        inputs: { text: '1girl, rooftop, masterpiece, artist:comfy_artist' },
      },
      '3': { class_type: 'CLIPTextEncode', inputs: { text: 'worst quality, blurry' } },
      '4': {
        class_type: 'KSampler',
        inputs: {
          positive: ['2', 0],
          negative: ['3', 0],
          seed: 42,
          steps: 30,
          cfg: 4.5,
          sampler_name: 'euler',
          scheduler: 'simple',
        },
      },
    };
    const comfyPng = injectPngChunks(basePng, [
      { type: 'tEXt', data: Buffer.from(`prompt\0${JSON.stringify(comfyGraph)}`, 'utf8') },
    ]);
    const comfyReport = await inspectImageMetadata(comfyPng);
    expect(comfyReport).toMatchObject({
      generator: 'comfyui',
      modelSource: 'anima-preview-2.safetensors',
      prompt: '1girl, rooftop, masterpiece, artist:comfy_artist',
      negativePrompt: 'worst quality, blurry',
      seed: 42,
      steps: 30,
      scale: 4.5,
      artistTags: ['artist:comfy_artist'],
      styleTags: ['masterpiece'],
    });

    const a1111Png = injectPngChunks(basePng, [
      {
        type: 'tEXt',
        data: Buffer.from(
          'parameters\x001girl, sunset beach, masterpiece\nNegative prompt: lowres, jpeg artifacts\nSteps: 25, Sampler: Euler a, CFG scale: 7',
          'utf8'
        ),
      },
    ]);
    const a1111Report = await inspectImageMetadata(a1111Png);
    expect(a1111Report).toMatchObject({
      generator: 'a1111',
      prompt: '1girl, sunset beach, masterpiece',
      negativePrompt: 'lowres, jpeg artifacts',
      styleTags: ['masterpiece'],
    });
  });

  test('processImage preserves PNG generation metadata across WebP conversion and prunes with unused blobs', async () => {
    const store = databases.create();
    const stealthPng = await createStealthPngComp({
      Software: 'NovelAI',
      Source: 'NovelAI Diffusion V5 Full',
      Comment: JSON.stringify({
        v4_prompt: {
          caption: {
            base_caption: '1girl, lantern, high complexity, artist:keeper',
            char_captions: [{ char_caption: 'girl, crimson hair, amber eyes' }],
          },
        },
        v4_negative_prompt: { caption: { base_caption: 'lowres', char_captions: [] } },
      }),
    });

    const processed = await processImage(stealthPng);
    expect(processed.mime).toBe('image/webp');
    expect(processed.generationMeta?.sourceKind).toBe('stealth_pngcomp');
    expect(processed.generationMeta?.artistTags).toEqual(['artist:keeper']);

    storeImage(store.db, {
      hash: processed.hash,
      mime: processed.mime,
      bytes: processed.bytes,
      generationMeta: processed.generationMeta,
    });
    expect(storedImageMetadataHashes(store.db, [processed.hash]).has(processed.hash)).toBe(true);
    expect(readImageMetadata(store.db, processed.hash)?.artistTags).toEqual(['artist:keeper']);

    pruneUnusedData(store.db, [processed.hash]);
    expect(readImageMetadata(store.db, processed.hash)).toBeUndefined();
  });
});
