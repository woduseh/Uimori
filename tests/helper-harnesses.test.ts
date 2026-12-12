import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { AcpSessionDetail, AcpStatus } from '../core/acp.js';
import { createApp } from '../server/app.js';
import { CodexRuntime } from '../server/providers/codex-runtime.js';
import { emptyCodexUsage } from '../server/providers/codex-runtime-primitives.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';

const sessions = '/api/acp/sessions';
const scope = { kind: 'library', workId: 'work' };
const model = (id: string, effort: 'high' | 'low') => ({
  id,
  name: id,
  capabilities: { tools: null, structuredOutput: null },
  priceRevision: null,
  options: { thinking: [effort] },
});

async function start(dir: string) {
  const dbPath = join(dir, 'app.sqlite');
  const runtime = new CodexRuntime(dbPath, { enabled: false });
  vi.spyOn(runtime, 'status').mockResolvedValue({
    available: true,
    authenticated: true,
    authMode: 'chatgpt',
    version: '0.177.1',
    error: null,
    login: null,
    planType: null,
    limits: [],
    credits: null,
  });
  vi.spyOn(runtime, 'catalog').mockResolvedValue([model('first', 'high'), model('second', 'low')]);
  const execute = vi.spyOn(runtime, 'executeAgent');
  const app = await createApp({
    dbPath,
    buildId: 'helper-test',
    testMode: true,
    codexRuntime: runtime,
    acp: { executable: 'uimori-test-absent-agy' },
  });
  return { app, execute };
}

test('Codex sessions stay isolated through tool approval, cancellation, restart and deletion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-helper-'));
  let { app, execute } = await start(dir);
  try {
    const status = (await app.inject('/api/acp/status')).json() as AcpStatus;
    expect(status.harnesses.map((h) => [h.harness, h.state])).toEqual([
      ['agy', 'missing'],
      ['codex', 'idle'],
      ['claude', 'missing'],
    ]);
    const create = (extra: object = {}) =>
      app.inject({ method: 'POST', url: sessions, payload: { scope, harness: 'codex', ...extra } });
    expect((await create({ harness: 'unknown' })).statusCode).toBe(400);
    expect((await create({ modelId: 'first', thoughtLevel: 'low' })).statusCode).toBe(400);
    const first = (await create()).json();
    const second = (await create()).json();
    expect(first).toMatchObject({ harness: 'codex', modelId: 'first', thoughtLevel: 'high' });
    const url = sessions + '/' + first.id;
    const patch = (payload: object) => app.inject({ method: 'PATCH', url, payload });
    expect((await patch({ harness: 'claude' })).statusCode).toBe(400);
    expect((await patch({ modelId: 'second' })).json()).toMatchObject({
      modelId: 'second',
      thoughtLevel: 'low',
    });
    const read = async (id = first.id) =>
      (await app.inject(sessions + '/' + id)).json() as AcpSessionDetail;
    const send = (id: string, text: string) =>
      app.inject({
        method: 'POST',
        url: sessions + '/' + id + '/messages',
        payload: {
          text,
          selection: { sourceId: 'scene', sourceHash: 'hash', text: 'selection-' + text },
        },
      });
    updateAgentPermissions(app.store, { helperConfirmPaidGeneration: true });
    const seen: string[] = [];
    execute.mockImplementation(async (_connection, request, options) => {
      const label = request.text.split('[/UIMORI_CONTEXT]').at(-1)!.trim();
      options.helperThread!.onStarted('thread-' + label);
      const call = (name: string, args: Record<string, string>) =>
        options.onToolCall({ name, arguments: args, callId: name }, options.signal);
      const selection = await call('resource_read', { source: 'selection' });
      seen.push(JSON.parse(selection.text).text);
      const paid = await call('task_control', { action: 'scene_request' });
      return {
        status: 'completed',
        text: paid.text,
        refusal: null,
        error: null,
        opaqueState: null,
        usage: emptyCodexUsage(),
        toolCalls: [],
      };
    });
    await Promise.all([send(first.id, 'A'), send(second.id, 'B')]);
    const approval = async (id: string) =>
      vi.waitFor(async () => {
        const detail = await read(id);
        expect(detail.pendingPermissions).toHaveLength(1);
        return detail.pendingPermissions[0];
      });
    const a = await approval(first.id);
    const b = await approval(second.id);
    expect(a.risk).toBe('paid');
    expect((await app.inject('/api/maintenance')).json().activeWork).toBe(2);
    expect(seen.sort()).toEqual(['selection-A', 'selection-B']);
    expect((await send(first.id, 'busy')).statusCode).toBe(409);
    expect((await patch({ modelId: 'first' })).statusCode).toBe(409);
    const deny = (requestId: string) =>
      app.inject({
        method: 'POST',
        url: url + '/permissions/' + requestId,
        payload: { decision: 'deny' },
      });
    expect((await deny(b.requestId)).statusCode).toBe(404);
    expect((await deny(a.requestId)).statusCode).toBe(200);
    await app.inject({ method: 'POST', url: sessions + '/' + second.id + '/cancel' });
    await vi.waitFor(async () => {
      expect((await read()).messages.at(-1)?.toolCalls).toMatchObject([
        { status: 'completed' },
        { status: 'rejected' },
      ]);
      expect((await read(second.id)).messages.at(-1)?.stopReason).toBe('cancelled');
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect((await app.inject('/api/maintenance')).json().activeWork).toBe(0);
    expect(app.store.db.prepare('SELECT count(*) AS n FROM runs').get()?.n).toBe(0);
    expect(execute.mock.calls[0][1].tools.map((tool) => tool.name)).not.toContain('image_studio');
    const stale = execute.mock.calls[0][2];
    await expect(
      stale.onToolCall(
        { name: 'resource_read', arguments: { source: 'selection' }, callId: 'late' },
        new AbortController().signal
      )
    ).rejects.toThrow();
    await app.close();
    ({ app, execute } = await start(dir));
    const restored = await read();
    expect(restored.messages[0].text).toBe('A');
    expect(restored.session.title).toBe('A');
    expect(JSON.stringify(restored)).not.toContain('selection-A');
    expect(JSON.stringify(restored)).not.toContain('thread-A');
    execute.mockRejectedValue(new Error('private diagnostics'));
    await send(first.id, 'resume');
    await vi.waitFor(async () => expect((await read()).messages.at(-1)?.error).toBeTruthy());
    expect((await read()).messages.at(-1)?.error).not.toContain('private diagnostics');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][2].helperThread?.id).toBe('thread-A');
    expect(execute.mock.calls[0][1]).toMatchObject({ modelId: 'second', reasoningEffort: 'low' });
    expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(200);
    expect(
      app.store.db.prepare('SELECT DISTINCT session_id FROM acp_session_messages').all()
    ).toEqual([{ session_id: second.id }]);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
