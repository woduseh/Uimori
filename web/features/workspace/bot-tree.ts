import { type LibraryFolder, placementCategory } from '../../../core/library-organization.js';
import { canUseContentAs, type Content, type Library } from '../../../core/product.js';
import type { Chat } from '../../../core/types.js';
import { contentPortraitUrl } from '../library/content-portrait.js';
import { libraryPlacements, placementOf } from '../library/library-list.js';
import type { ChatsByBot } from '../story/chat-activity-summaries.js';

export type BotEntry = {
  key: string;
  bot: Content;
  folder?: never;
  chats: readonly Chat[];
};
type FolderEntry = {
  key: string;
  folder: LibraryFolder;
  bot?: never;
  children: BotEntry[];
};
export type BotTreeEntry = BotEntry | FolderEntry;

export function indexBotTree(
  library: Pick<Library, 'contents' | 'organization'> | null,
  chatsByBot: ChatsByBot,
  sort: 'recent' | 'manual',
  order: readonly string[]
) {
  const placements = libraryPlacements(library?.organization);
  const folders = (library?.organization?.folders ?? [])
    .filter((folder) => folder.category === 'bot')
    .sort((a, b) => a.sortPosition - b.sortPosition);
  const groups = new Map<string, FolderEntry>();
  for (const folder of folders)
    groups.set(folder.id, { key: `folder:${folder.id}`, folder, children: [] });
  const folderByBot = new Map<string, LibraryFolder>();
  const covers = Object.fromEntries(folders.map((folder) => [folder.id, [] as string[]]));
  const loose: BotEntry[] = [];
  const titles = new Set<string>();
  const duplicateTitles = new Set<string>();
  let botCount = 0;
  for (const bot of library?.contents ?? []) {
    const placement = placementOf(placements, { kind: 'content', id: bot.id });
    const chats = chatsByBot.get(bot.id);
    // A bot moved to a different library category still owns its existing chats.
    if (!chats && (!canUseContentAs(bot, 'bot') || placementCategory(placement, bot) !== 'bot'))
      continue;
    botCount++;
    if (titles.has(bot.title)) duplicateTitles.add(bot.title);
    titles.add(bot.title);
    const group = placement?.folderId ? groups.get(placement.folderId) : undefined;
    const entry = { key: `bot:${bot.id}`, bot, chats: chats?.ordered ?? [] };
    if (!group) {
      loose.push(entry);
      continue;
    }
    group.children.push(entry);
    folderByBot.set(bot.id, group.folder);
    // Folder covers follow library order and stay stable while filtering and sorting.
    const portrait = contentPortraitUrl(bot);
    if (portrait) covers[group.folder.id].push(portrait);
  }

  const positions = new Map<string, number>();
  if (sort === 'manual') {
    for (const key of order) if (!positions.has(key)) positions.set(key, positions.size);
  }
  const recent = (entry: BotEntry) => chatsByBot.get(entry.bot.id)?.latest.lastActivityAt ?? '';
  const rank = (entry: BotEntry) => positions.get(entry.key) ?? positions.size;
  const compare = (a: BotEntry, b: BotEntry) =>
    (sort === 'recent' ? recent(b).localeCompare(recent(a)) : rank(a) - rank(b)) ||
    a.bot.title.localeCompare(b.bot.title);
  for (const group of groups.values()) group.children.sort(compare);
  const roots: BotTreeEntry[] = [...groups.values(), ...loose.sort(compare)];
  return { roots, botCount, folders, folderByBot, covers, duplicateTitles };
}

export function filterBotTree(roots: BotTreeEntry[], needle: string): BotTreeEntry[] {
  if (!needle) return roots;
  function matchingBot(entry: BotEntry, folder = ''): BotEntry[] {
    if (`${entry.bot.title} ${folder}`.toLocaleLowerCase().includes(needle)) return [entry];
    const chats = entry.chats.filter((chat) => chat.title.toLocaleLowerCase().includes(needle));
    return chats.length ? [{ ...entry, chats }] : [];
  }
  return roots.flatMap<BotTreeEntry>((entry) => {
    if (entry.bot) return matchingBot(entry);
    const title = entry.folder.title;
    if (title.toLocaleLowerCase().includes(needle)) return [entry];
    const children = entry.children.flatMap((child) => matchingBot(child, title));
    return children.length ? [{ ...entry, children }] : [];
  });
}
