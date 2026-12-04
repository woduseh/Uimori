import { createHash, randomUUID } from 'node:crypto';
import { isSourceOnlyTranscript } from '../../core/authored-history.js';
import { validateSourceIdentity } from '../../core/auxiliary.js';
import type { AuxiliaryFailureDiagnostic } from '../../core/auxiliary-diagnostic.js';
import { failureLabel } from '../../core/failure-label.js';
import { canRecoverMainJudgment } from '../../core/main-judgment-recovery.js';
import { mainJudgmentThreshold } from '../../core/main-judgment-settings.js';
import type { PackageStartRef } from '../../core/package-start.js';
import type {
  ModelInput,
  RunSnapshot,
  ToolEvent,
  ToolEventTiming,
  Usage,
} from '../../core/types.js';
import { isWrittenIn } from '../../core/written-language.js';
import { AppError } from '../app-errors.js';
import {
  checkpointChatVariablesInTransaction,
  writeChatVariablesInTransaction,
} from '../chat/chat-variables.js';
import { captureNativeMessageChanges } from '../chat/native-message-changes.js';
import {
  captureSceneCheckpointInTransaction,
  ensureSceneCheckpointInTransaction,
} from '../chat/scene-tree.js';
import { requestTranslation } from '../chat/source-editing.js';
import type { Controls } from '../controls.js';
import { scheduleAutomaticIllustration } from '../illustration/illustrations.js';
import {
  imageCatalog,
  imageJobInput,
  translationImageSelection,
} from '../illustration/package-images.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { recoverableAnthropicBatchRun } from '../providers/anthropic-batch.js';
import { HttpError } from '../request-validation.js';
import type { Chat, Run, Source, Store } from '../store.js';
import { verifiedRunLoreReads } from '../story/lore-context.js';
import { retainCompletedLore } from '../story/lore-retention-state.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import { autoTranslationDefaults } from './auto-translation-defaults.js';
import { recordToolDiagnostic } from './execution-diagnostics.js';
import { releaseCompletedRunInputs } from './execution-retention.js';
import { releaseEndedSnapshot, settleSnapshot } from './execution-snapshot.js';
import { freezeReservationSnapshot } from './reservation-snapshot.js';
import { readRunState } from './run-projections.js';
import { retryRun as retryPersonalRun } from './run-retry.js';

export type RunCommand = {
  request: string;
  expectedRevision: string | null;
  expectedSourceHash?: string;
  expectedSettingsRevision: number;
  idempotencyKey: string;
  expectedProfileRevision?: number;
  sceneCommandId?: string;
  loreContextReset?: boolean;
  packageStart?: PackageStartRef;
  retryOf?: string;
  requestEdited?: boolean;
  requestImages?: { sha256: string; name: string }[];
  storyUiAction?: Omit<NonNullable<RunSnapshot['storyUiAction']>, 'roll'>;
};

type Row = Record<string, any>;
const json = (value: unknown) => JSON.stringify(value);
const parse = (value: any) => (value === null ? null : JSON.parse(String(value)));
const now = () => new Date().toISOString();

