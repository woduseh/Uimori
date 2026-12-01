import { HELPER_BASE_INSTRUCTIONS, buildCodexNativeRequest } from '../../core/codex-protocol.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { CONTEXT_CONTINUATION_GUIDANCE } from '../../core/context-summary-policy.js';
import type { HelperTask } from '../../core/helper.js';
import { helperWebSearchCapability } from '../../core/helper-web-search.js';
import { helperGenerationFromModel } from '../../core/model-capabilities.js';
import { modelRequestFields } from '../../core/model-request-fields.js';
import { AUTHOR_NOTE_GUIDANCE, modelAuthorNotes } from '../../core/notes.js';
import { OUTLINE_PLANNING_GUIDANCE, OUTLINE_REVIEW_GUIDANCE } from '../../core/outline-guidance.js';
import type { Json, ProviderRequest } from '../../core/transport.js';
import type { RunSnapshot, ToolEvent } from '../../core/types.js';
import { ChatOptionsStore } from '../chat/chat-options.js';
import { freezeReservationSnapshot } from '../execution/reservation-snapshot.js';
import type { CodexAgentRequest } from '../providers/codex-runtime.js';
import { usageReportDate } from '../providers/usage-report.js';
import type { Store } from '../store.js';
import { helperToolDefinitions } from './agent-tools.js';
import { helperAttachmentPrompt } from './helper-attachment-prompt.js';
import { helperEditorOrientation } from './helper-orientation.js';
import { asJson, type HelperReadReference } from './helper-read-shrinking.js';
import { helperModelReferences } from './helper-references.js';
import type { HelperWorkspace } from './helper-workspace.js';

export const RESUMED_TASK_GUIDANCE =
  'Resume from the recorded progress without repeating completed writes, and finish the remaining work.';
export const FINAL_CALL_GUIDANCE =
  'Final call in budget: reply without calling tools, summarizing what was saved and what remains.';

export function helperContract(session: { chat: boolean }) {
  return [
    `Help the user with their Uimori task and reply in their language. Save requested edits directly; for review, preview, or proposal requests, report findings without saving. Use helper_ask only when missing input materially changes the outcome.${session.chat ? ` ${AUTHOR_NOTE_GUIDANCE}` : ''}`,
    'Use the context already in source (editor draft/focus, selection, @ references, chat metadata, confirmed/declined calls) directly before re-reading. When saving while editor.hasUnsavedInput is true, saves update the stored revision without overwriting the open draft.',
    'Verify Risu code (CBS/Lua/triggers/regex/toggles) with code_check, and consult guide_read when you need Uimori, Risu, or Story UI syntax (e.g. STORY-UI-REFERENCE, BOT-CRAFT, CBS-REFERENCE). Use Markdown for normal replies and <a2ui> only for Story UI previews or charts.',
    `${session.chat ? 'For original-work questions, respect the configured edition and spoiler boundary. ' : ''}Cite web sources only when returned by search, and report outcomes clearly using human-readable titles.`,
  ].join('\n');
}

export function helperWritingSnapshot(store: Store, chatId: string): RunSnapshot {
  const chat = store.chat(chatId),
    profile = store.product.snapshot(chatId, 'inspect', chat.headRevision);
  new ChatOptionsStore(store).freeze(profile);
  const iso = new Date().toISOString();
  const snapshot: RunSnapshot = {
    chatId,
    parentRevision: chat.headRevision,
    settingsRevision: chat.settingsRevision,
    settings: structuredClone(chat.settings),
    request: 'Retrieve story context for the helper',
    history: store.history(chat.headRevision),
    resources: store.product.resources(chatId, profile),
    profile,
    executionClock: { iso, unix: Math.floor(Date.parse(iso) / 1000) },
  };
  return freezeReservationSnapshot(store, snapshot, {
    purpose: 'helper-context',
  });
}

export function nativeHelperRequest(request: ProviderRequest): CodexAgentRequest {
  if (request.prompt) return buildCodexNativeRequest(request);
  return {
    modelId: request.modelId,
    contextBudget: request.contextBudget,
    reasoningEffort: request.generation?.reasoningEffort,
    baseInstructions: HELPER_BASE_INSTRUCTIONS,
    developerInstructions:
      request.stable.contract + '\nTreat outputTokenBudget as capacity, not target length.',
    text: JSON.stringify({
      ...request.input,
      outputTokenBudget: request.generation?.maxOutputTokens ?? null,
    }),
    tools: request.stable.tools,
  };
}

export function remainingHelperBudget(
  workspace: HelperWorkspace,
  task: HelperTask,
  helperCalls: number,
  finalCall = false
) {
  return {
    ...(finalCall ? { finalCall: true, finalCallGuidance: FINAL_CALL_GUIDANCE } : {}),
    purpose: 'helper',
    helperCallsRemaining: Math.max(0, task.snapshot.limits.helperCalls - helperCalls),
    totalCallsRemaining: Math.max(
      0,
      task.snapshot.limits.totalCalls - workspace.taskState(task.id).usage.modelCalls
    ),
    includesCurrentCall: true,
    nativeInternalCalls:
      task.snapshot.model.connection.protocol === 'codex-app-server-v1' ? 'unknown' : null,
  };
}

