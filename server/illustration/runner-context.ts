import { createHash } from 'node:crypto';
import { contextBudgetForModel, estimateContextTokens } from '../../core/context-budget.js';
import {
  appendIllustrationContractNote,
  codexIllustrationPromptRequest,
  finalizeIllustrationPrompt,
  illustrationPromptContinuationRequest,
  illustrationPromptRequest,
  IllustrationError,
  isRetryableIllustrationCode,
  novelAIIllustrationPromptRequest,
  novelAIPromptTargetMode,
  parseContinuedIllustrationPlan,
  parseIllustrationPlan,
  parsePartialIllustrationPrompt,
  sanitizeIllustrationRefusalReason,
  sceneCharacterProfile,
  type IllustrationDiagnostic,
  type IllustrationJobInput,
  type IllustrationPlan,
  type IllustrationScene,
} from '../../core/illustration.js';
import {
  ILLUSTRATION_PROMPT_PROFILE_THRESHOLD,
  selectIllustrationSceneProfiles,
} from '../../core/illustration-profiles.js';
import { illustrationTargetText } from '../../core/illustration-storyboard.js';
import {
  generationWithDefaultAutomaticCache,
  lowEffortGenerationFromModel,
} from '../../core/model-capabilities.js';
import { loreSelectionKey, projectLoreSelectionReceipt } from '../../core/lore-selection.js';
import { visibleStoryHistory } from '../../core/narrative-visibility.js';
import { novelAIEffectiveModel, novelAIIsMediumEffort } from '../../core/novelai-settings.js';
import { modelTimeoutMs, type Connection, type ModelSnapshot } from '../../core/product.js';
import type { AttachmentPackage, ContentAttachment } from '../../core/risu-content.js';
import { buildNativeWorkIllustrationBody } from './illustration-research.js';
import { sceneInContext } from '../../core/scene-context.js';
import {
  executeProvider,
  ProviderContractError,
  transportConnection,
  type Json,
  type ProviderRequest,
  type ProviderResult,
  type WireRecord,
} from '../../core/transport.js';
import type { RunSnapshot } from '../../core/types.js';
import { recordToolDiagnostic, startToolDiagnostic } from '../execution/execution-diagnostics.js';
import type { JudgmentHooks } from '../execution/judgment.js';
import { assertJudgmentRuntimeWire, judgmentRuntime } from '../execution/judgment-runtime.js';
import { readSourceRunSnapshot, readSourceStoredSnapshot } from '../execution/run-projections.js';
import type { CodexImageRequest, CodexImageResult } from '../providers/codex-runtime.js';
import type { Source, Store } from '../store.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import type { ComfyUIRequestOptions } from './comfyui-client.js';
import { illustrationResearch, ILLUSTRATION_RESEARCH_TOOLS } from './illustration-research.js';
import {
  endUnstorableIllustrationPlacement,
  updateIllustrationDiagnostic,
  type claimIllustration,
} from './illustrations.js';

export type ClaimedIllustrationJob = NonNullable<ReturnType<typeof claimIllustration>>;

export type MaybePromise<T> = T | Promise<T>;

export type IllustrationRunnerHooks = {
  signal: AbortSignal;
  withGeneratorSlot?: <T>(fn: () => Promise<T>) => Promise<T>;
  resolveJevCredential?: JudgmentHooks['credential'];
  resolveCredential?: Parameters<typeof executeProvider>[2]['resolveCredential'];
  resolveComfyCredential?: ComfyUIRequestOptions['resolveCredential'];
  resolveNovelAIToken?: () => string | undefined;
  cancelRemoteOnAbort?: () => boolean;
  executeCodex?: Parameters<typeof executeProvider>[2]['executeCodex'];
  generateCodexImage?: (
    connection: Connection,
    request: CodexImageRequest,
    options: {
      signal: AbortSignal;
      timeoutMs?: number;
      onWire: (wire: WireRecord) => MaybePromise<void>;
    }
  ) => Promise<CodexImageResult>;
  authorize: (connection: Connection) => MaybePromise<Connection>;
  onAttemptStart: (wire: WireRecord) => MaybePromise<string>;
  onAttemptFinish: (id: string, result: ProviderResult) => MaybePromise<void>;
  onProgress?: () => MaybePromise<void>;
  cancellationStatus?: 'cancelled' | 'interrupted';
  allowFixture?: boolean;
  gate?: () => Promise<void>;
};

