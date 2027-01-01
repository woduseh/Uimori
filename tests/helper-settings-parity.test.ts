import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { expect, test, vi } from 'vitest';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import { managementImpact } from '../server/providers/provider-management.js';
import { usageReport } from '../server/providers/usage-report.js';
import type { Store } from '../server/store.js';
import { queryKeys } from '../web/lib/query-client.js';
import { createFixtureChat } from './fixtures/chat.js';
import { connectStoreQueries } from './fixtures/query-bridge.js';
import { createTestStore } from './fixtures/story.js';

async function settings(store: Store, args: Record<string, unknown>) {
  const result = await executeMcpTool('settings_manage', args, {
    store,
    signal: new AbortController().signal,
    chatChanged() {},
    chatDeleted() {},
    sceneChanged() {},
  });
  const first = result.content[0];
  if (first?.type !== 'text') throw new Error('Missing MCP response');
  return JSON.parse(first.text);
}

test('settings_manage accepts canonical selectionRevisionModel key and rejects removed helperModel alias', async () => {
  const store = createTestStore();
  const chatId = createFixtureChat(store, '문장 수정').id;
  const connection = store.product.connection({
    title: 'Synthetic',
    protocol: 'openai-chat-v1',
    endpoint: 'http://127.0.0.1:1/v1',
    enabled: true,
  });
  const { modelId } = await settings(store, {
    action: 'model_register',
    connectionId: connection.id,
    title: 'Revision',
    providerModelId: 'revision',
  });
  const setting = 'global.selectionRevisionModel';
  const read = () => settings(store, { action: 'read', chatId });
  expect(await settings(store, { action: 'update', setting, value: modelId })).toMatchObject({
    setting,
    value: { id: modelId },
  });
  expect(
    await settings(store, { action: 'update', setting: 'global.helperModel', value: null })
  ).toMatchObject({
    code: 'INVALID_SETTING',
  });
  expect(await settings(store, { action: 'update', setting, value: null })).toMatchObject({
    setting,
    value: null,
  });
  expect((await read()).global.models.selectionRevision).toBeNull();
  await settings(store, {
    action: 'update',
    updates: [
      { setting, value: modelId },
      { setting: 'global.scriptModel', value: modelId },
    ],
  });
  const result = await read();
  for (const models of [result.global.models, result.chat.effective.models]) {
    expect(models.selectionRevision).toMatchObject({ id: modelId });
    expect(models.auxiliary).toMatchObject({ id: modelId });
    expect(models).not.toHaveProperty('helper');
  }
  expect(managementImpact(store.product, 'model', modelId).globalRoles.sort()).toEqual([
    'auxiliary',
    'selectionRevision',
  ]);
  expect(
    await settings(store, { action: 'update', setting: 'global.auxiliaryModel', value: null })
  ).toMatchObject({
    setting: 'global.auxiliaryModel',
    value: null,
  });
  expect((await read()).global.models.auxiliary).toBeNull();
  expect(
    await settings(store, { action: 'update', setting: 'newChat.autoTitle', value: false })
  ).toMatchObject({
    setting: 'newChat.autoTitle',
    value: false,
  });
  expect((await read()).newChat.autoTitle).toBe(false);
});

test('chat.botAssets distinguishes inherited and explicit values and supports reset in batches', async () => {
  const store = createTestStore();
  const chatId = createFixtureChat(store, '봇 에셋 설정').id;
  const read = async () => (await settings(store, { action: 'read', chatId })).chat;
  const update = (value: boolean | null) =>
    settings(store, { action: 'update', chatId, setting: 'chat.botAssets', value });
  expect(await read()).toMatchObject({ botAssets: null, effective: { botAssets: true } });
  await update(false);
  expect(await read()).toMatchObject({ botAssets: false, effective: { botAssets: false } });
  expect(await update(null)).toMatchObject({ value: null });
  expect(await read()).toMatchObject({ botAssets: null, effective: { botAssets: true } });
  await settings(store, { action: 'update', setting: 'newChat.botAssets', value: false });
  expect(await read()).toMatchObject({ botAssets: null, effective: { botAssets: false } });
  await update(true);
  expect(await read()).toMatchObject({ botAssets: true, effective: { botAssets: true } });
  await settings(store, {
    action: 'update',
    chatId,
    updates: [
      { setting: 'chat.botAssets', value: null },
      { setting: 'chat.maxCalls', value: 6 },
    ],
  });
  expect(await read()).toMatchObject({
    botAssets: null,
    effective: { botAssets: false },
    maxCalls: 6,
  });
  expect(store.chat(chatId).settings).not.toHaveProperty('botAssets');
});

