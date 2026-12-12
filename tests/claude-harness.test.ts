import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { acpThoughtOption } from '../core/acp.js';
import { resolveAcpPaths } from '../server/acp/acp-environment.js';
import { ClaudeHarness, parseClaudeInitModels } from '../server/acp/claude-harness.js';
import { HarnessError, type HarnessTurn } from '../server/acp/harness-turn.js';

const cli = fileURLToPath(new URL('./fixtures/claude-harness.mjs', import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(mode = 'default') {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-claude-'));
  dirs.push(dir);
  const paths = resolveAcpPaths(join(dir, 'app.sqlite'));
  const harness = new ClaudeHarness(paths, { executable: process.execPath, args: [cli, mode] });
  const turn: HarnessTurn = {
    sessionId: 'local-id',
    remoteId: null,
    onRemoteId: vi.fn(),
    modelId: 'sonnet',
    thoughtLevel: 'high',
    instructions: '개인 지침',
    text: '문장 초안',
    images: [{ mimeType: 'image/webp', data: 'YWNw' }],
    signal: new AbortController().signal,
    onText: vi.fn(),
    onThought: vi.fn(),
    onUsage: vi.fn(),
  };
  return { paths, harness, turn };
}
const mcp = { url: 'http://127.0.0.1:1/api/acp/mcp', token: 'mock-turn-secret' };

test('Claude Code status returns a dedicated login command without CLI account data', async () => {
  const { paths, harness } = setup();
  const status = await harness.status();
  expect(status).toMatchObject({
    harness: 'claude',
    state: 'idle',
    version: '2.1.345',
    accountTier: 'Claude Max 5x',
    error: null,
  });
  const modelOpt = status.configOptions.find((item) => item.id === 'model');
  expect(modelOpt?.options.map((item) => [item.value, item.name, Boolean(item.secondary)])).toEqual(
    [
      ['default', '기본 (Opus 5.5)', false],
      ['opus', 'Opus 5.5', false],
      ['claude-fable-5-2', 'Fable 5.2', false],
      ['sonnet', 'Sonnet 5.5', false],
      ['haiku', 'Haiku 5.5', false],
      ['claude-opus-4-6', 'Opus 4.6', true],
      ['claude-haiku-4-5-20251001', 'Haiku 4.5', true],
    ]
  );
  expect(
    acpThoughtOption(status.configOptions, 'claude-opus-4-6')?.options.map((o) => o.value)
  ).toEqual(['default', 'low', 'medium', 'high', 'max']);
  expect(acpThoughtOption(status.configOptions, 'claude-haiku-4-5-20251001')).toBeUndefined();
  expect(status.loginCommand).toContain(join(paths.homeDir, 'claude', '.claude'));
  expect(JSON.stringify(status)).not.toContain('hidden@example.com');
  expect((await setup('signed-out').harness.status()).state).toBe('login_required');
  expect((await setup('old').harness.status()).state).toBe('error');
  expect(
    (await new ClaudeHarness(paths, { executable: join(paths.homeDir, 'missing') }).status()).state
  ).toBe('missing');
  const fallback = await setup('no-init-models').harness.status();
  expect(
    fallback.configOptions.find((item) => item.id === 'model')?.options.map((o) => o.value)
  ).toEqual(['default', 'sonnet', 'opus', 'haiku', 'fable']);
});

test('Claude Code runs explicit granular models and omits --model for default', async () => {
  const { harness, turn } = setup();
  turn.modelId = 'claude-opus-4-6';
  turn.thoughtLevel = 'max';
  await harness.run(turn, mcp);
  const firstReport = JSON.parse(
    vi
      .mocked(turn.onText)
      .mock.calls.map(([text]) => text)
      .join('')
  );
  expect(firstReport.args[firstReport.args.indexOf('--model') + 1]).toBe('claude-opus-4-6');
  expect(firstReport.args[firstReport.args.indexOf('--effort') + 1]).toBe('max');

  const second = setup();
  second.turn.modelId = 'default';
  second.turn.thoughtLevel = 'default';
  await second.harness.run(second.turn, mcp);
  const secondReport = JSON.parse(
    vi
      .mocked(second.turn.onText)
      .mock.calls.map(([text]) => text)
      .join('')
  );
  expect(secondReport.args).not.toContain('--model');
  expect(secondReport.args).not.toContain('--effort');
  expect(parseClaudeInitModels({})).toEqual([]);
});

test('restricts local access, isolates credentials, sends text and images privately, and streams one copy of the answer', async () => {
  vi.stubEnv('ANTHROPIC_API_KEY', 'sensitive');
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'sensitive');
  vi.stubEnv('UIMORI_ACCESS_TOKEN', 'sensitive');
  const { paths, harness, turn } = setup();
  await harness.run(turn, mcp);
  const chunks = vi.mocked(turn.onText).mock.calls.map(([text]) => text);
  expect(chunks).toHaveLength(2);
  const report = JSON.parse(chunks.join(''));
  expect(report).toMatchObject({
    home: join(paths.homeDir, 'claude'),
    config: join(paths.homeDir, 'claude', '.claude'),
    cwd: join(paths.workDir, 'claude'),
    ambientKeys: [],
    input: {
      message: {
        role: 'user',
        content: [
          { type: 'text', text: turn.text },
          { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'YWNw' } },
        ],
      },
    },
    instructions: turn.instructions,
  });
  const args: string[] = report.args;
  for (const flag of [
    '-p',
    '--restricted',
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--include-partial-messages',
  ]) {
    expect(args).toContain(flag);
  }
  const arg = (flag: string) => args[args.indexOf(flag) + 1];
  expect(arg('--model')).toBe('sonnet');
  expect(arg('--effort')).toBe('high');
  expect(arg('--tools')).toBe('WebSearch');
  expect(arg('--prompt-suggestions')).toBe('false');
  expect(arg('--allowedTools')).toBe('WebSearch,mcp__uimori__*');
  expect(arg('--permission-prompts')).toBe('none');
  expect(JSON.parse(arg('--settings')).permissions.deny).toContain('Read(//**)');
  for (const value of [turn.text, turn.instructions, mcp.token])
    expect(args.join(' ')).not.toContain(value);
  expect(turn.onRemoteId).toHaveBeenCalledExactlyOnceWith(arg('--session-id'));
  expect(turn.onThought).toHaveBeenCalledExactlyOnceWith('작업 중');
  expect(turn.onUsage).toHaveBeenCalledExactlyOnceWith({ used: 50, size: 200_000 });
  expect(readdirSync(report.cwd)).toEqual([]);
});

test('a successful non-streamed result is delivered once', async () => {
  const { harness, turn } = setup('result-only');
  await harness.run(turn, mcp);
  expect(turn.onText).toHaveBeenCalledTimes(1);
});

test('a missing Claude transcript never starts a replacement session', async () => {
  const { harness, turn } = setup('resume-missing');
  turn.remoteId = '4610db03-c3ec-4147-935c-942007e3163d';
  await expect(harness.run(turn, mcp)).rejects.toThrow('Claude Code 대화를 이어가지 못했어요.');
  expect(turn.onRemoteId).not.toHaveBeenCalled();
  expect(turn.onText).not.toHaveBeenCalled();
});

test.each(['error', 'incomplete'])(
  'reports %s CLI output safely and never replays the turn',
  async (mode) => {
    const { paths, harness, turn } = setup(mode);
    const failure = await harness.run(turn, mcp).catch((reason: unknown) => reason);
    expect(failure).toBeInstanceOf(HarnessError);
    expect(String(failure)).not.toContain(mcp.token);
    expect(turn.onText).not.toHaveBeenCalled();
    expect(turn.onRemoteId).toHaveBeenCalledTimes(1);
    expect(readdirSync(join(paths.workDir, 'claude'))).toEqual([]);
  }
);
