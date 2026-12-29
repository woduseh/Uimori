import {
  cleanManuscriptMarkdownText,
  type ManuscriptBookInput,
  type ManuscriptExportFormat,
  type ManuscriptExportIllustration,
  type ManuscriptExportMetadata,
  type ManuscriptExportMode,
  type ManuscriptExportResult,
  type ManuscriptMissingTranslation,
  parseManuscriptSceneContent,
  renderManuscriptHtmlBook,
} from '../../core/manuscript-export.js';
import type { ExportManuscript } from '#contracts/operations';
import { AppError } from '../app-errors.js';
import { readExternalBlob } from '../db/blob-store.js';
import { captureIllustrations } from '../illustration/illustration-copy.js';
import { HttpError } from '../request-validation.js';
import type { Source, Store } from '../store.js';
import { authoredOpeningSql } from './authored-opening.js';
import { buildEpubBuffer } from './epub-builder.js';
import { sceneTitles } from './scene-titles.js';

type ManuscriptSceneRow = {
  id: string;
  chatId: string;
  parentRevision: string | null;
  opening: number;
};

function manuscriptScenes(store: Store, chatId: string, head: string | null) {
  if (!head) return [];
  const rows = store
    .stmt(
      `SELECT s.id,s.chat_id AS chatId,s.parent_revision AS parentRevision,
      CASE WHEN s.is_opening=1 THEN 1 ELSE COALESCE(${authoredOpeningSql('r.snapshot')},0) END AS opening
      FROM sources s LEFT JOIN runs r ON r.id=s.run_id WHERE s.chat_id=?`
    )
    .all(chatId) as ManuscriptSceneRow[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const chain: { id: string; opening: boolean }[] = [];
  const seen = new Set<string>();
  while (head) {
    if (seen.has(head)) throw new HttpError(400, 'Source ancestry cycle');
    seen.add(head);
    const row: ManuscriptSceneRow | undefined =
      byId.get(head) ??
      (store
        .stmt(
          `SELECT s.id,s.chat_id AS chatId,s.parent_revision AS parentRevision,
          CASE WHEN s.is_opening=1 THEN 1 ELSE COALESCE(${authoredOpeningSql('r.snapshot')},0) END AS opening
          FROM sources s LEFT JOIN runs r ON r.id=s.run_id WHERE s.id=?`
        )
        .get(head) as ManuscriptSceneRow | undefined);
    if (!row) throw new HttpError(404, 'Source not found');
    if (row.chatId !== chatId) throw new HttpError(400, 'Source outside chat');
    chain.push({ id: row.id, opening: !!row.opening });
    head = row.parentRevision;
  }
  let sceneNumber = 0;
  return chain.reverse().map((scene) => {
    if (!scene.opening) sceneNumber++;
    return { id: scene.id, number: sceneNumber };
  });
}

function batchSelectedTranslations(
  store: Store,
  sources: readonly Source[]
): Map<string, { sourceRevision?: unknown; sourceHash?: unknown; text?: unknown }> {
  const result = new Map<
    string,
    { sourceRevision?: unknown; sourceHash?: unknown; text?: unknown }
  >();
  if (!sources.length) return result;
  const pairs = sources.map((source) => [source.id, source.hash] as const);
  const rows = store
    .stmt(
      `WITH pairs(source_revision, source_hash) AS (
        SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]')
        FROM json_each(?)
      ),
      ranked AS (
        SELECT j.source_revision AS sourceId,
          j.source_hash AS sourceHash,
          r.result,
          ROW_NUMBER() OVER (
            PARTITION BY j.source_revision, j.source_hash
            ORDER BY j.revision DESC, j.created_at DESC, j.id DESC
          ) AS rn
        FROM pairs p
        CROSS JOIN jobs j
        JOIN job_results r ON r.job_id = j.id
        WHERE j.source_revision = p.source_revision
          AND j.kind = 'translation'
          AND j.source_hash = p.source_hash
          AND j.status = 'completed'
      )
      SELECT sourceId, sourceHash, result
      FROM ranked
      WHERE rn = 1`
    )
    .all(JSON.stringify(pairs)) as { sourceId: string; sourceHash: string; result: string }[];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.result) as {
        sourceRevision?: unknown;
        sourceHash?: unknown;
        text?: unknown;
      };
      if (parsed && typeof parsed === 'object') {
        result.set(`${row.sourceId}\0${row.sourceHash}`, parsed);
      }
    } catch {}
  }
  return result;
}

