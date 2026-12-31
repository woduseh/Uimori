import { findAgentToolSpec } from './agent-tools.js';

type ReadPage = { key: 'limit' | 'textLimit'; current: number; cap: number };

const page = (key: ReadPage['key'], current: number, cap: number): ReadPage => ({
  key,
  current,
  cap,
});

function readPages(name: string, args: Record<string, unknown>): ReadPage[] {
  const action = args.action;
  switch (name) {
    case 'resource_read':
      if (args.kind === 'image') return action === 'list' ? [page('limit', 10, 5)] : [];
      if (action === 'list' || action === 'guide') return [];
      return [page('limit', 20, 5), page('textLimit', 4000, 1000)];
    case 'story_edit':
      if (action === 'read' || action === 'versions') return [page('limit', 6000, 2000)];
      if (action === 'search') return [page('limit', 10, 5)];
      if (action === 'lore') return [page('limit', 50, 10)];
      if (action === 'branch_tree') return [page('limit', 200, 25)];
      return [];
    case 'db_query':
      return [page('limit', 50, 10)];
    case 'chat_manage':
      if (action === 'list') return [page('limit', 20, 5)];
      if (action === 'read') return [page('limit', 50, 10)];
      if (action === 'preview')
        return args.message === undefined
          ? [page('limit', 20, 5)]
          : [page('textLimit', 64_000, 4000)];
      return [];
    case 'context_notes':
      if (action === 'ledger_read') return [page('limit', 50, 10)];
      if (action !== 'variables_read') return [];
      return args.name === undefined ? [page('limit', 50, 10)] : [page('textLimit', 64_000, 4000)];
    case 'entity_manage':
      return action === 'graph_read' ? [page('limit', 50, 10)] : [];
    case 'code_check':
      if (action === 'diagnose') return [page('limit', 50, 10)];
      if (action === 'preview') return [page('limit', 8000, 2000)];
      return [];
    case 'illustration_manage':
      if (action === 'cuts_list' || action === 'scene_read') return [page('limit', 20, 5)];
      if (action === 'images_list') return [page('limit', 10, 5)];
      return [];
    case 'guide_read':
      return args.name === undefined ? [] : [page('limit', 8000, 2000)];
    case 'task_control':
      return action === 'list' ? [page('limit', 10, 5)] : [];
    default:
      return [];
  }
}

function isChatScoped(name: string, args: Record<string, unknown>): boolean {
  const spec = findAgentToolSpec(name);
  if (!spec?.chatScoped) return false;
  return typeof spec.chatScoped === 'function' ? spec.chatScoped(args) : spec.chatScoped === true;
}

export function smallerHelperRead(
  name: string,
  args: Record<string, unknown>,
  chatId: string | undefined
): { name: string; arguments: Record<string, unknown> } | undefined {
  let reduced = false;
  if (name === 'resource_read' && Array.isArray(args.items)) {
    const items = args.items.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const textLimit = Math.min(item.textLimit ?? 1000, 1000);
      if (item.limit !== 1 || item.textLimit !== textLimit) reduced = true;
      return { ...item, limit: 1, textLimit };
    });
    return reduced ? { name, arguments: { ...args, items } } : undefined;
  }
  const pages = readPages(name, args);
  if (!pages.length) return undefined;
  const smaller: Record<string, unknown> = {
    ...args,
    ...(chatId && isChatScoped(name, args) ? { chatId } : {}),
  };
  if (name === 'db_query') {
    const requestedCellChars = args.maxCellChars === undefined ? 16_000 : Number(args.maxCellChars);
    const nextCellChars = Math.min(requestedCellChars, 500);
    if (nextCellChars < requestedCellChars) reduced = true;
    smaller.maxCellChars = nextCellChars;
  }
  for (const { key, current, cap } of pages) {
    const requested = Number(args[key] ?? current);
    const next = Math.max(1, Math.min(cap, Math.floor(requested / 2)));
    if (next < requested) reduced = true;
    smaller[key] = next;
  }
  return reduced ? { name, arguments: smaller } : undefined;
}
