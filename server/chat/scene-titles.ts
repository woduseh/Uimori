import { projectStoryUiText } from '#story-ui';
import { modelTimeoutMs, workspaceModelRef } from '../../core/product.js';
import { textTokenExcerpt } from '../../core/text-tokens.js';
import {
  executeProvider,
  ProviderContractError,
  type ProviderExecutionOptions,
  type ProviderResult,
  transportConnection,
} from '../../core/transport.js';
import { releaseAttemptById } from '../execution/execution-retention.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import type { Store } from '../store.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import { AppError } from '../app-errors.js';
import { chatGenerationDefaults } from './chat-generation-defaults.js';
import { invalidateManuscriptSearch } from './search-schema.js';
import { TITLE_EXCERPT_TOKENS, titleSourceExcerpt } from './chat-title.js';
import { titleRequest } from './title-request.js';

export function sceneTitles(store: Store, chatId: string): Map<string, string> {
  return new Map(
    store.db
      .prepare(
        'SELECT s.id,t.title FROM sources s JOIN scene_titles t ON t.source_id=s.id WHERE s.chat_id=?'
      )
      .all(chatId)
      .map((row) => [String(row.id), String(row.title)])
  );
}

export function sceneTitle(store: Store, sourceId: string): string {
  return String(
    store.db.prepare('SELECT title FROM scene_titles WHERE source_id=?').get(sourceId)?.title ?? ''
  );
}

export function setSceneTitle(store: Store, sourceId: string, value: unknown) {
  const body = record(value);
  fields(body, ['title', 'expectedTitle']);
  const title = text(body.title, 'scene title', 200, true).trim();
  const expected =
    body.expectedTitle === undefined
      ? undefined
      : text(body.expectedTitle, 'expected scene title', 200, true);
  return store.transaction(() => {
    const source = store.sourceMetadata(sourceId);
    const current = sceneTitle(store, sourceId);
    if (expected !== undefined && current !== expected && current !== title)
      throw new AppError(409, 'REVISION_CONFLICT');
    if (title)
      store.db
        .prepare('INSERT OR REPLACE INTO scene_titles(source_id,title) VALUES(?,?)')
        .run(sourceId, title);
    else store.db.prepare('DELETE FROM scene_titles WHERE source_id=?').run(sourceId);
    invalidateManuscriptSearch(store.db, sourceId);
    store.event(source.chatId, 'scene.title-changed', sourceId);
    return { chatId: source.chatId, title };
  });
}

export type SuggestSceneTitleOptions = Pick<
  ProviderExecutionOptions,
  'resolveCredential' | 'executeCodex'
> & {
  signal?: AbortSignal;
};

const SCENE_TITLE_SUGGEST_MAX_TIMEOUT_MS = 45_000;
const activeSceneTitleSuggestions = new Set<string>();

