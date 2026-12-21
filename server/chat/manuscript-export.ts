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
import { successfulTranslation } from '../execution/translation-artifacts.js';
import {
  captureIllustrations,
  captureIllustrationsBinaryAsync,
} from '../illustration/illustration-copy.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import { authoredOpeningSql } from './authored-opening.js';
import {
  buildEpubBuffer,
  buildEpubBufferAsync,
  type EpubBookInput,
  type EpubIllustrationInput,
} from './epub-builder.js';
import { sceneTitles } from './scene-titles.js';

function manuscriptScenes(store: Store, chatId: string, head: string | null) {
  const read =
    store.db.prepare(`SELECT s.id,s.chat_id AS chatId,s.parent_revision AS parentRevision,
    CASE WHEN s.is_opening=1 THEN 1 ELSE COALESCE(${authoredOpeningSql('r.snapshot')},0) END AS opening
    FROM sources s LEFT JOIN runs r ON r.id=s.run_id WHERE s.id=?`);
  const chain: { id: string; opening: boolean }[] = [];
  const seen = new Set<string>();
  while (head) {
    if (seen.has(head)) throw new HttpError(400, 'Source ancestry cycle');
    seen.add(head);
    const row = read.get(head) as
      | { id: string; chatId: string; parentRevision: string | null; opening: number }
      | undefined;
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
  const selectedIds = new Set(selected.map((scene) => scene.id));
  const rawHistory = store
    .history(chat.headRevision)
    .filter((item) => selectedIds.has(item.revision));
  const sceneNumbers = new Map(selected.map((scene) => [scene.id, scene.number]));
  const missing: number[] = [];
  const history: typeof rawHistory = [];
  const texts: string[] = [];
  for (const item of rawHistory) {
    if (mode === 'source') {
      history.push(item);
      texts.push(item.text);
      continue;
    }
    const source = store.sourceMetadata(item.revision);
    const job = successfulTranslation(store, source);
    const result = job?.result;
    if (
      !result ||
      result.sourceRevision !== source.id ||
      result.sourceHash !== source.hash ||
      typeof result.text !== 'string' ||
      !result.text.trim()
    ) {
      if (missingTranslation === 'fallback-source') {
        history.push(item);
        texts.push(item.text);
      } else if (missingTranslation === 'skip') {
        continue;
      } else {
        missing.push(sceneNumbers.get(item.revision)!);
      }
      continue;
    }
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
  return { chat, safeTitle, range, history, sceneNumbers, texts };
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
  const { chat, safeTitle, range, history, sceneNumbers, texts } = collectSelectedManuscript(
    store,
    chatId,
    input
  );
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
    for (const ill of captureIllustrations(store, history, false)) {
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
      list.push({
        mime: ill.mime,
        base64: ill.base64,
        title: ill.title || ill.target?.focus || '',
        ...(afterParagraphIndex !== undefined ? { afterParagraphIndex } : {}),
      });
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

export async function exportManuscriptFileAsync(
  store: Store,
  chatId: string,
  input: ExportManuscriptFileInput
): Promise<{ filename: string; contentType: string; body: Buffer }> {
  const { chat, safeTitle, range, history, sceneNumbers, texts } = collectSelectedManuscript(
    store,
    chatId,
    input
  );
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
  const parsedScenes: {
    number: number;
    heading: string;
    paragraphs: string[];
    storyUiCards: string[];
  }[] = [];
  for (let idx = 0; idx < history.length; idx++) {
    const item = history[idx]!;
    const number = sceneNumbers.get(item.revision) ?? idx + 1;
    const custom = customTitles.get(item.revision)?.trim();
    const heading = custom
      ? number === 0
        ? custom
        : `장면 ${number} · ${custom}`
      : number === 0
        ? '첫 메시지'
        : `장면 ${number}`;
    parsedScenes.push({
      number,
      heading,
      ...parseManuscriptSceneContent(texts[idx] ?? ''),
    });
    if ((idx + 1) % 8 === 0 && idx + 1 < history.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  const binaryIllustrations =
    input.includeIllustrations !== false
      ? await captureIllustrationsBinaryAsync(store, history)
      : [];

  if (input.format === 'html') {
    const illustrationsByEntry = new Map<number, ManuscriptExportIllustration[]>();
    for (let idx = 0; idx < binaryIllustrations.length; idx++) {
      const ill = binaryIllustrations[idx]!;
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
      list.push({
        mime: ill.mime,
        base64: ill.bytes.toString('base64'),
        title: ill.title || ill.target?.focus || '',
        ...(afterParagraphIndex !== undefined ? { afterParagraphIndex } : {}),
      });
      illustrationsByEntry.set(ill.entry, list);
      if (idx + 1 < binaryIllustrations.length) {
        await new Promise<void>((resolve) => setImmediate(resolve));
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
    return {
      filename: `${baseName}.html`,
      contentType: 'text/html; charset=utf-8',
      body: Buffer.from(renderManuscriptHtmlBook(book), 'utf8'),
    };
  }

  const epubIllustrationsByEntry = new Map<number, EpubIllustrationInput[]>();
  for (const ill of binaryIllustrations) {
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
    const list = epubIllustrationsByEntry.get(ill.entry) ?? [];
    list.push({
      mime: ill.mime,
      bytes: ill.bytes,
      title: ill.title || ill.target?.focus || '',
      ...(afterParagraphIndex !== undefined ? { afterParagraphIndex } : {}),
    });
    epubIllustrationsByEntry.set(ill.entry, list);
  }

  const book: EpubBookInput = {
    title: chat.title || '원고',
    mode: input.mode,
    exportedAt: new Date().toISOString(),
    scenes: parsedScenes.map((scene, idx) => ({
      ...scene,
      illustrations: epubIllustrationsByEntry.get(idx) ?? [],
    })),
  };

  return {
    filename: `${baseName}.epub`,
    contentType: 'application/epub+zip',
    body: await buildEpubBufferAsync(book),
  };
}
