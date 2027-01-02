import { authoredOpeningSql } from './authored-opening.js';
import type { Store } from '../store.js';
import type { ReaderRun } from '../../core/types.js';
import { type ChatProfile, PROVIDER_PROTOCOLS, type ProviderProtocol } from '../../core/product.js';
import { providerRejection } from '../../core/provider-rejection.js';
import { canAcceptPartialRun } from '../../core/partial-run-recovery.js';
import { runPhase } from '../execution/run-phase.js';
import { readStoredRunSnapshot } from '../execution/run-projections.js';
import type { SceneUsageReceipt } from '../../core/scene-usage.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { filterReadingImageAliases } from '../../core/reading-markdown.js';
import { resolveRunSettings } from './chat-generation-defaults.js';
import { sceneCosts } from '../execution/task-trace.js';

export function attemptRejection(
  store: Store,
  column: 'run_id' | 'job_id',
  id: string,
  error: unknown
) {
  if (typeof error !== 'string') return undefined;
  const code = column === 'job_id' ? error.split('AUXILIARY_PROVIDER_')[1] : error;
  if (
    !code ||
    !/^(?:HTTP_4\d\d|(?:GEMINI|ANTHROPIC|OPENAI)_BATCH_ERRORED|VERTEX_DEFERRED_(?:FAILED|ERRORED))$/u.test(
      code
    )
  )
    return undefined;
  const row = store.db
    .prepare(
      `SELECT json_extract(response,'$.error.diagnostic') AS diagnostic FROM attempts WHERE ${column}=? AND json_extract(response,'$.error.diagnostic') IS NOT NULL ORDER BY rowid DESC LIMIT 1`
    )
    .get(id) as { diagnostic: string | null } | undefined;
  if (!row?.diagnostic) return undefined;
  try {
    return providerRejection(JSON.parse(row.diagnostic));
  } catch {
    return undefined;
  }
}

// Older judgment-only commands stored the original runId without retryOf. Resolve just those
// commands by primary key, leaving indexed retryOf lookups and stored receipts unchanged.
export const READER_RETRY_OF = `COALESCE(json_extract(command,'$.retryOf'),
  CASE WHEN json_type(command,'$.judgmentOnly')='true' AND json_type(command,'$.runId')='text'
    THEN (SELECT original.id FROM runs original
      WHERE original.id=json_extract(runs.command,'$.runId') AND original.chat_id=runs.chat_id
        AND original.rowid < runs.rowid AND original.parent_revision IS runs.parent_revision
        AND original.source_revision IS NULL AND (
          (original.status='failed' AND (substr(original.error,1,4)='JEV_' OR substr(original.error,1,9)='JUDGMENT_'))
          OR (original.status='interrupted' AND json_extract(original.snapshot,'$.mainJudgmentPending')=1)
        ))
  END)`;

type RetryLink = { id: string; retryOf: string | null };

export function latestRetries(rows: readonly RetryLink[]) {
  // All readers order by created_at, id ascending, so the last child wins.
  const children = new Map<string, string>();
  for (const row of rows) if (row.retryOf) children.set(row.retryOf, row.id);
  return children;
}

export function chatRetries(store: Store, chatId: string) {
  const links = store.db
    .prepare(`SELECT id, ${READER_RETRY_OF} AS retryOf FROM runs
      WHERE chat_id=? AND (json_extract(command,'$.retryOf') IS NOT NULL OR json_type(command,'$.judgmentOnly')='true')
      ORDER BY created_at,id`)
    .all(chatId) as RetryLink[];
  return latestRetries(links);
}

export type ReaderRunOptions = {
  profile?: ChatProfile;
  chatHasPackages?: boolean;
  retries?: ReadonlyMap<string, string>;
};

