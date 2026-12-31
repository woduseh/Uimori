import { canAcceptPartialRun, sanitizePartialStoryText } from '../../core/partial-run-recovery.js';
import { canRecoverMainJudgment } from '../../core/main-judgment-recovery.js';
import type { Run, Source } from '../../core/types.js';
import { AppError } from '../app-errors.js';
import { HttpError } from '../request-validation.js';
import { nativeRisuSessionKey } from '../risu/risu-native-context.js';
import { prepareNativeRisuOutput, prepareNativeRisuRun } from '../risu/risu-native-run.js';
import { disposeNativeRisuSession } from '../risu/risu-native-runtime.js';
import type { Store } from '../store.js';
import { normalizeStoryUiOutput } from '../story/story-ui.js';
import { storyUiAssetResolver, storyUiImageUrlGuard } from '../story/story-ui-assets.js';
import { restorePartialAcceptSnapshot } from './reservation-snapshot.js';

export async function acceptPartialRun(
  store: Store,
  runId: string,
  signal?: AbortSignal
): Promise<{
  run: Run;
  source: Source;
  replacedSourceId?: string;
  acceptedJudgmentCandidate: boolean;
}> {
  const initial = store.run(runId);
  if (!canAcceptPartialRun(initial)) throw new AppError(409, 'RUN_ACCEPT_PARTIAL_UNAVAILABLE');
  const chat = store.chat(initial.chatId);
  const replacement = initial.snapshot.replacement;
  if (
    chat.headRevision !== (replacement?.sourceRevision ?? initial.parentRevision) ||
    (replacement && store.source(replacement.sourceRevision).hash !== replacement.sourceHash)
  )
    throw new AppError(409, 'REVISION_CONFLICT');
  if (
    store.db
      .prepare("SELECT 1 FROM runs WHERE chat_id=? AND status IN ('queued','running')")
      .get(initial.chatId)
  )
    throw new HttpError(409, 'A run already owns this head');

  const acceptedJudgmentCandidate = canRecoverMainJudgment(initial);
  const candidate = acceptedJudgmentCandidate
    ? initial.partialText!
    : sanitizePartialStoryText(initial.partialText!);

  // A complete response already has the frozen inputs and pre-generation script state.
  const restored = acceptedJudgmentCandidate
    ? initial.snapshot
    : restorePartialAcceptSnapshot(store, initial.snapshot);
  const sessionOwner = {};
  let prepared = restored;
  try {
    if (!acceptedJudgmentCandidate)
      prepared = await prepareNativeRisuRun(restored, { signal, sessionOwner });
    const nativeOutput = await prepareNativeRisuOutput(prepared, candidate, {
      signal,
      sessionOwner,
    });
    const authoredText = nativeOutput.nativeRisuExecution?.output?.text ?? candidate;
    const committedText =
      (prepared.settings?.storyUi ?? chat.settings.storyUi)
        ? normalizeStoryUiOutput(
            authoredText,
            storyUiAssetResolver(() => prepared),
            {
              isImageUrlAllowed: storyUiImageUrlGuard(() => prepared),
            }
          )
        : authoredText;
    if (!committedText.trim()) throw new AppError(409, 'POSTPROCESS_EMPTY_OUTPUT');

    const source = store.transaction(() =>
      store.completePartialRunInTransaction(runId, committedText, {
        ...(nativeOutput.nativeRisuExecution
          ? { nativeRisuExecution: nativeOutput.nativeRisuExecution }
          : {}),
      })
    );
    return {
      run: store.run(runId),
      source,
      acceptedJudgmentCandidate,
      replacedSourceId: initial.snapshot.replacement?.sourceRevision,
    };
  } finally {
    disposeNativeRisuSession(nativeRisuSessionKey(prepared), sessionOwner);
  }
}
