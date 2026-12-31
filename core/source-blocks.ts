import { sha256Hex } from './sha256.ts';

export type SourceTextRecord = { id: string; chatId: string; text: string; hash: string };
export type SourceBlock = {
  anchor: string;
  index: number;
  start: number;
  end: number;
  text: string;
};
export type ReaderBlockRange = Omit<SourceBlock, 'text'>;
export function validateSourceIdentity(source: SourceTextRecord) {
  if (!source.id || !source.chatId || !source.text.trim() || sha256Hex(source.text) !== source.hash)
    throw new Error('SOURCE_IDENTITY_INVALID');
}
const SPLIT_SOURCE_CACHE_LIMIT = 256;
const splitSourceCache = new Map<string, { text: string; hash: string; blocks: SourceBlock[] }>();

export function splitSource(source: SourceTextRecord): SourceBlock[] {
  if (!source.id || !source.chatId || !source.text.trim())
    throw new Error('SOURCE_IDENTITY_INVALID');
  const cacheKey = `${source.id}\0${source.hash}`;
  const cached = splitSourceCache.get(cacheKey);
  if (cached && cached.hash === source.hash && cached.text === source.text) {
    splitSourceCache.delete(cacheKey);
    splitSourceCache.set(cacheKey, cached);
    return cached.blocks.map((block) => ({ ...block }));
  }
  validateSourceIdentity(source);
  const blocks = splitSourceBlocks(source.id, source.text);
  splitSourceCache.set(cacheKey, { text: source.text, hash: source.hash, blocks });
  if (splitSourceCache.size > SPLIT_SOURCE_CACHE_LIMIT)
    splitSourceCache.delete(splitSourceCache.keys().next().value!);
  return blocks.map((block) => ({ ...block }));
}

export function splitSourceBlocks(sourceId: string, raw: string): SourceBlock[] {
  const idPrefix = sha256Hex(sourceId).slice(0, 10);
  const blocks: SourceBlock[] = [];
  const lines = raw.match(/[^\r\n]*(?:\r\n|\n|\r|$)/gu)?.filter(Boolean) ?? [];
  let offset = 0;
  let start: number | null = null;
  let end = 0;
  let fence: string | null = null;
  const emit = () => {
    if (start === null) return;
    const text = raw.slice(start, end);
    if (text.trim())
      blocks.push({
        anchor: `b-${idPrefix}-${blocks.length}-${sha256Hex(text).slice(0, 10)}`,
        index: blocks.length,
        start,
        end,
        text,
      });
    start = null;
  };
  for (const line of lines) {
    const body = line.replace(/(?:\r\n|\n|\r)$/u, '');
    const opening: RegExpExecArray | null = !fence
      ? /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/u.exec(body)
      : null;
    const openMarker: string | null =
      opening && !(opening[1]![0] === '`' && opening[2]!.includes('`')) ? opening[1]! : null;
    const closeMarker = fence ? (/^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(body)?.[1] ?? null) : null;
    if (!fence && !body.trim()) emit();
    else {
      if (start === null) start = offset;
      end = offset + body.length;
      if (openMarker) fence = openMarker;
      else if (
        closeMarker &&
        fence &&
        closeMarker[0] === fence[0] &&
        closeMarker.length >= fence.length
      )
        fence = null;
    }
    offset += line.length;
  }
  emit();
  return blocks;
}
