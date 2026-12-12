import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import type { AcpSessionDetail, AcpStatus } from '../core/acp.js';
import { ClaudeHarness } from '../server/acp/claude-harness.js';
import { createApp } from '../server/app.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import { createFixtureChat } from './fixtures/chat.js';

const cli = fileURLToPath(new URL('./fixtures/claude-harness.mjs', import.meta.url));

async function start(dir: string) {
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'claude-helper-test',
    testMode: true,
    acp: {
      executable: 'uimori-missing-agy',
      claude: { executable: process.execPath, args: [cli, 'mcp'] },
    },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  return app;
}

test('Claude Code MCP approvals are tied to one live turn, and the CLI resumes after restarting Uimori', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-claude-helper-'));
  const run = vi.spyOn(ClaudeHarness.prototype, 'run');
  let app = await start(dir);
  try {
    const status = (await app.inject('/api/acp/status')).json() as AcpStatus;
    expect(status.state).toBe('missing');
    expect(status.harnesses).toContainEqual(
      expect.objectContaining({ harness: 'claude', state: 'idle' })
    );
    const chat = createFixtureChat(app.store, '현재 채팅');
    const target = createFixtureChat(app.store, '삭제 승인 대상');
    const created = await app.inject({
      method: 'POST',
      url: '/api/acp/sessions',
      payload: {
        scope: { kind: 'chat', chatId: chat.id },
        harness: 'claude',
        modelId: 'sonnet',
        thoughtLevel: 'high',
      },
    });
    expect(created.statusCode).toBe(200);
    const url = `/api/acp/sessions/${created.json().id}`;
    const read = async () => (await app.inject(url)).json() as AcpSessionDetail;
    const wait = (permission: boolean) =>
      vi.waitFor(
        async () => {
          const detail = await read();
          expect(detail.running, detail.messages.at(-1)?.error ?? undefined).toBe(permission);
          expect(detail.pendingPermissions).toHaveLength(permission ? 1 : 0);
          return detail;
        },
        { timeout: 4000 }
      );
    const send = async (name: string, args: Record<string, string>) => {
      const sent = await app.inject({
        method: 'POST',
        url: url + '/messages',
        payload: { text: JSON.stringify({ name, arguments: args }) },
      });
      expect(sent.statusCode).toBe(200);
      return (await wait(true)).pendingPermissions[0];
    };
    const decide = (id: string, decision: 'allow' | 'deny') =>
      app.inject({
        method: 'POST',
        url: url + '/permissions/' + id,
        payload: { decision },
      });
    const expired = async () => {
      const { url: mcpUrl, token } = run.mock.calls.at(-1)![1];
      const result = await fetch(mcpUrl, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }).then(
        (response) => response.status,
        (error: TypeError) => (error.cause as NodeJS.ErrnoException)?.code
      );
      expect([401, 'ECONNREFUSED']).toContain(result);
    };

    const remove = { action: 'delete', chatId: target.id };
    const first = await send('chat_manage', remove);
    expect(first.risk).toBe('delete');
    expect(first.summary).toContain('삭제 승인 대상');
    expect((await decide(first.requestId, 'deny')).statusCode).toBe(200);
    const rejected = (await wait(false)).messages.at(-1)!;
    expect(rejected.toolCalls?.[0].status).toBe('rejected');
    expect(JSON.parse(rejected.text)).toMatchObject({ resumed: false, error: true });
    expect(app.store.chat(target.id).title).toBe('삭제 승인 대상');
    await expired();
    await app.close();

    app = await start(dir);
    const restored = await read();
    expect(restored.session).toMatchObject({
      harness: 'claude',
      modelId: 'sonnet',
      thoughtLevel: 'high',
    });
    expect(restored.messages.at(-1)).toEqual(rejected);
    const approved = await send('chat_manage', remove);
    expect(app.store.chat(target.id).title).toBe('삭제 승인 대상');
    expect((await decide(approved.requestId, 'allow')).statusCode).toBe(200);
    const deleted = (await wait(false)).messages.at(-1)!;
    expect(deleted.toolCalls?.[0].status).toBe('completed');
    expect(JSON.parse(deleted.text)).toMatchObject({ resumed: true, error: false });
    expect(app.store.db.prepare('SELECT 1 FROM chats WHERE id=?').get(target.id)).toBeUndefined();
    await expired();

    updateAgentPermissions(app.store, { helperConfirmPaidGeneration: true });
    const paid = await send('task_control', {
      action: 'scene_request',
      chatId: chat.id,
      request: '다음 장면',
    });
    expect(paid.risk).toBe('paid');
    expect((await app.inject({ method: 'POST', url: url + '/cancel' })).json()).toMatchObject({
      cancelled: true,
    });
    const cancelled = (await wait(false)).messages.at(-1)!;
    expect(cancelled.stopReason).toBe('cancelled');
    expect((await decide(paid.requestId, 'allow')).statusCode).toBe(404);
    expect(app.store.db.prepare('SELECT count(*) AS n FROM runs').get()?.n).toBe(0);
    expect(run).toHaveBeenCalledTimes(3);
    expect(new Set(run.mock.calls.map(([, mcp]) => mcp.token)).size).toBe(3);
    await expired();
  } finally {
    run.mockRestore();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
