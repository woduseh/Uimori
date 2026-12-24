import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp, type App } from '../server/app.js';
import { readChatVariables } from '../server/chat/chat-variables.js';
import { PACKAGE_PRESENTATION_RENDERER_VERSION } from '../server/library/package-presentation.js';
import { createPackageStart } from '../server/library/package-start.js';
import { nativeRisuStartPreview } from '../server/risu/risu-native-preview.js';
import { nativeContent } from './fixtures/native-content.js';

const apps: App[] = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createTestApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-presentation-clock-'));
  dirs.push(dir);
  const created = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'synthetic-presentation-clock',
    testMode: true,
  });
  apps.push(created);
  return { app: created, dir };
}

const TTL_SIDE_PANEL_LUA = `
local function now_sec()
  return tonumber(cbs("{{unixtime}}")) or 0
end

local function is_panel_open(id)
  if getChatVar(id, "panel_open") ~= "1" then return false end
  local saved = tonumber(getChatVar(id, "panel_t")) or 0
  local nowT = now_sec()
  if saved == 0 or nowT == 0 then return true end
  return (nowT - saved) >= 0 and (nowT - saved) <= 15
end

onButtonClick = async(function(id, data)
  if data == "panel_tab:steel" then
    setChatVar(id, "panel_open", "1")
    setChatVar(id, "panel_t", tostring(now_sec()))
    setChatVar(id, "panel_tab", "steel")
    reloadDisplay(id)
  elseif data == "panel_close" then
    setChatVar(id, "panel_open", "0")
    setChatVar(id, "panel_t", "0")
    reloadDisplay(id)
  elseif data == "panel_append" then
    addChat(id, "char", "Appended turn at " .. tostring(now_sec()))
  end
end)

listenEdit("editDisplay", function(id, data)
  local open = is_panel_open(id)
  local tab = getChatVar(id, "panel_tab")
  if tab == "null" or tab == "" then tab = "fronts" end
  local checked = open and " checked" or ""
  return data .. '\\n<div class="side-panel" data-tab="' .. tab .. '"><input type="radio" name="panel_o" data-o="1"' .. checked .. '><button risu-btn="panel_tab:steel">Steel</button><button risu-btn="panel_close">Close</button><button risu-btn="panel_append">Append</button></div>'
end)
`;

async function createPanelChat(app: App) {
  const pkg = nativeContent(
    {
      name: 'TVoN Fixture',
      description: 'Side panel TTL test bot',
      first_mes: 'Opening night in Kabukicho.',
      extensions: {
        risuai: {
          defaultVariables: 'panel_open=0\npanel_t=0\npanel_tab=fronts',
          triggerscript: [
            {
              comment: 'Side panel TTL engine',
              type: 'start',
              conditions: [],
              effect: [{ type: 'triggerlua', code: TTL_SIDE_PANEL_LUA }],
            },
          ],
        },
      },
    },
    { id: 'tvon-clock-fixture' }
  );
  const bot = app.store.product.content({
    kind: 'bot',
    title: 'TVoN Fixture',
    description: 'Side panel TTL test bot',
    text: '',
    loading: 'pinned',
    relatedIds: [],
    package: pkg,
  });
  const chat = app.store.createChat('TVoN Clock Test', { botId: bot.id });
  const started = await createPackageStart(app.store, chat.id, {
    packageId: bot.id,
    packageRevision: bot.revision,
    startId: (bot as import('../core/product.js').LegacyRisuContent).package!.starts![0]!.id,
    expectedSettingsRevision: chat.settingsRevision,
    expectedProfileRevision: app.store.product.profile(chat.id).revision,
    idempotencyKey: 'tvon-clock-start',
  });
  const source = app.store.source(started.run.sourceRevision!);
  return { bot, chat, source };
}