function batchReadIllustrationBlobs(store: Store, hashes: readonly string[]): Map<string, Buffer> {
  const unique = [...new Set(hashes.filter(Boolean))];
  const result = new Map<string, Buffer>();
  if (!unique.length) return result;
  const rows = store
    .stmt('SELECT hash, bytes FROM image_blobs WHERE hash IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(unique)) as { hash: string; bytes: Uint8Array | null }[];
  for (const row of rows) {
    const bytes = readExternalBlob(store.db, row.hash, row.bytes);
    if (!bytes) throw new AppError(404, 'IMAGE_NOT_FOUND');
    result.set(row.hash, bytes);
  }
  if (result.size !== unique.length) throw new AppError(404, 'IMAGE_NOT_FOUND');
  return result;
}

export function manuscriptExportMetadata(store: Store, chatId: string): ManuscriptExportMetadata {
  const chat = store.chat(chatId);
  return {
    title: chat.title,
    headRevision: chat.headRevision,
    scenes: manuscriptScenes(store, chatId, chat.headRevision).map(
      ({ id: _id, ...scene }) => scene
    ),
  };
}

function collectSelectedManuscript(
  store: Store,
  chatId: string,
  {
    mode,
    fromScene,
    toScene,
    expectedHeadRevision,
    missingTranslation = 'error',
  }: Omit<ExportManuscript, 'id'> & { missingTranslation?: ManuscriptMissingTranslation }
) {
  const chat = store.chat(chatId);
  if (expectedHeadRevision !== undefined && expectedHeadRevision !== chat.headRevision)
    throw new AppError(409, 'MANUSCRIPT_RANGE_CHANGED');
  const scenes = manuscriptScenes(store, chatId, chat.headRevision);
  if (!scenes.length) throw new AppError(400, 'MANUSCRIPT_EMPTY');
  const bound = (value: unknown, fallback: number) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1e9)
      throw new AppError(400, 'MANUSCRIPT_RANGE_INVALID');
    return value;
  };
  const from = bound(fromScene, scenes[0].number);
  const to = bound(toScene, scenes.at(-1)!.number);
  if (
    from > to ||
    !scenes.some((scene) => scene.number === from) ||
    !scenes.some((scene) => scene.number === to)
  )
    throw new AppError(400, 'MANUSCRIPT_RANGE_INVALID');
  const selected = scenes.filter((scene) => scene.number >= from && scene.number <= to);
  const selectedSources = store.sourcesBatch(selected.map((scene) => scene.id));
  const sourcesById = new Map(selectedSources.map((source) => [source.id, source]));
  const sceneNumbers = new Map(selected.map((scene) => [scene.id, scene.number]));
  const translationResults =
    mode === 'translation' ? batchSelectedTranslations(store, selectedSources) : null;
  const translationsBySourceHash = new Map<string, string>();
  const missing: number[] = [];
  const history: { revision: string; text: string }[] = [];
  const texts: string[] = [];
  for (const source of selectedSources) {
    const item = { revision: source.id, text: source.text };
    if (mode === 'source') {
      history.push(item);
      texts.push(source.text);
      continue;
    }
    const key = `${source.id}\0${source.hash}`;
    const result = translationResults?.get(key);
    if (
      !result ||
      result.sourceRevision !== source.id ||
      result.sourceHash !== source.hash ||
      typeof result.text !== 'string' ||
      !result.text.trim()
    ) {
      if (missingTranslation === 'fallback-source') {
        history.push(item);
        texts.push(source.text);
      } else if (missingTranslation === 'skip') {
        continue;
      } else {
        missing.push(sceneNumbers.get(source.id)!);
      }
      continue;
    }
    translationsBySourceHash.set(key, result.text);
    history.push(item);
    texts.push(result.text);
  }
  if (missing.length)
    throw new AppError(409, 'MANUSCRIPT_TRANSLATION_MISSING', {
      scenes: missing.slice(0, 20).join(','),
      total: missing.length,
    });
  if (!history.length) throw new AppError(400, 'MANUSCRIPT_EMPTY');
  const safeTitle = chat.title
    .replace(/[<>:"/\\|?*\p{Cc}]/gu, '_')
    .replace(/[. ]+$/gu, '')
    .slice(0, 100);
  const range = fromScene !== undefined || toScene !== undefined ? `-${from}-${to}` : '';
  return {
    chat,
    safeTitle,
    range,
    history,
    sceneNumbers,
    texts,
    sourcesById,
    translationsBySourceHash,
  };
}

export function exportManuscript(
  store: Store,
  chatId: string,
  input: Omit<ExportManuscript, 'id'>
): ManuscriptExportResult {
  const { safeTitle, range, texts } = collectSelectedManuscript(store, chatId, input);
  const cleanedTexts = texts.map(cleanManuscriptMarkdownText);
  return {
    title: safeTitle,
    range,
    markdown: `${cleanedTexts.join('\n\n')}\n`,
  };
}

export type ExportManuscriptFileInput = {
  format: ManuscriptExportFormat;
  mode: ManuscriptExportMode;
  includeIllustrations?: boolean;
  missingTranslation?: ManuscriptMissingTranslation;
  fromScene?: number;
  toScene?: number;
  expectedHeadRevision?: string | null;
};

export function exportManuscriptFile(
  store: Store,
  chatId: string,
  input: ExportManuscriptFileInput
): { filename: string; contentType: string; body: Buffer } {
  const {
    chat,
    safeTitle,
    range,
    history,
    sceneNumbers,
    texts,
    sourcesById,
    translationsBySourceHash,
  } = collectSelectedManuscript(store, chatId, input);
  const baseName = `${safeTitle || '원고'}${range}-${input.mode === 'source' ? '원문' : '번역'}`;
  if (input.format === 'markdown') {
    const cleanedTexts = texts.map(cleanManuscriptMarkdownText);
    return {
      filename: `${baseName}.md`,
      contentType: 'text/markdown; charset=utf-8',
      body: Buffer.from(`${cleanedTexts.join('\n\n')}\n`, 'utf8'),
    };
  }

  const customTitles = sceneTitles(store, chatId);
  const parsedScenes = history.map((item, idx) => {
    const number = sceneNumbers.get(item.revision) ?? idx + 1;
    const custom = customTitles.get(item.revision)?.trim();
    const heading = custom
      ? number === 0
        ? custom
        : `장면 ${number} · ${custom}`
      : number === 0
        ? '첫 메시지'
        : `장면 ${number}`;
    return {
      number,
      heading,
      ...parseManuscriptSceneContent(texts[idx] ?? ''),
    };
  });

  const illustrationsByEntry = new Map<number, ManuscriptExportIllustration[]>();
  if (input.includeIllustrations !== false) {
    const useRawBinary = input.format === 'epub';
    const captured = captureIllustrations(store, history, useRawBinary, {
      chatId,
      sourcesById,
      translationsBySourceHash: input.mode === 'translation' ? translationsBySourceHash : new Map(),
    });
    const blobsByHash = useRawBinary
      ? batchReadIllustrationBlobs(
          store,
          captured.map((ill) =>
            ill.base64.startsWith('archive:') ? ill.base64.slice('archive:'.length) : ''
          )
        )
      : null;
    for (const ill of captured) {
      const scene = parsedScenes[ill.entry];
      const paragraphCount = scene?.paragraphs.length ?? 0;
      const rawAnchorIndex =
        input.mode === 'translation'
          ? (ill.translation?.after?.index ?? ill.target?.end?.index)
          : ill.target?.end?.index;
      const afterParagraphIndex =
        typeof rawAnchorIndex === 'number' && paragraphCount > 0
          ? Math.max(0, Math.min(paragraphCount - 1, rawAnchorIndex))
          : undefined;
      const list = illustrationsByEntry.get(ill.entry) ?? [];
      if (useRawBinary && blobsByHash && ill.base64.startsWith('archive:')) {
        const hash = ill.base64.slice('archive:'.length);
        const bytes = blobsByHash.get(hash);
        if (!bytes) throw new AppError(404, 'IMAGE_NOT_FOUND');
        list.push({
          mime: ill.mime,
          bytes,
          title: ill.title || ill.target?.focus || '',
          ...(afterParagraphIndex !== undefined ? { afterParagraphIndex } : {}),
        });
      } else {
        list.push({
          mime: ill.mime,
          base64: ill.base64,
          title: ill.title || ill.target?.focus || '',
          ...(afterParagraphIndex !== undefined ? { afterParagraphIndex } : {}),
        });
      }
      illustrationsByEntry.set(ill.entry, list);
    }
  }

  const book: ManuscriptBookInput = {
    title: chat.title || '원고',
    mode: input.mode,
    exportedAt: new Date().toISOString(),
    scenes: parsedScenes.map((scene, idx) => ({
      ...scene,
      illustrations: illustrationsByEntry.get(idx) ?? [],
    })),
  };

  if (input.format === 'html') {
    return {
      filename: `${baseName}.html`,
      contentType: 'text/html; charset=utf-8',
      body: Buffer.from(renderManuscriptHtmlBook(book), 'utf8'),
    };
  }

  return {
    filename: `${baseName}.epub`,
    contentType: 'application/epub+zip',
    body: buildEpubBuffer(book),
  };
}
