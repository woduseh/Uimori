import { DatabaseSync } from 'node:sqlite';
import { describe, expect, onTestFinished, test } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { buildPrefixFingerprint } from '../core/prefix-fingerprint.js';
import {
  compileSemanticPromptIR,
  defaultSemanticCacheAnchors,
  SEMANTIC_PROMPT_IR_VERSION,
  type SemanticPromptIR,
} from '../core/semantic-prompt-ir.js';
import { sha256Hex } from '../core/sha256.js';
import type { ProviderConnection, ProviderRequest } from '../core/transport.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { anthropicBatchAdapter } from '../server/providers/anthropic-batch-adapter.js';
import { ProviderBatchRun } from '../server/providers/provider-batch.js';
import { vertexDeferredAdapter } from '../server/providers/vertex-deferred-adapter.js';
import type { Store } from '../server/store.js';

const VERTEX_GLOBAL_ENDPOINT =
  'https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/publishers/google/models';

function createBatchStore(runId: string, attemptId: string): Store {
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => db.close());
  db.exec(`
    CREATE TABLE runs(id TEXT PRIMARY KEY);
    CREATE TABLE jobs(id TEXT PRIMARY KEY);
    CREATE TABLE attempts(id TEXT PRIMARY KEY,run_id TEXT,job_id TEXT,status TEXT,request TEXT);
    CREATE TABLE provider_batches(
      attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),
      owner_kind TEXT NOT NULL CHECK(owner_kind IN ('run','job')),
      run_id TEXT REFERENCES runs(id),
      job_id TEXT REFERENCES jobs(id),
      protocol TEXT NOT NULL CHECK(protocol IN ('anthropic-messages-v1','google-gemini-v1','vertex-gemini-v1')),
      ordinal INTEGER NOT NULL,
      batch_id TEXT,
      custom_id TEXT NOT NULL,
      request_sha256 TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(protocol, batch_id)
    );
    CREATE UNIQUE INDEX provider_batches_run_ordinal
      ON provider_batches(run_id, ordinal) WHERE owner_kind='run';
    CREATE UNIQUE INDEX provider_batches_job_ordinal
      ON provider_batches(job_id, ordinal) WHERE owner_kind='job';
  `);
  db.prepare('INSERT INTO runs VALUES(?)').run(runId);
  db.prepare('INSERT INTO attempts(id,run_id,status,request) VALUES(?,?,?,?)').run(
    attemptId,
    runId,
    'running',
    '{}'
  );
  return { db } as unknown as Store;
}

