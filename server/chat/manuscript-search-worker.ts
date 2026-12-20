import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '../../core/sha256.ts';
import { splitSourceBlocks } from '../../core/source-blocks.ts';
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
  openingSql: string;
};
const db = new DatabaseSync(input.path, { readOnly: true });
db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; PRAGMA mmap_size=268435456;');
const md = new MarkdownIt({ html: true });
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
  const stripMarkup = (raw: string) =>
    raw
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, ' ')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ' ')
      .replace(/<!--[\s\S]*?-->/gu, ' ')
      .replace(/<[^>]+>/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
  const replaceBlock = (rawBody: string) => {
    try {
      const parsed = JSON.parse(rawBody.trim());
      if (parsed && typeof parsed === 'object' && typeof parsed.markup === 'string') {
        const plainText = stripMarkup(parsed.markup);
        return plainText ? `\n${plainText}\n` : '\n';
      }
      const out: string[] = [];
      collectStoryUiStrings(parsed, out);
      return out.length ? `\n${out.join('\n')}\n` : '\n';
    } catch {
      const plainText = stripMarkup(rawBody);
      return plainText ? `\n${plainText}\n` : '\n';
    }
  };
  return text
    .replace(/```uimori-ui[\t ]*\r?\n([\s\S]*?)```/gu, (_, body: string) => replaceBlock(body))
    .replace(/<story-ui\b[^>]*>([\s\S]*?)<\/story-ui\s*>/giu, (_, body: string) =>
      replaceBlock(body)
    )
    .replace(/<a2ui>([\s\S]*?)<\/a2ui>/giu, (_, body: string) => replaceBlock(body));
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
function currentTranslationText(sourceId: string, sourceHash: string): string | undefined {
  const latest = db
    .prepare(`SELECT status,source_hash,revision FROM jobs WHERE source_revision=? AND source_hash=? AND kind='translation'
    ORDER BY revision DESC,created_at DESC,id DESC LIMIT 1`)
    .get(sourceId, sourceHash);
  if (!latest || latest.status === 'stale') return;
  const translated = db
    .prepare(`SELECT r.result FROM jobs j JOIN job_results r ON r.job_id=j.id
    WHERE j.source_revision=? AND j.source_hash=? AND j.kind='translation' AND j.status='completed' AND j.revision<=?
    ORDER BY j.revision DESC,j.created_at DESC,j.id DESC LIMIT 1`)
    .get(sourceId, sourceHash, Number(latest.revision));
  if (!translated) return;
  const artifact = JSON.parse(String(translated.result));
  if (
    artifact.sourceRevision === sourceId &&
    artifact.sourceHash === sourceHash &&
    typeof artifact.text === 'string' &&
    typeof artifact.mock === 'boolean' &&
    (artifact.manual === undefined || (artifact.manual === true && !artifact.mock)) &&
    Object.keys(artifact).every((key) =>
      ['mock', 'manual', 'text', 'sourceRevision', 'sourceHash'].includes(key)
    )
  )
    return artifact.text;
}

function matchingBlockAnchor(
  sourceId: string,
  kind: SearchKind,
  terms: string[]
): string | undefined {
  if (kind === 'request' || !terms.length) return;
  const row = db
    .prepare(`SELECT COALESCE(e.text,s.text) AS text,COALESCE(e.hash,s.hash) AS hash
    FROM sources s LEFT JOIN source_edits e ON e.source_id=s.id
      AND e.revision=(SELECT MAX(revision) FROM source_edits WHERE source_id=s.id) WHERE s.id=?`)
    .get(sourceId);
  if (!row) return;
  const raw =
    kind === 'original' ? String(row.text) : currentTranslationText(sourceId, String(row.hash));
  if (!raw?.trim()) return;
  try {
    let partial: string | undefined;
    for (const block of splitSourceBlocks(sourceId, raw)) {
      const folded = fold(plain(block.text));
      if (terms.every((term) => folded.includes(term))) return block.anchor;
      if (!partial && terms.some((term) => folded.includes(term))) partial = block.anchor;
    }
    return partial;
  } catch {
    return undefined;
  }
}
function currentDocuments(sourceId: string): SearchDocument[] {
  const row = db
    .prepare(`SELECT s.id,s.chat_id,COALESCE(e.text,s.text) AS text,COALESCE(e.hash,s.hash) AS hash,
      COALESCE(sc.request_text,r.request,s.request_text) AS request,
      t.title AS custom_title
    FROM sources s LEFT JOIN runs r ON r.id=s.run_id
      LEFT JOIN scene_context sc ON sc.source_id=s.id
      LEFT JOIN source_edits e ON e.source_id=s.id
        AND e.revision=(SELECT MAX(revision) FROM source_edits WHERE source_id=s.id)
      LEFT JOIN scene_titles t ON t.source_id=s.id
    WHERE s.id=?`)
    .get(sourceId);
  if (!row) return [];
  const result: SearchDocument[] = [];
  const append = (kind: SearchKind, text: string, contentHash: string) => {
    const value = plain(text);
    if (value)
      result.push({ sourceId, chatId: String(row.chat_id), kind, contentHash, text: value });
  };
  const customTitle =
    typeof row.custom_title === 'string' && row.custom_title.trim().length > 0
      ? row.custom_title
      : '';
  append(
    'original',
    customTitle ? `${String(row.text)}\n\n${customTitle}` : String(row.text),
    String(row.hash)
  );
  if (row.request) append('request', String(row.request), sha256Hex(String(row.request)));
  const translation = currentTranslationText(sourceId, String(row.hash));
  if (translation) append('translation', translation, sha256Hex(translation));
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
  const signature = sha256Hex(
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
  // rowid is stable for pagination, but a split can insert a newer scene before an older one.
  // Walk the selected branch from its root to number scenes in the reader's order.
  const rows = db
    .prepare(`WITH RECURSIVE visible(chat_id,source_id,parent_revision) AS (
    SELECT c.id,s.id,s.parent_revision FROM chats c JOIN chat_organization o ON o.chat_id=c.id
      JOIN sources s ON s.id=c.head_revision
      WHERE c.head_revision IS NOT NULL ${scope}
    UNION SELECT v.chat_id,s.id,s.parent_revision FROM visible v JOIN sources s ON s.id=v.parent_revision
  ), ancestry(chat_id,source_id,depth) AS (
    SELECT chat_id,source_id,0 FROM visible WHERE parent_revision IS NULL
    UNION ALL SELECT v.chat_id,v.source_id,a.depth+1 FROM ancestry a
      JOIN visible v ON v.chat_id=a.chat_id AND v.parent_revision=a.source_id
  ), numbered AS (
    SELECT v.*,s.rowid AS ordinal,c.title,o.bot_id,
      SUM(CASE WHEN s.is_opening=1 OR ${input.openingSql} THEN 0 ELSE 1 END)
        OVER(PARTITION BY v.chat_id ORDER BY v.depth) AS scene_number
    FROM ancestry v JOIN sources s ON s.id=v.source_id LEFT JOIN runs r ON r.id=s.run_id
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
      .filter((doc) => {
        if (!query.kinds.includes(doc.kind)) return false;
        const text = fold(doc.text);
        return terms.every((term) => text.includes(term));
      })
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

parentPort!.on(
  'message',
  (message: {
    id: number;
    operation: 'index' | 'search' | 'close';
    query?: ManuscriptSearchQuery;
  }) => {
    if (message.operation === 'close') {
      try {
        db.close();
      } catch {}
      parentPort!.postMessage({ id: message.id, closed: true });
      parentPort!.close();
      return;
    }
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
