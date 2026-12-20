import { expect, test, vi } from 'vitest';
import { createEmptyNativeWork } from '../core/native-work.js';
import { createChatAsync } from '../server/chat/chat-creation.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { readSceneCheckpoint } from '../server/chat/scene-tree.js';
import { executeAcpMcpTool, executeMcpTool } from '../server/helper/mcp-tools.js';
import { applyChatWorkStateAction } from '../server/story/work-state-action-routes.js';
import { createTestStore } from './fixtures/story.js';

for (const [mode, execute] of [
  ['MCP', executeMcpTool],
  ['ACP', executeAcpMcpTool],
] as const) {
  test(`${mode} native opening and original edits use work hooks after commit without paid aux`, async () => {
    const store = createTestStore();
    const ports = {
      store,
      signal: new AbortController().signal,
      chatChanged: vi.fn(),
      chatDeleted: vi.fn(),
      sceneChanged: vi.fn(),
    };
    const onEffects = vi.fn();
    store.onTurnEffects = onEffects;
    const tool = async (name: string, args: Record<string, unknown>) => {
      const result = await execute(name, args, ports);
      const block = result.content[0];
      if (block?.type !== 'text') throw new Error('Expected text result');
      const value = JSON.parse(block.text);
      expect(result.isError, JSON.stringify(value)).not.toBe(true);
      return value;
    };
    const owner = store.product.content({
      format: 'native-work-v1',
      kind: 'bot',
      title: 'Test Work',
      description: '',
      work: {
        ...createEmptyNativeWork('roleplay'),
        openings: [{ id: 'intro', title: 'First', textMd: 'template' }],
        scripts: {
          entry: 'main.js',
          aux: { enabled: true },
          modules: [
            {
              id: 'main.js',
              source: `
    export function renderOpening(ctx){return {textMd:'Hello '+ctx.meta.userName,statePatch:{ready:true},bgm:'rain'}}
    export async function onTurnCommitted(ctx){
      const res=await ctx.askAux({prompt:'must not call'});
      ctx.setState('aux',res.error||'unexpected');
      ctx.setState('xp',ctx.turn.text.includes('critical')?50:10);
      ctx.setState('request',ctx.turn.requestText);
      ctx.setState('recent',ctx.recentTurns.map(t=>t.requestText).join('|'));
      ctx.notify(ctx.trigger);
      ctx.playSfx('bell');
    }
  `,
            },
          ],
        },
      },
    });
    const persona = store.product.content({
      format: 'native-persona-v1',
      kind: 'persona',
      title: 'Alex',
      description: '',
      persona: { version: 1, profileMd: 'profile', images: [] },
    });
    store.organization.updateDefaults({
      botId: owner.id,
      persona: { mode: 'persona', persona: { id: persona.id } },
    });
    const web = await createChatAsync(store, {
      botId: owner.id,
      title: 'web',
      nativeStart: { packageRevision: owner.revision, startId: 'intro', idempotencyKey: 'web1' },
    });
    const { chatId, headRevision, openingRun } = await tool('chat_manage', {
      action: 'create',
      botId: owner.id,
      title: 'tool',
    });
    expect(store.source(headRevision).text).toBe('Hello Alex');
    expect(store.source(headRevision).text).toBe(store.source(web.chat.headRevision!).text);
    expect(openingRun.status).toBe('completed');
    const state = (id: string) => readSceneCheckpoint(store, chatId, id)?.workState;
    expect(state(headRevision)).toMatchObject({ ready: true, bgm: 'rain' });
    const story = (action: string, args: Record<string, unknown>) =>
      tool('story_edit', { chatId, action, ...args });
    const previous = await story('append', { text: 'scout', requestText: 'old order' });
    updateSceneContext(store, previous.sourceId, { expectedRevision: 0, requestText: 'new order' });
    const { sourceId } = await story('append', { text: 'hit', requestText: 'attack' });
    const patch = { sourceId, target: 'original', text: 'critical hit' };
    const badBatch = await execute(
      'story_edit',
      { action: 'patch_many', chatId, items: [patch, { ...patch, sourceId: 'missing' }] },
      ports
    );
    expect(badBatch.isError).toBe(true);
    expect(store.source(sourceId).text).toBe('hit');
    expect(onEffects).not.toHaveBeenCalled();
    await story('patch', patch);
    expect(state(sourceId)).toMatchObject({
      xp: 50,
      request: 'attack',
      aux: 'SCRIPT_AUX_DISABLED',
    });
    expect(onEffects).toHaveBeenCalledWith(chatId, { notice: 'edit', sfx: ['bell'] });
    expect(state(sourceId)?.recent).toContain('new order');
    updateSceneContext(store, previous.sourceId, { expectedRevision: 1, requestEnabled: false });
    applyChatWorkStateAction(store, {
      chatId,
      operations: [{ type: 'setState', key: 'reward', value: 'gem' }],
    });
    await story('patch', patch);
    expect(onEffects).toHaveBeenCalledTimes(1);
    await story('patch_many', { items: [{ ...patch, text: 'weak hit' }] });
    expect(state(sourceId)?.xp).toBe(10);
    expect(state(sourceId)?.recent).not.toContain('order');
    await story('restore', { sourceId, versionRevision: 1 });
    expect(state(sourceId)?.xp).toBe(50);
    expect(state(sourceId)?.reward).toBe('gem');
    expect(onEffects).toHaveBeenCalledTimes(3);
    expect(store.db.isTransaction).toBe(false);
  });
}