export type IllustrationOutcome = {
  status: 'completed' | 'skipped' | 'failed' | 'cancelled' | 'interrupted' | 'requeued';
  code: string | null;
  images: number;
  retryAfterMs?: number;
};

export type IllustrationTextOutcome =
  | { kind: 'completed'; text: string }
  | {
      kind: 'interrupted';
      status: 'refused' | 'partial';
      code: string;
      refusalReason?: string;
      text: string;
      outputTokens: number | null;
    };

export type LabeledIllustrationReference = (
  | NonNullable<NonNullable<IllustrationJobInput['codex']>['references']>[number]
  | NonNullable<NonNullable<IllustrationJobInput['novelai']>['references']>[number]
) & { label: string };

export const INPUT_BLOCK_REFUSALS = new Set([
  'PROHIBITED_CONTENT',
  'JAILBREAK',
  'BLOCKLIST',
  'SPII',
  'MODEL_ARMOR',
]);

export function buildIllustrationScene(
  source: Source,
  snapshot: RunSnapshot,
  input: IllustrationJobInput,
  allowSkip: boolean
): IllustrationScene {
  const body = (role: string) => {
    const ref = snapshot.profile?.packageAttachments?.find((item) => item.role === role);
    const pkgBody = snapshot.profile?.packages?.find(
      (item) => item.id === ref?.id && item.revision === ref?.revision
    )?.body;
    if (pkgBody) return pkgBody;
    if (role === 'bot' && snapshot.profile?.nativeWork) {
      return buildNativeWorkIllustrationBody(snapshot.profile.nativeWork) || null;
    }
    return null;
  };
  const sceneText = input.target ? illustrationTargetText(source, input.target) : source.text;
  const selection = snapshot.loreSelection;
  const nativeWork = snapshot.profile?.nativeWork;
  const nativeKey =
    nativeWork &&
    loreSelectionKey({ id: nativeWork.id, revision: nativeWork.revision, role: 'bot' });
  const selectedLoreIds = new Set(
    (selection?.entries ?? []).flatMap((entry) =>
      entry.error === undefined && entry.key !== nativeKey ? entry.selected : []
    )
  );
  // A writer's reference to a character is not evidence they appear in the
  // illustration. Even document hints must come from the reader projection.
  const activeLoreTitles = selectedLoreIds.size
    ? (snapshot.profile?.packages ?? []).flatMap((pkg) =>
        pkg.lore
          .filter((item) => item.loading === 'discoverable' && selectedLoreIds.has(item.id))
          .map((item) => item.title)
      )
    : [];
  if (selection && nativeKey && nativeWork) {
    const chosen = projectLoreSelectionReceipt(selection, nativeKey);
    if (chosen?.size) {
      for (const item of snapshot.narrative?.readerVisibleResources ?? []) {
        if (item.id.startsWith(`doc:${nativeWork.id}:`) && chosen.has(item.id))
          activeLoreTitles.push(item.title);
      }
    }
  }
  const largeCast = (input.characterProfiles?.length ?? 0) > ILLUSTRATION_PROMPT_PROFILE_THRESHOLD;
  const selectedProfiles = input.characterProfiles?.length
    ? largeCast
      ? selectIllustrationSceneProfiles(input.characterProfiles, {
          sceneText: source.text,
          sourceText: source.text,
          extraTexts: [
            input.plan?.direction,
            input.redraw?.changeRequest,
            ...(input.sceneAppearanceNotes ?? []),
          ],
          recentTexts: [
            snapshot.request,
            ...(visibleStoryHistory(snapshot)
              .filter(sceneInContext)
              .slice(-4)
              .map((entry) => entry.text) ?? []),
          ],
          activeLoreTitles,
          visualCanonNames: input.visualCanon?.map((item) => item.name),
          translationTerms: snapshot.translationGuide?.terms,
        })
      : input.characterProfiles
    : undefined;
  const formattedProfiles = selectedProfiles?.map((profile) => sceneCharacterProfile(profile));
  return {
    text: sceneText,
    allowSkip: input.target ? false : allowSkip,
    targeted: !!input.target,
    styleGuidance: input.styleGuidance,
    sceneAppearanceNotes: input.sceneAppearanceNotes,
    ...(input.visualCanon?.length ? { visualCanon: input.visualCanon } : {}),
    ...(formattedProfiles?.length
      ? largeCast
        ? { scopedCharacterProfiles: formattedProfiles }
        : { characterProfiles: formattedProfiles }
      : {}),
    negativeGuidance: input.comfyui?.negativeGuidance ?? input.novelai?.negativeGuidance ?? '',
    aspectMode: input.novelai?.aspectMode ?? input.comfyui?.aspectMode,
    allowedAspects: input.novelai?.allowedAspects ?? input.comfyui?.allowedAspects,
    ...(input.directingMode && input.directingMode !== 'standard'
      ? { directingMode: input.directingMode }
      : {}),
    ...(input.novelai ? { novelaiTargetMode: novelAIPromptTargetMode(input.novelai) } : {}),
    ...(input.plan?.direction ? { direction: input.plan.direction } : {}),
    ...(input.redraw ? { redraw: input.redraw } : {}),
    bot: body('bot'),
    persona: body('persona'),
  };
}

