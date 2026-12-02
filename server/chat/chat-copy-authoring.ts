import { OUTLINE_LEVELS, outlineParentAllowed, type OutlineLevel } from '../../core/outline.js';
import { randomUUID } from 'node:crypto';
import type { ChatCopyAuthoring } from '../../core/chat-backup.js';
import type { SourceHistoryItem } from '../../core/source-history.js';
import { ChatOptionsStore } from './chat-options.js';
import type { Store } from '../store.js';
import { AppError } from '../app-errors.js';

export function captureChatAuthoring(
  store: Store,
  chatId: string,
  history: readonly SourceHistoryItem[]
): ChatCopyAuthoring {
  const nodes = store.outline.nodes(chatId);
  const focus = store.outline.focus(chatId);
  return {
    outline: nodes.map(({ id, parentId, level, position, title, intent, fixed, relatedIds }) => ({
      id,
      parentId,
      level,
      position,
      title,
      intent,
      fixed,
      relatedIds,
    })),
    outlineSources: nodes.flatMap((node) =>
      (node.writings ?? []).flatMap((source) => {
        const atIndex = history.findIndex((entry) => entry.revision === source.sourceRevision);
        return atIndex < 0
          ? []
          : [
              {
                nodeId: node.id,
                atIndex,
                ...(source.origin === 'focus' ? { origin: 'focus' as const } : {}),
              },
            ];
      })
    ),
    ...(focus ? { outlineFocusId: focus.nodeId } : {}),
    options: new ChatOptionsStore(store).get(chatId, 'preserve').fixedValues,
    lore: [],
  };
}

export function remapChatAuthoring(
  _authoring: ChatCopyAuthoring,
  _resources: ReadonlyMap<string, string>
): void {}

export function restoreChatAuthoring(
  store: Store,
  chatId: string,
  history: readonly SourceHistoryItem[],
  authoring: ChatCopyAuthoring
): void {
  const nodes = authoring.outline;
  if (!Array.isArray(nodes) || new Set(nodes.map((node) => node.id)).size !== nodes.length)
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const node of nodes) {
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    if (
      !OUTLINE_LEVELS.includes(node.level as OutlineLevel) ||
      (node.parentId && !parent) ||
      !outlineParentAllowed(parent?.level ?? null, node.level) ||
      typeof node.title !== 'string' ||
      typeof node.intent !== 'string' ||
      !Number.isSafeInteger(node.position)
    )
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    const links = node.relatedIds ?? [];
    if (
      !Array.isArray(links) ||
      links.length > 40 ||
      new Set(links).size !== links.length ||
      links.some((id) => id === node.id || !byId.has(id))
    )
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
  }
  const sourceLinks = authoring.outlineSources ?? [];
  if (
    !Array.isArray(sourceLinks) ||
    sourceLinks.some(
      (link) =>
        !byId.has(link.nodeId) ||
        !Number.isSafeInteger(link.atIndex) ||
        link.atIndex < 0 ||
        !history[link.atIndex] ||
        (link.origin !== undefined && link.origin !== 'focus')
    )
  )
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  if (authoring.outlineFocusId !== undefined && !byId.has(authoring.outlineFocusId))
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const at = new Date().toISOString();
  const ids = new Map(authoring.outline.map((node) => [node.id, randomUUID()]));
  for (const node of authoring.outline) {
    if (node.parentId && !ids.has(node.parentId)) throw new AppError(400, 'CHAT_BACKUP_INVALID');
    store.db
      .prepare(`INSERT INTO outline_nodes(id,chat_id,parent_id,level,position,title,intent,fixed,revision,command_id,request_key,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,1,NULL,NULL,?,?)`)
      .run(
        ids.get(node.id)!,
        chatId,
        node.parentId ? ids.get(node.parentId)! : null,
        node.level,
        node.position,
        node.title,
        node.intent,
        Number(node.fixed),
        at,
        at
      );
  }
  for (const node of nodes)
    for (const [position, relatedId] of (node.relatedIds ?? []).entries())
      store.db
        .prepare('INSERT INTO outline_links VALUES(?,?,?)')
        .run(ids.get(node.id)!, ids.get(relatedId)!, position);
  for (const link of sourceLinks)
    store.db
      .prepare(
        'INSERT INTO outline_writings(id,node_id,source_id,origin,created_at) VALUES(?,?,?,?,?)'
      )
      .run(
        randomUUID(),
        ids.get(link.nodeId)!,
        history[link.atIndex].revision,
        link.origin ?? 'planned',
        new Date(Date.parse(at) + link.atIndex).toISOString()
      );
  if (authoring.outlineFocusId !== undefined)
    store.db
      .prepare('INSERT INTO outline_focus(chat_id,node_id,updated_at) VALUES(?,?,?)')
      .run(chatId, ids.get(authoring.outlineFocusId)!, at);
  const options = new ChatOptionsStore(store).get(chatId, 'preserve');
  const controls = options.controls ?? [];
  const values = Object.fromEntries(
    Object.entries(authoring.options).filter(([key]) =>
      controls.some((control) => control.id === key)
    )
  );
  if (Object.keys(values).length)
    store.db
      .prepare('INSERT INTO chat_prompt_options VALUES(?,?,?)')
      .run(chatId, 1, JSON.stringify({ binding: options.binding, definitions: controls, values }));
}