/** @deprecated Paid scene title suggestions are retained for 1.x HTTP clients until v2.0. */
export async function suggestSceneTitle(
  store: Store,
  sourceId: string,
  options: SuggestSceneTitleOptions = {}
): Promise<{ title: string }> {
  if (activeSceneTitleSuggestions.has(sourceId))
    throw new HttpError(409, '이미 장면 제목을 추천하고 있어요.');
  activeSceneTitleSuggestions.add(sourceId);
  try {
    const source = store.source(sourceId);
    const workspace = promptWorkspace(store);
    const chatMainRef = store.profiles.get(source.chatId).pinned?.mainModel;
    const ref =
      workspaceModelRef(workspace, 'auxiliary') ??
      chatMainRef ??
      workspaceModelRef(workspace, 'main');
    if (!ref) throw new AppError(400, 'TITLE_MODEL_UNSET');
    let model: ReturnType<Store['product']['available']>;
    try {
      model = structuredClone(store.product.available('model', ref.id));
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 404)
        throw new AppError(400, 'MODEL_SELECTION_UNAVAILABLE');
      throw error;
    }
    if (model.enabled === false) throw new AppError(400, 'MODEL_SELECTION_UNAVAILABLE');
    const connection = structuredClone(store.product.stored('connection', model.connectionId));
    const runRow = source.runId
      ? (store.db.prepare('SELECT request FROM runs WHERE id=?').get(source.runId) as
          | { request?: string }
          | undefined)
      : undefined;
    const timeoutMs = Math.min(modelTimeoutMs(model), SCENE_TITLE_SUGGEST_MAX_TIMEOUT_MS);
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
    if (options.signal) signals.push(options.signal);
    const signal = AbortSignal.any(signals);
    const authorize = () => {
      if (signal.aborted) throw new AppError(408, 'TITLE_GENERATION_FAILED');
      const current = store.product.available('model', model.id);
      if (current.enabled === false) throw new AppError(400, 'MODEL_SELECTION_UNAVAILABLE');
      store.product.authorize(connection);
    };
    authorize();
    const titleLanguage = chatGenerationDefaults(store.db).titleLanguage;
    const languagePhrase =
      titleLanguage === 'story'
        ? "in the scene's primary language (defaulting to Korean if unclear)"
        : 'in Korean';
    const request = titleRequest(model, connection, {
      contract: `Give this single story scene a concise title ${languagePhrase}, as a chapter or scene heading. Capture the central image, turn, or emotion of the scene. Return the title alone on one line without quotation marks.`,
      task: JSON.stringify({
        request: runRow?.request
          ? textTokenExcerpt(String(runRow.request), TITLE_EXCERPT_TOKENS.request, {
              marker: '\n[Remaining request text omitted]',
            }).text
          : '',
        source: titleSourceExcerpt(projectStoryUiText(source.text), TITLE_EXCERPT_TOKENS.source),
      }),
    });
    let attemptId: string | undefined;
    let result: ProviderResult | undefined;
    try {
      result = await executeProvider(transportConnection(connection), request, {
        resolveCredential: options.resolveCredential,
        executeCodex: options.executeCodex,
        signal,
        timeoutMs,
        beforeTurn: authorize,
        onWire: (wire) => {
          authorize();
          attemptId = store.attempts.start(source.chatId, source.runId, null, wire);
        },
      });
      if (attemptId) {
        store.attempts.finish(attemptId, result);
        releaseAttemptById(store.db, attemptId);
      }
      const firstLine = result.text
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find(Boolean);
      const title = (firstLine ?? '')
        .replace(/^["'「『《〈]+|["'」』》〉]+$/gu, '')
        .replace(/\s+/gu, ' ')
        .trim()
        .slice(0, 200);
      if (result.status !== 'completed' || !title || result.toolCalls.length)
        throw new AppError(502, 'TITLE_GENERATION_FAILED');
      return { title };
    } catch (error) {
      if (attemptId && !result) {
        try {
          store.attempts.finish(attemptId, {
            status: 'error',
            text: '',
            toolCalls: [],
            refusal: null,
            error: {
              code: error instanceof ProviderContractError ? error.code : 'TITLE_GENERATION_FAILED',
            },
            usage: {
              inputTokens: null,
              outputTokens: null,
              costUsd: null,
              raw: null,
              priceRevision: null,
            },
            opaqueState: null,
          });
          releaseAttemptById(store.db, attemptId);
        } catch {}
      }
      throw error;
    }
  } finally {
    activeSceneTitleSuggestions.delete(sourceId);
  }
}

export function restoreSceneTitles(store: Store, sourceIds: string[], value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new AppError(400, 'CHAT_BACKUP_INVALID');
  for (const item of value) {
    const entry = record(item);
    const index = number(entry.atIndex, 'scene title index', 0, sourceIds.length - 1);
    const title = text(entry.title, 'scene title', 200).trim();
    store.db
      .prepare('INSERT OR REPLACE INTO scene_titles(source_id,title) VALUES(?,?)')
      .run(sourceIds[index], title);
  }
}
