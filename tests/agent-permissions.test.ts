import { afterEach, expect, test } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { agentPermissions, updateAgentPermissions } from '../server/agent-permissions.js';
import { createApp, type App } from '../server/app.js';
import { invokeHelperSettingsTool } from '../server/helper-settings-tools.js';
import { modelWorkspace, updateModelWorkspace } from '../server/prompt-workspace.js';
import { Store } from '../server/store.js';

const snapshot = gunzipSync(
  readFileSync(join(import.meta.dirname, 'fixtures', 'backup-horizon-0.18.0', 'snapshot.db.gz'))
);
const directories: string[] = [];
const stores: Store[] = [];
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) if (store.db.isOpen) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function directory() {
  const created = mkdtempSync(join(tmpdir(), 'uimori-agent-permissions-'));
  directories.push(created);
  return created;
}
const workspaceBody = (db: DatabaseSync) =>
  String(db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get()!.body);

test.each([
  {
    name: 'both switches on',
    stored: { helperConfirmPaidGeneration: true, mcpAllowDelete: true },
    expected: { helperConfirmPaidGeneration: true, mcpAllowDelete: true },
  },
  {
    name: 'paid confirmation on and MCP deletion explicitly off',
    stored: { helperConfirmPaidGeneration: true, mcpAllowDelete: false },
    expected: { helperConfirmPaidGeneration: true, mcpAllowDelete: false },
  },
  {
    name: 'values that are not booleans',
    stored: { helperConfirmPaidGeneration: 'true', mcpAllowDelete: 1 },
    expected: { helperConfirmPaidGeneration: false, mcpAllowDelete: false },
  },
  {
    name: 'null values',
    stored: { helperConfirmPaidGeneration: null, mcpAllowDelete: null },
    expected: { helperConfirmPaidGeneration: false, mcpAllowDelete: false },
  },
  {
    name: 'MCP deletion on beside a switch already turned off in its own row',
    stored: { helperConfirmPaidGeneration: true, mcpAllowDelete: true },
    alreadyMoved: { mcpAllowDelete: 'false' },
    expected: { helperConfirmPaidGeneration: true, mcpAllowDelete: false },
  },
  {
    name: 'neither switch saved',
    stored: {},
    expected: { helperConfirmPaidGeneration: false, mcpAllowDelete: false },
  },
])(
  'a v0.18.0 database and its restored backup with $name in the prompt workspace open with the same switches',
  ({ stored, alreadyMoved, expected }) => {
    const folder = directory();
    const live = join(folder, 'app.sqlite');
    writeFileSync(live, snapshot);
    const previous = new DatabaseSync(live);
    const body = JSON.stringify({ ...JSON.parse(workspaceBody(previous)), ...stored });
    previous.prepare('UPDATE prompt_workspace SET body=? WHERE id=1').run(body);
    for (const [name, value] of Object.entries(alreadyMoved ?? {}))
      previous
        .prepare('INSERT INTO app_metadata(key,value) VALUES(?,?)')
        .run(`agent-permission:${name}`, value);
    previous.close();
    const restored = join(folder, 'restored.sqlite');
    writeFileSync(restored, readFileSync(live));

    for (const path of [restored, live]) {
      const store = new Store(path);
      stores.push(store);
      expect(agentPermissions(store.db)).toEqual(expected);
      const moved = JSON.parse(workspaceBody(store.db));
      expect(moved).not.toHaveProperty('helperConfirmPaidGeneration');
      expect(moved).not.toHaveProperty('mcpAllowDelete');
      if (!Object.keys(stored).length) expect(workspaceBody(store.db)).toBe(body);
      expect(store.chats()[0]!.title).toBe('Lantern river');

      const workspace = modelWorkspace(store);
      const saved = updateModelWorkspace(store, {
        expectedRevision: workspace.revision,
        routes: workspace.routes,
        translationPolicy: workspace.translationPolicy,
      });
      expect(saved.revision).toBe(workspace.revision + 1);
      expect(agentPermissions(store.db)).toEqual(expected);
    }
  }
);

test('a switch the owner changed after the move survives reopening the database', () => {
  const path = join(directory(), 'app.sqlite');
  writeFileSync(path, snapshot);
  const first = new Store(path);
  stores.push(first);
  updateAgentPermissions(first, { mcpAllowDelete: true });
  updateAgentPermissions(first, { helperConfirmPaidGeneration: true });
  updateAgentPermissions(first, { mcpAllowDelete: false });
  first.close();
  const reopened = new Store(path);
  stores.push(reopened);
  expect(agentPermissions(reopened.db)).toEqual({
    helperConfirmPaidGeneration: true,
    mcpAllowDelete: false,
  });
  reopened.db
    .prepare("UPDATE app_metadata SET value='yes' WHERE key='agent-permission:mcpAllowDelete'")
    .run();
  expect(agentPermissions(reopened.db).mcpAllowDelete).toBe(false);
});

test('only the settings endpoint changes a switch: a model-workspace save and the helper settings tool are refused', async () => {
  const app = await createApp({
    dbPath: join(directory(), 'app.sqlite'),
    buildId: 'synthetic-agent-permissions',
    testMode: true,
  });
  apps.push(app);
  const store = app.store;
  const off = { helperConfirmPaidGeneration: false, mcpAllowDelete: false };
  const read = async () =>
    (await app.inject({ method: 'GET', url: '/api/agent-permissions' })).json();
  expect(await read()).toEqual(off);
  const models = (await app.inject({ method: 'GET', url: '/api/model-workspace' })).json();
  expect(models).not.toHaveProperty('helperConfirmPaidGeneration');
  expect(models).not.toHaveProperty('mcpAllowDelete');

  const workspace = modelWorkspace(store);
  for (const field of ['mcpAllowDelete', 'helperConfirmPaidGeneration']) {
    const refused = await app.inject({
      method: 'PUT',
      url: '/api/model-workspace',
      payload: {
        expectedRevision: workspace.revision,
        routes: workspace.routes,
        translationPolicy: workspace.translationPolicy,
        [field]: true,
      },
    });
    expect({ status: refused.statusCode, body: refused.json() }, field).toMatchObject({
      status: 400,
      body: { code: 'INVALID_REQUEST' },
    });
  }
  expect(modelWorkspace(store).revision).toBe(workspace.revision);

  for (const setting of ['global.mcpAllowDelete', 'mcpAllowDelete', 'global.agentPermissions'])
    expect(
      () =>
        invokeHelperSettingsTool(store, 'settings.update', {
          setting,
          expectedRevision: workspace.revision,
          value: true,
        }),
      setting
    ).toThrow('INVALID_SETTING');
  expect(await read()).toEqual(off);

  const invalidated: string[] = [];
  store.observeInvalidations((name) => invalidated.push(name));
  const changed = await app.inject({
    method: 'PUT',
    url: '/api/agent-permissions',
    payload: { mcpAllowDelete: true },
  });
  expect(changed.json()).toEqual({ helperConfirmPaidGeneration: false, mcpAllowDelete: true });
  expect(invalidated).toEqual(['agent-permissions']);
  expect(modelWorkspace(store).revision).toBe(workspace.revision);
  const unknown = await app.inject({
    method: 'PUT',
    url: '/api/agent-permissions',
    payload: { mcpAllowDelete: 'true' },
  });
  expect(unknown.statusCode).toBe(400);
  expect(await read()).toEqual({ helperConfirmPaidGeneration: false, mcpAllowDelete: true });
});
