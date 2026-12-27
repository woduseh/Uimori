import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { expect, test, vi } from 'vitest';
import { createEmptyNativeModule } from '../core/native-module.js';
import { createEmptyNativePersona } from '../core/native-persona.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { canUseContentAs, type Content } from '../core/product.js';
import { CONTENT_ROLES } from '../core/risu-content.js';
import { createChat } from '../server/chat/chat-creation.js';
import { executeAcpMcpTool, executeMcpTool } from '../server/helper/mcp-tools.js';
import { attachableContent } from '../server/library/package-features.js';
import { queryKeys } from '../web/lib/query-client.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { connectStoreQueries } from './fixtures/query-bridge.js';
import { createTestStore } from './fixtures/story.js';

function fixtures() {
  const store = createTestStore();
  const work = store.product.content({
    kind: 'bot',
    title: 'Work',
    description: '',
    format: 'native-work-v1',
    work: createEmptyNativeWork('novel'),
  });
  const persona = store.product.content({
    kind: 'persona',
    title: 'Persona',
    description: '',
    format: 'native-persona-v1',
    persona: createEmptyNativePersona(),
  });
  const mod = store.product.content({
    kind: 'module',
    title: 'Module',
    description: '',
    format: 'native-module-v1',
    module: createEmptyNativeModule(),
  });
  const card = store.product.content(fixtureBotInput('Legacy card'));
  const other = store.product.content({ ...fixtureBotInput('Legacy module'), kind: 'module' });
  return { store, work, persona, mod, card, other };
}

test('picker roles agree with server attachment roles for summaries, full documents and moved items', () => {
  const { store, work, persona, mod, card, other } = fixtures();
  store.libraryOrganization.move({
    items: [{ kind: 'content', id: mod.id }],
    category: 'bot',
    folderId: null,
  });
  const summaries = store.product.library(true).contents;
  for (const item of [work, persona, mod, card, other]) {
    const summary = summaries.find((s) => s.id === item.id)!;
    for (const role of CONTENT_ROLES) {
      const supported = !item.format || role === item.kind;
      expect(canUseContentAs(item, role)).toBe(supported);
      expect(canUseContentAs(summary, role)).toBe(supported);
      const attach = () => attachableContent(store.product, { id: item.id, role }, []);
      if (supported) expect(attach().id).toBe(item.id);
      else expect(attach).toThrow();
    }
  }
});

test('native start accepts a Risu card in the module slot and rejects a native persona there', () => {
  const { store, work, persona, card } = fixtures();
  const start = (item: Content) =>
    createChat(store, {
      title: 'Cross-role start',
      botId: work.id,
      nativeStart: {
        startId: null,
        idempotencyKey: 'module-' + item.id,
        packageRevision: work.revision,
        modules: [{ id: item.id, revision: item.revision }],
      },
    });
  expect(() => start(persona)).toThrow();
  const { chat } = start(card);
  expect(store.product.profile(chat.id).packageAttachments).toMatchObject([
    { role: 'bot', id: work.id },
    { role: 'module', id: card.id },
  ]);
});

for (const [name, execute] of [
  ['MCP', executeMcpTool],
  ['ACP', executeAcpMcpTool],
] as const) {
  test(`${name} can round-trip cross-role Risu defaults, new chats and profiles while respecting native roles`, async () => {
    const { store, card, other, work, mod } = fixtures();
    const call = async (args: Record<string, unknown>, error = false) => {
      const result = await execute('chat_manage', args, {
        store,
        signal: new AbortController().signal,
        chatChanged: () => {},
        chatDeleted: () => {},
        sceneChanged: () => {},
      });
      const block = result.content[0]!;
      if (block.type !== 'text') throw new Error('Expected chat result');
      expect(Boolean(result.isError), block.text).toBe(error);
      return JSON.parse(block.text);
    };
    const defaults = { action: 'organize', organizeAction: 'set-default-persona', botId: other.id };
    const client = new QueryClient();
    const readDefaults = vi.fn(() => store.organization.defaults(other.id));
    const observer = new QueryObserver(client, {
      queryKey: queryKeys.botDefaults(other.id),
      queryFn: readDefaults,
      initialData: store.organization.defaults(other.id),
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => {});
    const detach = connectStoreQueries(store, client);
    try {
      await call({ ...defaults, persona: card.id });
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().data?.persona).toMatchObject({
          mode: 'persona',
          persona: { id: card.id },
        });
      });
      await call({ ...defaults, persona: work.id }, true);
      expect(readDefaults).toHaveBeenCalledTimes(1);
    } finally {
      detach();
      unsubscribe();
      client.clear();
    }
    const create = { action: 'create', botId: other.id, startId: null, title: 'Legacy owner' };
    await call({ ...create, botId: mod.id }, true);
    await call({ ...create, persona: work.id }, true);
    const { chatId } = await call(create);
    expect(store.product.profile(chatId).packageAttachments).toMatchObject([
      { role: 'bot', id: other.id },
      { role: 'persona', id: card.id },
    ]);
    const explicit = await call({ ...create, persona: card.id });
    expect(store.product.profile(explicit.chatId).packageAttachments).toMatchObject([
      { role: 'bot', id: other.id },
      { role: 'persona', id: card.id },
    ]);
    const update = { action: 'profile_update', chatId, modules: [card.id], persona: card.id };
    expect((await call(update)).changed).toBe(true);
    await call({ ...update, modules: [work.id] }, true);
    const profile = await call({ action: 'profile_read', chatId });
    expect(profile.modules).toMatchObject([{ id: card.id }]);
    expect((await call({ ...update, modules: [profile.modules[0].id] })).changed).toBe(false);
  });
}
