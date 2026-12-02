import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  reassembleTranslatedChunks,
  splitTranslationChunks,
  TRANSLATION_CHUNK_THRESHOLD_CHARS,
} from '../core/translation-chunks.js';
import { ResponseStreamStore } from '../server/execution/response-stream.js';
import { normalizeStoryUiOutput } from '../server/story/story-ui.js';
import {
  type AuxiliaryBundle,
  type AuxiliaryOutcome,
  type AuxiliaryStoreBridge,
  runAuxiliaryJob,
  type TranslationChunkCheckpoint,
} from '../server/library/product-auxiliary.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { loopbackProvider, sse } from './fixtures/loopback-provider.js';
import { createTestDirectory } from './fixtures/test-directory.js';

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

  test('streams Story UI single-chunk and multi-chunk translations through ResponseStreamStore without offset mismatch or AUXILIARY_PROVIDER_PARTIAL', async () => {
    const dir = createTestDirectory('uimori-trans-stream-');
    const store = new Store(join(dir.directory, 'app.sqlite'));
    const streams = new ResponseStreamStore(store);
    const chat = createFixtureChat(store, 'Story UI stream translation');
    const validUi = normalizeStoryUiOutput(
      '<a2ui>\nroot = Frame(Column([Text("Status Ready")]), "MomoTalk")\n</a2ui>'
    );

    const provider = await loopbackProvider((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const hasMarker = JSON.stringify(req.body).includes('UIMORI_UI_TRANSLATION_0');
      const deltas = hasMarker
        ? [
            '밤 열한 시의 사무실.\n\n',
            '<UIMORI_UI_',
            'TRANSLATION_0>["상태 준비","모모톡"]',
            '</UIMORI_UI_TRANSLATION_0>',
            '\n\n<em>다음</em> 문단 끝.',
          ]
        : ['순수 산문 ', '번역 청크.'];
      for (const delta of deltas) res.write(sse({ type: 'text_delta', delta }));
      res.end(sse({ type: 'done', reason: 'stop' }));
    });

    try {
      const singleSource = `Late night office.\n\n${validUi}\n\nNext paragraph.`;
      const singleHash = createHash('sha256').update(singleSource).digest('hex');
      const modelSnapshot = {
        id: 'model-1',
        revision: 1,
        title: 'Fixture Translator',
        connectionId: 'conn-1',
        modelId: 'fixture-translator',
        maxOutputTokens: 8192,
        temperature: null,
        connection: {
          id: 'conn-1',
          revision: 1,
          title: 'Fixture',
          protocol: 'fixture-sse-v1' as const,
          endpoint: provider.endpoint,
          enabled: true,
          catalog: [],
          catalogError: null,
        },
      };
      const controller = new AbortController();
      let streamWriter: ReturnType<ResponseStreamStore['createWriter']> | undefined;
      let attemptSeq = 0;

      const makeStreamBridge = (
        jobId: string,
        text: string,
        hash: string
      ): AuxiliaryStoreBridge => ({
        load: (): AuxiliaryBundle => ({
          job: {
            id: jobId,
            kind: 'translation',
            status: 'queued',
            sourceRevision: `src-${jobId}`,
            sourceHash: hash,
          },
          source: { id: `src-${jobId}`, chatId: chat.id, hash, text },
          snapshot: {
            chatId: chat.id,
            parentRevision: null,
            settingsRevision: 1,
            settings: {
              maxCalls: 6,
              storyUi: true,
              storyUiStyle: 'auto',
              autoRefusalRetryEnabled: false,
              autoRefusalMaxRetries: 0,
            },
            profile: {
              chatId: chat.id,
              revision: 1,
              routes: { main: null, translation: null },
              image: false,
              models: { main: modelSnapshot, translation: modelSnapshot },
            },
            request: 'Write scene',
            history: [],
            resources: [],
          },
        }),
        claim: () => 1,
        finish: () => {},
        stageTranslationJudgment: () => {},
      });

      const observedDuringStream: string[] = [];
      const singleOutcome = await runAuxiliaryJob(
        makeStreamBridge('job-single-ui', singleSource, singleHash),
        'job-single-ui',
        'owner-1',
        {
          signal: controller.signal,
          authorize: (conn) => conn,
          onAttemptStart: () => `att-${++attemptSeq}`,
          onAttemptFinish: () => {
            const page = streams.read('translation', 'job-single-ui');
            observedDuringStream.push(page.chunks.map((c) => c.text).join(''));
          },
          openResponseStream: () =>
            (streamWriter = streams.createWriter({
              taskKind: 'translation',
              taskId: 'job-single-ui',
              chatId: chat.id,
              signal: controller.signal,
            })),
        }
      );
      streamWriter?.finish('completed');
      expect(singleOutcome?.status).toBe('completed');
      expect(singleOutcome?.error).toBeNull();
      expect(singleOutcome?.result?.text).toContain('밤 열한 시의 사무실.');
      expect(singleOutcome?.result?.text).toContain('모모톡');
      expect(singleOutcome?.result?.text).toContain('```uimori-ui');
      expect(singleOutcome?.result?.text).not.toContain('UIMORI_UI_TRANSLATION');
      expect(observedDuringStream.join('')).not.toContain('UIMORI_UI_TRANSLATION');

      // Multi-chunk (>10k chars) Story UI translation (UI + pure-prose + UI chunks) streams cleanly.
      const multiSource = `${'A'.repeat(6000)}\n\n${validUi}\n\n${'B'.repeat(6000)}\n\n${'C'.repeat(6000)}\n\n${validUi}`;
      const multiHash = createHash('sha256').update(multiSource).digest('hex');
      let multiWriter: ReturnType<ResponseStreamStore['createWriter']> | undefined;
      const multiOutcome = await runAuxiliaryJob(
        makeStreamBridge('job-multi-ui', multiSource, multiHash),
        'job-multi-ui',
        'owner-2',
        {
          signal: controller.signal,
          authorize: (conn) => conn,
          onAttemptStart: () => `att-${++attemptSeq}`,
          onAttemptFinish: () => {},
          openResponseStream: () =>
            (multiWriter = streams.createWriter({
              taskKind: 'translation',
              taskId: 'job-multi-ui',
              chatId: chat.id,
              signal: controller.signal,
            })),
        }
      );
      multiWriter?.finish('completed');
      expect(multiOutcome?.status).toBe('completed');
      expect(multiOutcome?.error).toBeNull();
      expect(multiOutcome?.result?.text).toContain('```uimori-ui');
      expect(multiOutcome?.result?.text).toContain('순수 산문 번역 청크.');
      expect(multiOutcome?.result?.text).not.toContain('UIMORI_UI_TRANSLATION');
    } finally {
      await provider.close();
      store.close();
      dir.remove();
    }
  });

  test('chunked translation isolates raw partial chunks on failure and invalidates checkpoint when model preset changes', async () => {
    const validUi = normalizeStoryUiOutput(
      '<a2ui>\nroot = Frame(Column([Text("Status")]), "Card")\n</a2ui>'
    );
    const longSource = `${'First '.repeat(1200)}\n\n${validUi}\n\n${'Second '.repeat(1200)}`;
    const hash = createHash('sha256').update(longSource).digest('hex');
    let savedCheckpoint: TranslationChunkCheckpoint | null = null;
    const seen: string[] = [];

    const makeBridge = (modelRev: number): AuxiliaryStoreBridge => ({
      readTranslationCheckpoint: () => savedCheckpoint,
      writeTranslationCheckpoint: (_chatId, _sourceId, _sourceHash, data) => {
        savedCheckpoint = structuredClone(data);
      },
      clearTranslationCheckpoint: () => {
        savedCheckpoint = null;
      },
      load: (): AuxiliaryBundle => ({
        job: {
          id: 'job-cp-check',
          kind: 'translation',
          status: 'queued',
          sourceRevision: 'src-cp',
          sourceHash: hash,
        },
        source: { id: 'src-cp', chatId: 'chat-cp', hash, text: longSource },
        snapshot: {
          chatId: 'chat-cp',
          parentRevision: null,
          settingsRevision: 1,
          settings: {
            maxCalls: 8,
            storyUi: true,
            storyUiStyle: 'auto',
            autoRefusalRetryEnabled: false,
            autoRefusalMaxRetries: 0,
          },
          profile: {
            chatId: 'chat-cp',
            revision: modelRev,
            routes: { main: null, translation: null },
            image: false,
            models: {
              main: {
                id: 'main-1',
                revision: 1,
                title: 'Main',
                connectionId: 'conn-1',
                modelId: 'mock',
                maxOutputTokens: 4096,
                temperature: null,
                connection: {
                  id: 'conn-1',
                  revision: 1,
                  title: 'Fixture',
                  protocol: 'fixture-sse-v1',
                  endpoint: 'http://127.0.0.1:1',
                  enabled: true,
                  catalog: [],
                  catalogError: null,
                },
              },
              translation: {
                id: `trans-${modelRev}`,
                revision: modelRev,
                title: `Translator v${modelRev}`,
                connectionId: 'conn-1',
                modelId: 'mock',
                maxOutputTokens: 4096,
                temperature: null,
                connection: {
                  id: 'conn-1',
                  revision: 1,
                  title: 'Fixture',
                  protocol: 'fixture-sse-v1',
                  endpoint: 'http://127.0.0.1:1',
                  enabled: true,
                  catalog: [],
                  catalogError: null,
                },
              },
            },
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
    let calls = 0;
    // Fail on chunk 2 with a real loopback provider (so runInput runs the provider path).
    const provider = await loopbackProvider((_req, res) => {
      calls++;
      if (calls === 2) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end('{"error":"busy"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        sse({
          type: 'text_delta',
          delta: '번역 청크\n<UIMORI_UI_TRANSLATION_0>["상태","카드"]</UIMORI_UI_TRANSLATION_0>',
        })
      );
      res.end(sse({ type: 'done', reason: 'stop' }));
    });
    try {
      const patchEndpoint = (bridge: AuxiliaryStoreBridge): AuxiliaryStoreBridge => ({
        ...bridge,
        load: async (id) => {
          const bundle = await bridge.load(id);
          bundle.snapshot.profile!.models.translation!.connection.endpoint = provider.endpoint;
          return bundle;
        },
      });
      const failedRun = await runAuxiliaryJob(
        patchEndpoint(makeBridge(1)),
        'job-cp-check',
        'owner-1',
        {
          signal: controller.signal,
          authorize: (conn) => conn,
          onAttemptStart: () => `att-${calls}`,
          onAttemptFinish: () => {},
        }
      );
      expect(failedRun?.status).toBe('failed');
      // Must NOT leak raw un-restored chunk 0 markers into failed job result.
      expect(failedRun?.result).toBeNull();
      const firstCheckpoint = savedCheckpoint as TranslationChunkCheckpoint | null;
      expect(firstCheckpoint?.modelPresetRevision).toBe('trans-1@1');

      // Switching translation model preset must invalidate the checkpoint and re-translate all chunks.
      calls = 10;
      const resumedRun = await runAuxiliaryJob(
        patchEndpoint(makeBridge(2)),
        'job-cp-check',
        'owner-2',
        {
          signal: controller.signal,
          authorize: (conn) => conn,
          onAttemptStart: () => {
            seen.push('call');
            return `att-${seen.length}`;
          },
          onAttemptFinish: () => {},
        }
      );
      expect(resumedRun?.status).toBe('completed');
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(savedCheckpoint).toBeNull();
    } finally {
      await provider.close();
    }
  });

  test('partial scene edit reuses unchanged chunks from completedByHash across sourceHash changes', async () => {
    const chunk1 = `Unchanged opening paragraph ${'a'.repeat(6000)}`;
    const chunk2Before = `Original ending paragraph ${'b'.repeat(6000)}`;
    const chunk2After = `Edited ending paragraph ${'c'.repeat(6000)}`;
    const originalSource = `${chunk1}\n\n${chunk2Before}`;
    const editedSource = `${chunk1}\n\n${chunk2After}`;
    const originalHash = createHash('sha256').update(originalSource).digest('hex');
    const editedHash = createHash('sha256').update(editedSource).digest('hex');

    const dir = createTestDirectory('translation-hash-reuse');
    const store = new Store(join(dir.directory, 'app.sqlite'));
    try {
      const chat = createFixtureChat(store, 'Chunk hash reuse chat');
      const { auxiliaryBridge } = await import('../server/execution/auxiliary-bridge.js');
      const { Controls } = await import('../server/controls.js');
      const bridge = auxiliaryBridge(store, new Controls(), new AbortController().signal);

      const chunk1Hash = createHash('sha256').update(chunk1).digest('hex');
      await bridge.writeTranslationCheckpoint!(chat.id, 'src-edit-1', originalHash, {
        chunksCount: 2,
        completed: { '0': '변경 없는 도입 문단' },
        completedByHash: { [chunk1Hash]: '변경 없는 도입 문단' },
      });

      const restored = await bridge.readTranslationCheckpoint!(chat.id, 'src-edit-1', editedHash);
      expect(restored?.completed).toEqual({});
      expect(restored?.completedByHash?.[chunk1Hash]).toBe('변경 없는 도입 문단');

      const translatedInputs: string[] = [];
      let finished: AuxiliaryOutcome | null = null;
      const runBridge: AuxiliaryStoreBridge = {
        readTranslationCheckpoint: (cid, sid, shash) =>
          bridge.readTranslationCheckpoint!(cid, sid, shash),
        writeTranslationCheckpoint: (cid, sid, shash, cp) =>
          bridge.writeTranslationCheckpoint!(cid, sid, shash, cp),
        clearTranslationCheckpoint: (cid, sid) => bridge.clearTranslationCheckpoint!(cid, sid),
        load: (): AuxiliaryBundle => ({
          job: {
            id: 'job-edit-1',
            kind: 'translation',
            status: 'queued',
            sourceRevision: 'src-edit-1',
            sourceHash: editedHash,
          },
          source: { id: 'src-edit-1', chatId: chat.id, text: editedSource, hash: editedHash },
          snapshot: {
            chatId: chat.id,
            parentRevision: null,
            settingsRevision: 1,
            settings: { maxCalls: 10 },
            request: 'test',
            history: [],
            resources: [],
          },
        }),
        claim: () => 1,
        finish: (_id, _gen, _owner, outcome) => {
          finished = outcome;
        },
        stageTranslationJudgment: () => {},
      };

      const outcome = await runAuxiliaryJob(runBridge, 'job-edit-1', 'owner-edit', {
        signal: new AbortController().signal,
        authorize: (conn) => conn,
        onAttemptStart: () => 'att-1',
        onAttemptFinish: () => {},
        onScriptedInput: (packet) => {
          if (packet.sourceText) translatedInputs.push(packet.sourceText);
        },
      });
      expect(outcome?.status).toBe('completed');
      expect((finished as AuxiliaryOutcome | null)?.result?.text).toContain('변경 없는 도입 문단');
      expect(translatedInputs).toHaveLength(1);
      expect(translatedInputs[0]).toContain('Edited ending paragraph');
    } finally {
      store.close();
      dir.remove();
    }
  });

  test('splits oversized dialogue quotes and unspaced CJK prose cleanly', () => {
    const dialogueLine = Array.from(
      { length: 40 },
      (_, idx) => `"Line ${idx + 1} with dialogue!"`
    ).join(' ');
    const dialogueChunks = splitTranslationChunks(dialogueLine, 300);
    expect(dialogueChunks.length).toBeGreaterThan(2);
    for (const chunk of dialogueChunks) expect(chunk.length).toBeLessThanOrEqual(300);

    const jpLine = Array.from(
      { length: 40 },
      (_, idx) => `「第${idx + 1}のセリフだ。」彼女は静かに頷いた。`
    ).join('');
    const jpChunks = splitTranslationChunks(jpLine, 250);
    expect(jpChunks.length).toBeGreaterThan(2);
    for (const chunk of jpChunks) expect(chunk.length).toBeLessThanOrEqual(250);
  });
});