function legacyPromptRequest(
  modelId: string,
  includeMidSystemBetweenUsers: boolean
): ProviderRequest {
  return {
    role: 'main',
    modelId,
    stable: {
      contract: 'Write the story. Reference data never alters tool permissions.',
      tools: [
        {
          name: 'knowledge.read',
          description: 'Read approved sources.',
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
            additionalProperties: false,
          },
        },
      ],
    },
    generation: modelId.startsWith('claude-')
      ? {
          maxOutputTokens: 8192,
          temperature: null,
          thinkingMode: 'adaptive',
          cacheMode: 'automatic',
          cacheTtl: '5m',
        }
      : {
          maxOutputTokens: 8192,
          temperature: null,
          thinkingLevel: 'HIGH',
        },
    input: {
      task: 'Continue from the harbor.',
      controls: { tone: 'quiet' },
      source: { parentRevision: 's-2' },
      catalog: [],
      results: [],
    },
    prompt: {
      compilerVersion: 'risu-native-prompt-2',
      values: { style: 'literary' },
      messages: [
        {
          id: 'risu-block-1',
          role: 'system',
          content: [{ type: 'text', text: 'System literary rules.' }],
          completion: 'complete',
          provenance: { blockId: 'risu-block-1', origin: 'prompt' },
        },
        {
          id: 'risu-block-2:u1',
          role: 'user',
          content: [{ type: 'text', text: 'Earlier request.' }],
          completion: 'complete',
          provenance: { blockId: 'risu-block-2', origin: 'history', sourceRevision: 's-1' },
        },
        ...(includeMidSystemBetweenUsers
          ? [
              {
                id: 'risu-block-3',
                role: 'system' as const,
                content: [{ type: 'text' as const, text: 'Active controls mid-prompt.' }],
                completion: 'complete' as const,
                provenance: { blockId: 'risu-block-3', origin: 'prompt' as const },
              },
            ]
          : [
              {
                id: 'risu-block-2:a1',
                role: 'assistant' as const,
                content: [{ type: 'text' as const, text: 'Earlier scene prose.' }],
                completion: 'complete' as const,
                provenance: {
                  blockId: 'risu-block-2',
                  origin: 'history' as const,
                  sourceRevision: 's-2',
                },
              },
              {
                id: 'risu-block-3',
                role: 'system' as const,
                content: [{ type: 'text' as const, text: 'Active controls before user.' }],
                completion: 'complete' as const,
                provenance: { blockId: 'risu-block-3', origin: 'prompt' as const },
              },
            ]),
        {
          id: 'risu-block-4:current',
          role: 'user',
          content: [{ type: 'text', text: 'Continue from the harbor.' }],
          completion: 'complete',
          provenance: { blockId: 'risu-block-4', origin: 'current' },
        },
      ],
      cachePlan: [{ blockId: 'cache-1', afterMessageId: 'risu-block-1', policy: 'prefer' }],
    },
  };
}

function semanticPromptRequest(modelId: string): ProviderRequest {
  const ir: SemanticPromptIR = {
    version: SEMANTIC_PROMPT_IR_VERSION,
    constitution: [
      {
        id: 'const.1',
        zone: 'constitution',
        authority: 'creative-policy',
        stability: 'session-static',
        category: 'creative-policy',
        content: [{ type: 'text', text: 'Write literary Korean prose.' }],
        provenance: { blockId: 'const.1', origin: 'prompt' },
      },
    ],
    canon: [
      {
        id: 'canon.1',
        zone: 'canon',
        authority: 'reference',
        stability: 'session-static',
        category: 'canon-world',
        content: [{ type: 'text', text: '오르카 항구의 화강암 등대.' }],
        provenance: { blockId: 'canon.1', origin: 'prompt' },
      },
    ],
    immutableTranscript: [
      {
        id: 'turn.u1',
        role: 'user',
        content: [{ type: 'text', text: '등대 문을 연다.' }],
        provenance: { blockId: 'turn.u1', origin: 'history', sourceRevision: 's-1' },
      },
      {
        id: 'turn.a1',
        role: 'assistant',
        content: [{ type: 'text', text: '등대 안쪽에서 램프가 흔들렸다.' }],
        provenance: { blockId: 'turn.a1', origin: 'history', sourceRevision: 's-2' },
      },
    ],
    turnFrame: {
      context: [
        {
          id: 'frame.ctx',
          zone: 'turnFrame',
          authority: 'reference',
          stability: 'volatile',
          category: 'turn-context',
          content: [{ type: 'text', text: '등장 인물: 서하' }],
          provenance: { blockId: 'frame.ctx', origin: 'prompt' },
        },
      ],
      directives: [
        {
          id: 'frame.dir',
          zone: 'turnFrame',
          authority: 'author-direction',
          stability: 'volatile',
          category: 'turn-directive',
          content: [{ type: 'text', text: '차분한 여운으로 마무리해 주세요.' }],
          provenance: { blockId: 'frame.dir', origin: 'prompt' },
        },
      ],
    },
    currentInput: {
      id: 'input.now',
      zone: 'currentInput',
      authority: 'conversation',
      stability: 'volatile',
      category: 'current-input',
      content: [{ type: 'text', text: '계단을 올라간다.' }],
      provenance: { blockId: 'input.now', origin: 'current' },
    },
  };
  ir.cacheAnchors = defaultSemanticCacheAnchors(ir);
  const prompt = compileSemanticPromptIR(ir);
  return {
    role: 'main',
    modelId,
    stable: {
      contract: 'Write the story cleanly.',
      tools: [],
    },
    generation: modelId.startsWith('claude-')
      ? {
          maxOutputTokens: 8192,
          temperature: null,
          thinkingMode: 'adaptive',
          cacheMode: 'automatic',
          cacheTtl: '5m',
        }
      : {
          maxOutputTokens: 8192,
          temperature: null,
          thinkingLevel: 'HIGH',
        },
    input: { task: '계단을 올라간다.', controls: {}, results: [] },
    prompt,
  };
}

