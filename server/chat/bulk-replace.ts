import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { chatEndpoints } from '#contracts';
import { chatOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import {
  type BulkReplaceApplyItem,
  type BulkReplaceApplyResult,
  bulkReplaceExcerptsFromRanges,
  bulkReplaceHunksFromRanges,
  type BulkReplaceKind,
  type BulkReplacePreviewItem,
  type BulkReplacePreviewResult,
  findOccurrenceRanges,
  type OccurrenceRange,
  replaceAllOccurrences,
} from '../../core/bulk-replace.js';
import { displayTranslationJob } from '../../core/translation-display.js';
import { AppError } from '../app-errors.js';
import { fields, HttpError, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import { sceneTitles } from './scene-titles.js';
import {
  editSource,
  editTranslation,
  latestTranslation,
  shownTranslationChanged,
} from './source-editing.js';

const MAX_FIND_CHARS = 500;
const MAX_REPLACE_CHARS = 2_000;

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function parseKind(value: unknown): BulkReplaceKind {
  if (value === 'translation' || value === 'original') return value;
  throw new HttpError(400, 'Invalid bulk replace target kind');
}

type ScannedBulkReplaceScene = {
  sourceId: string;
  sceneNumber: number;
  sceneLabel: string;
  kind: BulkReplaceKind;
  text: string;
  ranges: OccurrenceRange[];
  expectedRevision: number;
  expectedSourceHash: string;
  expectedTextHash?: string;
};

function scanChatBulkReplace(store: Store, chatId: string, value: unknown) {
  const body = record(value);
  fields(body, ['find', 'replace', 'kind', 'caseSensitive', 'protectMarkup']);
  const find = text(body.find, 'find text', MAX_FIND_CHARS);
  const replace = text(body.replace, 'replace text', MAX_REPLACE_CHARS, true);
  const kind = parseKind(body.kind);
  const caseSensitive = body.caseSensitive !== false;
  const protectMarkup = body.protectMarkup !== false;

  const chat = store.chat(chatId);
  const history = store.history(chat.headRevision);
  const titles = sceneTitles(store, chatId);
  const scenes: ScannedBulkReplaceScene[] = [];
  let totalMatches = 0;

  for (const [index, entry] of history.entries()) {
    const source = store.source(entry.revision);
    const sceneNumber = index + 1;
    const sceneLabel = titles.get(source.id) || `장면 ${sceneNumber}`;
    if (kind === 'original') {
      const ranges = findOccurrenceRanges(source.text, find, caseSensitive, protectMarkup);
      if (ranges.length === 0) continue;
      totalMatches += ranges.length;
      scenes.push({
        sourceId: source.id,
        sceneNumber,
        sceneLabel,
        kind: 'original',
        text: source.text,
        ranges,
        expectedRevision: source.editRevision ?? 0,
        expectedSourceHash: source.hash,
      });
    } else {
      const latest = latestTranslation(store, source.id);
      const shown = latest ? displayTranslationJob(source, latest)?.result?.text : undefined;
      if (typeof shown !== 'string' || !shown) continue;
      const ranges = findOccurrenceRanges(shown, find, caseSensitive, protectMarkup);
      if (ranges.length === 0) continue;
      totalMatches += ranges.length;
      scenes.push({
        sourceId: source.id,
        sceneNumber,
        sceneLabel,
        kind: 'translation',
        text: shown,
        ranges,
        expectedRevision: latest?.revision ?? 0,
        expectedSourceHash: source.hash,
        expectedTextHash: sha256(shown),
      });
    }
  }

  return {
    find,
    replace,
    kind,
    caseSensitive,
    protectMarkup,
    headRevision: chat.headRevision,
    totalMatches,
    scenes,
  };
}

export function previewChatBulkReplace(
  store: Store,
  chatId: string,
  value: unknown
): BulkReplacePreviewResult {
  const scanned = scanChatBulkReplace(store, chatId, value);
  const items: BulkReplacePreviewItem[] = scanned.scenes.map(
    ({ text: sceneText, ranges, ...rest }) => ({
      ...rest,
      matchCount: ranges.length,
      hunks: bulkReplaceHunksFromRanges(sceneText, ranges, scanned.replace),
    })
  );
  return {
    find: scanned.find,
    replace: scanned.replace,
    kind: scanned.kind,
    caseSensitive: scanned.caseSensitive,
    protectMarkup: scanned.protectMarkup,
    totalMatches: scanned.totalMatches,
    items,
  };
}

export function previewChatBulkReplaceCompact(store: Store, chatId: string, value: unknown) {
  const scanned = scanChatBulkReplace(store, chatId, value);
  return {
    find: scanned.find,
    replace: scanned.replace,
    kind: scanned.kind,
    caseSensitive: scanned.caseSensitive,
    protectMarkup: scanned.protectMarkup,
    headRevision: scanned.headRevision,
    totalMatches: scanned.totalMatches,
    items: scanned.scenes.map(({ text: sceneText, ranges, ...rest }) => ({
      ...rest,
      matchCount: ranges.length,
      excerpts: bulkReplaceExcerptsFromRanges(sceneText, ranges, scanned.replace),
    })),
  };
}

export function applyChatBulkReplace(
  store: Store,
  chatId: string,
  value: unknown,
  onSceneUpdated?: (sourceId: string) => void
): BulkReplaceApplyResult {
  const body = record(value);
  fields(body, [
    'find',
    'replace',
    'kind',
    'caseSensitive',
    'protectMarkup',
    'targets',
    'expectedHeadRevision',
  ]);
  const find = text(body.find, 'find text', MAX_FIND_CHARS);
  const replace = text(body.replace, 'replace text', MAX_REPLACE_CHARS, true);
  const kind = parseKind(body.kind);
  const caseSensitive = body.caseSensitive !== false;
  const protectMarkup = body.protectMarkup !== false;

  const hasTargets = body.targets !== undefined;
  let explicitTargets: BulkReplaceApplyItem[] | undefined;
  let expectedHeadRevision: string | null | undefined;
  if (hasTargets) {
    if (!Array.isArray(body.targets) || body.targets.length === 0 || body.targets.length > 10_000) {
      throw new HttpError(400, 'Expected between 1 and 10000 replacement targets');
    }
    explicitTargets = body.targets.map((raw) => {
      const item = record(raw);
      fields(item, [
        'sourceId',
        'kind',
        'expectedRevision',
        'expectedSourceHash',
        'expectedTextHash',
      ]);
      const itemKind = parseKind(item.kind);
      if (itemKind !== kind) throw new HttpError(400, 'Target kind mismatch');
      if (typeof item.expectedRevision !== 'number' || !Number.isInteger(item.expectedRevision)) {
        throw new HttpError(400, 'Invalid expectedRevision');
      }
      return {
        sourceId: text(item.sourceId, 'sourceId', 120),
        kind: itemKind,
        expectedRevision: item.expectedRevision,
        expectedSourceHash: text(item.expectedSourceHash, 'expectedSourceHash', 64),
        ...(item.expectedTextHash !== undefined
          ? { expectedTextHash: text(item.expectedTextHash, 'expectedTextHash', 64) }
          : {}),
      };
    });
  } else {
    if (body.expectedHeadRevision === undefined) {
      throw new HttpError(400, 'Expected targets or expectedHeadRevision');
    }
    expectedHeadRevision =
      body.expectedHeadRevision === null
        ? null
        : text(body.expectedHeadRevision, 'expectedHeadRevision', 120);
  }

  const result = store.transaction(() => {
    const chat = store.writableChat(chatId);
    const updatedIds: string[] = [];
    let totalReplacements = 0;

    if (!explicitTargets) {
      if (chat.headRevision !== expectedHeadRevision) throw new AppError(409, 'REVISION_CONFLICT');
      const history = store.history(chat.headRevision);
      for (const entry of history) {
        const source = store.source(entry.revision);
        if (source.chatId !== chatId) continue;
        if (kind === 'original') {
          const replaced = replaceAllOccurrences(
            source.text,
            find,
            replace,
            caseSensitive,
            protectMarkup
          );
          if (replaced.count === 0) continue;
          editSource(store, source.id, {
            text: replaced.text,
            expectedRevision: source.editRevision ?? 0,
          });
          updatedIds.push(source.id);
          totalReplacements += replaced.count;
        } else {
          const latest = latestTranslation(store, source.id);
          const shown = latest ? displayTranslationJob(source, latest)?.result?.text : undefined;
          if (typeof shown !== 'string' || !shown) continue;
          const replaced = replaceAllOccurrences(
            shown,
            find,
            replace,
            caseSensitive,
            protectMarkup
          );
          if (replaced.count === 0) continue;
          editTranslation(store, source.id, {
            text: replaced.text,
            expectedRevision: latest?.revision ?? 0,
            expectedSourceHash: source.hash,
            expectedTextHash: sha256(shown),
          });
          updatedIds.push(source.id);
          totalReplacements += replaced.count;
        }
      }
      return {
        updatedCount: updatedIds.length,
        totalReplacements,
        sourceIds: updatedIds,
      };
    }

    for (const target of explicitTargets) {
      const source = store.source(target.sourceId);
      if (source.chatId !== chatId) throw new HttpError(400, 'Source does not belong to chat');
      if (source.hash !== target.expectedSourceHash) throw new AppError(409, 'REVISION_CONFLICT');
      if (target.kind === 'original') {
        if ((source.editRevision ?? 0) !== target.expectedRevision) {
          throw new AppError(409, 'REVISION_CONFLICT');
        }
        const replaced = replaceAllOccurrences(
          source.text,
          find,
          replace,
          caseSensitive,
          protectMarkup
        );
        if (replaced.count === 0) continue;
        editSource(store, source.id, {
          text: replaced.text,
          expectedRevision: target.expectedRevision,
        });
        updatedIds.push(source.id);
        totalReplacements += replaced.count;
      } else {
        if (
          shownTranslationChanged(store, source.id, {
            revision: target.expectedRevision,
            sourceHash: target.expectedSourceHash,
            ...(target.expectedTextHash !== undefined ? { textHash: target.expectedTextHash } : {}),
          })
        ) {
          throw new AppError(409, 'REVISION_CONFLICT');
        }
        const latest = latestTranslation(store, source.id);
        const shown = latest ? displayTranslationJob(source, latest)?.result?.text : undefined;
        if (typeof shown !== 'string') throw new AppError(409, 'REVISION_CONFLICT');
        const replaced = replaceAllOccurrences(shown, find, replace, caseSensitive, protectMarkup);
        if (replaced.count === 0) continue;
        editTranslation(store, source.id, {
          text: replaced.text,
          expectedRevision: target.expectedRevision,
          expectedSourceHash: target.expectedSourceHash,
          ...(target.expectedTextHash !== undefined
            ? { expectedTextHash: target.expectedTextHash }
            : {}),
        });
        updatedIds.push(source.id);
        totalReplacements += replaced.count;
      }
    }

    return {
      updatedCount: updatedIds.length,
      totalReplacements,
      sourceIds: updatedIds,
    };
  });

  for (const sourceId of result.sourceIds) onSceneUpdated?.(sourceId);
  return result;
}

export function bulkReplaceRoutes(
  app: FastifyInstance,
  store: Store,
  options: { publish: (chatId: string) => void; onSceneUpdated: (sourceId: string) => void }
) {
  registerEndpoint(
    app,
    chatEndpoints.previewBulkReplace,
    chatOperations.previewBulkReplace,
    ({ chatId, ...body }) => previewChatBulkReplace(store, chatId, body)
  );
  registerEndpoint(
    app,
    chatEndpoints.applyBulkReplace,
    chatOperations.applyBulkReplace,
    ({ chatId, ...body }) => {
      const result = applyChatBulkReplace(store, chatId, body, options.onSceneUpdated);
      if (result.updatedCount > 0) options.publish(chatId);
      return result;
    }
  );
}
