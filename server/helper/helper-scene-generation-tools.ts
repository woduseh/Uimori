import { createHash } from 'node:crypto';
import { REQUEST_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { validateNarrativeReadScope, validateTurnDirection } from '../../core/narrative-ledger.js';
import type { Job, Run, RunSnapshot } from '../../core/types.js';
import { ValidationError } from '../../core/validation-error.js';
import { composerRunSnapshot } from '../chat/composer-run.js';
import { readVariableCheckpointState } from '../chat/scene-tree.js';
import { latestTranslation, requestTranslation } from '../chat/source-editing.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
import { HelperToolError, validationAppError } from '../app-errors.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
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
  receiptId: string,
  chatId: string,
  value: unknown,
  effects: HelperStoryEffects
): HelperStoryOutcome {
  const args = record(value);
  const currentChat = store.chat(chatId);
  fields(args, [
    'request',
    'expectedHeadRevision',
    'expectedSettingsRevision',
    'turnDirection',
    'readScope',
  ]);
  const validatedTurnDirection =
    args.turnDirection !== undefined
      ? (() => {
          try {
            return validateTurnDirection(args.turnDirection);
          } catch (error) {
            if (error instanceof ValidationError) throw validationAppError(error);
            throw error;
          }
        })()
      : undefined;
  const validatedReadScope =
    args.readScope !== undefined
      ? (() => {
          try {
            return validateNarrativeReadScope(args.readScope);
          } catch (error) {
            if (error instanceof ValidationError) throw validationAppError(error);
            throw error;
          }
        })()
      : undefined;
  const expectedRevision =
    args.expectedHeadRevision === undefined
      ? currentChat.headRevision
      : args.expectedHeadRevision === null
        ? null
        : text(args.expectedHeadRevision, 'head revision', 100);
  const expectedSettingsRevision =
    args.expectedSettingsRevision === undefined
      ? currentChat.settingsRevision
      : number(args.expectedSettingsRevision, 'settings revision');
  const command = {
    request: text(args.request, 'request', REQUEST_TEXT_MAX_CHARS),
    expectedRevision,
    expectedSettingsRevision,
    idempotencyKey: `helper:${createHash('sha256').update(receiptId).digest('hex')}`,
    ...(validatedTurnDirection !== undefined ? { turnDirection: validatedTurnDirection } : {}),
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
    const baseSnapshot = composerRunSnapshot(store, current, command.request);
    if (validatedReadScope !== undefined) {
      if (validatedReadScope.writeParentRevision !== current.headRevision) {
        throw new HelperToolError(
          409,
          'REVISION_CONFLICT',
          'readScope.writeParentRevision must match the current chat headRevision.'
        );
      }
      if (validatedReadScope.mode === 'present') {
        if (validatedReadScope.readThroughRevision !== current.headRevision) {
          throw new HelperToolError(
            409,
            'REVISION_CONFLICT',
            'Present readScope.readThroughRevision must match the current chat headRevision.'
          );
        }
      } else if (validatedReadScope.readThroughRevision !== null) {
        const anchorId = validatedReadScope.readThroughRevision;
        const onActiveChain = baseSnapshot.history.some((entry) => entry.revision === anchorId);
        if (!onActiveChain) {
          let inSameChat = false;
          try {
            inSameChat = store.sourceMetadata(anchorId).chatId === chatId;
          } catch {
            inSameChat = false;
          }
          if (inSameChat) {
            throw new HelperToolError(
              409,
              'FLASHBACK_ANCHOR_OFF_BRANCH',
              'Flashback readThroughRevision must be an ancestor on the active branch (switch branches first with story_edit action=branch_switch).'
            );
          }
          throw new HelperToolError(
            404,
            'READING_SCENE_NOT_FOUND',
            `Flashback anchor scene ${anchorId} was not found in this chat.`
          );
        }
      }
    }
    const resolvedFlashback =
      validatedReadScope?.mode === 'flashback'
        ? resolveFlashbackReadScope(store, chatId, {
            ...validatedReadScope,
            writeParentRevision: current.headRevision,
          })
        : undefined;
    const flashbackProfile =
      resolvedFlashback && baseSnapshot.profile
        ? {
            ...baseSnapshot.profile,
            variableState: readVariableCheckpointState(
              store,
              chatId,
              resolvedFlashback.readThroughRevision
            ),
          }
        : baseSnapshot.profile;
    const snapshot: RunSnapshot = {
      ...baseSnapshot,
      ...(resolvedFlashback
        ? {
            history: resolvedFlashback.history,
            readScope: resolvedFlashback.readScope,
            ...(flashbackProfile ? { profile: flashbackProfile } : {}),
          }
        : {}),
      ...(validatedTurnDirection !== undefined ? { turnDirection: validatedTurnDirection } : {}),
    };
    effects.requireRunModel(snapshot);
    return snapshot;
  });
  return {
    result: { runId: run.id, status: run.status, chatId },
    ...(created && run.status === 'queued' ? { started: { run } } : {}),
  };
}

export function translateHelperScene(
  store: Store,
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
  return {
    result: { jobId: job.id, status: job.status, sourceId, started },
    ...(started ? { started: { job } } : {}),
  };
}