export function readerRuns(
  chatHasPresentationCapability: (
    store: Store,
    chatId: string,
    chat: ReturnType<Store['chat']>,
    profile: ChatProfile
  ) => boolean,
  store: Store,
  id: string,
  scope?: string[],
  chat?: ReturnType<Store['chat']>,
  options?: ReaderRunOptions
) {
  const resolvedChat = chat ?? store.chat(id);
  const allowBotAssets = botAssetsEnabled(resolveRunSettings(store.db, resolvedChat.settings));
  let resolvedChatHasPackages = options?.chatHasPackages;
  const chatNeedsPresentation = () => {
    if (resolvedChatHasPackages === undefined) {
      const profile = options?.profile ?? store.profiles.get(id, resolvedChat);
      resolvedChatHasPackages = chatHasPresentationCapability(store, id, resolvedChat, profile);
    }
    return resolvedChatHasPackages;
  };
  const sceneUsage = new Map(
    (
      store.db
        .prepare(`SELECT id AS attemptId,run_id AS runId,input_tokens AS inputTokens,output_tokens AS outputTokens,
        json_extract(request,'$.requestContext') AS context,
        json_extract(request,'$.requestReceipt') AS receipt,
        json_extract(request,'$.protocol') AS protocol
        FROM attempts WHERE rowid IN (SELECT MAX(rowid) FROM attempts
        WHERE chat_id=? AND run_id IS NOT NULL AND job_id IS NULL AND usage_kind='writing'
        ${scope ? 'AND run_id IN (SELECT value FROM json_each(?))' : ''} GROUP BY run_id)`)
        .all(id, ...(scope ? [JSON.stringify(scope)] : [])) as {
        runId: string;
        attemptId: string;
        inputTokens: number | null;
        outputTokens: number | null;
        context: string | null;
        receipt: string | null;
        protocol: string | null;
      }[]
    ).map(({ runId, context, receipt, protocol, ...tokens }) => [
      runId,
      {
        ...tokens,
        inputScope: protocol === 'codex-app-server-v1' ? 'turn' : 'request',
        context: context ? JSON.parse(context) : null,
        receipt: receipt ? JSON.parse(receipt) : null,
      } as SceneUsageReceipt,
    ])
  );
  const costs = sceneCosts(store, id, scope);
  // Probe a single checkpoint by its composite key, only if this page contains the head.
  const head = resolvedChat.headRevision;
  const rows = store.db
    .prepare(`SELECT id,chat_id AS chatId,parent_revision AS parentRevision,status,request,source_revision AS sourceRevision,error,usage,created_at AS createdAt,updated_at AS updatedAt,
    CASE WHEN status IN ('queued','running') THEN '' ELSE partial_text END AS partialText,
    EXISTS(
      SELECT 1 FROM illustration_jobs j JOIN sources s ON s.id=j.source_revision
      WHERE j.source_revision=runs.source_revision AND j.source_hash=COALESCE(
        (SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash
      )
    ) AS hasCurrentIllustrations,
    CASE WHEN source_revision=? THEN EXISTS(
      SELECT 1 FROM scene_checkpoints c
      WHERE c.chat_id=runs.chat_id AND c.checkpoint_id=runs.source_revision
        AND CASE WHEN instr(c.body,'"writerWriteback"')>0 AND json_valid(c.body)
          THEN json_type(c.body,'$.writerWriteback')='object'
            AND json_extract(c.body,'$.writerWriteback.undoneAt') IS NULL END
    ) END AS hasWriterWriteback,
    COALESCE(json_extract(snapshot,'$.invalidatedBySceneDeletion'),0) AS invalidatedBySceneDeletion,
    (((status='failed' AND (substr(error,1,4)='JEV_' OR substr(error,1,9)='JUDGMENT_'))
      OR (status='interrupted' AND json_extract(snapshot,'$.mainJudgmentPending')=1)) AND source_revision IS NULL
      AND json_type(snapshot,'$.settled') IS NULL
      AND COALESCE(json_extract(snapshot,'$.mainJudgmentEnabled'),0)!=0
      AND json_type(snapshot,'$.mainJudgment')='object'
      AND partial_text=json_extract(snapshot,'$.mainJudgment.response')
      AND json_type(snapshot,'$.nativeRisuExecution.output') IS NULL) AS canRejudge,
    ${READER_RETRY_OF} AS retryOf,
    EXISTS(SELECT 1 FROM dismissed_reader_runs d WHERE d.run_id=runs.id) AS readerDismissed,
    json_extract(snapshot,'$.settingsRevision') AS settingsRevision,${authoredOpeningSql('snapshot')} AS opening,CASE WHEN ${authoredOpeningSql('snapshot')} THEN NULL ELSE COALESCE(json_extract(snapshot,'$.displayModelTitle'),json_extract(snapshot,'$.profile.models.main.title')) END AS modelTitle,json_extract(snapshot,'$.profile.models.main.executionMode') AS executionMode,CASE WHEN json_extract(snapshot,'$.profile.models.main.executionMode')='batch' THEN json_extract(snapshot,'$.profile.models.main.connection.protocol') END AS executionProtocol,(COALESCE(json_array_length(snapshot,'$.profile.packageAttachments'),0)>0) AS hasAttachments,(instr(snapshot,'"nativeRisuPreset"')>0 OR instr(snapshot,'"nativeRisu"')>0 OR instr(snapshot,'"nativeWork"')>0 OR instr(snapshot,'"visualReceipt"')>0) AS snapshotHasPackages,
    CASE WHEN json_type(snapshot,'$.packageStart') IS NOT NULL THEN json_object('mode',json_extract(snapshot,'$.packageStart.mode'),'title',json_extract(snapshot,'$.packageStart.title'),'startId',json_extract(snapshot,'$.packageStart.startId'),'packageId',json_extract(snapshot,'$.packageStart.packageId'),'packageRevision',json_extract(snapshot,'$.packageStart.packageRevision')) END AS packageStart,
    CASE WHEN json_type(snapshot,'$.contextPlan')='object' THEN json_object('status',json_extract(snapshot,'$.contextPlan.status'),'inputTokenLimit',json_extract(snapshot,'$.contextPlan.budget.inputTokenLimit'),'estimatedInputTokens',json_extract(snapshot,'$.contextPlan.estimatedInputTokens'),'compactedSources',json_array_length(snapshot,'$.contextPlan.compacted'),'error',json_extract(snapshot,'$.contextPlan.error')) END AS contextSummary,
    CASE WHEN source_revision IS NULL AND json_extract(snapshot,'$.narrative.isNativeWork')=1 THEN json_extract(snapshot,'$.narrative.storyUiAssetUrls') END AS streamingImageAliases,
    json_extract(snapshot,'$.narrativeReceipt.consumedDirection.revealAuthorizations') AS revealAuthorizations,
    CASE WHEN json_array_length(snapshot,'$.narrativeReceipt.consumedDirection.revealAuthorizations')>0 THEN json_extract(snapshot,'$.narrativeReceipt.cast') END AS revealCast,
    json_object(
      'loreContextReset',json_extract(snapshot,'$.loreContextReset'),
      'requestImages',json_extract(snapshot,'$.requestImages'),
      'replacement',json_extract(snapshot,'$.replacement'),
      'readScope',json_extract(snapshot,'$.readScope'),
      'webSearches',json_extract(snapshot,'$.webSearches')
    ) AS snapshot
    FROM runs
    WHERE runs.chat_id=? ${scope ? 'AND runs.id IN (SELECT value FROM json_each(?))' : ''} ORDER BY runs.created_at,runs.id`)
    .all(head, id, ...(scope ? [JSON.stringify(scope)] : [])) as (Record<string, any> & {
    id: string;
    chatId: string;
    request: string;
    parentRevision: string | null;
    settingsRevision: number;
    createdAt: string;
    updatedAt: string;
    status: ReaderRun['status'];
    error: string | null;
    retryOf: string | null;
    sourceRevision: string | null;
  })[];
  const retries = options?.retries ?? (scope ? chatRetries(store, id) : latestRetries(rows));
  const runs = rows.map(
    ({
      hasWriterWriteback,
      invalidatedBySceneDeletion,
      streamingImageAliases,
      revealAuthorizations,
      revealCast,
      hasAttachments,
      snapshotHasPackages,
      ...row
    }) => {
      const { readScope: rawReadScope, webSearches, ...parsedSnapshot } = JSON.parse(row.snapshot);
      let parsedRevealAuthorizations:
        | import('../../core/narrative-ledger.js').RevealAuthorization[]
        | undefined;
      if (typeof revealAuthorizations === 'string') {
        try {
          const parsed = JSON.parse(revealAuthorizations);
          if (Array.isArray(parsed) && parsed.length > 0) {
            parsedRevealAuthorizations = parsed;
          }
        } catch {}
      }
      let parsedRevealCast:
        | {
            entityId: string;
            role: import('../../core/narrative-ledger.js').NarrativeCastReceiptEntry['role'];
          }[]
        | undefined;
      if (parsedRevealAuthorizations && typeof revealCast === 'string') {
        try {
          const parsed = JSON.parse(revealCast);
          if (Array.isArray(parsed)) {
            parsedRevealCast = parsed
              .filter(
                (
                  entry
                ): entry is {
                  entityId: string;
                  role: import('../../core/narrative-ledger.js').NarrativeCastReceiptEntry['role'];
                } =>
                  Boolean(
                    entry && typeof entry.entityId === 'string' && typeof entry.role === 'string'
                  )
              )
              .map(({ entityId, role }) => ({ entityId, role }));
          }
        } catch {}
      }
      let runImageAliases: Record<string, string> | undefined;
      if (typeof streamingImageAliases === 'string') {
        if (!allowBotAssets) {
          runImageAliases = {};
        } else {
          try {
            const parsedAliases = JSON.parse(streamingImageAliases);
            if (
              parsedAliases &&
              typeof parsedAliases === 'object' &&
              !Array.isArray(parsedAliases)
            ) {
              runImageAliases = filterReadingImageAliases(
                parsedAliases as Record<string, string | null>
              );
            }
          } catch {}
        }
      }
      return {
        ...row,
        hasCurrentIllustrations: !!row.hasCurrentIllustrations,
        ...(hasWriterWriteback !== null ? { hasWriterWriteback: !!hasWriterWriteback } : {}),
        supersededBy: row.sourceRevision === null ? (retries.get(row.id) ?? null) : null,
        hasPackages: Boolean(snapshotHasPackages || (hasAttachments && chatNeedsPresentation())),
        ...(row.status === 'running' && { phase: runPhase(readStoredRunSnapshot(store, row.id)) }),
        ...(runImageAliases !== undefined ? { imageAliases: runImageAliases } : {}),
        canRejudge: !!row.canRejudge,
        canAcceptPartial: canAcceptPartialRun({
          canRejudge: !!row.canRejudge,
          status: row.status,
          sourceRevision: row.sourceRevision,
          error: row.error,
          partialText: typeof row.partialText === 'string' ? row.partialText : undefined,
          snapshot: invalidatedBySceneDeletion ? { invalidatedBySceneDeletion: true } : undefined,
        }),
        readerDismissed: !!row.readerDismissed,
        opening: row.opening ? (true as const) : undefined,
        executionMode: row.executionMode ?? undefined,
        ...(row.executionMode === 'batch' &&
        typeof row.executionProtocol === 'string' &&
        PROVIDER_PROTOCOLS.includes(row.executionProtocol as ProviderProtocol)
          ? { executionProtocol: row.executionProtocol as ProviderProtocol }
          : {}),
        ...costs.get(row.id),
        sceneUsage: sceneUsage.get(row.id),
        snapshot: {
          ...parsedSnapshot,
          loreContextReset: !!parsedSnapshot.loreContextReset,
          ...(rawReadScope ? { readScope: rawReadScope } : {}),
          ...(webSearches?.length ? { webSearches } : {}),
          ...(parsedRevealAuthorizations
            ? {
                narrativeReceipt: {
                  consumedDirection: { revealAuthorizations: parsedRevealAuthorizations },
                  ...(parsedRevealCast ? { cast: parsedRevealCast } : {}),
                },
              }
            : {}),
        },
        contextSummary: row.contextSummary ? JSON.parse(row.contextSummary) : undefined,
        packageStart: row.packageStart ? JSON.parse(row.packageStart) : undefined,
        usage: row.usage
          ? JSON.parse(row.usage)
          : {
              modelCalls: costs.get(row.id)?.estimatedCost.attemptCount ?? 0,
              inputTokens: null,
              outputTokens: null,
              costUsd: null,
            },
        rejection: attemptRejection(store, 'run_id', row.id, row.error),
      };
    }
  );
  return runs;
}