function sameIllustrationCrop(
  left?: { x: number; y: number; w: number; h: number },
  right?: { x: number; y: number; w: number; h: number }
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left.x === right.x && left.y === right.y && left.w === right.w && left.h === right.h;
}

export function resolveLabeledReferences(
  input: IllustrationJobInput
): LabeledIllustrationReference[] {
  return (input.codex?.references ?? input.novelai?.references ?? []).map(
    ({ title, ...reference }) => {
      if (reference.role === 'outfit') {
        const outfitLabels = input.characterProfiles?.flatMap((profile) => {
          const active = profile.outfits?.find(
            (slot) =>
              slot.id === profile.activeOutfitId &&
              slot.referenceRef === reference.ref &&
              (!reference.crop ||
                !slot.referenceCrop ||
                sameIllustrationCrop(slot.referenceCrop, reference.crop))
          );
          return active ? [`${profile.name} · ${active.label}`] : [];
        });
        return {
          ...reference,
          title,
          label: outfitLabels?.length ? `${outfitLabels.join(', ')} (${title})` : title,
        };
      }
      const names = input.characterProfiles
        ?.filter(
          (profile) =>
            profile.referenceRef === reference.ref &&
            (!reference.crop ||
              !profile.referenceCrop ||
              sameIllustrationCrop(profile.referenceCrop, reference.crop))
        )
        .map((profile) => profile.name);
      return {
        ...reference,
        title,
        label: names?.length ? `${names.join(', ')} (${title})` : title,
      };
    }
  );
}

export function resolveResearchSnapshot(
  store: Store,
  source: Source,
  input: IllustrationJobInput
): RunSnapshot {
  let resolvedResearch = input.research?.packages
    ? {
        packages: input.research.packages,
        attachments: input.research.attachments ?? [],
      }
    : undefined;
  if (!resolvedResearch && input.research?.packagesHash) {
    const row = store.db
      .prepare('SELECT value FROM app_metadata WHERE key=?')
      .get(`illustration-research:${input.research.packagesHash}`) as { value: string } | undefined;
    if (row) {
      try {
        const parsed = JSON.parse(String(row.value)) as {
          packages?: AttachmentPackage[];
          attachments?: ContentAttachment[];
        };
        if (Array.isArray(parsed.packages)) {
          resolvedResearch = {
            packages: parsed.packages,
            attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
          };
        }
      } catch (error) {
        reportUnexpectedFailure('illustration.research-parse', error);
      }
    }
  }
  const snapshot = resolvedResearch
    ? readSourceStoredSnapshot(store, source)
    : readSourceRunSnapshot(store, source);
  if (resolvedResearch) {
    snapshot.profile = {
      ...snapshot.profile!,
      packages: resolvedResearch.packages,
      packageAttachments: resolvedResearch.attachments,
    };
  }
  return snapshot;
}