export class RunStore {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  get db() {
    return this.store.db;
  }
  create(
    chatId: string,
    command: RunCommand,
    snapshot: (chat: Chat) => RunSnapshot
  ): { run: Run; created: boolean } {
    return this.store.transaction(() =>
      this.store.createRunInTransaction(chatId, command, snapshot)
    );
  }
  assertAdmission(chatId: string, command: RunCommand): Chat {
    const chat = this.store.chat(chatId);
    if (chat.headRevision !== command.expectedRevision)
      throw new AppError(409, 'REVISION_CONFLICT');
    if (
      command.expectedSourceHash !== undefined &&
      (!chat.headRevision ||
        this.store.source(chat.headRevision).hash !== command.expectedSourceHash)
    )
      throw new AppError(409, 'REVISION_CONFLICT');
    if (chat.settingsRevision !== command.expectedSettingsRevision)
      throw new AppError(409, 'REVISION_CONFLICT');
    if (
      command.expectedProfileRevision !== undefined &&
      this.store.product.profile(chatId).revision !== command.expectedProfileRevision
    )
      throw new AppError(409, 'REVISION_CONFLICT');
    if (
      this.db
        .prepare("SELECT id FROM runs WHERE chat_id=? AND status IN ('queued','running')")
        .get(chatId)
    )
      throw new HttpError(409, 'A run already owns this head');
    return chat;
  }
  findByCommand(chatId: string, command: RunCommand): Run | undefined {
    const prior = this.db
      .prepare('SELECT id,command FROM runs WHERE chat_id=? AND request_key=?')
      .get(chatId, command.idempotencyKey) as Row | undefined;
    if (!prior) return undefined;
    if (prior.command !== this.commandIdentity(command))
      throw new HttpError(409, 'Idempotency key reused with different command');
    return this.get(prior.id);
  }
  private commandIdentity(command: RunCommand): string {
    return json({
      request: command.request,
      expectedRevision: command.expectedRevision,
      ...(command.expectedSourceHash !== undefined
        ? { expectedSourceHash: command.expectedSourceHash }
        : {}),
      expectedSettingsRevision: command.expectedSettingsRevision,
      expectedProfileRevision: command.expectedProfileRevision,
      ...(command.sceneCommandId ? { sceneCommandId: command.sceneCommandId } : {}),
      ...(command.packageStart ? { packageStart: command.packageStart } : {}),
      ...(command.loreContextReset ? { loreContextReset: true } : {}),
      ...(command.retryOf ? { retryOf: command.retryOf } : {}),
      ...(command.requestEdited ? { requestEdited: true } : {}),
      ...(command.requestImages?.length
        ? { requestImages: command.requestImages.map(({ sha256, name }) => ({ sha256, name })) }
        : {}),
      ...(command.storyUiAction ? { storyUiAction: command.storyUiAction } : {}),
    });
  }
  createInTransaction(
    chatId: string,
    command: RunCommand,
    snapshot: (chat: Chat) => RunSnapshot
  ): { run: Run; created: boolean } {
    if (command.loreContextReset !== undefined && typeof command.loreContextReset !== 'boolean')
      throw new HttpError(400, 'Invalid lore context reset');
    const prior = this.findByCommand(chatId, command);
    if (prior) return { run: prior, created: false };
    const canonical = this.commandIdentity(command);
    const chat = this.assertAdmission(chatId, command);
    const id = randomUUID();
    const time = now();
    const captured = snapshot(chat);
    const workspace = isSourceOnlyTranscript(captured) ? null : promptWorkspace(this.store);
    const base = {
      ...captured,
      settings: {
        ...captured.settings,
        autoTranslate:
          captured.settings.autoTranslate ?? autoTranslationDefaults(this.db).autoTranslate,
      },
      ...(workspace
        ? {
            mainJudgmentEnabled: workspace.mainJudgmentEnabled === true,
            mainJudgmentThreshold: mainJudgmentThreshold(workspace.mainJudgmentThreshold),
          }
        : {}),
      ...(command.loreContextReset ? { loreContextReset: true } : {}),
      executionClock: { iso: time, unix: Math.floor(Date.parse(time) / 1000) },
    };
    const authored =
      base.packageStart?.mode === 'authored' ||
      base.transcriptImport !== undefined ||
      base.nativeRisuAuthored !== undefined;
    const frozen = freezeReservationSnapshot(this.store, base, {
      purpose: authored ? 'authored' : 'run',
      runId: id,
      sceneCommandId: command.sceneCommandId,
      supersedesRunId: command.retryOf,
    });
    if (!authored) frozen.imageCatalog = imageCatalog(imageJobInput(this.store, frozen));
    const status = 'queued';
    this.db
      .prepare(
        'INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        id,
        chatId,
        frozen.replacement ? frozen.parentRevision : command.expectedRevision,
        status,
        command.request,
        json(frozen),
        command.idempotencyKey,
        canonical,
        time,
        time
      );
    if (command.sceneCommandId)
      this.store.story.bindCommandInTransaction(command.sceneCommandId, id);
    this.store.event(chatId, `run.${status}`, id);
    return { run: this.get(id), created: true };
  }
  retry(
    runId: string,
    key: string,
    validate?: (snapshot: RunSnapshot) => void,
    editedRequest?: string,
    mode?: 'replace' | 'copy'
  ) {
    return retryPersonalRun(this.store, runId, key, { request: editedRequest, validate, mode });
  }
  candidate(runId: string, key: string) {
    return retryPersonalRun(this.store, runId, key, { judgmentOnly: true });
  }
  get(id: string): Run {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as Row | undefined;
    if (!row) throw new HttpError(404, 'Run not found');
    const snapshot = parse(row.snapshot) as RunSnapshot;
    const calls = row.usage
      ? undefined
      : (this.db
          .prepare(
            "SELECT count(*) AS count FROM attempts WHERE run_id=? AND job_id IS NULL AND role!='title'"
          )
          .get(id) as Row | undefined);
    return {
      id: row.id,
      chatId: row.chat_id,
      parentRevision: row.parent_revision,
      settingsRevision: snapshot.settingsRevision,
      status: row.status,
      request: row.request,
      snapshot,
      sourceRevision: row.source_revision,
      error: row.error,
      usage: parse(row.usage) ?? {
        modelCalls: calls?.count ?? 0,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
      },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      partialText: row.partial_text ?? '',
      inputs: (
        this.db
          .prepare('SELECT input FROM model_inputs WHERE run_id=? ORDER BY seq')
          .all(id) as Row[]
      ).map((r) => parse(r.input)),
      toolEvents: (
        this.db
          .prepare('SELECT event FROM tool_events WHERE run_id=? ORDER BY seq')
          .all(id) as Row[]
      ).map((r) => parse(r.event)),
    };
  }
  listForChat(chatId: string): Run[] {
    return (
      this.db
        .prepare('SELECT id FROM runs WHERE chat_id=? ORDER BY created_at,id')
        .all(chatId) as Row[]
    ).map((row) => this.get(row.id));
  }
  start(id: string) {
    return this.store.transaction(() => {
      const run = readRunState(this.store, id);
      if (run.status !== 'queued') return false;
      this.db.prepare("UPDATE runs SET status='running',updated_at=? WHERE id=?").run(now(), id);
      this.store.event(run.chatId, 'run.running', id);
      return true;
    });
  }
  input(id: string, input: ModelInput) {
    this.db.prepare('INSERT INTO model_inputs(run_id,input) VALUES(?,?)').run(id, json(input));
  }
  tool(id: string, event: ToolEvent, timing?: ToolEventTiming) {
    this.store.transaction(() => {
      this.db.prepare('INSERT INTO tool_events(run_id,event) VALUES(?,?)').run(id, json(event));
      recordToolDiagnostic(
        this.db,
        {
          kind: 'run',
          id,
          origin: event.name === 'agents.read' ? 'advisor' : 'writer',
        },
        event,
        timing
      );
    });
  }
  stageOutput(id: string, output: string): void {
    if (typeof output !== 'string') throw new HttpError(400, 'Invalid run output');
    this.store.transaction(() => {
      const row = this.db
        .prepare('SELECT chat_id,status,partial_text FROM runs WHERE id=?')
        .get(id) as Row | undefined;
      if (!row) throw new HttpError(404, 'Run not found');
      if (row.status !== 'running') throw new HttpError(409, 'Run no longer owns output');
      if (row.partial_text !== null) {
        if (row.partial_text !== output) throw new HttpError(409, 'Run output is already staged');
        return;
      }
      this.db
        .prepare('UPDATE runs SET partial_text=?,updated_at=? WHERE id=?')
        .run(output, now(), id);
      this.store.event(row.chat_id, 'run.output.staged', id);
    });
  }
  finish(
    id: string,
    status: 'failed' | 'cancelled' | 'interrupted' | 'refused' | 'partial',
    error: string,
    partialText?: string,
    usage?: Usage,
    options: { notify?: boolean; failureLabel?: string } = {}
  ) {
    return this.store.transaction(() => {
      const run = readRunState(this.store, id);
      if (!['queued', 'running'].includes(run.status)) return this.get(id);
      this.db
        .prepare(
          'UPDATE runs SET status=?,error=?,partial_text=COALESCE(?,partial_text),usage=COALESCE(?,usage),updated_at=? WHERE id=?'
        )
        .run(
          status,
          error,
          partialText === undefined ? null : partialText,
          usage ? json(usage) : null,
          now(),
          id
        );
      this.store.story.finishCommandInTransaction(
        id,
        status === 'cancelled' ? 'cancelled' : 'failed'
      );
      this.store.event(run.chatId, `run.${status}`, id, options);
      const ended = this.store.releaseEndedRunInTransaction(id);
      if (!options.failureLabel) return ended;
      this.db
        .prepare("UPDATE runs SET snapshot=json_set(snapshot,'$.failureLabel',?) WHERE id=?")
        .run(options.failureLabel, id);
      return this.get(id);
    });
  }
  releaseEndedInTransaction(id: string): Run {
    const run = this.get(id);
    if (
      ['queued', 'running', 'completed'].includes(run.status) ||
      run.snapshot.settled ||
      canRecoverMainJudgment(run)
    )
      return run;
    const snapshot = releaseEndedSnapshot(run.snapshot);
    this.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(json(snapshot), id);
    return { ...run, snapshot };
  }
  settleCancelledUsage(id: string, usage: Usage): Run {
    return this.store.transaction(() => {
      const run = readRunState(this.store, id);
      const changed = this.db
        .prepare(
          "UPDATE runs SET usage=?,updated_at=? WHERE id=? AND status='cancelled' AND usage IS NULL"
        )
        .run(json(usage), now(), id);
      if (changed.changes) this.store.event(run.chatId, 'run.usage', id);
      return this.get(id);
    });
  }
  complete(id: string, text: string, usage: Usage, controls?: Controls): Source {
    return this.store.transaction(() =>
      this.store.completeRunInTransaction(id, text, usage, controls)
    );
  }
  completeInTransaction(id: string, text: string, usage: Usage, controls?: Controls): Source {
    const run = this.get(id);
    if (run.status !== 'running') throw new HttpError(409, 'Run no longer owns completion');
    const chat = this.store.chat(run.chatId);
    const replacement = run.snapshot.replacement;
    if (
      chat.headRevision !== (replacement?.sourceRevision ?? run.parentRevision) ||
      (replacement && this.store.source(replacement.sourceRevision).hash !== replacement.sourceHash)
    )
      throw new AppError(409, 'REVISION_CONFLICT');
    const action = run.snapshot.storyUiAction;
    if (action) {
      const parent = this.store.sourceMetadata(action.sourceRevision);
      if (
        run.parentRevision !== parent.id ||
        parent.chatId !== chat.id ||
        parent.hash !== action.sourceHash
      )
        throw new AppError(409, 'STORY_UI_STALE_SOURCE');
    }
    const source: Source = {
      id: randomUUID(),
      runId: id,
      chatId: run.chatId,
      parentRevision: run.parentRevision,
      text,
      hash: createHash('sha256').update(text).digest('hex'),
      createdAt: now(),
    };
    validateSourceIdentity(source);
    if (run.parentRevision) {
      ensureSceneCheckpointInTransaction(this.store, source.chatId, run.parentRevision);
    }
    const native = run.snapshot.nativeRisuExecution;
    if (native || replacement)
      writeChatVariablesInTransaction(
        this.store,
        run.chatId,
        {
          expectedRevision:
            native?.beforeVariableRevision ?? run.snapshot.profile?.variableState?.revision ?? 0,
          expectedSourceHash: chat.headRevision ? this.store.source(chat.headRevision).hash : null,
          idempotencyKey: `native-run:${run.id}`,
          values:
            native?.output?.variables ??
            native?.variables ??
            run.snapshot.profile?.variableState?.values ??
            {},
        },
        false
      );
    this.db
      .prepare('INSERT INTO sources VALUES(?,?,?,?,?,?,?)')
      .run(
        source.id,
        source.chatId,
        id,
        source.parentRevision,
        source.text,
        source.hash,
        source.createdAt
      );
    this.db
      .prepare(
        "UPDATE runs SET status='completed',source_revision=?,partial_text=NULL,usage=?,updated_at=? WHERE id=?"
      )
      .run(source.id, json(usage), now(), id);
    controls?.fail('source-transaction', run.chatId);
    this.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(source.id, source.chatId);
    if (replacement) {
      this.db
        .prepare(`UPDATE context_heads SET revision=revision+1,checkpoint_id=NULL
        WHERE chat_id=? AND EXISTS (SELECT 1 FROM context_checkpoints c
          WHERE c.id=context_heads.checkpoint_id AND (
            EXISTS (SELECT 1 FROM json_each(c.plan,'$.compacted') item WHERE json_extract(item.value,'$.revision')=?)
            OR EXISTS (SELECT 1 FROM json_each(c.plan,'$.recentSourceRevisions') item WHERE item.value=?)
          ))`)
        .run(source.chatId, replacement.sourceRevision, replacement.sourceRevision);
      for (const table of ['jobs', 'illustration_jobs']) {
        const cancelled = this.db
          .prepare(
            `SELECT id FROM ${table} WHERE source_revision=? AND status IN ('queued','running')`
          )
          .all(replacement.sourceRevision);
        this.db
          .prepare(
            `UPDATE ${table} SET status='cancelled',generation=generation+1,owner=NULL,updated_at=? WHERE source_revision=? AND status IN ('queued','running')`
          )
          .run(now(), replacement.sourceRevision);
        for (const job of cancelled)
          this.store.event(
            source.chatId,
            table === 'jobs' ? 'job.cancelled' : 'illustration.cancelled',
            String(job.id)
          );
      }
    }
    if (
      !run.snapshot.packageStart &&
      !run.snapshot.transcriptImport &&
      !run.snapshot.nativeRisuAuthored
    ) {
      this.store.story.reserveSourceInTransaction(source, run);
      this.store.outline.linkFocusSource(source, run.snapshot.outline);
      scheduleAutomaticIllustration(this.store, source);
    }
    checkpointChatVariablesInTransaction(this.store, source.id, source.chatId);
    retainCompletedLore(
      this.store,
      run,
      source,
      verifiedRunLoreReads(this.store, { ...run, status: 'completed', sourceRevision: source.id })
    );
    captureSceneCheckpointInTransaction(this.store, source.chatId, source.id);
    let translationPlacesImages = false;
    const { translationLanguage } = autoTranslationDefaults(this.db);
    if (
      run.snapshot.settings.autoTranslate === true &&
      !run.snapshot.packageStart &&
      !run.snapshot.transcriptImport &&
      !run.snapshot.nativeRisuAuthored &&
      !run.snapshot.executionPurpose &&
      !(translationLanguage && isWrittenIn(source.text, translationLanguage))
    ) {
      try {
        translationPlacesImages = !!translationImageSelection(
          requestTranslation(this.store, source.id, false, undefined, id)
        );
      } catch (error) {
        const jobId = randomUUID();
        const time = now();
        const code = 'AUTO_TRANSLATION_PREPARE_FAILED';
        const failureDiagnostic: AuxiliaryFailureDiagnostic = {
          stage: 'preparation',
          code,
          failureLabel:
            error instanceof HttpError
              ? failureLabel(error)
              : reportUnexpectedFailure('auto-translation.prepare', error),
        };
        this.db
          .prepare(
            "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,input,error,created_at,updated_at) VALUES(?,?,?,?,'translation','failed',?,?,?,?)"
          )
          .run(
            jobId,
            source.chatId,
            source.id,
            source.hash,
            json({ autoTranslateRunId: id, failureDiagnostic }),
            code,
            time,
            time
          );
        this.store.event(source.chatId, 'job.failed', jobId);
      }
    }
    if (
      run.snapshot.packageStart?.mode !== 'authored' &&
      !run.snapshot.transcriptImport &&
      !run.snapshot.nativeRisuAuthored &&
      run.snapshot.profile?.image &&
      !translationPlacesImages
    ) {
      const imageInput = imageJobInput(this.store, run.snapshot);
      if (imageInput.imageCatalog.entries.length) {
        const jobId = randomUUID();
        const time = now();
        this.db
          .prepare(
            "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,input,created_at,updated_at) VALUES(?,?,?,?,'image','queued',?,?,?)"
          )
          .run(
            jobId,
            source.chatId,
            source.id,
            source.hash,
            json({
              ...imageInput,
              imageTarget: { mode: 'original', textHash: source.hash },
            }),
            time,
            time
          );
        this.store.event(source.chatId, 'job.queued', jobId);
      }
    }
    this.store.event(source.chatId, 'source.ready', source.id);
    this.store.event(source.chatId, 'run.completed', id);
    this.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(
      json({
        ...settleSnapshot(run.snapshot),
        messageChanges: captureNativeMessageChanges(this.store, run.snapshot, source),
      }),
      id
    );
    releaseCompletedRunInputs(this.db, id);
    return source;
  }
  recoverInTransaction(): string[] {
    if (!this.db.isTransaction) throw new Error('TRANSACTION_REQUIRED');
    const resumed: string[] = [];
    for (const run of this.db
      .prepare("SELECT id,chat_id AS chatId FROM runs WHERE status IN ('queued','running')")
      .all() as { id: string; chatId: string }[]) {
      if (recoverableAnthropicBatchRun(this.store, run.id)) {
        this.db
          .prepare("UPDATE runs SET status='queued',error=NULL,updated_at=? WHERE id=?")
          .run(now(), run.id);
        this.store.event(run.chatId, 'run.queued', run.id);
        resumed.push(run.id);
        continue;
      }
      this.db
        .prepare("UPDATE runs SET status='interrupted',error=?,updated_at=? WHERE id=?")
        .run('Server stopped; generation was not automatically replayed', now(), run.id);
      this.store.story.finishCommandInTransaction(run.id, 'failed');
      this.store.releaseEndedRunInTransaction(run.id);
      this.store.event(run.chatId, 'run.interrupted', run.id);
    }
    return resumed;
  }
}