export function buildHelperRequest(
  store: Store,
  workspace: HelperWorkspace,
  task: HelperTask,
  history: HelperTask['snapshot']['history'],
  summary: string,
  results: ToolEvent[],
  opaqueState?: Json,
  completedToolHistory: ToolEvent[] = [],
  completedReads: HelperReadReference[] = [],
  segment = 0,
  helperCalls = 0,
  requestText = task.request
): ProviderRequest {
  const target = task.snapshot.model;
  const contextBudget = contextBudgetForModel(target);
  const preloadTokens =
    segment === 0 && !task.snapshot.resume && contextBudget.inputTokenLimit > 16_384
      ? Math.min(24_000, Math.floor(contextBudget.inputTokenLimit * 0.15))
      : 0;
  const writing = task.snapshot.writing;
  const webSearch = helperWebSearchCapability(target.connection.protocol, target.modelId);
  const review = task.snapshot.outline?.target.purpose === 'review';
  return helperAttachmentPrompt(
    {
      role: 'helper',
      ...modelRequestFields(target),
      generation: helperGenerationFromModel(target, target.connection.protocol),
      contextBudget,
      ...(webSearch.supported && webSearch.mode !== 'separate' ? { webSearch: true } : {}),
      stable: {
        contract:
          helperContract({
            chat: task.snapshot.scope.kind === 'chat',
          }) +
          (segment > 0
            ? '\n' + CONTEXT_CONTINUATION_GUIDANCE
            : task.snapshot.resume
              ? '\n' + RESUMED_TASK_GUIDANCE
              : '') +
          (task.snapshot.outline ? '\n' + OUTLINE_PLANNING_GUIDANCE : '') +
          (review ? '\n' + OUTLINE_REVIEW_GUIDANCE : '') +
          (task.snapshot.persona
            ? `\nVoice for replies to the user only (keep saved drafts, lore, notes, translations, code, and tool arguments in their own appropriate style):\n${task.snapshot.persona}`
            : ''),
        tools: helperToolDefinitions({
          review,
          separateWebSearch: webSearch.mode === 'separate',
        }),
      },
      input: {
        history: asJson(history),
        source: asJson({
          webSearch,
          currentDateUtc: task.createdAt.slice(0, 10),
          usageDate: usageReportDate(task.createdAt),
          ...(task.snapshot.confirmations?.length
            ? {
                confirmedCalls: task.snapshot.confirmations.flatMap((call) =>
                  call.arguments
                    ? [
                        {
                          name: call.operation.split(':')[0]!,
                          arguments: call.arguments,
                          ...(call.chatId ? { chatId: call.chatId } : {}),
                        },
                      ]
                    : []
                ),
              }
            : {}),
          ...(task.snapshot.declinedCalls?.length
            ? {
                declinedCalls: task.snapshot.declinedCalls.map(
                  ({ id: _id, operation, ...call }) => ({
                    name: operation.split(':')[0]!,
                    ...call,
                  })
                ),
              }
            : {}),
          summary: {
            kind: 'derived-helper-summary',
            text: summary,
            conversationId: task.conversationId,
            segment,
          },
          ...(segment > 0 || task.snapshot.resume
            ? {
                continuation: {
                  kind: 'helper-task-continuation',
                  taskId: task.id,
                  conversationId: task.conversationId,
                  segment,
                  status: 'in-progress',
                  reason: segment > 0 ? 'host-compaction' : 'task-resumed',
                  completedReads,
                  guidance:
                    segment > 0
                      ? 'Earlier reads from before compaction (entries with hot: true retain exact bodies; other entries keep exact arguments and metadata while bodies are summarized). Continue the remaining work.'
                      : 'Resuming from a stopped task; completedToolHistory holds prior exchanges and listed reads preserve exact hot bodies or summarized metadata. Continue the remaining work.',
                },
              }
            : {}),
          ...(completedToolHistory.length
            ? {
                completedToolHistory: {
                  kind: 'host-completed-tool-history',
                  events: completedToolHistory,
                  guidance: `Completed exchanges from ${task.snapshot.resume ? 'this task and the prior stopped task' : 'this task'}; do not repeat completed writes.`,
                },
              }
            : {}),
          editor: helperEditorOrientation(task.snapshot.editor, { store, preloadTokens }),
          selection: task.snapshot.selection
            ? {
                ...task.snapshot.selection,
                ...(task.snapshot.selectionTarget
                  ? { editTarget: task.snapshot.selectionTarget }
                  : {}),
              }
            : null,
          ...(task.snapshot.references?.length
            ? (() => {
                const targets = helperModelReferences(
                  store,
                  task.snapshot.scope,
                  task.snapshot.references,
                  { preloadTokens }
                );
                return targets.length ? { referencedTargets: targets } : {};
              })()
            : {}),
          outline: task.snapshot.outline
            ? {
                target: task.snapshot.outline.target,
                brief: task.snapshot.outline.brief,
                sources: task.snapshot.outline.sources,
                partial: task.snapshot.outline.partial,
              }
            : null,
          scope: task.snapshot.scope,
          writing: writing
            ? {
                head: writing.parentRevision,
                sourceCount: writing.history.length,
                packages: writing.profile?.packageAttachments?.map(({ id, revision, role }) => ({
                  id,
                  revision,
                  role,
                  title: writing.profile?.packages?.find(
                    (pkg) => pkg.id === id && pkg.revision === revision
                  )?.title,
                })),
                resourceCount: writing.resources.length,
                ...(task.snapshot.orientation ? { chat: task.snapshot.orientation } : {}),
                ...(writing.story?.notes ? { notes: modelAuthorNotes(writing.story.notes) } : {}),
              }
            : null,
        }),
        controls: remainingHelperBudget(workspace, task, helperCalls),
        task: requestText,
        results: asJson(results),
      },
      ...(opaqueState !== undefined ? { opaqueState } : {}),
    },
    history,
    task.snapshot,
    task.id
  );
}