export async function authorizedConnection(
  hooks: IllustrationRunnerHooks,
  model: ModelSnapshot
): Promise<Connection> {
  let authorized: Connection;
  try {
    authorized = await hooks.authorize(structuredClone(model.connection));
  } catch {
    throw new IllustrationError('CONNECTION_NOT_AUTHORIZED');
  }
  if (
    !authorized.enabled ||
    authorized.id !== model.connectionId ||
    authorized.endpoint !== model.connection.endpoint ||
    authorized.protocol !== model.connection.protocol
  )
    throw new IllustrationError('CONNECTION_NOT_AUTHORIZED');
  return authorized;
}

const providerCode = (result: ProviderResult): string =>
  result.status === 'refused'
    ? 'ILLUSTRATION_PROMPT_REFUSED'
    : result.status === 'cancelled'
      ? 'ILLUSTRATION_CANCELLED'
      : `ILLUSTRATION_PROMPT_${result.error?.code ?? 'FAILED'}`;

export type IllustrationRunnerContext = {
  store: Store;
  jobId: string;
  owner: string;
  job: ClaimedIllustrationJob['job'];
  source: Source;
  generation: number;
  input: IllustrationJobInput;
  snapshot: RunSnapshot;
  diagnostic: IllustrationDiagnostic;
  hooks: IllustrationRunnerHooks;
  judgment: ReturnType<typeof judgmentRuntime>;
  personaTitle: string | undefined;
  isUnstorable: () => boolean;
  stopIfUnstorable: () => void;
  progress: () => Promise<void>;
  recordAttempt: (wire: WireRecord) => Promise<string>;
  attempt: <T extends { usage: ProviderResult['usage'] }>(
    run: (onWire: (wire: WireRecord) => Promise<void>) => Promise<T>,
    toResult: (value: T) => ProviderResult
  ) => Promise<T>;
  runInGenerator: <T>(fn: () => Promise<T>) => Promise<T>;
  throwInterrupted: (outcome: Extract<IllustrationTextOutcome, { kind: 'interrupted' }>) => never;
  executeIllustrationText: (
    model: ModelSnapshot,
    request: ProviderRequest,
    authorized?: Connection,
    options?: { disableTools?: boolean }
  ) => Promise<IllustrationTextOutcome>;
  textRequest: (
    model: ModelSnapshot,
    request: ProviderRequest,
    authorized?: Connection
  ) => Promise<string>;
  preparePrompt: (
    model: ModelSnapshot,
    context: IllustrationScene,
    connection?: Connection
  ) => Promise<IllustrationPlan>;
};