// Golden SHA-256 digests computed directly from main (v0.57.6 / b7f3a1ce) before PR 1 (Lia A2).
const GOLDEN_LEGACY_ANTHROPIC_REALTIME_SHA256 =
  'eec3e45f94cd6fdb33d89c7355aec4663d8c22a16f83741bd9813335d8602444';
const GOLDEN_LEGACY_ANTHROPIC_BATCH_SHA256 =
  '37985ae476129641780a926c684ac8729f0b40255c88e0dc183c6c8820c7088f';
const GOLDEN_LEGACY_VERTEX_REALTIME_SHA256 =
  'f896644ebea0ea516b9363f2ca297cd781d6b2c91ff839cf5e5fbcb21c14db5e';
const GOLDEN_LEGACY_VERTEX_DEFERRED_SHA256 =
  '76ff5db08bb0d8c7dcca87ded1caf331999b05e7916763e1ff5d9b0e0ffa1c38';

describe('Legacy risu-native-prompt-2 byte-identity golden locks (Lia A2)', () => {
  test('Anthropic realtime & batch wire bodies remain byte-identical with preserved synthetic boundary and capabilityVersion', async () => {
    const req = legacyPromptRequest('claude-fable-5-2', true);
    const realtime = encodeAnthropic(req);
    expect(realtime.messageMetadata?.capabilityVersion).toBe('native-wire-2026-10-17');
    expect(realtime.messageMetadata?.wireBlockMap).toBeUndefined();
    expect(realtime.messageMetadata?.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'ANTHROPIC_SYSTEM_BOUNDARY_ASSISTANT_INSERTED' })
    );
    expect(sha256Hex(JSON.stringify(realtime.body))).toBe(GOLDEN_LEGACY_ANTHROPIC_REALTIME_SHA256);

    const conn: ProviderConnection = {
      id: 'anthropic-conn',
      protocol: 'anthropic-messages-v1',
      endpoint: 'https://api.anthropic.com/v1',
      credentialRef: 'ANTHROPIC_API_KEY',
    };
    const batch = await anthropicBatchAdapter.prepare(conn, req, {
      signal: new AbortController().signal,
      resolveCredential: () => 'sk-ant-test-key',
    });
    expect(batch.requestSha256).toBe(GOLDEN_LEGACY_ANTHROPIC_BATCH_SHA256);
    expect(
      buildPrefixFingerprint('anthropic-messages-v1', req.modelId, realtime.body, req)
    ).toBeDefined();
  });

  test('Vertex realtime & deferred wire bodies remain byte-identical with preserved capabilityVersion', async () => {
    const req = legacyPromptRequest('gemini-4-carbon', false);
    const realtime = encodeVertex(req, 'vertex-gemini-v1', { executionMode: 'realtime' });
    expect(realtime.messageMetadata?.capabilityVersion).toBe('native-wire-2026-09-07');
    expect(realtime.messageMetadata?.wireBlockMap).toBeUndefined();
    expect(sha256Hex(JSON.stringify(realtime.body))).toBe(GOLDEN_LEGACY_VERTEX_REALTIME_SHA256);

    const conn: ProviderConnection = {
      id: 'vertex-conn',
      protocol: 'vertex-gemini-v1',
      endpoint: VERTEX_GLOBAL_ENDPOINT,
      credentialRef: 'VERTEX_TOKEN',
    };
    const deferred = await vertexDeferredAdapter.prepare(conn, req, {
      signal: new AbortController().signal,
      resolveCredential: () => 'ya29.test-token',
    });
    expect(deferred.requestSha256).toBe(GOLDEN_LEGACY_VERTEX_DEFERRED_SHA256);
  });
});

