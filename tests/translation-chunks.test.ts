import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  reassembleTranslatedChunks,
  splitTranslationChunks,
  TRANSLATION_CHUNK_THRESHOLD_CHARS,
} from '../core/translation-chunks.js';
import { normalizeStoryUiOutput } from '../server/story/story-ui.js';
import {
  type AuxiliaryBundle,
  type AuxiliaryOutcome,
  type AuxiliaryStoreBridge,
  runAuxiliaryJob,
  type TranslationChunkCheckpoint,
} from '../server/library/product-auxiliary.js';

describe('Wave 5: Checkpointed chunked long-form translation', () => {
  test('leaves short scenes untouched as a single chunk', () => {
    const shortText = 'First paragraph.\n\nSecond paragraph.';
    expect(splitTranslationChunks(shortText)).toEqual([shortText]);
  });

  test('splits long text strictly on paragraph boundaries without breaking fenced code or <a2ui>', () => {
    const paraA = 'A'.repeat(600);
    const codeBlock = [
      '```ts',
      'function keepTogether() {',
      '',
      '  return "never split inside fence";',
      '}',
      '```',
    ].join('\n');
    const uiBlock = [
      '<a2ui>',
      '{"surfaceUpdate":{"surfaceId":"status","components":[]}}',
      '',
      '{"beginRendering":{"surfaceId":"status","root":"root"}}',
      '</a2ui>',
    ].join('\n');
    const paraB = 'B'.repeat(600);
    const doc = [paraA, codeBlock, uiBlock, paraB].join('\n\n');

    const chunks = splitTranslationChunks(doc, 700);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks.some((chunk) => chunk.includes(codeBlock))).toBe(true);
    expect(chunks.some((chunk) => chunk.includes(uiBlock))).toBe(true);
    expect(chunks.join('\n\n')).toBe(doc);
  });

  test('reassembleTranslatedChunks preserves valid <a2ui> and repairs broken <a2ui> blocks', () => {
    const validUi = normalizeStoryUiOutput(
      '<a2ui>\nroot = Frame(Column([Text("Ready")]), "Status")\n</a2ui>'
    );
    const originalChunks = ['First paragraph.', `Second paragraph.\n\n${validUi}`];
    const brokenTranslated = [
      '첫 번째 문단.',
      '두 번째 문단.\n\n<a2ui>\n{BROKEN JSON THAT WOULD FAIL PARSING}\n</a2ui>',
    ];

    const reassembled = reassembleTranslatedChunks(originalChunks, brokenTranslated);
    expect(reassembled).toContain('첫 번째 문단.');
    expect(reassembled).toContain('두 번째 문단.');
    expect(reassembled).toContain(validUi);
    expect(reassembled).not.toContain('BROKEN JSON');
  });

  test('default threshold constant is 10,000 chars', () => {
    expect(TRANSLATION_CHUNK_THRESHOLD_CHARS).toBe(10_000);
  });

  test('executeAuxiliaryJob checkpoints completed chunks and resumes from chunk k without re-running earlier chunks', async () => {
    const chunk1 = `Paragraph one ${'x'.repeat(6000)}`;
    const chunk2 = `Paragraph two ${'y'.repeat(6000)}`;
    const longSource = `${chunk1}\n\n${chunk2}`;
    const longSourceHash = createHash('sha256').update(longSource).digest('hex');

    let savedCheckpoint: TranslationChunkCheckpoint | null = null;
    let cleared = false;
    const seenChunkTexts: string[] = [];
    let attemptCount = 0;

    const makeBridge = (): AuxiliaryStoreBridge => ({
      readTranslationCheckpoint: () => savedCheckpoint,
      writeTranslationCheckpoint: (_chatId, _sourceId, _sourceHash, data) => {
        savedCheckpoint = structuredClone(data);
      },
      clearTranslationCheckpoint: () => {
        savedCheckpoint = null;
        cleared = true;
      },
      load: (): AuxiliaryBundle => ({
        job: {
          id: 'job-chunk-1',
          kind: 'translation',
          status: 'queued',
          sourceRevision: 'src-1',
          sourceHash: longSourceHash,
        },
        source: {
          id: 'src-1',
          chatId: 'chat-1',
          hash: longSourceHash,
          text: longSource,
        },
        snapshot: {
          chatId: 'chat-1',
          parentRevision: null,
          settingsRevision: 1,
          settings: {
            maxCalls: 4,
            storyUi: false,
            storyUiStyle: 'auto',
            autoRefusalRetryEnabled: false,
            autoRefusalMaxRetries: 0,
          },
          request: 'Write long scene',
          history: [],
          resources: [],
        },
      }),
      claim: () => 1,
      finish: () => {},
      stageTranslationJudgment: () => {},
    });

    const controller = new AbortController();
    // Run 1: fail on chunk 2 after chunk 1 completes and checkpoints
    const run1 = await runAuxiliaryJob(makeBridge(), 'job-chunk-1', 'owner-1', {
      signal: controller.signal,
      authorize: (conn) => conn,
      onAttemptStart: () => 'att-1',
      onAttemptFinish: () => {},
      onScriptedInput: (packet) => {
        attemptCount++;
        seenChunkTexts.push(packet.sourceText ?? '');
        if (attemptCount === 2) {
          throw new Error('SIMULATED_429_ON_CHUNK_2');
        }
      },
    });
    expect(run1?.status).toBe('failed');
    expect(seenChunkTexts.length).toBe(2);
    const saved = savedCheckpoint as TranslationChunkCheckpoint | null;
    expect(saved?.chunksCount).toBe(2);
    expect(Object.keys(saved?.completed ?? {})).toEqual(['0']);

    // Run 2: resume — must NOT re-call chunk 0, only chunk 1, then clear checkpoint!
    seenChunkTexts.length = 0;
    let finishedOutcome: AuxiliaryOutcome | null = null;
    const bridge2 = makeBridge();
    bridge2.finish = (_id, _gen, _owner, outcome) => {
      finishedOutcome = outcome;
    };
    const run2 = await runAuxiliaryJob(bridge2, 'job-chunk-1', 'owner-2', {
      signal: controller.signal,
      authorize: (conn) => conn,
      onAttemptStart: () => 'att-2',
      onAttemptFinish: () => {},
      onScriptedInput: (packet) => {
        seenChunkTexts.push(packet.sourceText ?? '');
      },
    });
    expect(run2?.status).toBe('completed');
    expect(seenChunkTexts.length).toBe(1);
    expect(seenChunkTexts[0]).toContain('Paragraph two');
    expect(cleared).toBe(true);
    expect(savedCheckpoint).toBeNull();
    expect((finishedOutcome as AuxiliaryOutcome | null)?.result?.text).toContain('Paragraph one');
    expect((finishedOutcome as AuxiliaryOutcome | null)?.result?.text).toContain('Paragraph two');
  });

  test('Wave 6: splits single-newline long novels under maxChars and keeps 4-backtick outer fences atomic', () => {
    const singleNewlineNovel = Array.from(
      { length: 250 },
      (_, idx) => `Line ${idx + 1}: ${'한글 장문 소설 문장입니다. '.repeat(5)}`
    ).join('\n');
    expect(singleNewlineNovel.length).toBeGreaterThan(20_000);

    const chunks = splitTranslationChunks(singleNewlineNovel, 10_000);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(10_000);
    }

    const outerFence = [
      '````markdown',
      '```uimori-ui',
      '{"id":"nested","version":1}',
      '```',
      '````',
    ].join('\n');
    const mixed = `${'A'.repeat(400)}\n\n${outerFence}\n\n${'B'.repeat(400)}`;
    const fencedChunks = splitTranslationChunks(mixed, 450);
    const fenceChunk = fencedChunks.find((c) => c.includes('````markdown'));
    expect(fenceChunk).toContain('```uimori-ui');
    expect(fenceChunk).toContain('````\n'.trim());
    expect(fenceChunk?.endsWith('````')).toBe(true);
  });
});
