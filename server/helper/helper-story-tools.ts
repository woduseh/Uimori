import { createHash } from 'node:crypto';
import { REQUEST_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import type { HelperTask } from '../../core/helper.js';
import type { Job, Run, RunSnapshot } from '../../core/types.js';
import { composerRunSnapshot } from '../chat/composer-run.js';
import { recordHelperTaskResult } from './helper-task-results.js';
import type { HelperWorkspace } from './helper-workspace.js';
import { HelperToolError } from '../app-errors.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import { latestTranslation, requestTranslation } from '../chat/source-editing.js';
import type { Store } from '../store.js';

export type HelperStoryEffects = {
  requireRunModel: (snapshot: RunSnapshot) => void;
  requireTranslationModel: (jobId: string) => void;
};

export type HelperStoryOutcome = {
  result: Record<string, unknown>;
  started?: { run: Run } | { job: Job };
};

export function requestHelperScene(
  store: Store,
  workspace: HelperWorkspace,
  task: Pick<HelperTask, 'id' | 'conversationId'>,
  receiptId: string,
  chatId: string,
  value: unknown,
  effects: HelperStoryEffects
): HelperStoryOutcome {
  const args = record(value);
  const chat = store.chat(chatId);
  fields(args, ['request', 'expectedHeadRevision', 'expectedSettingsRevision']);
  const command = {
    request: text(args.request, 'request', REQUEST_TEXT_MAX_CHARS),
    expectedRevision:
      args.expectedHeadRevision === null
        ? null
        : text(args.expectedHeadRevision, 'head revision', 100),
    expectedSettingsRevision: number(args.expectedSettingsRevision, 'settings revision'),
    idempotencyKey: `helper:${createHash('sha256').update(receiptId).digest('hex')}`,
  };
  if (
    !store.findRunByCommand(chatId, command) &&
    store.db
      .prepare("SELECT 1 FROM runs WHERE chat_id=? AND status IN ('queued','running')")
      .get(chatId)
  )
    throw new HelperToolError(
      409,
      'SCENE_REQUEST_BUSY',
      'Another request of this chat is queued or running. Tell the user instead of sending it again.'
    );
  const { run, created } = store.createRunInTransaction(chatId, command, (current) => {
    const snapshot = composerRunSnapshot(store, current, command.request);
    effects.requireRunModel(snapshot);
    return snapshot;
  });
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation: 'scene.request',
    requestedTargets: 1,
    targets: [{ kind: 'chat', id: chatId, title: chat.title, revision: run.settingsRevision }],
  });
  return {
    result: { runId: run.id, status: run.status, chatId },
    ...(created && run.status === 'queued' ? { started: { run } } : {}),
  };
}

export function translateHelperScene(
  store: Store,
  workspace: HelperWorkspace,
  task: Pick<HelperTask, 'id' | 'conversationId'>,
  receiptId: string,
  chatId: string,
  value: unknown,
  effects: HelperStoryEffects
): HelperStoryOutcome {
  const args = record(value);
  const chat = store.chat(chatId);
  fields(args, ['sourceId', 'retranslate']);
  const sourceId = text(args.sourceId, 'source ID', 100);
  if (args.retranslate !== undefined && typeof args.retranslate !== 'boolean')
    throw new HttpError(400, 'Invalid retranslate: expected a boolean');
  if (!store.history(chat.headRevision).some((item) => item.revision === sourceId))
    throw new HelperToolError(
      404,
      'SCENE_NOT_IN_CHAT',
      'Find the scene id with chat_manage action=read.'
    );
  const previous = latestTranslation(store, sourceId)?.id;
  const job = requestTranslation(
    store,
    sourceId,
    args.retranslate === true,
    effects.requireTranslationModel
  );
  const started = job.id !== previous;
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation: 'scene.translate',
    requestedTargets: 1,
    targets: started
      ? [
          {
            kind: 'translation',
            id: sourceId,
            chatId,
            title: chat.title,
            revision: job.revision ?? 0,
          },
        ]
      : [],
  });
  return {
    result: { jobId: job.id, status: job.status, sourceId, started },
    ...(started ? { started: { job } } : {}),
  };
}