describe('Risu live clock & presentation caching', () => {
  test('uses live wall-clock for actions and editDisplay, expires panel TTL without stale cache, and preserves caching when clock is unused', async () => {
    const startMs = 1_800_000_000_000;
    let currentNow = startMs;
    vi.spyOn(Date, 'now').mockImplementation(() => currentNow);

    const { app } = await createTestApp();
    const { chat, source } = await createPanelChat(app);
    const presentationUrl = `/api/chats/${chat.id}/sources/${source.id}/presentation`;

    // 1. Initial closed state: panel_open is "0", so editDisplay short-circuits before reading {{unixtime}}.
    //    Response must remain deterministic, cacheable on disk, and serve ETag / 304.
    const initialRes = await app.inject({ method: 'GET', url: presentationUrl });
    expect(initialRes.statusCode).toBe(200);
    const initialEtag = initialRes.headers.etag;
    expect(initialEtag).toBeTruthy();
    expect(initialEtag).toContain(`v${PACKAGE_PRESENTATION_RENDERER_VERSION}.`);
    expect(initialRes.headers['cache-control']).toBe('private, no-cache');
    const initialBody = initialRes.json() as {
      volatile?: boolean;
      original: { html?: string };
      nativeAction: {
        expectedHeadRevision: string;
        expectedHeadHash: string;
        expectedVariableRevision: number;
      };
    };
    expect(initialBody.volatile).toBeUndefined();
    expect(initialBody.original.html).toContain('data-o="1">');
    expect(initialBody.original.html).not.toContain('data-o="1" checked');

    const notModifiedRes = await app.inject({
      method: 'GET',
      url: presentationUrl,
      headers: { 'if-none-match': String(initialEtag) },
    });
    expect(notModifiedRes.statusCode).toBe(304);

    const cacheDir = `${app.store.path}.presentation-cache`;
    expect(existsSync(cacheDir)).toBe(true);
    const initialCacheCount = readdirSync(cacheDir).filter((name) =>
      name.startsWith(`v${PACKAGE_PRESENTATION_RENDERER_VERSION}-`)
    ).length;
    expect(initialCacheCount).toBe(1);

    // 2. One hour later, user clicks a tab button inside the panel.
    //    The action must record the live click time rather than the opening's frozen executionClock.
    const clickMs = startMs + 3_600_000;
    currentNow = clickMs;
    const actionRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/sources/${source.id}/risu-action`,
      payload: {
        kind: 'button',
        name: 'panel_tab:steel',
        expectedHeadRevision: initialBody.nativeAction.expectedHeadRevision,
        expectedHeadHash: initialBody.nativeAction.expectedHeadHash,
        expectedVariableRevision: initialBody.nativeAction.expectedVariableRevision,
        idempotencyKey: 'click-tab-steel',
      },
    });
    expect(actionRes.statusCode, actionRes.body).toBe(200);
    const varsAfterClick = readChatVariables(app.store, chat.id);
    expect(varsAfterClick.values.panel_open).toBe('1');
    expect(varsAfterClick.values.panel_t).toBe(String(Math.floor(clickMs / 1000)));
    expect(varsAfterClick.values.panel_t).not.toBe(String(Math.floor(startMs / 1000)));

    // 3. Two seconds after clicking (inside 15s TTL): panel stays open, marked volatile & no-store, no ETag or disk cache write.
    currentNow = clickMs + 2_000;
    const openRes = await app.inject({ method: 'GET', url: presentationUrl });
    expect(openRes.statusCode).toBe(200);
    expect(openRes.headers.etag).toBeUndefined();
    expect(openRes.headers['cache-control']).toBe('no-store');
    const openBody = openRes.json() as {
      volatile?: boolean;
      original: { html?: string };
      nativeAction: {
        expectedHeadRevision: string;
        expectedHeadHash: string;
        expectedVariableRevision: number;
      };
    };
    expect(openBody.volatile).toBe(true);
    expect(openBody.original.html).toContain('data-tab="steel"');
    expect(openBody.original.html).toContain('data-o="1" checked');
    const afterOpenCacheCount = readdirSync(cacheDir).filter((name) =>
      name.startsWith(`v${PACKAGE_PRESENTATION_RENDERER_VERSION}-`)
    ).length;
    expect(afterOpenCacheCount).toBe(initialCacheCount);

    // 4. Twenty seconds later (past 15s TTL), user refreshes without changing variables:
    //    editDisplay must re-evaluate against live clock and render the panel closed.
    currentNow = clickMs + 20_000;
    const expiredRes = await app.inject({ method: 'GET', url: presentationUrl });
    expect(expiredRes.statusCode).toBe(200);
    expect(expiredRes.headers.etag).toBeUndefined();
    expect(expiredRes.headers['cache-control']).toBe('no-store');
    const expiredBody = expiredRes.json() as {
      volatile?: boolean;
      original: { html?: string };
    };
    expect(expiredBody.volatile).toBe(true);
    expect(expiredBody.original.html).toContain('data-tab="steel"');
    expect(expiredBody.original.html).not.toContain('data-o="1" checked');

    // 5. Once panel_open returns to "0", editDisplay no longer reads the clock and caching resumes.
    currentNow = clickMs + 25_000;
    const closeRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/sources/${source.id}/risu-action`,
      payload: {
        kind: 'button',
        name: 'panel_close',
        expectedHeadRevision: openBody.nativeAction.expectedHeadRevision,
        expectedHeadHash: openBody.nativeAction.expectedHeadHash,
        expectedVariableRevision: openBody.nativeAction.expectedVariableRevision,
        idempotencyKey: 'click-panel-close',
      },
    });
    expect(closeRes.statusCode, closeRes.body).toBe(200);

    const closedRes = await app.inject({ method: 'GET', url: presentationUrl });
    expect(closedRes.statusCode).toBe(200);
    expect(closedRes.headers.etag).toBeTruthy();
    expect(closedRes.headers['cache-control']).toBe('private, no-cache');
    const closedBody = closedRes.json() as { volatile?: boolean; original: { html?: string } };
    expect(closedBody.volatile).toBeUndefined();
    expect(closedBody.original.html).not.toContain('data-o="1" checked');
  });

  test('records action-time executionClock on newly authored action messages and provides live clock to start previews', async () => {
    const startMs = 1_800_000_000_000;
    let currentNow = startMs;
    vi.spyOn(Date, 'now').mockImplementation(() => currentNow);

    const { app } = await createTestApp();
    const { chat, source } = await createPanelChat(app);
    const initialBody = (
      await app.inject({
        method: 'GET',
        url: `/api/chats/${chat.id}/sources/${source.id}/presentation`,
      })
    ).json() as {
      nativeAction: {
        expectedHeadRevision: string;
        expectedHeadHash: string;
        expectedVariableRevision: number;
      };
    };

    const appendMs = startMs + 7_200_000;
    currentNow = appendMs;
    const appendRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/sources/${source.id}/risu-action`,
      payload: {
        kind: 'button',
        name: 'panel_append',
        expectedHeadRevision: initialBody.nativeAction.expectedHeadRevision,
        expectedHeadHash: initialBody.nativeAction.expectedHeadHash,
        expectedVariableRevision: initialBody.nativeAction.expectedVariableRevision,
        idempotencyKey: 'click-panel-append',
      },
    });
    expect(appendRes.statusCode, appendRes.body).toBe(200);
    const updatedChat = app.store.chat(chat.id);
    const appendedSource = app.store.source(updatedChat.headRevision!);
    expect(appendedSource.text).toContain(`Appended turn at ${Math.floor(appendMs / 1000)}`);
    const appendedRun = app.store.run(appendedSource.runId!);
    expect(appendedRun.snapshot.executionClock?.unix).toBe(Math.floor(appendMs / 1000));

    // Preview of an opening with {{unixtime}} must reflect the live clock instead of epoch 0.
    const previewMs = startMs + 9_000_000;
    currentNow = previewMs;
    const previewBot = app.store.product.content({
      kind: 'bot',
      title: 'Clock Preview Bot',
      description: 'Preview clock check',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent(
        {
          name: 'Clock Preview Bot',
          first_mes: 'Now={{unixtime}}',
        },
        { id: 'clock-preview-bot' }
      ),
    });
    const preview = await nativeRisuStartPreview(app.store, previewBot.id, {
      revision: previewBot.revision,
      startId: (previewBot as import('../core/product.js').LegacyRisuContent).package!.starts![0]!
        .id,
    });
    expect('html' in preview).toBe(true);
    if ('html' in preview) {
      expect(preview.html).toContain(`Now=${Math.floor(previewMs / 1000)}`);
    }
  });
});
