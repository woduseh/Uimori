import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import type {
  ManuscriptSearchQuery,
  ManuscriptSearchResult,
  SearchDocument,
  SearchIndexBatch,
  SearchKind,
  SearchMatch,
} from '../../core/manuscript-search.js';

const input = workerData as {
  path: string;
  resident?: boolean;
  operation?: 'index' | 'search';
  query?: ManuscriptSearchQuery;
  openingSql: string;
};
const db = new DatabaseSync(input.path, { readOnly: true });
db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; PRAGMA mmap_size=268435456;');
const md = new MarkdownIt({ html: true });
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const fold = (text: string) => text.normalize('NFC').toLowerCase();
function trigramQuery(terms: string[]): string {
  const trigrams = new Set<string>();
  for (const term of terms) {
    const characters = [...term];
    for (let index = 0; index + 3 <= characters.length; index++)
      trigrams.add(characters.slice(index, index + 3).join(''));
  }
  return [...trigrams].map((trigram) => `"${trigram.replaceAll('"', '""')}"`).join(' AND ');
}
const STORY_UI_TEXT_KEYS = new Set([
  'title',
  'subtitle',
  'text',
  'label',
  'summary',
  'heading',
  'caption',
  'detail',
  'badge',
  'status',
  'value',
  'date',
  'time',
  'month',
]);

function collectStoryUiStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStoryUiStrings(item, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === '_uimori' || key === 'style' || key === 'css' || key === 'pin') continue;
    if (STORY_UI_TEXT_KEYS.has(key)) {
      if (typeof entry === 'string' || typeof entry === 'number') out.push(String(entry));
      else if (Array.isArray(entry)) collectStoryUiStrings(entry, out);
    } else if (
      key === 'messages' ||
      key === 'createSurface' ||
      key === 'components' ||
      key === 'items' ||
      key === 'tabs' ||
      key === 'nodes' ||
      key === 'edges' ||
      key === 'rows'
    ) {
      collectStoryUiStrings(entry, out);
    }
  }
}

function projectStoryUiForSearch(text: string): string {
  const replaceBlock = (rawJson: string) => {
    try {
      const parsed = JSON.parse(rawJson.trim());
      const out: string[] = [];
      collectStoryUiStrings(parsed, out);
      return out.length ? `\n${out.join('\n')}\n` : '\n';
    } catch {
      return '\n';
    }
  };
  return text
    .replace(/```uimori-ui[\t ]*\r?\n([\s\S]*?)```/gu, (_, body: string) => replaceBlock(body))
    .replace(/<a2ui>([\s\S]*?)<\/a2ui>/giu, (_, body: string) => replaceBlock(body));
}

