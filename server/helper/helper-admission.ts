import { createHash } from 'node:crypto';
import { contextBudgetForModel } from '../../core/context-budget.js';
import {
  HELPER_TASK_LIMITS,
  type HelperEditor,
  type HelperReferencePointer,
  type HelperSelection,
} from '../../core/helper.js';
import type { OutlineTarget } from '../../core/outline.js';
import { workspaceModelRef } from '../../core/product.js';
import { assertProviderFileSupport } from '../../core/provider-file-reference.js';
import { assertProviderImageSupport } from '../../core/provider-image-reference.js';
import type { RequestFileUpload } from '../../core/request-files.js';
import type { RequestImageUpload } from '../../core/request-images.js';
import { editableResource } from '../../core/resource-editing.js';
import { sourceHash } from '../../core/source-history.js';
import { DEFAULT_SUMMARY_LENGTH } from '../../core/summary-length.js';
import { AppError } from '../app-errors.js';
import {
  assertRequestFiles,
  prepareRequestFiles,
  releaseRequestFileUploads,
  storeRequestFiles,
  type PreparedRequestFiles,
} from '../execution/request-files.js';
import {
  assertRequestImages,
  prepareRequestImages,
  releaseRequestImageUploads,
  storeRequestImages,
  type PreparedRequestImages,
} from '../execution/request-images.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { readResource } from '../library/resource-service.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import { agentPermissions } from './agent-permissions.js';
import { helperAttachmentPrompt } from './helper-attachment-prompt.js';
import type { HelperAttachments } from './helper-attachments.js';
import { resolveHelperConfirmations, resolveHelperDeclines } from './helper-confirmations.js';
import { helperHistoryForContext, helperRequestContext } from './helper-context.js';
import { helperChatOrientation } from './helper-orientation.js';
import { validateHelperReferences } from './helper-references.js';
import { helperWritingSnapshot } from './helper-request-builder.js';
import { recordedHelperExchanges } from './helper-resume.js';
import { helperSceneEditTarget } from './helper-scene-tools.js';
import type { HelperWorkspace } from './helper-workspace.js';

export type HelperAttachmentAdmission = HelperAttachments & {
  receipt?: {
    images: { sha256: string; name: string }[];
    files: { sha256: string; name: string }[];
  };
  preparedImages?: PreparedRequestImages;
  preparedFiles?: PreparedRequestFiles;
};

export type HelperRequestOptions = {
  confirmations?: string[];
  declinedConfirmations?: string[];
  references?: HelperReferencePointer[];
  resume?: boolean;
};

function retryRequest(workspace: HelperWorkspace, request: string, retryOf?: string): string {
  if (!retryOf || request !== workspace.task(retryOf).request) return request;
  return [
    request,
    ...workspace
      .instructions(retryOf)
      .filter((item) => item.status === 'delivered')
      .map((item) => `Additional user instruction:\n${item.text}`),
  ].join('\n\n');
}

export async function enqueueHelperTaskWithAttachments(
  store: Store,
  workspace: HelperWorkspace,
  pump: () => void,
  conversationId: string,
  requestKey: string,
  request: string,
  editor?: HelperEditor,
  selection?: HelperSelection,
  retryOf?: string,
  outlineTarget?: OutlineTarget,
  uploads: { images?: RequestImageUpload[]; files?: RequestFileUpload[] } = {},
  start = true,
  options: HelperRequestOptions = {}
) {
  const images = uploads.images ?? [],
    files = uploads.files ?? [];
  const receipt =
    images.length || files.length
      ? {
          images: images.map(({ sha256, name }) => ({ sha256, name })),
          files: files.map(({ sha256, name }) => ({ sha256, name })),
        }
      : undefined;
  if (
    workspace.existing(
      conversationId,
      requestKey,
      retryRequest(workspace, request, retryOf),
      retryOf
    )
  )
    return enqueueHelperTask(
      store,
      workspace,
      pump,
      conversationId,
      requestKey,
      request,
      editor,
      selection,
      retryOf,
      outlineTarget,
      start,
      { receipt },
      options
    );
  if (retryOf && receipt) throw new HttpError(409, 'HELPER_RETRY_ATTACHMENTS_CHANGED');
  if (!receipt)
    return enqueueHelperTask(
      store,
      workspace,
      pump,
      conversationId,
      requestKey,
      request,
      editor,
      selection,
      retryOf,
      outlineTarget,
      start,
      undefined,
      options
    );
  const preparedImages = await prepareRequestImages(store, images);
  if (
    workspace.existing(
      conversationId,
      requestKey,
      retryRequest(workspace, request, retryOf),
      retryOf
    )
  )
    return enqueueHelperTask(
      store,
      workspace,
      pump,
      conversationId,
      requestKey,
      request,
      editor,
      selection,
      retryOf,
      outlineTarget,
      start,
      { receipt },
      options
    );
  const preparedFiles = prepareRequestFiles(store, files);
  const task = enqueueHelperTask(
    store,
    workspace,
    pump,
    conversationId,
    requestKey,
    request,
    editor,
    selection,
    retryOf,
    outlineTarget,
    false,
    {
      receipt,
      images: preparedImages.images,
      files: preparedFiles.files,
      preparedImages,
      preparedFiles,
    },
    options
  );
  releaseRequestImageUploads(store, images);
  releaseRequestFileUploads(store, files);
  if (start) pump();
  return task;
}