export function createIllustrationRunnerContext(
  store: Store,
  jobId: string,
  owner: string,
  claimed: ClaimedIllustrationJob,
  hooks: IllustrationRunnerHooks
): IllustrationRunnerContext {
  const judgment = judgmentRuntime(store, hooks.resolveJevCredential);
  const { job, source } = claimed;
  const { generation, input } = job;
  const diagnostic: IllustrationDiagnostic = {
    stage: 'preparation',
    attempts: [...(job.diagnostic?.attempts ?? [])],
    retries: [...(job.diagnostic?.retries ?? [])],
    prompt: job.diagnostic?.prompt,
    promptRequestHash: job.diagnostic?.promptRequestHash,
    ...(job.diagnostic?.partialRecovery
      ? { partialRecovery: { ...job.diagnostic.partialRecovery } }
      : {}),
    ...(job.diagnostic?.refusedModelIds?.length
      ? { refusedModelIds: [...job.diagnostic.refusedModelIds] }
      : {}),
  };
  const snapshot = resolveResearchSnapshot(store, source, input);

  const progress = async () => {
    updateIllustrationDiagnostic(store, jobId, generation, owner, diagnostic);
    await hooks.onProgress?.();
  };

  let unstorable = false;
  const becameUnstorable = () => {
    if (
      input.task !== 'placement' ||
      !endUnstorableIllustrationPlacement(store, job, owner, diagnostic)
    )
      return false;
    unstorable = true;
    return true;
  };
  const stopIfUnstorable = () => {
    if (becameUnstorable()) throw new IllustrationError('ILLUSTRATION_SUPERSEDED');
  };

  const recordAttempt = async (wire: WireRecord) => {
    if (becameUnstorable()) throw new ProviderContractError('ILLUSTRATION_SUPERSEDED');
    if (hooks.signal.aborted) throw new ProviderContractError('ILLUSTRATION_CANCELLED');
    const active = store.db
      .prepare(
        "SELECT 1 FROM illustration_jobs WHERE id=? AND status='running' AND generation=? AND owner=?"
      )
      .get(jobId, generation, owner);
    if (!active) throw new ProviderContractError('ILLUSTRATION_CANCELLED');
    if (wire.judgment) assertJudgmentRuntimeWire(wire, judgment);
    const id = await hooks.onAttemptStart(wire);
    diagnostic.attempts.push(id);
    updateIllustrationDiagnostic(store, jobId, generation, owner, diagnostic);
    return id;
  };

  const attempt = async <T extends { usage: ProviderResult['usage'] }>(
    run: (onWire: (wire: WireRecord) => Promise<void>) => Promise<T>,
    toResult: (value: T) => ProviderResult
  ): Promise<T> => {
    let attemptId: string | undefined;
    let value: T;
    try {
      value = await run(async (wire) => {
        attemptId = await recordAttempt(wire);
      });
    } catch (error) {
      if (attemptId !== undefined)
        await hooks.onAttemptFinish(attemptId, {
          status: hooks.signal.aborted ? 'cancelled' : 'error',
          text: '',
          toolCalls: [],
          refusal: null,
          error: { code: error instanceof IllustrationError ? error.code : 'ILLUSTRATION_FAILED' },
          usage: {
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            raw: null,
            priceRevision: null,
          },
          opaqueState: null,
        });
      throw error;
    }
    if (attemptId !== undefined) await hooks.onAttemptFinish(attemptId, toResult(value));
    return value;
  };

  function throwInterrupted(
    outcome: Extract<IllustrationTextOutcome, { kind: 'interrupted' }>
  ): never {
    if (outcome.refusalReason) diagnostic.refusalReason = outcome.refusalReason;
    throw new IllustrationError(outcome.code, isRetryableIllustrationCode(outcome.code));
  }

  const runInGenerator = <T>(fn: () => Promise<T>): Promise<T> =>
    hooks.withGeneratorSlot ? hooks.withGeneratorSlot(fn) : fn();

  const executeIllustrationText = async (
    model: ModelSnapshot,
    request: ProviderRequest,
    authorized?: Connection,
    options?: { disableTools?: boolean }
  ): Promise<IllustrationTextOutcome> => {
    const connection = authorized ?? (await authorizedConnection(hooks, model));
    const researchBudget = contextBudgetForModel(model);
    const research = illustrationResearch(
      snapshot,
      input,
      (result) => estimateContextTokens(result, researchBudget) <= researchBudget.inputTokenLimit
    );
    const maxCalls = Math.max(store.chat(source.chatId).settings.maxCalls, 6);
    const researched = request.input.controls.purpose !== 'illustration-placement';
    const researchCapable =
      researched && maxCalls > 1 && (research.readable || research.hasSources);
    const suppressToolsViaChoice =
      options?.disableTools === true &&
      researchCapable &&
      connection.protocol !== 'codex-app-server-v1' &&
      connection.protocol !== 'fixture-sse-v1';
    const enabled = (options?.disableTools !== true && researchCapable) || suppressToolsViaChoice;
    const catalog = researched ? research.catalog(enabled) : [];
    const base = catalog.length
      ? {
          ...request,
          stable: {
            ...request.stable,
            ...(enabled ? { tools: ILLUSTRATION_RESEARCH_TOOLS } : {}),
            contract: appendIllustrationContractNote(
              request.stable.contract,
              [
                'Catalog text fields are complete; characterNotes holds excerpted bot and persona bodies.',
                ...(enabled
                  ? [
                      'Use read tools only when essential visual details for original characters or custom designs are still missing.',
                    ]
                  : []),
              ].join('\n')
            ),
          },
          input: { ...request.input, catalog },
        }
      : request;
    const timeoutMs = modelTimeoutMs(model);
    const signal = AbortSignal.any([hooks.signal, AbortSignal.timeout(timeoutMs)]);
    const results: Json[] = [];
    let opaqueState: ProviderRequest['opaqueState'];
    for (let calls = 1; ; calls++) {
      signal.throwIfAborted();
      const forceNoToolChoice =
        (suppressToolsViaChoice || calls >= maxCalls) &&
        base.stable.tools.length > 0 &&
        connection.protocol !== 'codex-app-server-v1';
      const next = {
        ...base,
        ...(opaqueState !== undefined ? { opaqueState } : {}),
        ...(forceNoToolChoice ? { toolChoice: 'none' } : {}),
        ...(opaqueState != null && calls >= maxCalls
          ? {
              continuationInput:
                'This is the last model call for this illustration. Do not call tools; return the requested JSON now with the evidence already available.',
            }
          : {}),
        input: { ...base.input, ...(results.length ? { results } : {}) },
      };
      const result = await attempt(
        (onWire) =>
          executeProvider(transportConnection(connection), next, {
            signal,
            resolveCredential: hooks.resolveCredential,
            executeCodex: hooks.executeCodex,
            timeoutMs,
            onWire,
          }),
        (value) => structuredClone(value)
      );
      if (result.status === 'completed') return { kind: 'completed', text: result.text };
      if (result.status === 'tool_calls' && result.toolCalls.length) {
        if (calls >= maxCalls)
          throw new IllustrationError('ILLUSTRATION_PROMPT_CALL_BUDGET_EXHAUSTED');
        opaqueState = result.opaqueState ?? undefined;
        for (const call of result.toolCalls) {
          signal.throwIfAborted();
          const started = performance.now();
          startToolDiagnostic(
            store.db,
            {
              kind: 'illustration',
              id: jobId,
              generation,
              owner,
              origin: 'illustration',
            },
            { callId: call.id, name: call.name, args: call.arguments }
          );
          let output: Json;
          let denied = false;
          try {
            output = research.execute(call.name, call.arguments);
          } catch (error) {
            denied = true;
            output = { error: error instanceof Error ? error.message : 'Invalid read' };
          }
          const event = {
            callId: call.id,
            name: call.name,
            args: call.arguments,
            result: output,
            denied,
          };
          results.push(event);
          recordToolDiagnostic(
            store.db,
            {
              kind: 'illustration',
              id: jobId,
              generation,
              owner,
              origin: 'illustration',
            },
            event,
            { elapsedMs: performance.now() - started }
          );
        }
        continue;
      }
      const code = providerCode(result);
      if (result.status === 'refused' || result.status === 'partial') {
        const refusalReason =
          result.status === 'refused'
            ? sanitizeIllustrationRefusalReason(result.refusal)
            : undefined;
        return {
          kind: 'interrupted',
          status: result.status,
          code,
          ...(refusalReason ? { refusalReason } : {}),
          text: result.text,
          outputTokens: result.usage.outputTokens,
        };
      }
      throw new IllustrationError(code, isRetryableIllustrationCode(code));
    }
  };

  const textRequest = async (
    model: ModelSnapshot,
    request: ProviderRequest,
    authorized?: Connection
  ) => {
    const outcome = await executeIllustrationText(model, request, authorized);
    return outcome.kind === 'completed' ? outcome.text : throwInterrupted(outcome);
  };

  const personaTitle = (() => {
    const personaAttachment = snapshot.profile?.packageAttachments?.find(
      (item) => item.role === 'persona'
    );
    return snapshot.profile?.packages?.find(
      (item) => item.id === personaAttachment?.id && item.revision === personaAttachment?.revision
    )?.title;
  })();

  const preparePrompt = async (
    model: ModelSnapshot,
    context: IllustrationScene,
    connection?: Connection
  ): Promise<IllustrationPlan> => {
    const withCanon = (prompt: import('../../core/illustration.js').IllustrationPrompt) => {
      if (input.generator === 'novelai' || input.generator === 'comfyui') {
        const slot = input.generator === 'novelai' ? input.novelai : input.comfyui;
        return finalizeIllustrationPrompt(prompt, {
          mode: input.generator,
          fixedPositivePrefix: slot?.fixedPositivePrefix,
          fixedPositiveSuffix: slot?.fixedPositiveSuffix,
          fixedNegative: slot?.fixedNegative,
          aspectMode: slot?.aspectMode,
          allowedAspects: slot?.allowedAspects,
          directingMode: input.directingMode,
          novelaiMediumEffort:
            input.generator === 'novelai' && input.novelai
              ? novelAIIsMediumEffort(input.novelai)
              : false,
        });
      }
      // NovelAI receives visualCanon only as prompt-model input; appending it to the scene caption
      // bleeds per-character traits across characters in multi-character V4/V4.5/V5 generations.
      // Reused Codex drafts already contain the canon appended by their original render.
      if (input.generator === 'codex' && !input.reroll?.reusePrompt && input.visualCanon?.length) {
        return {
          ...prompt,
          prompt: `${prompt.prompt}\n\nShared character identity (current authored profiles take priority; scene-specific changes still apply): ${JSON.stringify(input.visualCanon)}`,
        };
      }
      return prompt;
    };
    if (input.target?.prompt) {
      const prompt = withCanon(input.target.prompt);
      diagnostic.prompt = prompt;
      return { kind: 'generate', prompt };
    }
    const codex = input.generator === 'codex';
    const buildPromptRequest = (activeModel: ModelSnapshot): ProviderRequest =>
      codex
        ? codexIllustrationPromptRequest(
            activeModel,
            context,
            generationWithDefaultAutomaticCache(activeModel, activeModel.connection.protocol)
          )
        : input.generator === 'novelai'
          ? novelAIIllustrationPromptRequest(
              activeModel,
              context,
              generationWithDefaultAutomaticCache(activeModel, activeModel.connection.protocol)
            )
          : illustrationPromptRequest(
              activeModel,
              context,
              generationWithDefaultAutomaticCache(activeModel, activeModel.connection.protocol)
            );
    const request = buildPromptRequest(model);
    const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    if (diagnostic.prompt && diagnostic.promptRequestHash === requestHash)
      return { kind: 'generate', prompt: diagnostic.prompt };
    delete diagnostic.prompt;
    delete diagnostic.promptRequestHash;
    diagnostic.stage = 'prompt';
    await progress();
    const parseOptions = {
      preservePrompt: codex,
      novelai: input.generator === 'novelai',
      novelaiModel: input.novelai ? novelAIEffectiveModel(input.novelai) : undefined,
    };
    const runPromptAttempt = async (
      activeModel: ModelSnapshot,
      activeRequest: ProviderRequest,
      activeConnection?: Connection
    ): Promise<
      | {
          ok: true;
          plan: IllustrationPlan;
          partialRecovery?: NonNullable<IllustrationDiagnostic['partialRecovery']>;
        }
      | {
          ok: false;
          outcome: Extract<IllustrationTextOutcome, { kind: 'interrupted' }>;
          refused: boolean;
        }
    > => {
      const outcome = await executeIllustrationText(activeModel, activeRequest, activeConnection);
      if (outcome.kind === 'completed') {
        return {
          ok: true,
          plan: parseIllustrationPlan(outcome.text, context.allowSkip, parseOptions),
        };
      }
      if (!outcome.text.trim()) {
        return { ok: false, outcome, refused: outcome.status === 'refused' };
      }
      const reason = outcome.refusalReason ?? outcome.status.toUpperCase();
      const partial = parsePartialIllustrationPrompt(outcome.text, context.allowSkip, {
        ...parseOptions,
        fallbackCaption: input.target?.focus,
        omitTruncatedText: outcome.status === 'refused',
      });
      if (partial.kind === 'skip') {
        return { ok: true, plan: partial, partialRecovery: { reason } };
      }
      if (partial.kind === 'usable') {
        return {
          ok: true,
          plan: { kind: 'generate', prompt: partial.prompt },
          partialRecovery: {
            reason,
            ...(partial.captionFallback ? { captionFallback: true } : {}),
          },
        };
      }
      if (
        partial.kind === 'partial' &&
        partial.substantive &&
        !INPUT_BLOCK_REFUSALS.has(outcome.refusalReason ?? '')
      ) {
        hooks.signal.throwIfAborted();
        const continuation = illustrationPromptContinuationRequest(
          activeRequest,
          partial.partialPrompt,
          {
            refused: outcome.status === 'refused',
            generation: lowEffortGenerationFromModel(activeModel, activeModel.connection.protocol),
          }
        );
        const continued = await executeIllustrationText(
          activeModel,
          continuation,
          activeConnection,
          { disableTools: true }
        );
        if (continued.kind === 'completed') {
          return {
            ok: true,
            plan: parseContinuedIllustrationPlan(
              continued.text,
              partial.partialPrompt,
              context.allowSkip,
              parseOptions
            ),
            partialRecovery: { reason, promptContinued: true },
          };
        }
        const recovered = continued.text.trim()
          ? parsePartialIllustrationPrompt(continued.text, context.allowSkip, {
              ...parseOptions,
              fallbackCaption: input.target?.focus,
              basePartial: partial.partialPrompt,
            })
          : { kind: 'none' as const };
        if (recovered.kind === 'skip') {
          return { ok: true, plan: recovered, partialRecovery: { reason, promptContinued: true } };
        }
        if (recovered.kind === 'usable') {
          return {
            ok: true,
            plan: { kind: 'generate', prompt: recovered.prompt },
            partialRecovery: {
              reason,
              promptContinued: true,
              ...(recovered.captionFallback ? { captionFallback: true } : {}),
            },
          };
        }
        return {
          ok: false,
          outcome: continued,
          refused: outcome.status === 'refused' || continued.status === 'refused',
        };
      }
      return { ok: false, outcome, refused: outcome.status === 'refused' };
    };

    const refusalFallback =
      input.refusalFallbackModel && input.refusalFallbackModel.id !== model.id
        ? input.refusalFallbackModel
        : undefined;
    const resumeFromRefusalFallback =
      diagnostic.partialRecovery?.refusalFallback === true && refusalFallback !== undefined;
    let plan: IllustrationPlan;
    if (resumeFromRefusalFallback) {
      hooks.signal.throwIfAborted();
      const primaryReason = diagnostic.partialRecovery!.reason;
      const fallbackRequest = buildPromptRequest(refusalFallback);
      const second = await runPromptAttempt(refusalFallback, fallbackRequest, undefined);
      if (!second.ok) throwInterrupted(second.outcome);
      plan = second.plan;
      diagnostic.partialRecovery = {
        ...(second.partialRecovery ?? { reason: primaryReason }),
        refusalFallback: true,
        fallbackModel: refusalFallback.modelId,
      };
      delete diagnostic.refusalReason;
      delete diagnostic.refusedModelIds;
    } else {
      const first = await runPromptAttempt(model, request, connection);
      if (first.ok) {
        plan = first.plan;
        if (first.partialRecovery) {
          diagnostic.partialRecovery = first.partialRecovery;
          delete diagnostic.refusalReason;
        }
        delete diagnostic.refusedModelIds;
      } else if (first.refused && refusalFallback) {
        hooks.signal.throwIfAborted();
        const primaryReason = first.outcome.refusalReason ?? first.outcome.status.toUpperCase();
        diagnostic.partialRecovery = {
          reason: primaryReason,
          refusalFallback: true,
          fallbackModel: refusalFallback.modelId,
        };
        const fallbackRequest = buildPromptRequest(refusalFallback);
        const second = await runPromptAttempt(refusalFallback, fallbackRequest, undefined);
        if (!second.ok) throwInterrupted(second.outcome);
        plan = second.plan;
        diagnostic.partialRecovery = {
          ...(second.partialRecovery ?? { reason: primaryReason }),
          refusalFallback: true,
          fallbackModel: refusalFallback.modelId,
        };
        delete diagnostic.refusalReason;
        delete diagnostic.refusedModelIds;
      } else {
        throwInterrupted(first.outcome);
      }
    }
    if (plan.kind === 'generate') {
      plan.prompt = withCanon(plan.prompt);
      diagnostic.prompt = plan.prompt;
      diagnostic.promptRequestHash = requestHash;
    }
    return plan;
  };

  return {
    store,
    jobId,
    owner,
    job,
    source,
    generation,
    input,
    snapshot,
    diagnostic,
    hooks,
    judgment,
    personaTitle,
    isUnstorable: () => unstorable,
    stopIfUnstorable,
    progress,
    recordAttempt,
    attempt,
    runInGenerator,
    throwInterrupted,
    executeIllustrationText,
    textRequest,
    preparePrompt,
  };
}