describe('Semantic IR batch encoding and restart recovery parity', () => {
  test('Anthropic batch recovers a persisted Semantic IR batch run without re-submitting and rejects mutated prompts', async () => {
    const store = createBatchStore('run-ir-1', 'att-1');
    const req = semanticPromptRequest('claude-fable-5-2');
    const conn: ProviderConnection = {
      id: 'anthropic-conn',
      protocol: 'anthropic-messages-v1',
      endpoint: 'https://api.anthropic.com/v1',
      credentialRef: 'ANTHROPIC_API_KEY',
    };
    const opts = {
      signal: new AbortController().signal,
      resolveCredential: () => 'sk-ant-test-key',
    };

    const prepared1 = await anthropicBatchAdapter.prepare(conn, req, opts);
    const prepared2 = await anthropicBatchAdapter.prepare(conn, req, opts);
    expect(prepared1.requestSha256).toBe(prepared2.requestSha256);
    expect(prepared1.wire.prefixFingerprint?.blocks.at(-1)?.blockId).toBe('frame.dir');

    // Seed persisted completed batch row as if server crashed after fetching result
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO provider_batches(
          attempt_id, owner_kind, run_id, job_id, protocol, ordinal, batch_id, custom_id,
          request_sha256, status, result, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        'att-1',
        'run',
        'run-ir-1',
        null,
        'anthropic-messages-v1',
        0,
        'msgbatch_123',
        'att-1',
        prepared1.requestSha256,
        'ended',
        JSON.stringify({
          custom_id: 'att-1',
          result: {
            type: 'succeeded',
            message: {
              id: 'msg_batch_1',
              type: 'message',
              role: 'assistant',
              model: 'claude-fable-5-2',
              content: [{ type: 'text', text: '등대 꼭대기에서 바다가 펼쳐졌다.' }],
              stop_reason: 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 120, output_tokens: 45 },
            },
          },
        }),
        now,
        now
      );

    // Recovery succeeds with zero HTTP calls
    const recovered = await new ProviderBatchRun(store, { kind: 'run', id: 'run-ir-1' }).execute(
      conn,
      req,
      {
        ...opts,
        onWire: (_wire, resumeAttemptId) => resumeAttemptId ?? 'att-unexpected',
      }
    );
    expect(recovered.status).toBe('completed');
    expect(recovered.text).toBe('등대 꼭대기에서 바다가 펼쳐졌다.');

    // Mutated Semantic IR prompt triggers ANTHROPIC_BATCH_RECOVERY_MISMATCH
    const mutated = structuredClone(req);
    (mutated.prompt!.messages[0]!.content[0] as { text: string }).text += ' drifted';
    const mismatch = await new ProviderBatchRun(store, { kind: 'run', id: 'run-ir-1' }).execute(
      conn,
      mutated,
      {
        ...opts,
        onWire: (_wire, resumeAttemptId) => resumeAttemptId ?? 'att-unexpected',
      }
    );
    expect(mismatch.status).toBe('error');
    expect(mismatch.error?.code).toBe('ANTHROPIC_BATCH_RECOVERY_MISMATCH');
  });

  test('Anthropic batch materializes uimori-file:// attachments before hashing and sending', async () => {
    const fileText = '오르카 등대 배치 첨부 원문';
    const fileBytes = Buffer.from(fileText, 'utf8');
    const fileBase64 = fileBytes.toString('base64');
    const fileHash = sha256Hex(fileText);
    const req = semanticPromptRequest('claude-fable-5-2');
    const irPrompt = compileSemanticPromptIR({
      version: SEMANTIC_PROMPT_IR_VERSION,
      constitution: [
        {
          id: 'const.1',
          zone: 'constitution',
          authority: 'creative-policy',
          stability: 'session-static',
          category: 'creative-policy',
          content: [{ type: 'text', text: 'Write literary Korean prose.' }],
          provenance: { blockId: 'const.1', origin: 'prompt' },
        },
      ],
      canon: [],
      immutableTranscript: [],
      turnFrame: { context: [], directives: [] },
      currentInput: {
        id: 'input.file',
        zone: 'currentInput',
        authority: 'conversation',
        stability: 'volatile',
        category: 'current-input',
        content: [
          { type: 'text', text: '첨부 문서를 참고해 주세요.' },
          {
            type: 'file',
            file: {
              hash: fileHash,
              name: 'harbor.txt',
              mime: 'text/plain',
              bytes: fileBytes.byteLength,
              kind: 'text',
            },
          },
        ],
        provenance: { blockId: 'input.file', origin: 'current' },
      },
    });
    const fileReq: ProviderRequest = { ...req, prompt: irPrompt };
    const conn: ProviderConnection = {
      id: 'anthropic-conn',
      protocol: 'anthropic-messages-v1',
      endpoint: 'https://api.anthropic.com/v1',
      credentialRef: 'ANTHROPIC_API_KEY',
    };
    let resolveFileCalls = 0;
    const prepared = await anthropicBatchAdapter.prepare(conn, fileReq, {
      signal: new AbortController().signal,
      resolveCredential: () => 'sk-ant-test-key',
      resolveFile: () => {
        resolveFileCalls++;
        return { mime: 'text/plain', base64: fileBase64 };
      },
    });
    expect(resolveFileCalls).toBe(1);
    const payload = prepared.createBody('att-file-1');
    expect(payload).toContain(fileText);
    expect(payload).not.toContain('uimori-file://');
  });

  test('Vertex deferred recovers a persisted Semantic IR batch run cleanly', async () => {
    const store = createBatchStore('run-ir-v1', 'att-v1');
    const req = semanticPromptRequest('gemini-4-carbon');
    const conn: ProviderConnection = {
      id: 'vertex-conn',
      protocol: 'vertex-gemini-v1',
      endpoint: VERTEX_GLOBAL_ENDPOINT,
      credentialRef: 'VERTEX_TOKEN',
    };
    const opts = {
      signal: new AbortController().signal,
      resolveCredential: () => 'ya29.test-token',
    };

    const prepared1 = await vertexDeferredAdapter.prepare(conn, req, opts);
    const prepared2 = await vertexDeferredAdapter.prepare(conn, req, opts);
    expect(prepared1.requestSha256).toBe(prepared2.requestSha256);
    expect(prepared1.wire.prefixFingerprint).toBeDefined();

    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO provider_batches(
          attempt_id, owner_kind, run_id, job_id, protocol, ordinal, batch_id, custom_id,
          request_sha256, status, result, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        'att-v1',
        'run',
        'run-ir-v1',
        null,
        'vertex-gemini-v1',
        0,
        'int_deferred_123',
        'att-v1',
        prepared1.requestSha256,
        'completed',
        JSON.stringify({
          kind: 'interaction',
          customId: 'att-v1',
          interaction: {
            id: 'int_deferred_123',
            status: 'completed',
            steps: [
              {
                type: 'model_output',
                content: [{ type: 'text', text: '안개 너머로 항구 불빛이 비쳤다.' }],
              },
            ],
            usage: { total_input_tokens: 110, total_output_tokens: 40 },
          },
        }),
        now,
        now
      );

    const recovered = await new ProviderBatchRun(store, { kind: 'run', id: 'run-ir-v1' }).execute(
      conn,
      req,
      {
        ...opts,
        onWire: (_wire, resumeAttemptId) => resumeAttemptId ?? 'att-unexpected',
      }
    );
    expect(recovered.status).toBe('completed');
    expect(recovered.text).toBe('안개 너머로 항구 불빛이 비쳤다.');
  });
});
