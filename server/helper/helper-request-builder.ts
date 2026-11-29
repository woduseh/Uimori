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
  'Resume this task from the host-recorded exchanges without replaying completed mutations, then finish remaining work.';
export const FINAL_CALL_GUIDANCE =
  'Final call in budget: do not call tools. Report what was saved, anything uncertain, and what remains.';

export function helperContract(session: { chat: boolean }) {
  return [
    `Complete the user's Uimori task and reply in their language. Save requested edits directly; for review/preview/proposal requests, report findings without saving. Ask via helper_ask only when missing input materially changes the outcome. When CONFIRMATION_REQUIRED is returned, stop repeating that call and explain what needs confirmation; execute source.confirmedCalls with exact arguments and skip source.declinedCalls.${session.chat ? ` ${AUTHOR_NOTE_GUIDANCE}` : ''}`,
    `source carries 0-round context (${session.chat ? 'writing metadata/latestScene/latestFailure, selection, outline, ' : ''}active editor overview/focusedValue/diagnostics, @ references, usageDate) — use it directly instead of re-reading.`,
    'Edit saved resources with expectedRevision CAS preserving unrelated fields (if editor.hasUnsavedInput is true, saves target the stored revision without overwriting the open draft). Verify Risu code (CBS/Lua/triggers/regex/toggles) with code_check and consult guide_read (BOT-CRAFT, CBS-REFERENCE, RISU-LUA-API, RISU-RUNTIME-INTEROP, RISU-PRESET-FIELDS, STORY-UI-REFERENCE) for Uimori/Risu-specific syntax.',
    'Before authoring or fixing Story UI blocks, load guide_read name=STORY-UI-REFERENCE (limit=20000). Use Markdown for ordinary replies; use <a2ui> only for Story UI previews or charts/graphs.',
    `${session.chat ? 'For original-work questions, respect the configured edition and spoiler boundary. ' : ''}Cite web sources only when returned by search. Finish within controls.helperCallsRemaining.`,
    'Report outcomes clearly for a reader who did not see tool calls, naming titles over internal IDs.',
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
      request.stable.contract +
      '\noutputTokenBudget is a soft capacity budget, not a requested response length. Do not expand the answer to fill it.',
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
  const writing = task.snapshot.writing;
  const webSearch = helperWebSearchCapability(target.connection.protocol, target.modelId);
  const review = task.snapshot.outline?.target.purpose === 'review';
  return helperAttachmentPrompt(
    {
      role: 'helper',
      ...modelRequestFields(target),
      generation: helperGenerationFromModel(target, target.connection.protocol),
      contextBudget: contextBudgetForModel(target),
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
            ? `\nVoice for your replies to the user. It shapes explanations and conversation only; saved drafts, artifacts, lore, notes, summaries, prompts, translations, code and tool arguments keep the style their own task requires:\n${task.snapshot.persona}`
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
                      ? 'These reads returned successfully before host compaction in this task. Their bodies are represented by the summary, while the listed arguments and returned metadata stay exact. Use the recorded progress to resume the remaining work.'
                      : 'An earlier task for this request stopped before it finished. completedToolHistory holds its exchanges; reads listed here were summarized before it stopped. Use the recorded progress to resume the remaining work.',
                },
              }
            : {}),
          ...(completedToolHistory.length
            ? {
                completedToolHistory: {
                  kind: 'host-completed-tool-history',
                  events: completedToolHistory,
                  guidance: `Exact recorded helper exchanges from ${task.snapshot.resume ? 'this task and the stopped task it resumes' : 'this task'}, not pending tool calls. Preserve their operation IDs, revisions and results; never repeat a successfully completed mutation.`,
                },
              }
            : {}),
          editor: helperEditorOrientation(task.snapshot.editor),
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
                  task.snapshot.references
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
