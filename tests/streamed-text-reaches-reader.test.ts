import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { parseStoryUi } from '#story-ui';
import { CHAT_TRANSCRIPT_FORMAT, CHAT_TRANSCRIPT_VERSION } from '../core/chat-transcript.js';
import type { ResponseChunk, ResponseStreamPage } from '../core/response-stream.js';
import type { ChatDetail, Job, Run } from '../core/types.js';
import { createApp, type App } from '../server/app.js';
import { normalizeStoryUiOutput } from '../server/story/story-ui.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { type CapturedRequest, loopbackProvider, sse } from './fixtures/loopback-provider.js';

type Split = (text: string) => number[];
type Turn = {
  role: string;
  sample: string | null;
  sent: string;
  visible: string;
  finish: () => void;
};

const MARKER_TAG = /<\/?UIMORI_UI_TRANSLATION(?:_X)*_\d+>/gu;
const MARKER_BLOCK = /<(UIMORI_UI_TRANSLATION(?:_X)*_\d+)>[\s\S]*?<\/\1>/gu;

const splits: Record<string, Split> = {
  'one delta per response': () => [],
  'every character of every marker tag its own delta': (text) => {
    const cuts: number[] = [];
    for (const match of text.matchAll(MARKER_TAG))
      for (let index = match.index; index <= match.index + match[0].length; index++)
        cuts.push(index);
    for (let index = 500; index < text.length; index += 500) cuts.push(index);
    return cuts;
  },
  'a delta every 7 characters': (text) =>
    Array.from({ length: Math.floor(text.length / 7) }, (_, index) => (index + 1) * 7),
};

function deltas(text: string, cuts: number[]) {
  const points = [...new Set(cuts.filter((cut) => cut > 0 && cut < text.length))].sort(
    (a, b) => a - b
  );
  return [0, ...points].map((start, index) => text.slice(start, points[index] ?? text.length));
}

function stringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringLeaves);
  if (value && typeof value === 'object') return Object.values(value).flatMap(stringLeaves);
  return [];
}

function sampleText(request: CapturedRequest) {
  for (const leaf of stringLeaves(JSON.parse(request.body))) {
    const match = /<Sample_Text>\n([\s\S]*?)\n<\/Sample_Text>/u.exec(leaf);
    if (match) return match[1];
  }
  return null;
}

const translateProse = (prose: string) => prose.replaceAll('EN-', 'KO-');

function fakeTranslation(sample: string) {
  let sent = '';
  let visible = '';
  let last = 0;
  for (const block of sample.matchAll(MARKER_BLOCK)) {
    const prose = translateProse(sample.slice(last, block.index));
    sent += prose + block[0];
    visible += prose;
    last = block.index + block[0].length;
  }
  const tail = translateProse(sample.slice(last));
  return { sent: sent + tail, visible: visible + tail };
}

function paragraph(index: number) {
  const id = String(index).padStart(3, '0');
  return `EN-${id} Mira walked the harbor wall and counted the lanterns while x < y held for ${index} tides. 미라는 등불을 하나씩 세며 방파제를 따라 걸었다 — 바람은 <소금>과 기름 냄새를 실어 왔다. The bell rang twice, and nobody on the pier looked up from the nets.`;
}

const storyUiBlocks = [
  '<a2ui>root = Message("항구에 도착했어", "미라")</a2ui>',
  '<a2ui>root = Column([Text("Harbor status"), Button(Text("Ring the bell"), action=Event("ring"))])</a2ui>',
  '<a2ui>root = Message("The tide is turning", "Harbor master")</a2ui>',
  '<a2ui>root = Column([Text("Lanterns lit"), Text("Nets mended")])</a2ui>',
].map((expression) => normalizeStoryUiOutput(expression));

function sceneText() {
  const parts: string[] = [];
  for (let index = 1; index <= 48; index++) {
    parts.push(paragraph(index));
    if (index % 12 === 6) parts.push(storyUiBlocks[(index - 6) / 12]!);
  }
  return parts.join('\n\n');
}

const MAIN_TEXT = Array.from(
  { length: 12 },
  (_, index) =>
    `${index + 1}. 미라는 등대 계단을 올랐다. The wind knocked on the window; 3 < 5 and <b>bold</b> stays literal.`
).join('\n\n');

let app: App;
let url: string;
let directory: string;
let provider: Awaited<ReturnType<typeof loopbackProvider>>;
let split: Split = splits['one delta per response']!;
const turns: Turn[] = [];