export function enqueueHelperTask(
  store: Store,
  workspace: HelperWorkspace,
  pump: () => void,
  conversationId: string,
  requestKey: string,
  request: string,
  editor?: HelperEditor,
  selection?: HelperSelection,
  retryOf?: string,
  outlineTarget?: OutlineTarget,
  start = true,
  admission?: HelperAttachmentAdmission,
  options: HelperRequestOptions = {}
) {
  request = retryRequest(workspace, request, retryOf);
  if (retryOf && !outlineTarget) outlineTarget = workspace.task(retryOf).snapshot.outlineTarget;
  const inherited = retryOf ? workspace.task(retryOf).snapshot.confirmations : undefined;
  const confirmations = [
    ...new Set(options.confirmations ?? inherited?.map((call) => call.id) ?? []),
  ].sort();
  const declined = retryOf
    ? []
    : [...new Set(options.declinedConfirmations ?? [])]
        .filter((id) => !confirmations.includes(id))
        .sort();
  const references =
    options.references ?? (retryOf ? workspace.task(retryOf).snapshot.references : undefined);
  const resume = options.resume === true;
  if (resume && !retryOf) throw new AppError(400, 'HELPER_RESUME_UNAVAILABLE');
  const requestFingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        request,
        retryOf,
        ...(resume ? { resume } : {}),
        editor,
        selection,
        outlineTarget,
        ...(references?.length ? { references } : {}),
        ...(confirmations.length ? { confirmations } : {}),
        ...(declined.length ? { declined } : {}),
        ...(admission?.receipt ? { attachments: admission.receipt } : {}),
      })
    )
    .digest('hex');
  const prior = workspace.existing(conversationId, requestKey, request, retryOf);
  if (prior) {
    if (
      prior.snapshot.requestFingerprint &&
      prior.snapshot.requestFingerprint !== requestFingerprint
    )
      throw new HttpError(409, 'Request key was used with a different request');
    const recorded = prior.snapshot.outline?.target ?? prior.snapshot.outlineTarget;
    if (JSON.stringify(recorded ?? null) !== JSON.stringify(outlineTarget ?? null))
      throw new HttpError(409, 'Request key was used with a different outline target');
    return prior;
  }
  if (retryOf) {
    workspace.assertRetryVisible(retryOf);
    const previous = workspace.task(retryOf);
    if (previous.conversationId !== conversationId)
      throw new HttpError(403, 'Retry target belongs to another conversation');
    if (previous.snapshot.invalidatedBySceneDeletion)
      throw new AppError(409, 'SCENE_DELETED_RETRY_UNAVAILABLE');
    if (resume) {
      if (!previous.resumable || !recordedHelperExchanges(store.db, retryOf))
        throw new AppError(409, 'HELPER_RESUME_UNAVAILABLE');
    } else if (previous.completedEffects?.count)
      throw new AppError(409, 'HELPER_EFFECTS_ALREADY_COMMITTED');
    editor ??= previous.snapshot.editor;
    selection ??= previous.snapshot.selection;
    outlineTarget ??= previous.snapshot.outline?.target ?? previous.snapshot.outlineTarget;
    admission = {
      ...admission,
      images: previous.snapshot.images,
      files: previous.snapshot.files,
    };
  }
  const conversation = workspace.conversation(conversationId),
    prompts = promptWorkspace(store);
  const helperModel = workspaceModelRef(prompts, 'helper');
  const contextModel = workspaceModelRef(prompts, 'context');
  if (!helperModel) throw new AppError(409, 'MODEL_REQUIRED', { role: 'helper' });
  const model = store.product.modelSnapshot(helperModel.id, 'helper');
  const scope = conversation.scope;
  if (selection) {
    if (scope.kind !== 'chat') throw new HttpError(403, 'SELECTION_OUTSIDE_SCOPE');
    const source = store
      .history(store.chat(scope.chatId).headRevision)
      .find((item) => item.revision === selection.sourceId);
    if (!source || (source.contentHash ?? sourceHash(source.text)) !== selection.sourceHash)
      throw new AppError(409, 'HELPER_SELECTION_STALE');
  }
  if (outlineTarget && scope.kind !== 'chat') throw new HttpError(403, 'OUTLINE_OUTSIDE_SCOPE');
  const validatedReferences = references?.length
    ? validateHelperReferences(store, scope, references)
    : undefined;
  const outline =
    outlineTarget && scope.kind === 'chat'
      ? store.outline.helperContext(
          scope.chatId,
          outlineTarget,
          contextBudgetForModel(model).inputTokenLimit
        )
      : undefined;
  const { history, context } = helperRequestContext(store, conversationId, retryOf);
  if (!request.trim() && !admission?.images?.length && !admission?.files?.length)
    throw new HttpError(400, 'HELPER_REQUEST_EMPTY');
  const attached = helperAttachmentPrompt(
    {
      role: 'helper',
      modelId: model.modelId,
      stable: { contract: '', tools: [] },
      input: { task: request, controls: {} },
    },
    helperHistoryForContext(store, history, context).history,
    admission ?? {},
    requestKey
  );
  try {
    assertProviderFileSupport(attached, model.connection.protocol);
    assertProviderImageSupport(attached, model.connection.protocol);
  } catch (cause) {
    throw new HttpError(
      400,
      cause instanceof Error ? cause.message : 'ATTACHMENT_INPUT_UNSUPPORTED'
    );
  }
  const task = store.transaction(() => {
    if (admission?.preparedImages) storeRequestImages(store, admission.preparedImages);
    if (admission?.preparedFiles) storeRequestFiles(store, admission.preparedFiles);
    if (admission?.images?.length) assertRequestImages(store, admission.images);
    if (admission?.files?.length) assertRequestFiles(store, admission.files);
    if (editor) {
      const source = editor.source ?? (editor.model === undefined ? 'saved' : 'unsaved');
      if (source === 'saved' && editor.model === undefined) {
        if (!editor.targetId || editor.revision === null)
          throw new HttpError(400, 'A saved editor needs its resource ID and revision');
        const saved = readResource(store, editor.kind, editor.targetId);
        if (saved.revision !== editor.revision) throw new AppError(409, 'REVISION_CONFLICT');
        editor = { ...editor, source, model: editableResource(editor.kind, saved) };
      } else editor = structuredClone({ ...editor, source });
    }
    const confirmedCalls =
      inherited ?? resolveHelperConfirmations(store, conversationId, confirmations);
    const retried = retryOf ? workspace.task(retryOf).snapshot : undefined;
    const declinedCalls = retried
      ? retried.declinedCalls
      : resolveHelperDeclines(store, conversationId, declined);
    const writing = scope.kind === 'chat' ? helperWritingSnapshot(store, scope.chatId) : undefined;
    return workspace.enqueue(conversationId, requestKey, request, {
      requestFingerprint,
      ...(confirmedCalls.length ? { confirmations: confirmedCalls } : {}),
      ...(declinedCalls?.length ? { declinedCalls } : {}),
      ...(agentPermissions(store.db).helperConfirmPaidGeneration
        ? { confirmPaidGeneration: true as const }
        : {}),
      ...(admission?.images?.length ? { images: structuredClone(admission.images) } : {}),
      ...(admission?.files?.length ? { files: structuredClone(admission.files) } : {}),
      ...(retryOf ? { retryOf } : {}),
      ...(resume ? { resume: true as const } : {}),
      scope,
      model,
      taskTimeoutMinutes: prompts.helperTaskTimeoutMinutes,
      summaryLength: structuredClone(prompts.summaryLength ?? DEFAULT_SUMMARY_LENGTH),
      history,
      context,
      persona: conversation.persona,
      ...(contextModel
        ? {
            contextModel: store.product.modelSnapshot(contextModel.id, 'context', false),
          }
        : {}),
      ...(writing && scope.kind === 'chat'
        ? { writing, orientation: helperChatOrientation(store, scope.chatId, writing) }
        : {}),
      ...(editor ? { editor } : {}),
      ...(selection && scope.kind === 'chat'
        ? {
            selection,
            selectionTarget: helperSceneEditTarget(store, scope.chatId, selection.sourceId),
          }
        : {}),
      ...(outline ? { outline, outlineTarget: outline.target } : {}),
      ...(validatedReferences?.length ? { references: validatedReferences } : {}),
      limits: { ...HELPER_TASK_LIMITS },
    });
  });
  if (start) pump();
  return task;
}