function splitBlocksForAnchor(sourceId: string, text: string): { anchor: string; text: string }[] {
  const blocks: { anchor: string; text: string }[] = [];
  const lines = text.match(/.*(?:\r\n|\n|\r|$)/g)?.filter(Boolean) ?? [];
  let offset = 0;
  let start: number | null = null;
  let end = 0;
  let fence: string | null = null;
  const sourceHashPrefix = hash(sourceId).slice(0, 10);
  const emit = () => {
    if (start === null) return;
    const chunk = text.slice(start, end);
    if (chunk.trim()) {
      blocks.push({
        anchor: `b-${sourceHashPrefix}-${blocks.length}-${hash(chunk).slice(0, 10)}`,
        text: chunk,
      });
    }
    start = null;
  };
  for (const line of lines) {
    const body = line.replace(/(?:\r\n|\n|\r)$/, '');
    const marker = body.match(/^\s*(`{3,}|~{3,})/u)?.[1];
    if (!fence && !body.trim()) emit();
    else {
      if (start === null) start = offset;
      end = offset + body.length;
      if (marker && !fence) fence = marker;
      else if (marker && fence && marker[0] === fence[0] && marker.length >= fence.length)
        fence = null;
    }
    offset += line.length;
  }
  emit();
  return blocks;
}

function plain(text: string): string {
  const projected = projectStoryUiForSearch(text);
  const withoutPrograms = projected.replace(
    /<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu,
    ' '
  );
  const htmlText = (value: string) =>
    md.utils.unescapeAll(
      value.replace(/<!--[\s\S]*?(?:-->|$)/gu, ' ').replace(/<\/?[a-z][^>]*>/giu, ' ')
    );
  const values: string[] = [];
  for (const token of md.parse(withoutPrograms, {})) {
    if (token.type === 'inline') {
      for (const child of token.children ?? []) {
        if (['text', 'code_inline', 'image'].includes(child.type)) values.push(child.content);
        else if (child.type === 'softbreak' || child.type === 'hardbreak') values.push('\n');
      }
      values.push('\n');
    } else if (token.type === 'html_block') values.push(htmlText(token.content), '\n');
    else if (
      (token.type === 'fence' || token.type === 'code_block') &&
      !/^(?:javascript|js|ts|css|lua|html|uimori-ui)\b/iu.test(token.info.trim())
    )
      values.push(token.content, '\n');
  }
  return values
    .join('')
    .normalize('NFC')
    .replace(/[\t\r ]+/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}
function rawTextForKind(
  sourceId: string,
  kind: SearchKind
): { chatId: string; text: string; hash: string } | null {
  const row = db
    .prepare(`SELECT s.chat_id,COALESCE(e.text,s.text) AS text,COALESCE(e.hash,s.hash) AS hash
    FROM sources s LEFT JOIN source_edits e ON e.source_id=s.id
      AND e.revision=(SELECT MAX(revision) FROM source_edits WHERE source_id=s.id) WHERE s.id=?`)
    .get(sourceId);
  if (!row) return null;
  if (kind === 'original') {
    return { chatId: String(row.chat_id), text: String(row.text), hash: String(row.hash) };
  }
  if (kind === 'translation') {
    const latest = db
      .prepare(`SELECT id,status,source_hash,revision FROM jobs WHERE source_revision=? AND kind='translation'
      ORDER BY revision DESC,created_at DESC,id DESC LIMIT 1`)
      .get(sourceId);
    if (!latest || latest.source_hash !== row.hash || latest.status === 'stale') return null;
    const translated = db
      .prepare(`SELECT r.result FROM jobs j JOIN job_results r ON r.job_id=j.id
      WHERE j.source_revision=? AND j.source_hash=? AND j.kind='translation' AND j.status='completed' AND j.revision<=?
      ORDER BY j.revision DESC,j.created_at DESC,j.id DESC LIMIT 1`)
      .get(sourceId, String(row.hash), Number(latest.revision));
    if (!translated) return null;
    const artifact = JSON.parse(String(translated.result));
    if (typeof artifact.text !== 'string' || !artifact.text.trim()) return null;
    return { chatId: String(row.chat_id), text: artifact.text, hash: hash(artifact.text) };
  }
  return null;
}
function matchingBlockAnchor(
  sourceId: string,
  kind: SearchKind,
  terms: string[]
): string | undefined {
  if (kind === 'request' || !terms.length) return undefined;
  const raw = rawTextForKind(sourceId, kind);
  if (!raw?.text.trim()) return undefined;
  try {
    const blocks = splitBlocksForAnchor(sourceId, raw.text);
    const allMatch = blocks.find((block) => {
      const folded = fold(plain(block.text));
      return terms.every((term) => folded.includes(term));
    });
    if (allMatch) return allMatch.anchor;
    const firstMatch = blocks.find((block) => {
      const folded = fold(plain(block.text));
      return terms.some((term) => folded.includes(term));
    });
    return firstMatch?.anchor;
  } catch {
    return undefined;
  }
}
function currentDocuments(sourceId: string): SearchDocument[] {
  const row = db
    .prepare(`SELECT s.id,s.chat_id,COALESCE(e.text,s.text) AS text,COALESCE(e.hash,s.hash) AS hash,r.request,
      t.title AS custom_title, m.memo AS scene_memo
    FROM sources s JOIN runs r ON r.id=s.run_id
      LEFT JOIN source_edits e ON e.source_id=s.id
        AND e.revision=(SELECT MAX(revision) FROM source_edits WHERE source_id=s.id)
      LEFT JOIN scene_titles t ON t.source_id=s.id
      LEFT JOIN scene_memos m ON m.source_id=s.id
    WHERE s.id=?`)
    .get(sourceId);
  if (!row) return [];
  const result: SearchDocument[] = [];
  const append = (kind: SearchKind, text: string, contentHash: string) => {
    const value = plain(text);
    if (value)
      result.push({ sourceId, chatId: String(row.chat_id), kind, contentHash, text: value });
  };
  const originalExtra = [row.custom_title, row.scene_memo]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join('\n\n');
  append(
    'original',
    originalExtra ? `${String(row.text)}\n\n${originalExtra}` : String(row.text),
    String(row.hash)
  );
  if (row.request) append('request', String(row.request), hash(String(row.request)));
  const latest = db
    .prepare(`SELECT id,status,source_hash,revision FROM jobs WHERE source_revision=? AND kind='translation'
    ORDER BY revision DESC,created_at DESC,id DESC LIMIT 1`)
    .get(sourceId);
  if (latest && latest.source_hash === row.hash && latest.status !== 'stale') {
    const translated = db
      .prepare(`SELECT j.status,j.source_hash,r.result FROM jobs j JOIN job_results r ON r.job_id=j.id
      WHERE j.source_revision=? AND j.source_hash=? AND j.kind='translation' AND j.status='completed' AND j.revision<=?
      ORDER BY j.revision DESC,j.created_at DESC,j.id DESC LIMIT 1`)
      .get(sourceId, String(row.hash), Number(latest.revision));
    if (translated) {
      const artifact = JSON.parse(String(translated.result));
      if (
        artifact.sourceRevision === sourceId &&
        artifact.sourceHash === row.hash &&
        typeof artifact.text === 'string' &&
        typeof artifact.mock === 'boolean' &&
        (artifact.manual === undefined || (artifact.manual === true && !artifact.mock)) &&
        Object.keys(artifact).every((key) =>
          ['mock', 'manual', 'text', 'sourceRevision', 'sourceHash'].includes(key)
        )
      )
        append('translation', artifact.text, hash(artifact.text));
    }
  }
  return result;
}
function termsOf(query: string): string[] {
  return [...query.matchAll(/"([^"]+)"|([^\s"]+)/gu)]
    .map((match) => fold(match[1] ?? match[2]))
    .filter(Boolean);
}
function snippet(text: string, terms: string[]): SearchMatch['snippet'] {
  const folded = fold(text);
  const first = Math.min(
    ...terms.map((term) => folded.indexOf(term)).filter((index) => index >= 0)
  );
  const start = Math.max(0, first - 70);
  const end = Math.min(text.length, start + 260);
  const result: SearchMatch['snippet'] = start ? [{ text: '…', match: false }] : [];
  if (folded.length !== text.length)
    return [
      {
        text: `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`,
        match: false,
      },
    ];
  let at = start;
  while (at < end) {
    const next = terms
      .map((term) => ({ at: folded.indexOf(term, at), term }))
      .filter((item) => item.at >= at && item.at < end)
      .sort((a, b) => a.at - b.at || b.term.length - a.term.length)[0];
    if (!next) {
      result.push({ text: text.slice(at, end), match: false });
      break;
    }
    if (next.at > at) result.push({ text: text.slice(at, next.at), match: false });
    const until = Math.min(end, next.at + next.term.length);
    result.push({ text: text.slice(next.at, until), match: true });
    at = until;
  }
  if (end < text.length) result.push({ text: '…', match: false });
  return result;
}
function search(query: ManuscriptSearchQuery): ManuscriptSearchResult {
  const terms = termsOf(query.query);
  if (!terms.length || terms.length > 16) throw new Error('SEARCH_QUERY_INVALID');
  const signature = hash(
    JSON.stringify({
      terms,
      scope: query.scope,
      chat: query.chatId,
      bot: query.botId,
      kinds: [...query.kinds].sort(),
    })
  );
  let after = 0;
  if (query.cursor) {
    const cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString());
    if (cursor.signature !== signature || !Number.isSafeInteger(cursor.after) || cursor.after < 0)
      throw new Error('SEARCH_CURSOR_STALE');
    after = cursor.after;
  }
  const scope =
    query.scope === 'chat' ? 'AND c.id=?' : query.scope === 'bot' ? 'AND o.bot_id=?' : '';
  const params: (string | number)[] =
    query.scope === 'chat' ? [query.chatId!] : query.scope === 'bot' ? [query.botId!] : [];
  const long = terms.filter((term) => [...term].length >= 3);
  // https://sqlite.org/fts5.html#the_trigram_tokenizer (2026-11-20): trigram matching is case
  // insensitive unless the case_sensitive option is set to 1.
  const fts = long.length
    ? `AND (EXISTS(SELECT 1 FROM search_dirty_sources d WHERE d.source_id=v.source_id)
    OR v.source_id IN (SELECT d.source_id FROM search_trigrams f JOIN search_documents d ON d.id=f.rowid WHERE search_trigrams MATCH ?))`
    : '';
  params.push(after);
  if (long.length) params.push(trigramQuery(long));
  const rows = db
    .prepare(`WITH RECURSIVE visible(chat_id,source_id) AS (
    SELECT c.id,c.head_revision FROM chats c JOIN chat_organization o ON o.chat_id=c.id
      WHERE c.head_revision IS NOT NULL ${scope}
    UNION SELECT v.chat_id,s.parent_revision FROM visible v JOIN sources s ON s.id=v.source_id WHERE s.parent_revision IS NOT NULL
  ), numbered AS (
    SELECT v.*,s.rowid AS ordinal,c.title,o.bot_id,
      SUM(CASE WHEN ${input.openingSql} THEN 0 ELSE 1 END)
        OVER(PARTITION BY v.chat_id ORDER BY s.rowid) AS scene_number
    FROM visible v JOIN sources s ON s.id=v.source_id JOIN runs r ON r.id=s.run_id
      JOIN chats c ON c.id=v.chat_id JOIN chat_organization o ON o.chat_id=c.id
  ) SELECT v.* FROM numbered v WHERE v.ordinal>? ${fts} ORDER BY v.ordinal LIMIT 2001`)
    .all(...params);
  const items: ManuscriptSearchResult['items'] = [];
  const started = performance.now();
  let processed = 0;
  for (const row of rows.slice(0, 2000)) {
    const sourceId = String(row.source_id);
    const dirty = db.prepare('SELECT 1 FROM search_dirty_sources WHERE source_id=?').get(sourceId);
    const documents = dirty
      ? currentDocuments(sourceId)
      : (db
          .prepare(
            `SELECT source_id AS sourceId,chat_id AS chatId,kind,content_hash AS contentHash,text FROM search_documents WHERE source_id=?`
          )
          .all(sourceId) as SearchDocument[]);
    const matches: SearchMatch[] = documents
      .filter(
        (doc) =>
          query.kinds.includes(doc.kind) && terms.every((term) => fold(doc.text).includes(term))
      )
      .map((doc) => {
        const blockAnchor = matchingBlockAnchor(sourceId, doc.kind, terms);
        return {
          kind: doc.kind,
          contentHash: doc.contentHash,
          ...(blockAnchor ? { blockAnchor } : {}),
          snippet: snippet(doc.text, terms),
        };
      });
    if (matches.length) {
      const chosen = matches.find((match) => match.kind !== 'request') ?? matches[0];
      items.push({
        title: String(row.title),
        botId: String(row.bot_id),
        sceneNumber: Number(row.scene_number),
        target: {
          chatId: String(row.chat_id),
          sourceId,
          representation: chosen.kind === 'translation' ? 'translation' : 'original',
          ...(chosen.kind !== 'request' ? { contentHash: chosen.contentHash } : {}),
          ...(chosen.blockAnchor ? { blockAnchor: chosen.blockAnchor } : {}),
          highlightQuery: query.query,
        },
        matches,
      });
    }
    after = Number(row.ordinal);
    processed++;
    if (items.length >= (query.limit ?? 20) || performance.now() - started > 1500) break;
  }
  const more = processed < rows.length;
  const building = !!db.prepare('SELECT 1 FROM search_dirty_sources LIMIT 1').get();
  return {
    items,
    nextCursor: more
      ? Buffer.from(JSON.stringify({ signature, after })).toString('base64url')
      : null,
    coverage: more ? 'partial' : building ? 'building' : 'complete',
  };
}
function buildIndexBatch(): SearchIndexBatch {
  const rows = db
    .prepare('SELECT source_id,revision FROM search_dirty_sources ORDER BY rowid LIMIT 8')
    .all();
  const batch: SearchIndexBatch = [];
  let bytes = 0;
  for (const row of rows) {
    const sourceId = String(row.source_id);
    const documents = currentDocuments(sourceId);
    const oldBytes = Number(
      db
        .prepare(
          'SELECT COALESCE(SUM(length(CAST(text AS BLOB))),0) AS n FROM search_documents WHERE source_id=?'
        )
        .get(sourceId)!.n
    );
    const size = oldBytes + documents.reduce((sum, doc) => sum + Buffer.byteLength(doc.text), 0);
    if (batch.length && bytes + size > 256 * 1024) break;
    batch.push({ sourceId, revision: Number(row.revision), documents });
    bytes += size;
    if (bytes >= 256 * 1024) break;
  }
  return batch;
}

function executeRequest(operation: 'index' | 'search', query?: ManuscriptSearchQuery) {
  db.exec('BEGIN');
  try {
    return operation === 'index' ? buildIndexBatch() : search(query!);
  } finally {
    try {
      db.exec('ROLLBACK');
    } catch {}
  }
}

if (input.resident) {
  parentPort!.on(
    'message',
    (message: { id: number; operation: 'index' | 'search'; query?: ManuscriptSearchQuery }) => {
      try {
        parentPort!.postMessage({
          id: message.id,
          result: executeRequest(message.operation, message.query),
        });
      } catch (error) {
        const reason = (error as Error).message;
        parentPort!.postMessage({
          id: message.id,
          error: ['SEARCH_CURSOR_STALE', 'SEARCH_QUERY_INVALID'].includes(reason)
            ? reason
            : 'SEARCH_FAILED',
        });
      }
    }
  );
} else {
  try {
    parentPort!.postMessage({ result: executeRequest(input.operation!, input.query) });
  } catch (error) {
    const reason = (error as Error).message;
    parentPort!.postMessage({
      error: ['SEARCH_CURSOR_STALE', 'SEARCH_QUERY_INVALID'].includes(reason)
        ? reason
        : 'SEARCH_FAILED',
    });
  } finally {
    db.close();
  }
}