async function call<T>(path: string, body?: unknown, method?: string) {
  const response = await fetch(`${url}${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, value: (await response.json()) as T };
}

async function api<T = any>(path: string, body?: unknown, method?: string) {
  const { status, value } = await call<T>(path, body, method);
  expect(status, JSON.stringify(value)).toBe(200);
  return value;
}

function respond(request: CapturedRequest, response: ServerResponse) {
  const role = String(JSON.parse(request.body).role);
  const sample = role === 'translation' ? sampleText(request) : null;
  const { sent, visible } =
    role === 'translation'
      ? fakeTranslation(sample ?? '')
      : { sent: MAIN_TEXT, visible: MAIN_TEXT };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const delta of deltas(sent, split(sent))) response.write(sse({ type: 'text_delta', delta }));
  return new Promise<void>((done) => {
    turns.push({
      role,
      sample,
      sent,
      visible,
      finish: () => {
        response.write(sse({ type: 'usage', inputTokens: 10, outputTokens: 10, costUsd: null }));
        response.end(sse({ type: 'done', reason: 'stop' }));
        done();
      },
    });
  });
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'uimori-streamed-text-'));
  app = await createApp({
    dbPath: join(directory, 'story.sqlite'),
    instanceId: randomUUID(),
    buildId: 'streamed-text-reaches-reader',
  });
  url = await app.listen({ port: 0, host: '127.0.0.1' });
  provider = await loopbackProvider(respond);
  const connection = await api('/api/connections', {
    title: 'Scripted streaming provider',
    protocol: 'fixture-sse-v1',
    endpoint: provider.endpoint,
    enabled: true,
  });
  const model = await api('/api/model-presets', {
    title: 'Scripted streaming model',
    connectionId: connection.id,
    modelId: 'scripted-streaming-model',
    tokenizer: 'gemini-gemma4',
    inputTokenLimit: 65536,
    maxOutputTokens: 8192,
    temperature: null,
  });
  const workspace = await api('/api/model-workspace');
  await api(
    '/api/model-workspace',
    {
      expectedRevision: workspace.revision,
      routes: { ...workspace.routes, main: { id: model.id }, translation: { id: model.id } },
      titleModel: null,
      translationPolicy: {
        ...workspace.translationPolicy,
        judgment: { ...workspace.translationPolicy.judgment, enabled: false },
      },
    },
    'PUT'
  );
});

afterAll(async () => {
  for (const turn of turns) turn.finish();
  await provider?.close();
  await app?.close();
  await rm(directory, { recursive: true, force: true });
});

async function chatWithScene(text: string | null) {
  const owner = await api('/api/content', fixtureBotInput());
  const draft = await api('/api/chats', { title: 'Streamed text', botId: owner.id });
  if (text === null) return api<ChatDetail>(`/api/chats/${draft.id}`);
  const profile = await api(`/api/chats/${draft.id}/profile`);
  const { chat } = await api('/api/chats/import-transcript', {
    idempotencyKey: randomUUID(),
    transcript: {
      format: CHAT_TRANSCRIPT_FORMAT,
      version: CHAT_TRANSCRIPT_VERSION,
      exportedAt: new Date().toISOString(),
      title: 'Streamed text',
      packageAttachments: profile.packageAttachments.map(
        ({ id, revision, role }: { id: string; revision: number; role: string }) => ({
          id,
          revision,
          role,
        })
      ),
      notes: [],
      entries: [{ request: 'Synthetic scene', text, translation: null }],
    },
  });
  return api<ChatDetail>(`/api/chats/${chat.id}`);
}

function streamReader(taskKind: 'main' | 'translation', taskId: string) {
  const chunks: ResponseChunk[] = [];
  let cursor = 0;
  const groups = () => {
    const byAttempt = new Map<string, ResponseChunk[]>();
    for (const chunk of chunks) {
      const key = JSON.stringify([chunk.attemptId, chunk.segment]);
      byAttempt.set(key, [...(byAttempt.get(key) ?? []), chunk]);
    }
    return [...byAttempt.values()];
  };
  return {
    chunks,
    groups,
    async read() {
      for (;;) {
        const { status, value } = await call<ResponseStreamPage>(
          `/api/response-streams/${taskKind}/${taskId}?after=${cursor}`
        );
        if (status === 404) return;
        expect(status).toBe(200);
        chunks.push(...value.chunks);
        cursor = value.cursor;
        if (!value.hasMore) return;
      }
    },
  };
}

async function untilTurn(index: number, finished: () => Promise<boolean>) {
  return vi.waitFor(
    async () => {
      if (turns.length > index) return true;
      if (await finished()) return false;
      throw new Error(`waiting for provider request ${index + 1}`);
    },
    { timeout: 10_000, interval: 10 }
  );
}

async function streamCatchesUp(
  reader: ReturnType<typeof streamReader>,
  group: number,
  expected: string
) {
  await vi.waitFor(
    async () => {
      await reader.read();
      const text = (reader.groups()[group] ?? []).map((chunk) => chunk.text).join('');
      expect(text, `streamed text of provider response ${group + 1}`).toBe(expected);
    },
    { timeout: 5_000, interval: 10 }
  );
}

function expectContiguous(reader: ReturnType<typeof streamReader>) {
  const seqs = reader.chunks.map((chunk) => chunk.seq);
  expect(new Set(seqs).size, 'no chunk is delivered twice').toBe(seqs.length);
  expect(
    seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]!),
    'chunks arrive in sequence order'
  ).toBe(true);
  for (const group of reader.groups()) {
    let offset = 0;
    for (const chunk of group) {
      expect(chunk.offset, 'each chunk starts where the previous one ended').toBe(
        offset + chunk.text.length
      );
      offset = chunk.offset;
    }
  }
}

test('main generation: the reader streams exactly the text that is saved, from one provider call', async () => {
  split = splits['a delta every 7 characters']!;
  const before = provider.requests.length;
  const firstTurn = turns.length;
  const detail = await chatWithScene(null);
  const run = await api<Run>(`/api/chats/${detail.chat.id}/runs`, {
    request: '등대 장면을 이어 써 주세요.',
    expectedRevision: detail.chat.headRevision,
    expectedSettingsRevision: detail.chat.settingsRevision,
    idempotencyKey: randomUUID(),
  });
  const reader = streamReader('main', run.id);
  expect(await untilTurn(firstTurn, async () => false)).toBe(true);
  await streamCatchesUp(reader, 0, MAIN_TEXT);
  turns[firstTurn]!.finish();
  const finished = await vi.waitFor(
    async () => {
      const value = await api<Run>(`/api/runs/${run.id}`);
      expect(value.status).not.toMatch(/^(queued|running)$/u);
      return value;
    },
    { timeout: 10_000, interval: 10 }
  );

  expect(finished.status).toBe('completed');
  const saved = (await api<ChatDetail>(`/api/chats/${detail.chat.id}`)).sources.at(-1)?.text;
  expect(saved).toBe(MAIN_TEXT);
  expect(reader.groups()).toHaveLength(1);
  expect(
    reader
      .groups()[0]!
      .map((chunk) => chunk.text)
      .join('')
  ).toBe(saved);
  expectContiguous(reader);
  expect(provider.requests.length - before).toBe(1);
});

describe.each(Object.keys(splits))('translation with Story UI blocks, %s', (name) => {
  test('the reader never sees a marker, offsets stay contiguous, every block is restored, one call per chunk', async () => {
    split = splits[name]!;
    const source = sceneText();
    const before = provider.requests.length;
    const firstTurn = turns.length;
    const detail = await chatWithScene(source);
    const scene = detail.sources.at(-1)!;
    expect(scene.text).toBe(source);
    const job = await api<Job>(`/api/sources/${scene.id}/translation`, {});
    const reader = streamReader('translation', job.id);
    const jobDone = async () =>
      !/^(queued|running)$/u.test((await api<Job>(`/api/jobs/${job.id}`)).status);

    let turn = 0;
    while (await untilTurn(firstTurn + turn, jobDone)) {
      const current = turns[firstTurn + turn]!;
      expect(current.role).toBe('translation');
      await streamCatchesUp(reader, turn, current.visible);
      current.finish();
      turn++;
    }

    const finished = await api<Job>(`/api/jobs/${job.id}`);
    expect(finished.status, finished.error ?? '').toBe('completed');
    const saved = finished.result?.text ?? '';
    const ownTurns = turns.slice(firstTurn);

    expect(
      ownTurns.length,
      'a scene this long is translated in more than one call'
    ).toBeGreaterThan(1);
    expect(provider.requests.length - before).toBe(ownTurns.length);
    for (let index = 1; index <= 48; index++) {
      const id = `EN-${String(index).padStart(3, '0')} `;
      expect(
        ownTurns.filter((item) => item.sample?.includes(id)).length,
        `${id}is sent to the provider exactly once`
      ).toBe(1);
    }

    const streamed = reader.chunks.map((chunk) => chunk.text).join('');
    expect(streamed).not.toMatch(/UIMORI_UI_TRANSLATION/u);
    expect(reader.groups()).toHaveLength(ownTurns.length);
    reader.groups().forEach((group, index) => {
      expect(group.map((chunk) => chunk.text).join('')).toBe(ownTurns[index]!.visible);
    });
    expectContiguous(reader);

    expect(saved).not.toMatch(/UIMORI_UI_TRANSLATION/u);
    expect(saved).toBe(translateProse(source));
    expect(parseStoryUi(saved).filter((part) => part.kind === 'ui')).toEqual(
      parseStoryUi(source).filter((part) => part.kind === 'ui')
    );
  });
});
