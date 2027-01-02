import { createHash } from 'node:crypto';
import { authoredOpeningSql } from './authored-opening.js';
import { canChangePackageStart } from '../library/package-start.js';
import { resolveChatRisuOnboarding } from '../risu/risu-onboarding.js';
import { fields, HttpError, record } from '../request-validation.js';
import { validateTranslationArtifact } from '../execution/translation-artifacts.js';
import type { Store } from '../store.js';
import type { ReaderResponse } from '../../core/reader-response.js';
import { illustrationsForSources } from '../illustration/illustrations.js';
import type { TranslationLayout } from '../../core/types.js';
import type { ChatProfile } from '../../core/product.js';
import type { ReaderBlockRange, SourceBlock } from '../../core/source-blocks.js';
import {
  changedReaderSources,
  readerJobIdsBatch,
  readerPresentationRevisions,
} from './reader-data.js';
import { isReaderPendingRun, readerRequestOrder } from '../../core/reader-conversation.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { toReaderWorkPresentation } from '../../core/native-work.js';
import { filterReadingImageAliases } from '../../core/reading-markdown.js';
import { resolveRunSettings } from './chat-generation-defaults.js';
import { sceneTitles } from './scene-titles.js';
import { computeSceneBranchTree } from './scene-tree.js';
import { type SceneContextRow, sceneContextFromRow } from './scene-context.js';
import { hasNarrativeGraph } from '../library/narrative-graph-store.js';
import {
  projectNativeWorkVisualCatalog,
  resolveChatNativeWorkState,
} from '../story/story-ui-assets.js';
import {
  buildReaderWorkScriptBundleSync,
  buildWorkOpeningSummaries,
  buildWorkScriptCatalogSnapshots,
} from '../work-scripts/work-script-runtime.js';
import { readerActivityDual } from './reader-activity.js';
import {
  attemptRejection,
  latestRetries,
  READER_RETRY_OF,
  readerRuns as queryReaderRuns,
  type ReaderRunOptions,
} from './reader-runs.js';

export { readerActivities } from './reader-activity.js';
export { attemptRejection };

type CachedReaderWorkPresentation = {
  workPresentation: ReturnType<typeof toReaderWorkPresentation>;
  imageAliases: Record<string, string>;
  workPresentationHash: string;
};

const READER_WORK_PRESENTATION_CACHE_LIMIT = 32;
const readerWorkPresentationCacheByStore = new WeakMap<
  Store,
  Map<string, CachedReaderWorkPresentation>
>();

function readerWorkPresentationCache(store: Store): Map<string, CachedReaderWorkPresentation> {
  let map = readerWorkPresentationCacheByStore.get(store);
  if (!map) {
    map = new Map();
    readerWorkPresentationCacheByStore.set(store, map);
  }
  return map;
}

function chatHasPresentationCapability(
  store: Store,
  chatId: string,
  chat: ReturnType<Store['chat']>,
  profile: ChatProfile,
  hints?: { hasNativeWork?: boolean; hasNarrativeGraph?: boolean }
): boolean {
  if (hints?.hasNativeWork || hints?.hasNarrativeGraph) return true;
  if (chat.botId && hasNarrativeGraph(store.db, chat.botId)) return true;
  if (store.profiles.hasNativeRisuAttachments(chatId, profile)) return true;
  const attachmentIds = (profile.packageAttachments ?? []).map((item) => item.id);
  if (!attachmentIds.length) return false;
  return Boolean(
    store.db
      .prepare(
        `SELECT 1 FROM versions
         WHERE kind='content' AND id IN (SELECT value FROM json_each(?))
           AND (json_extract(body,'$.format')='native-work-v1' OR json_type(body,'$.package') IS NOT NULL)
         LIMIT 1`
      )
      .get(JSON.stringify(attachmentIds))
  );
}

export function readerRuns(
  store: Store,
  id: string,
  scope?: string[],
  chat?: ReturnType<Store['chat']>,
  options?: ReaderRunOptions
) {
  return queryReaderRuns(chatHasPresentationCapability, store, id, scope, chat, options);
}

function blockRanges(blocks: SourceBlock[]): ReaderBlockRange[] {
  return blocks.map(({ anchor, index, start, end }) => ({ anchor, index, start, end }));
}
function layoutRanges(layout: TranslationLayout) {
  return { ...layout, blocks: blockRanges(layout.blocks) };
}