test('judgment updates accept just the advertised rates, preserving zero and rejecting unsupported prices', async () => {
  const store = createTestStore();
  const update = (rates: Record<string, number | null>, provider = 'typesafe') =>
    settings(store, {
      action: 'model_pricing_update',
      judgment: true,
      ...(provider === 'openai' ? { judgmentTarget: { provider, modelId: 'gpt-6-luna' } } : {}),
      pricing: { mode: 'manual', rates },
    });
  const rates = { input: 0, output: 2 };
  const standard = { ...rates, cacheRead: null, cacheWrite: null };
  expect(await update(rates)).toMatchObject({ pricing: { rates: standard } });
  for (const key of ['cacheRead', 'cacheWrite', 'cacheWrite1h']) {
    expect(await update({ ...rates, [key]: 0 })).toMatchObject({ code: 'INVALID_MODEL_PRICING' });
  }
  expect(await settings(store, { action: 'model_pricing_read', judgment: true })).toMatchObject({
    pricing: { rates: standard },
  });
  expect(await update(rates, 'openai')).toMatchObject({ code: 'INVALID_MODEL_PRICING' });
  expect(await update({ ...rates, cacheRead: 0 }, 'openai')).toMatchObject({
    pricing: { rates: { ...standard, cacheRead: 0 } },
  });
});

test('judgment pricing also persists new rates when only the backfill is a preview', async () => {
  const store = createTestStore();
  const read = () => settings(store, { action: 'model_pricing_read', judgment: true });
  const before = await read();
  const pricing = {
    mode: 'manual',
    rates: { input: 1, cacheRead: null, cacheWrite: null, output: 10 },
  };
  const preview = await settings(store, {
    action: 'model_pricing_update',
    judgment: true,
    pricing,
    backfill: true,
    dryRun: true,
  });
  expect(preview.backfill).toMatchObject({ dryRun: true });
  expect(await read()).toMatchObject({ pricing, revision: before.revision + 1 });
});

test('pricing update saves rates on a preview and an actual backfill refreshes active usage queries', async () => {
  const store = createTestStore();
  const connection = store.product.connection({
    title: 'Synthetic',
    protocol: 'openai-responses-v1',
    endpoint: 'https://api.openai.com/v1/responses',
    credentialRef: 'TEST_KEY',
    enabled: true,
  });
  const { modelId } = await settings(store, {
    action: 'model_register',
    title: 'Test',
    providerModelId: 'synthetic',
    connectionId: connection.id,
  });
  const day = '2026-12-10';
  store.db
    .prepare(
      `INSERT INTO attempts(id,role,connection_id,model_id,status,request,response,input_tokens,
       output_tokens,raw_usage,started_at,usage_kind,is_synthetic,usage_detached,estimate_status)
     VALUES('att-1','main',?,'synthetic','completed','{}','{}',20000,1000,?,?,'main',0,0,'unavailable')`
    )
    .run(
      connection.id,
      JSON.stringify({
        input_tokens: 20000,
        output_tokens: 1000,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      }),
      day + 'T00:00:00.000Z'
    );

  const client = new QueryClient();
  const query = vi.fn(() => usageReport(store, { from: day, to: day }).totals);
  const observer = new QueryObserver(client, {
    queryKey: queryKeys.usage(day, day),
    queryFn: query,
    initialData: usageReport(store, { from: day, to: day }).totals,
    staleTime: Infinity,
  });
  const unsubscribe = observer.subscribe(() => {});
  const detach = connectStoreQueries(store, client);
  try {
    const pricing = {
      mode: 'manual',
      rates: { input: 1, cacheRead: 1, cacheWrite: 1, output: 10 },
    };
    const preview = await settings(store, {
      action: 'model_pricing_update',
      modelId,
      pricing,
      backfill: true,
      dryRun: true,
    });
    expect(preview.backfill).toMatchObject({ estimatedCalls: 1, dryRun: true });
    expect(store.product.available('model', modelId)).toMatchObject({ pricing, revision: 2 });
    const backfill = { action: 'model_pricing_backfill', modelId };
    expect(await settings(store, { ...backfill, dryRun: true })).toMatchObject({
      estimatedCalls: 1,
    });
    expect(store.product.available('model', modelId).revision).toBe(2);
    expect(usageReport(store, { from: day, to: day }).totals.unknownCostCalls).toBe(1);
    expect(query).not.toHaveBeenCalled();
    expect(await settings(store, backfill)).toMatchObject({ estimatedCalls: 1 });
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().data).toMatchObject({
        estimatedUsd: 0.03,
        unknownCostCalls: 0,
      });
    });
    await settings(store, backfill);
    expect(query).toHaveBeenCalledTimes(1);
  } finally {
    detach();
    unsubscribe();
    client.clear();
  }
});
