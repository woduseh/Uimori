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

const md = new MarkdownIt({ html: true });
const CANDIDATE_CHUNK_SIZE = 64;
const SQL_IN_CHUNK_SIZE = 256;

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(',');
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}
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
function parseValidTranslationArtifact(
  sourceId: string,
  sourceHash: string,
  rawResult: unknown
): string | undefined {
  const artifact = JSON.parse(String(rawResult));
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
  return undefined;
}

function matchingBlockAnchorFromRaw(
  sourceId: string,
  raw: string | undefined,
  terms: string[]
): string | undefined {
  if (!raw?.trim() || !terms.length) return;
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

type CandidateRow = {
  chat_id: string;
  source_id: string;
  ordinal: number;
  title: string;
  bot_id: string;
  is_dirty: number;
};

type DirtySourceBundle = {
  documents: SearchDocument[];
  rawOriginal: string;
  rawTranslation?: string;
};

type PendingMatchedItem = {
  chatId: string;
  sourceId: string;
  title: string;
  botId: string;
  isDirty: boolean;
  rawOriginal?: string;
  rawTranslation?: string;
  matchedDocs: SearchDocument[];
};

export function createManuscriptSearchEngine(db: DatabaseSync, openingSql: string) {
  function loadCurrentTranslationTexts(
    sources: readonly { sourceId: string; sourceHash: string }[]
  ): Map<string, string> {
    const result = new Map<string, string>();
    if (!sources.length) return result;
    for (const batch of chunked(sources, SQL_IN_CHUNK_SIZE)) {
      const hashBySource = new Map<string, string>();
      for (const item of batch) hashBySource.set(item.sourceId, item.sourceHash);
      const ids = [...hashBySource.keys()];
      const rows = db
        .prepare(
          `SELECT j.source_revision,j.source_hash,j.status,j.revision,r.result
          FROM jobs j LEFT JOIN job_results r ON r.job_id=j.id
          WHERE j.kind='translation' AND j.source_revision IN (${placeholders(ids.length)})
          ORDER BY j.source_revision,j.revision DESC,j.created_at DESC,j.id DESC`
        )
        .all(...ids);
      const latestRevisionBySource = new Map<string, number>();
      const resolved = new Set<string>();
      for (const row of rows) {
        const sourceId = String(row.source_revision);
        if (resolved.has(sourceId)) continue;
        const expectedHash = hashBySource.get(sourceId);
        if (!expectedHash || String(row.source_hash) !== expectedHash) continue;
        if (!latestRevisionBySource.has(sourceId)) {
          if (row.status === 'stale') {
            resolved.add(sourceId);
            continue;
          }
          latestRevisionBySource.set(sourceId, Number(row.revision));
        }
        const latestRevision = latestRevisionBySource.get(sourceId)!;
        if (
          row.status === 'completed' &&
          Number(row.revision) <= latestRevision &&
          row.result != null
        ) {
          const text = parseValidTranslationArtifact(sourceId, expectedHash, row.result);
          if (text !== undefined) result.set(sourceId, text);
          resolved.add(sourceId);
        }
      }
    }
    return result;
  }

  function loadDirtyDocuments(
    sourceIds: readonly string[],
    includeTranslations: boolean
  ): Map<string, DirtySourceBundle> {
    const bundles = new Map<string, DirtySourceBundle>();
    if (!sourceIds.length) return bundles;
    for (const batch of chunked(sourceIds, SQL_IN_CHUNK_SIZE)) {
      const rows = db
        .prepare(
          `SELECT s.id,s.chat_id,COALESCE(e.text,s.text) AS text,COALESCE(e.hash,s.hash) AS hash,
            COALESCE(sc.request_text,r.request,s.request_text) AS request,
            t.title AS custom_title
          FROM sources s LEFT JOIN runs r ON r.id=s.run_id
            LEFT JOIN scene_context sc ON sc.source_id=s.id
            LEFT JOIN source_edits e ON e.source_id=s.id
              AND e.revision=(SELECT MAX(revision) FROM source_edits WHERE source_id=s.id)
            LEFT JOIN scene_titles t ON t.source_id=s.id
          WHERE s.id IN (${placeholders(batch.length)})`
        )
        .all(...batch);
      if (!rows.length) continue;
      const translations = includeTranslations
        ? loadCurrentTranslationTexts(
            rows.map((row) => ({ sourceId: String(row.id), sourceHash: String(row.hash) }))
          )
        : new Map<string, string>();
      for (const row of rows) {
        const sourceId = String(row.id);
        const chatId = String(row.chat_id);
        const rawOriginal = String(row.text);
        const hash = String(row.hash);
        const documents: SearchDocument[] = [];
        const append = (kind: SearchKind, text: string, contentHash: string) => {
          const value = plain(text);
          if (value) documents.push({ sourceId, chatId, kind, contentHash, text: value });
        };
        const customTitle =
          typeof row.custom_title === 'string' && row.custom_title.trim().length > 0
            ? row.custom_title
            : '';
        append('original', customTitle ? `${rawOriginal}\n\n${customTitle}` : rawOriginal, hash);
        if (row.request) append('request', String(row.request), sha256Hex(String(row.request)));
        const rawTranslation = translations.get(sourceId);
        if (rawTranslation) append('translation', rawTranslation, sha256Hex(rawTranslation));
        bundles.set(sourceId, { documents, rawOriginal, rawTranslation });
      }
    }
    return bundles;
  }

  function loadSearchDocuments(sourceIds: readonly string[]): Map<string, SearchDocument[]> {
    const grouped = new Map<string, SearchDocument[]>();
    if (!sourceIds.length) return grouped;
    for (const batch of chunked(sourceIds, SQL_IN_CHUNK_SIZE)) {
      const rows = db
        .prepare(
          `SELECT source_id AS sourceId,chat_id AS chatId,kind,content_hash AS contentHash,text
          FROM search_documents
          WHERE source_id IN (${placeholders(batch.length)})
          ORDER BY id`
        )
        .all(...batch) as SearchDocument[];
      for (const doc of rows) {
        const list = grouped.get(doc.sourceId);
        if (list) list.push(doc);
        else grouped.set(doc.sourceId, [doc]);
      }
    }
    return grouped;
  }

  function loadRawSources(
    sourceIds: readonly string[]
  ): Map<string, { text: string; hash: string }> {
    const rawBySource = new Map<string, { text: string; hash: string }>();
    if (!sourceIds.length) return rawBySource;
    for (const batch of chunked(sourceIds, SQL_IN_CHUNK_SIZE)) {
      const rows = db
        .prepare(
          `SELECT s.id,COALESCE(e.text,s.text) AS text,COALESCE(e.hash,s.hash) AS hash
          FROM sources s LEFT JOIN source_edits e ON e.source_id=s.id
            AND e.revision=(SELECT MAX(revision) FROM source_edits WHERE source_id=s.id)
          WHERE s.id IN (${placeholders(batch.length)})`
        )
        .all(...batch);
      for (const row of rows) {
        rawBySource.set(String(row.id), { text: String(row.text), hash: String(row.hash) });
      }
    }
    return rawBySource;
  }

  function loadSceneNumbers(items: readonly PendingMatchedItem[]): Map<string, number> {
    const numbers = new Map<string, number>();
    if (!items.length) return numbers;
    const sourcesByChat = new Map<string, string[]>();
    for (const item of items) {
      const list = sourcesByChat.get(item.chatId);
      if (list) list.push(item.sourceId);
      else sourcesByChat.set(item.chatId, [item.sourceId]);
    }
    const distinctChats = [...sourcesByChat.keys()];
    for (const chatBatch of chunked(distinctChats, SQL_IN_CHUNK_SIZE)) {
      const targetSources: string[] = [];
      for (const chatId of chatBatch) {
        for (const sourceId of sourcesByChat.get(chatId)!) targetSources.push(sourceId);
      }
      // rowid is stable for pagination, but a split can insert a newer scene before an older one.
      // Walk the selected branch from its root to number scenes in the reader's order.
      const rows = db
        .prepare(
          `WITH RECURSIVE visible(chat_id,source_id,parent_revision) AS (
            SELECT c.id,s.id,s.parent_revision FROM chats c
              JOIN sources s ON s.id=c.head_revision
              WHERE c.head_revision IS NOT NULL AND c.id IN (${placeholders(chatBatch.length)})
            UNION SELECT v.chat_id,s.id,s.parent_revision FROM visible v JOIN sources s ON s.id=v.parent_revision
          ), ancestry(chat_id,source_id,depth) AS (
            SELECT chat_id,source_id,0 FROM visible WHERE parent_revision IS NULL
            UNION ALL SELECT v.chat_id,v.source_id,a.depth+1 FROM ancestry a
              JOIN visible v ON v.chat_id=a.chat_id AND v.parent_revision=a.source_id
          ), numbered AS (
            SELECT v.source_id,
              SUM(CASE WHEN s.is_opening=1 OR ${openingSql} THEN 0 ELSE 1 END)
                OVER(PARTITION BY v.chat_id ORDER BY v.depth) AS scene_number
            FROM ancestry v JOIN sources s ON s.id=v.source_id LEFT JOIN runs r ON r.id=s.run_id
          ) SELECT source_id,scene_number FROM numbered WHERE source_id IN (${placeholders(targetSources.length)})`
        )
        .all(...chatBatch, ...targetSources);
      for (const row of rows) {
        numbers.set(String(row.source_id), Number(row.scene_number));
      }
    }
    return numbers;
  }

  function selectCandidates(
    query: ManuscriptSearchQuery,
    after: number,
    longTerms: string[]
  ): CandidateRow[] {
    const scope =
      query.scope === 'chat' ? 'AND c.id=?' : query.scope === 'bot' ? 'AND o.bot_id=?' : '';
    const scopeParams: (string | number)[] =
      query.scope === 'chat' ? [query.chatId!] : query.scope === 'bot' ? [query.botId!] : [];
    // https://sqlite.org/fts5.html#the_trigram_tokenizer (2026-11-20): trigram matching is case
    // insensitive unless the case_sensitive option is set to 1.
    if (longTerms.length) {
      const params: (string | number)[] = [trigramQuery(longTerms), after, ...scopeParams];
      return db
        .prepare(
          `WITH RECURSIVE candidate_ids(source_id) AS MATERIALIZED (
            SELECT d.source_id
            FROM search_trigrams f
            JOIN search_documents d ON d.id=f.rowid
            WHERE search_trigrams MATCH ?
            UNION
            SELECT source_id FROM search_dirty_sources
          ), candidates AS MATERIALIZED (
            SELECT s.id AS source_id,s.chat_id,s.rowid AS ordinal,c.title,o.bot_id,c.head_revision,
              EXISTS(SELECT 1 FROM search_dirty_sources d WHERE d.source_id=s.id) AS is_dirty
            FROM candidate_ids ci
            JOIN sources s ON s.id=ci.source_id
            JOIN chats c ON c.id=s.chat_id
            JOIN chat_organization o ON o.chat_id=c.id
            WHERE c.head_revision IS NOT NULL AND s.rowid>? ${scope}
          ), candidate_chats(chat_id,head_revision) AS (
            SELECT DISTINCT chat_id,head_revision FROM candidates
          ), visible(chat_id,source_id,parent_revision) AS (
            SELECT cc.chat_id,s.id,s.parent_revision
            FROM candidate_chats cc
            JOIN sources s ON s.id=cc.head_revision
            UNION
            SELECT v.chat_id,s.id,s.parent_revision
            FROM visible v
            JOIN sources s ON s.id=v.parent_revision
          ) SELECT cand.chat_id,cand.source_id,cand.ordinal,cand.title,cand.bot_id,cand.is_dirty
          FROM candidates cand
          JOIN visible v ON v.chat_id=cand.chat_id AND v.source_id=cand.source_id
          ORDER BY cand.ordinal
          LIMIT 2001`
        )
        .all(...params) as CandidateRow[];
    }
    const params: (string | number)[] = [...scopeParams, after];
    return db
      .prepare(
        `WITH RECURSIVE visible(chat_id,source_id,parent_revision) AS (
          SELECT c.id,s.id,s.parent_revision FROM chats c JOIN chat_organization o ON o.chat_id=c.id
            JOIN sources s ON s.id=c.head_revision
            WHERE c.head_revision IS NOT NULL ${scope}
          UNION SELECT v.chat_id,s.id,s.parent_revision FROM visible v JOIN sources s ON s.id=v.parent_revision
        ) SELECT v.chat_id,v.source_id,s.rowid AS ordinal,c.title,o.bot_id,
          EXISTS(SELECT 1 FROM search_dirty_sources d WHERE d.source_id=v.source_id) AS is_dirty
        FROM visible v
        JOIN sources s ON s.id=v.source_id
        JOIN chats c ON c.id=v.chat_id
        JOIN chat_organization o ON o.chat_id=c.id
        WHERE s.rowid>?
        ORDER BY s.rowid
        LIMIT 2001`
      )
      .all(...params) as CandidateRow[];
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
    const longTerms = terms.filter((term) => [...term].length >= 3);
    const rows = selectCandidates(query, after, longTerms);
    const limit = query.limit ?? 20;
    const includeTranslations = query.kinds.includes('translation');
    const pendingItems: PendingMatchedItem[] = [];
    const started = performance.now();
    let processed = 0;
    let sawDirty = false;
    const capped = rows.slice(0, 2000);
    let stop = false;

    for (const chunk of chunked(capped, CANDIDATE_CHUNK_SIZE)) {
      const cleanIds: string[] = [];
      const dirtyIds: string[] = [];
      for (const row of chunk) {
        const sourceId = String(row.source_id);
        if (Number(row.is_dirty)) {
          dirtyIds.push(sourceId);
          sawDirty = true;
        } else {
          cleanIds.push(sourceId);
        }
      }
      const cleanDocsBySource = loadSearchDocuments(cleanIds);
      const dirtyBundlesBySource = loadDirtyDocuments(dirtyIds, includeTranslations);

      for (const row of chunk) {
        const sourceId = String(row.source_id);
        const isDirty = Boolean(Number(row.is_dirty));
        const dirtyBundle = isDirty ? dirtyBundlesBySource.get(sourceId) : undefined;
        const documents = isDirty
          ? (dirtyBundle?.documents ?? [])
          : (cleanDocsBySource.get(sourceId) ?? []);
        const matchedDocs = documents.filter((doc) => {
          if (!query.kinds.includes(doc.kind)) return false;
          const text = fold(doc.text);
          return terms.every((term) => text.includes(term));
        });
        if (matchedDocs.length) {
          pendingItems.push({
            chatId: String(row.chat_id),
            sourceId,
            title: String(row.title),
            botId: String(row.bot_id),
            isDirty,
            rawOriginal: dirtyBundle?.rawOriginal,
            rawTranslation: dirtyBundle?.rawTranslation,
            matchedDocs,
          });
        }
        after = Number(row.ordinal);
        processed++;
        if (pendingItems.length >= limit || performance.now() - started > 1500) {
          stop = true;
          break;
        }
      }
      if (stop) break;
    }

    const cleanRawIds = new Set<string>();
    for (const item of pendingItems) {
      if (!item.isDirty && item.matchedDocs.some((doc) => doc.kind !== 'request')) {
        cleanRawIds.add(item.sourceId);
      }
    }
    const cleanRawBySource = loadRawSources([...cleanRawIds]);
    const cleanTranslationTargets: { sourceId: string; sourceHash: string }[] = [];
    for (const item of pendingItems) {
      if (!item.isDirty && item.matchedDocs.some((doc) => doc.kind === 'translation')) {
        const raw = cleanRawBySource.get(item.sourceId);
        if (raw) cleanTranslationTargets.push({ sourceId: item.sourceId, sourceHash: raw.hash });
      }
    }
    const cleanTranslationsBySource = loadCurrentTranslationTexts(cleanTranslationTargets);
    const sceneNumbersBySource = loadSceneNumbers(pendingItems);

    const items: ManuscriptSearchResult['items'] = pendingItems.map((item) => {
      const matches: SearchMatch[] = item.matchedDocs.map((doc) => {
        let blockAnchor: string | undefined;
        if (doc.kind !== 'request') {
          const raw = item.isDirty
            ? doc.kind === 'original'
              ? item.rawOriginal
              : item.rawTranslation
            : doc.kind === 'original'
              ? cleanRawBySource.get(item.sourceId)?.text
              : cleanTranslationsBySource.get(item.sourceId);
          blockAnchor = matchingBlockAnchorFromRaw(item.sourceId, raw, terms);
        }
        return {
          kind: doc.kind,
          contentHash: doc.contentHash,
          ...(blockAnchor ? { blockAnchor } : {}),
          snippet: snippet(doc.text, terms),
        };
      });
      const chosen = matches.find((match) => match.kind !== 'request') ?? matches[0];
      return {
        title: item.title,
        botId: item.botId,
        sceneNumber: sceneNumbersBySource.get(item.sourceId) ?? 0,
        target: {
          chatId: item.chatId,
          sourceId: item.sourceId,
          representation: chosen.kind === 'translation' ? 'translation' : 'original',
          ...(chosen.kind !== 'request' ? { contentHash: chosen.contentHash } : {}),
          ...(chosen.blockAnchor ? { blockAnchor: chosen.blockAnchor } : {}),
          highlightQuery: query.query,
        },
        matches,
      };
    });

    const more = processed < rows.length;
    const building = sawDirty || !!db.prepare('SELECT 1 FROM search_dirty_sources LIMIT 1').get();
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
      const documents = loadDirtyDocuments([sourceId], true).get(sourceId)?.documents ?? [];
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

  function executeRequest(operation: 'index'): SearchIndexBatch;
  function executeRequest(
    operation: 'search',
    query: ManuscriptSearchQuery
  ): ManuscriptSearchResult;
  function executeRequest(
    operation: 'index' | 'search',
    query?: ManuscriptSearchQuery
  ): ManuscriptSearchResult | SearchIndexBatch;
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

  return { search, buildIndexBatch, executeRequest };
}

if (parentPort && workerData) {
  const input = workerData as {
    path: string;
    openingSql: string;
  };
  const db = new DatabaseSync(input.path, { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; PRAGMA mmap_size=268435456;');
  const engine = createManuscriptSearchEngine(db, input.openingSql);

  parentPort.on(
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
          result: engine.executeRequest(message.operation, message.query),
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
}