export function readerDetail(store: Store, id: string, query: Record<string, string | undefined>) {
  fields(record(query), [
    'source',
    'since',
    'known',
    'navigationCursor',
    'illustrationDelta',
    'workPresentationHash',
    'limit',
  ]);
  const chat = store.chat(id);
  const rows = store.db
    .prepare(
      `SELECT s.id,s.parent_revision AS parentRevision,s.run_id AS runId,s.created_at AS createdAt,
        s.request_text AS source_request_text,s.is_opening AS is_opening,
        COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash) AS hash,
        c.revision,c.request_text,c.request_enabled,c.scene_enabled
       FROM sources s LEFT JOIN scene_context c ON c.source_id=s.id WHERE s.chat_id=?`
    )
    .all(id) as ({
    id: string;
    parentRevision: string | null;
    runId: string | null;
    source_request_text: string | null;
    is_opening: number | null;
    createdAt: string;
    hash: string;
  } & SceneContextRow)[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const chain: string[] = [];
  const seen = new Set<string>();
  let head = chat.headRevision;
  while (head && !seen.has(head)) {
    seen.add(head);
    const row = byId.get(head);
    if (!row) break;
    chain.push(head);
    head = row.parentRevision;
  }
  chain.reverse();
  const parsedLimit = query.limit === undefined ? 5 : Number(query.limit);
  if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 50)
    throw new HttpError(400, 'Invalid reader page limit');
  const limit = Math.max(5, Math.min(50, parsedLimit));
  let start = query.source ? chain.indexOf(query.source) : 0;
  if (start < 0) {
    const targetRow = query.source ? byId.get(query.source) : undefined;
    if (!targetRow) throw new HttpError(404, 'Source is not in this chat');
    let parent = targetRow.parentRevision;
    while (parent) {
      const ancestorIdx = chain.indexOf(parent);
      if (ancestorIdx >= 0) {
        start = ancestorIdx;
        break;
      }
      parent = byId.get(parent)?.parentRevision ?? null;
    }
    if (start < 0) start = 0;
  }
  start = Math.floor(start / limit) * limit;
  const order = chain.slice(start, start + limit);
  const cursor = store.latestEventSequence(id);
  const since = query.since === undefined ? null : Number(query.since);
  if (since !== null && (!Number.isSafeInteger(since) || since < 0 || since > cursor))
    throw new HttpError(400, 'Invalid reader cursor');
  const events = since === null ? null : store.events(id, since);
  const navigationUnchanged =
    events !== null &&
    query.navigationCursor === String(since) &&
    events.every(
      ({ kind }) =>
        kind.startsWith('job.') ||
        kind.startsWith('illustration.') ||
        kind === 'illustration-layout.updated' ||
        [
          'run.delta',
          'run.running',
          'run.usage',
          'run.context.updated',
          'run.output.staged',
        ].includes(kind)
    );
  const changed = changedReaderSources(store, id, events ?? []);
  const known = new Set((query.known ?? '').split(','));
  const needsSource = (sourceId: string) =>
    !events || !known.has(sourceId) || changed.sources.has(sourceId);
  const illustrationSourceIds = order.filter(
    (sourceId) => needsSource(sourceId) || changed.illustrations.has(sourceId)
  );
  // Older readers replace illustrations only for scenes included in `sources`.
  const neededSourceIds =
    query.illustrationDelta === '1'
      ? illustrationSourceIds.filter(needsSource)
      : illustrationSourceIds;
  const sources = store.sourcesBatch(neededSourceIds).map((source) => ({
    ...source,
    sceneContext: sceneContextFromRow(byId.get(source.id)!),
  }));
  const sourcesById = new Map(sources.map((source) => [source.id, source]));
  const jobIdsBySource = readerJobIdsBatch(store, sources);
  const allJobIds = sources.flatMap((source) => jobIdsBySource.get(source.id) ?? []);
  const jobsById = store.jobsBatch(allJobIds, 'reader', sourcesById);
  const jobs = sources.flatMap((source) => {
    const ids = jobIdsBySource.get(source.id) ?? [];
    return ids
      .flatMap((jobId) => {
        const job = jobsById.get(jobId);
        return job ? [job] : [];
      })
      .filter((job) => {
        if (job.sourceHash !== source.hash) return false;
        if (job.kind !== 'translation') return true;
        if (job.status === 'completed') {
          try {
            validateTranslationArtifact(job, source);
          } catch {
            return false;
          }
        }
        return true;
      })
      .map(({ input: _input, ...job }) => {
        const rejection = attemptRejection(store, 'job_id', job.id, job.error);
        return rejection ? { ...job, rejection } : job;
      });
  });
  const indexRows = store.db
    .prepare(`SELECT id,rowid AS admissionOrder,parent_revision AS parentRevision,${READER_RETRY_OF} AS retryOf,source_revision AS sourceRevision,status,
    ${
      navigationUnchanged
        ? 'NULL AS request,NULL AS opening'
        : `CASE WHEN id IN (SELECT value FROM json_each(?)) THEN request END AS request,
    ${authoredOpeningSql('snapshot')} AS opening`
    }
    FROM runs WHERE chat_id=? ORDER BY created_at,id`)
    .all(
      ...(navigationUnchanged
        ? []
        : [
            JSON.stringify(
              chain
                .map((sourceId) => byId.get(sourceId)!.runId)
                .filter((runId): runId is string => runId !== null)
            ),
          ]),
      id
    ) as {
    id: string;
    parentRevision: string | null;
    sourceRevision: string | null;
    status: string;
    admissionOrder: number;
    retryOf: string | null;
    request: string | null;
    opening: number | null;
  }[];
  const requestRows = new Map(indexRows.map((run) => [run.id, run]));
  const orderCache = new Map<string, number>();
  const requestOrder = (id: string) => readerRequestOrder(requestRows, id, orderCache);
  const superseded = latestRetries(indexRows);
  const sourceOrderAt = (chainIndex: number, fallback: number): number => {
    for (let i = chainIndex; i >= 0; i--) {
      const rId = byId.get(chain[i]!)?.runId;
      if (rId) return requestOrder(rId);
    }
    return fallback;
  };
  const nextSourceOrderAt = (chainIndex: number, fallback: number): number => {
    for (let i = chainIndex; i < chain.length; i++) {
      const rId = byId.get(chain[i]!)?.runId;
      if (rId) return requestOrder(rId);
    }
    return fallback;
  };
  const previousOrder = start > 0 ? sourceOrderAt(start - 1, -Infinity) : -Infinity;
  const finalOrder =
    start + order.length < chain.length
      ? nextSourceOrderAt(start + order.length - 1, Infinity)
      : Infinity;
  const chainSet = new Set(chain);
  const pageIds = new Set(order);
  const profile = store.profiles.get(id, chat);
  const nativeWorkState = resolveChatNativeWorkState(store, id, chat, profile);
  const hasNarrativeGraphFlag =
    Boolean(nativeWorkState.nativeWork) ||
    Boolean(chat.botId && hasNarrativeGraph(store.db, chat.botId));
  const chatHasPackages = chatHasPresentationCapability(store, id, chat, profile, {
    hasNativeWork: Boolean(nativeWorkState.nativeWork),
    hasNarrativeGraph: hasNarrativeGraphFlag,
  });
  const runs = readerRuns(
    store,
    id,
    indexRows
      .filter(
        (run) =>
          (run.sourceRevision === null &&
            !superseded.has(run.id) &&
            (run.parentRevision === null || chainSet.has(run.parentRevision)) &&
            requestOrder(run.id) > previousOrder &&
            requestOrder(run.id) <= finalOrder) ||
          (run.sourceRevision !== null && pageIds.has(run.sourceRevision)) ||
          ['queued', 'running'].includes(run.status)
      )
      .map((run) => run.id),
    chat,
    { profile, chatHasPackages, retries: superseded }
  );
  for (const run of runs) Object.assign(run, { requestOrder: requestOrder(run.id) });
  const pendingRunIds = runs
    .filter((run) => {
      if (!isReaderPendingRun(run)) return false;
      return (
        ['queued', 'running'].includes(requestRows.get(run.id)?.status ?? '') ||
        (requestOrder(run.id) > previousOrder && requestOrder(run.id) <= finalOrder)
      );
    })
    .map((run) => run.id);
  function buildNavigation() {
    let sceneNumber = 0;
    const titles = sceneTitles(store, id);
    return chain.map((sourceId) => {
      const source = byId.get(sourceId)!;
      const run = source.runId ? requestRows.get(source.runId) : undefined;
      const request = String(
        source.request_text ?? run?.request ?? source.source_request_text ?? ''
      )
        .replace(/\s+/gu, ' ')
        .trim();
      const characters = Array.from(request.slice(0, 202));
      const opening = Boolean(source.is_opening || run?.opening);
      if (!opening) sceneNumber++;
      const label = opening
        ? '첫 메시지'
        : characters.length > 100
          ? `${characters.slice(0, 99).join('')}…`
          : request || `장면 ${sceneNumber}`;
      const row = byId.get(sourceId);
      return {
        id: sourceId,
        number: sceneNumber,
        label: titles.get(sourceId) || label,
        ...(titles.has(sourceId) ? { title: titles.get(sourceId)! } : {}),
        ...(!opening && titles.has(sourceId) ? { requestLabel: label } : {}),
        ...(opening ? { opening: true as const } : {}),
        ...(row?.hash ? { sourceHash: row.hash } : {}),
      };
    });
  }
  const activeJobs = Number(
    (
      store.db
        .prepare(
          `SELECT COUNT(*) AS count FROM jobs j JOIN sources s ON s.id=j.source_revision WHERE j.chat_id=? AND j.status IN ('queued','running') AND j.source_hash=COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash)`
        )
        .get(id) as { count: number }
    ).count
  );
  const assetsChanged =
    !events ||
    events.some(
      (event) =>
        event.kind.startsWith('asset.') ||
        event.kind.startsWith('job.') ||
        event.kind.startsWith('source.')
    );
  const { activity, responseActivity } = readerActivityDual(store, id, order, superseded);
  const allowReaderBotAssets = botAssetsEnabled(resolveRunSettings(store.db, chat.settings));
  let workPresentation: ReturnType<typeof toReaderWorkPresentation> | undefined;
  let imageAliases: Record<string, string> = {};
  let workPresentationHash: string | undefined;
  if (nativeWorkState.nativeWork) {
    const workContent = nativeWorkState.nativeWork;
    const snapEpoch = store.snapshotEpoch();
    const graphEpoch = store.narrativeGraphEpoch();
    const ledgerEpoch = store.narrativeLedgerEpoch();
    const wpCacheKey =
      !store.db.isTransaction && snapEpoch >= 0 && graphEpoch >= 0 && ledgerEpoch >= 0
        ? `${id}\0${workContent.id}@${workContent.revision}\0${snapEpoch}\0${graphEpoch}\0${ledgerEpoch}\0${allowReaderBotAssets ? 1 : 0}\0${chat.settings.workScriptAuxEnabled ?? ''}\0${chat.headRevision ?? ''}`
        : null;
    const wpCache = wpCacheKey ? readerWorkPresentationCache(store) : null;
    const wpCached = wpCache && wpCacheKey ? wpCache.get(wpCacheKey) : undefined;
    if (wpCached && wpCache && wpCacheKey) {
      wpCache.delete(wpCacheKey);
      wpCache.set(wpCacheKey, wpCached);
      workPresentation = wpCached.workPresentation;
      imageAliases = wpCached.imageAliases;
      workPresentationHash = wpCached.workPresentationHash;
    } else {
      const scriptBundle = buildReaderWorkScriptBundleSync(workContent.work.scripts, chat.settings);
      const scriptCatalog = scriptBundle?.modules.length
        ? buildWorkScriptCatalogSnapshots(store, workContent, {
            chatId: id,
            sourceId: chat.headRevision,
            allowBotAssets: allowReaderBotAssets,
            audience: 'reader',
          })
        : undefined;
      workPresentation = toReaderWorkPresentation(
        workContent.work.presentation,
        workContent.work.visuals,
        {
          fonts: workContent.work.fonts,
          audio: workContent.work.audio,
          views: workContent.work.views,
          scripts: scriptBundle,
          ...(scriptCatalog
            ? {
                scriptImages: scriptCatalog.images,
                scriptEntities: scriptCatalog.entities,
              }
            : {}),
          ...(workContent.work.openings.length > 0 &&
          (workContent.work.views?.length || workContent.work.scripts?.modules.length)
            ? {
                openings: buildWorkOpeningSummaries(workContent.work, allowReaderBotAssets),
              }
            : {}),
        }
      );
      // Hash the reader-visible projection together. A branch switch or inherited asset
      // setting can change the allowed images without changing the work revision.
      imageAliases =
        scriptCatalog?.imageAliases ??
        (allowReaderBotAssets && workContent.work.images.length
          ? filterReadingImageAliases(
              Object.fromEntries(
                projectNativeWorkVisualCatalog(store, workContent, true, {
                  chatId: id,
                  throughSourceId: chat.headRevision,
                  audience: 'reader',
                }).urlMap
              )
            )
          : {});
      workPresentationHash = createHash('sha256')
        .update(JSON.stringify([workPresentation, imageAliases]))
        .digest('hex');
      if (wpCache && wpCacheKey) {
        wpCache.set(wpCacheKey, { workPresentation, imageAliases, workPresentationHash });
        if (wpCache.size > READER_WORK_PRESENTATION_CACHE_LIMIT) {
          const oldest = wpCache.keys().next().value;
          if (oldest !== undefined) wpCache.delete(oldest);
        }
      }
    }
  }
  const reusePresentation = since !== null && workPresentationHash === query.workPresentationHash;
  const risuOnboarding = nativeWorkState.nativeWork
    ? null
    : (resolveChatRisuOnboarding(store, id, { chat, profile })?.reader ?? null);
  return {
    chat,
    runs,
    sources: sources.map((source) =>
      source.blocks ? { ...source, blocks: blockRanges(source.blocks) } : source
    ),
    jobs: jobs.map(({ translationLayout, previousResult, ...job }) => ({
      ...job,
      ...(translationLayout ? { translationLayout: layoutRanges(translationLayout) } : {}),
      ...(previousResult
        ? {
            previousResult: {
              ...previousResult,
              ...(previousResult.translationLayout
                ? { translationLayout: layoutRanges(previousResult.translationLayout) }
                : {}),
            },
          }
        : {}),
    })),
    illustrations: illustrationsForSources(store, illustrationSourceIds),
    profile,
    ...(assetsChanged
      ? {
          assets: (() => {
            const visibleIds = new Set(store.assets.list(id).map((asset) => asset.id));
            return store.assets
              .list(id, true)
              .map((asset) =>
                visibleIds.has(asset.id) ? asset : { ...asset, hidden: true as const }
              );
          })(),
        }
      : {}),
    reader: {
      canChangePackageStart: canChangePackageStart(store, id, { chat, profile, chain }),
      ...(risuOnboarding ? { risuOnboarding } : {}),
      ...(nativeWorkState.isNativeWorkOnly ? { isNativeWork: true } : {}),
      ...(nativeWorkState.hasLoreDocuments ? { hasLoreDocuments: true } : {}),
      ...(hasNarrativeGraphFlag ? { hasNarrativeGraph: true } : {}),
      ...(workPresentationHash ? { workPresentationHash } : {}),
      ...(!reusePresentation && workPresentation ? { workPresentation } : {}),
      ...(!reusePresentation && nativeWorkState.nativeWork ? { imageAliases } : {}),
      navigation: navigationUnchanged ? [] : buildNavigation(),
      navigationUnchanged,
      illustrationSourceIds,
      presentationRevisions: readerPresentationRevisions(
        store,
        id,
        order,
        profile,
        chat.settings,
        chain
      ),
      branchTree: computeSceneBranchTree(rows, chain),
      pendingRunIds,
      activity,
      responseActivity,
      headSourceHash: chat.headRevision
        ? ((
            store.db
              .prepare(
                'SELECT COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash) AS hash FROM sources s WHERE s.id=?'
              )
              .get(chat.headRevision) as { hash: string } | undefined
          )?.hash ?? null)
        : null,
      activeJobs,
      cursor,
      order,
      start,
      total: chain.length,
      previous: start > 0 ? chain[Math.max(0, start - limit)] : null,
      next: chain[start + limit] ?? null,
      latest: chain[Math.max(0, Math.floor((chain.length - 1) / limit) * limit)] ?? null,
      projection: true as const,
    },
  } satisfies ReaderResponse;
}
