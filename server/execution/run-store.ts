import { createHash, randomUUID } from 'node:crypto';
import { isSourceOnlyTranscript } from '../../core/authored-history.js';
import { validateSourceIdentity } from '../../core/source-blocks.js';
import type { AuxiliaryFailureDiagnostic } from '../../core/auxiliary-diagnostic.js';
import { failureLabel } from '../../core/failure-label.js';
import { canRecoverMainJudgment } from '../../core/main-judgment-recovery.js';
import { canAcceptPartialRun } from '../../core/partial-run-recovery.js';
import { mainJudgmentThreshold } from '../../core/main-judgment-settings.js';
import {
  canonicalTurnDirection,
  validateTurnDirection,
  type TurnDirection,
} from '../../core/narrative-ledger.js';
import type { PackageStartRef } from '../../core/package-start.js';
import { ValidationError } from '../../core/validation-error.js';
import type { RunPayload } from '../../core/story-submission-machine.js';
import type {
  ModelInput,
  RunSnapshot,
  ToolEvent,
  ToolEventTiming,
  Usage,
} from '../../core/types.js';
import { isWrittenIn } from '../../core/written-language.js';
import type { WriterWritebackSubmission } from '../../core/writer-writeback.js';
import { AppError, validationAppError } from '../app-errors.js';
import { isAuthoredOpening } from '../chat/authored-opening.js';
import { writeChatVariablesInTransaction } from '../chat/chat-variables.js';
import { captureNativeMessageChanges } from '../chat/native-message-changes.js';
import {
  captureSceneCheckpointInTransaction,
  ensureSceneCheckpointInTransaction,
} from '../chat/scene-tree.js';
import { requestTranslation } from '../chat/source-editing.js';
import type { Controls } from '../controls.js';
import { scheduleAutomaticIllustration } from '../illustration/illustrations.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { recoverableBatchRun } from '../providers/provider-batch.js';
import { HttpError } from '../request-validation.js';
import type { Chat, Run, Source, Store } from '../store.js';
import { verifiedRunLoreReads } from '../story/lore-context.js';
import { retainCompletedLore } from '../story/lore-retention-state.js';
import { captureRunVisualReceipt } from '../story/story-ui-assets.js';
import { applyWriterWritebackInTransaction } from '../story/writer-writeback.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import { autoTranslationDefaults } from './auto-translation-defaults.js';
import { recordToolDiagnostic } from './execution-diagnostics.js';
import { releaseCompletedRunInputs } from './execution-retention.js';
import { releaseEndedSnapshot, settleSnapshot } from './execution-snapshot.js';
import { freezeReservationSnapshot, restorePartialAcceptSnapshot } from './reservation-snapshot.js';
import { readRunState } from './run-projections.js';
import { retryRun as retryPersonalRun } from './run-retry.js';

export type RunCommand = {
  request: string;
  expectedRevision: string | null;
  expectedSourceHash?: string;
  expectedSettingsRevision: number;
  idempotencyKey: string;
  expectedProfileRevision?: number;
  expectedQueueOptions?: RunPayload['expectedQueueOptions'];
  loreContextReset?: boolean;
  packageStart?: PackageStartRef;
  retryOf?: string;
  requestEdited?: boolean;
  requestImages?: { sha256: string; name: string }[];
  storyUiAction?: Omit<NonNullable<RunSnapshot['storyUiAction']>, 'roll'>;
  storyUiInputValues?: Record<string, unknown>;
  expectedNarrativeFrameRevision?: number;
  turnDirection?: TurnDirection;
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
    return this.store.transaction(() => this.createInTransaction(chatId, command, snapshot));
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
      command.expectedNarrativeFrameRevision !== undefined &&
      this.store.narrativeLedger.readFrameRevision(chatId) !==
        command.expectedNarrativeFrameRevision
    )
      throw new AppError(409, 'REVISION_CONFLICT');
    if (command.turnDirection !== undefined) {
      let validated: TurnDirection;
      try {
        validated = validateTurnDirection(command.turnDirection);
      } catch (error) {
        if (error instanceof ValidationError) throw validationAppError(error);
        throw error;
      }
      if (!command.retryOf) {
        this.store.narrativeLedger.assertTurnDirectionRefs(chat.botId, validated);
      }
    }
    if (
      this.store
        .stmt("SELECT id FROM runs WHERE chat_id=? AND status IN ('queued','running')")
        .get(chatId)
    )
      throw new HttpError(409, 'A run already owns this head');
    return chat;
  }
  findByCommand(chatId: string, command: RunCommand): Run | undefined {
    const prior = this.store
      .stmt('SELECT id,command FROM runs WHERE chat_id=? AND request_key=?')
      .get(chatId, command.idempotencyKey) as Row | undefined;
    if (!prior) return undefined;
    if (prior.command !== this.commandIdentity(command))
      throw new HttpError(409, 'Idempotency key reused with different command');
    return this.get(prior.id);
  }
  private normalizeTurnDirection(direction: TurnDirection): TurnDirection {
    try {
      return canonicalTurnDirection(validateTurnDirection(direction));
    } catch (error) {
      if (error instanceof ValidationError) throw validationAppError(error);
      throw error;
    }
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
      expectedQueueOptions: command.expectedQueueOptions,
      ...(command.packageStart ? { packageStart: command.packageStart } : {}),
      ...(command.loreContextReset ? { loreContextReset: true } : {}),
      ...(command.retryOf ? { retryOf: command.retryOf } : {}),
      ...(command.requestEdited ? { requestEdited: true } : {}),
      ...(command.requestImages?.length
        ? { requestImages: command.requestImages.map(({ sha256, name }) => ({ sha256, name })) }
        : {}),
      ...(command.storyUiAction ? { storyUiAction: command.storyUiAction } : {}),
      ...(command.storyUiInputValues !== undefined
        ? { storyUiInputValues: command.storyUiInputValues }
        : {}),
      ...(command.expectedNarrativeFrameRevision !== undefined
        ? { expectedNarrativeFrameRevision: command.expectedNarrativeFrameRevision }
        : {}),
      ...(command.turnDirection !== undefined
        ? { turnDirection: this.normalizeTurnDirection(command.turnDirection) }
        : {}),
    });
  }
  createInTransaction(
    chatId: string,
    command: RunCommand,
    snapshot: (chat: Chat) => RunSnapshot
  ): { run: Run; created: boolean } {
    this.store.assertInTransaction();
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
      ...(command.turnDirection !== undefined
        ? { turnDirection: this.normalizeTurnDirection(command.turnDirection) }
        : {}),
      executionClock: { iso: time, unix: Math.floor(Date.parse(time) / 1000) },
    };
    const authored =
      base.packageStart?.mode === 'authored' ||
      base.transcriptImport !== undefined ||
      base.nativeRisuAuthored !== undefined;
    const frozen = freezeReservationSnapshot(this.store, base, {
      purpose: authored ? 'authored' : 'run',
      runId: id,
      supersedesRunId: command.retryOf,
    });
    const expected = command.expectedQueueOptions;
    if (
      expected &&
      (command.expectedProfileRevision === undefined ||
        frozen.profile?.chatOptions?.revision !== expected.optionsRevision ||
        frozen.profile.promptWorkspaceRevision !== expected.workspaceRevision)
    )
      throw new AppError(409, 'REVISION_CONFLICT');
    const status = 'queued';
    this.store
      .stmt(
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
  private mapRow(
    row: Row,
    inputs: ModelInput[],
    toolEvents: ToolEvent[],
    unsettledModelCalls: number
  ): Run {
    const snapshot = parse(row.snapshot) as RunSnapshot;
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
        modelCalls: unsettledModelCalls,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
      },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      partialText: row.partial_text ?? '',
      inputs,
      toolEvents,
    };
  }
  get(id: string): Run {
    const row = this.store.stmt('SELECT * FROM runs WHERE id=?').get(id) as Row | undefined;
    if (!row) throw new HttpError(404, 'Run not found');
    const calls = row.usage
      ? 0
      : Number(
          (
            this.store
              .stmt(
                "SELECT count(*) AS count FROM attempts WHERE run_id=? AND job_id IS NULL AND role NOT IN ('title','bgm')"
              )
              .get(id) as Row | undefined
          )?.count ?? 0
        );
    const inputs = (
      this.store.stmt('SELECT input FROM model_inputs WHERE run_id=? ORDER BY seq').all(id) as Row[]
    ).map((r) => parse(r.input));
    const toolEvents = (
      this.store.stmt('SELECT event FROM tool_events WHERE run_id=? ORDER BY seq').all(id) as Row[]
    ).map((r) => parse(r.event));
    return this.mapRow(row, inputs, toolEvents, calls);
  }
  listForChat(chatId: string): Run[] {
    const rows = this.store
      .stmt('SELECT * FROM runs WHERE chat_id=? ORDER BY created_at,id')
      .all(chatId) as Row[];
    if (!rows.length) return [];
    const inputsByRun = new Map<string, ModelInput[]>();
    for (const row of this.store
      .stmt(
        'SELECT m.run_id, m.input FROM model_inputs m JOIN runs r ON r.id=m.run_id WHERE r.chat_id=? ORDER BY m.run_id, m.seq'
      )
      .all(chatId) as Row[]) {
      const runId = String(row.run_id);
      const list = inputsByRun.get(runId);
      const parsed = parse(row.input);
      if (list) list.push(parsed);
      else inputsByRun.set(runId, [parsed]);
    }
    const toolEventsByRun = new Map<string, ToolEvent[]>();
    for (const row of this.store
      .stmt(
        'SELECT t.run_id, t.event FROM tool_events t JOIN runs r ON r.id=t.run_id WHERE r.chat_id=? ORDER BY t.run_id, t.seq'
      )
      .all(chatId) as Row[]) {
      const runId = String(row.run_id);
      const list = toolEventsByRun.get(runId);
      const parsed = parse(row.event);
      if (list) list.push(parsed);
      else toolEventsByRun.set(runId, [parsed]);
    }
    const unsettledCallsByRun = new Map<string, number>();
    if (rows.some((row) => !row.usage)) {
      for (const row of this.store
        .stmt(
          "SELECT a.run_id, count(*) AS count FROM attempts a JOIN runs r ON r.id=a.run_id WHERE r.chat_id=? AND r.usage IS NULL AND a.job_id IS NULL AND a.role NOT IN ('title','bgm') GROUP BY a.run_id"
        )
        .all(chatId) as Row[]) {
        unsettledCallsByRun.set(String(row.run_id), Number(row.count));
      }
    }
    return rows.map((row) =>
      this.mapRow(
        row,
        inputsByRun.get(String(row.id)) ?? [],
        toolEventsByRun.get(String(row.id)) ?? [],
        row.usage ? 0 : (unsettledCallsByRun.get(String(row.id)) ?? 0)
      )
    );
  }
  start(id: string) {
    return this.store.transaction(() => {
      const run = readRunState(this.store, id);
      if (run.status !== 'queued') return false;
      this.store.stmt("UPDATE runs SET status='running',updated_at=? WHERE id=?").run(now(), id);
      this.store.event(run.chatId, 'run.running', id);
      return true;
    });
  }
  input(id: string, input: ModelInput) {
    this.store.stmt('INSERT INTO model_inputs(run_id,input) VALUES(?,?)').run(id, json(input));
  }
  tool(id: string, event: ToolEvent, timing?: ToolEventTiming) {
    this.store.transaction(() => {
      this.store.stmt('INSERT INTO tool_events(run_id,event) VALUES(?,?)').run(id, json(event));
      recordToolDiagnostic(
        this.db,
        {
          kind: 'run',
          id,
          origin: 'writer',
        },
        event,
        timing
      );
    });
  }
  stageOutput(id: string, output: string): void {
    if (typeof output !== 'string') throw new HttpError(400, 'Invalid run output');
    this.store.transaction(() => {
      const row = this.store
        .stmt('SELECT chat_id,status,partial_text FROM runs WHERE id=?')
        .get(id) as Row | undefined;
      if (!row) throw new HttpError(404, 'Run not found');
      if (row.status !== 'running') throw new HttpError(409, 'Run no longer owns output');
      if (row.partial_text !== null) {
        if (row.partial_text !== output) throw new HttpError(409, 'Run output is already staged');
        return;
      }
      this.store
        .stmt('UPDATE runs SET partial_text=?,updated_at=? WHERE id=?')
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
      this.store
        .stmt(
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
      this.store.event(run.chatId, `run.${status}`, id, options);
      const ended = this.releaseEndedInTransaction(id);
      if (!options.failureLabel) return ended;
      this.store
        .stmt("UPDATE runs SET snapshot=json_set(snapshot,'$.failureLabel',?) WHERE id=?")
        .run(options.failureLabel, id);
      return this.get(id);
    });
  }
  releaseEndedInTransaction(id: string): Run {
    this.store.assertInTransaction();
    const run = this.get(id);
    if (
      ['queued', 'running', 'completed'].includes(run.status) ||
      run.snapshot.settled ||
      canRecoverMainJudgment(run)
    )
      return run;
    const snapshot = releaseEndedSnapshot(run.snapshot);
    this.store.stmt('UPDATE runs SET snapshot=? WHERE id=?').run(json(snapshot), id);
    return { ...run, snapshot };
  }
  settleCancelledUsage(id: string, usage: Usage): Run {
    return this.store.transaction(() => {
      const run = readRunState(this.store, id);
      const changed = this.store
        .stmt(
          "UPDATE runs SET usage=?,updated_at=? WHERE id=? AND status='cancelled' AND usage IS NULL"
        )
        .run(json(usage), now(), id);
      if (changed.changes) this.store.event(run.chatId, 'run.usage', id);
      return this.get(id);
    });
  }
  complete(id: string, text: string, usage: Usage, controls?: Controls): Source {
    return this.store.transaction(() => this.completeInTransaction(id, text, usage, controls));
  }
  private validateCompletionInTransaction(
    run: Run,
    options: { allowPartialAccept?: boolean } = {}
  ): Chat {
    if (options.allowPartialAccept) {
      if (
        !['refused', 'partial', 'cancelled'].includes(run.status) ||
        run.sourceRevision ||
        (run.status === 'cancelled' && run.error?.includes('PROVIDER_UNCERTAIN'))
      )
        throw new AppError(409, 'RUN_ACCEPT_PARTIAL_UNAVAILABLE');
    } else if (run.status !== 'running') {
      throw new HttpError(409, 'Run no longer owns completion');
    }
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
    return chat;
  }
  private cancelReplacedJobsInTransaction(chatId: string, replacedSourceRevision: string): void {
    for (const [table, eventKind] of [
      ['jobs', 'job.cancelled'],
      ['illustration_jobs', 'illustration.cancelled'],
    ] as const) {
      const cancelled = this.store
        .stmt(`SELECT id FROM ${table} WHERE source_revision=? AND status IN ('queued','running')`)
        .all(replacedSourceRevision);
      this.store
        .stmt(
          `UPDATE ${table} SET status='cancelled',generation=generation+1,owner=NULL,updated_at=? WHERE source_revision=? AND status IN ('queued','running')`
        )
        .run(now(), replacedSourceRevision);
      for (const job of cancelled) this.store.event(chatId, eventKind, String(job.id));
    }
  }
  private scheduleAutoTranslationInTransaction(run: Run, source: Source): void {
    if (
      run.snapshot.settings.autoTranslate !== true ||
      run.snapshot.packageStart ||
      run.snapshot.transcriptImport ||
      run.snapshot.nativeRisuAuthored
    )
      return;
    const { translationLanguage } = autoTranslationDefaults(this.db);
    if (translationLanguage && isWrittenIn(source.text, translationLanguage)) return;
    try {
      requestTranslation(this.store, source.id, false, undefined, run.id);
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
      this.store
        .stmt(
          "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,input,error,created_at,updated_at) VALUES(?,?,?,?,'translation','failed',?,?,?,?)"
        )
        .run(
          jobId,
          source.chatId,
          source.id,
          source.hash,
          json({ autoTranslateRunId: run.id, failureDiagnostic }),
          code,
          time,
          time
        );
      this.store.event(source.chatId, 'job.failed', jobId);
    }
  }
  completeInTransaction(
    id: string,
    text: string,
    usage: Usage,
    controls?: Controls,
    options: { writerWriteback?: WriterWritebackSubmission; deferCheckpoints?: boolean } = {}
  ): Source {
    this.store.assertInTransaction();
    const run = this.get(id);
    return this.commitCompletionInTransaction(run, text, usage, controls, options);
  }
  importCompletedInTransaction(
    chatId: string,
    command: RunCommand,
    snapshot: RunSnapshot,
    text: string,
    usage: Usage,
    options: { autoTranslateDefault?: boolean; updateHead?: boolean } = {}
  ): Source & { runId: string } {
    this.store.assertInTransaction();
    const canonical = this.commandIdentity(command);
    const runId = randomUUID();
    const sourceId = randomUUID();
    const time = now();
    const autoTranslate =
      snapshot.settings.autoTranslate ??
      options.autoTranslateDefault ??
      autoTranslationDefaults(this.db).autoTranslate;
    const base: RunSnapshot = {
      ...snapshot,
      settings: {
        ...snapshot.settings,
        autoTranslate,
      },
      executionClock: { iso: time, unix: Math.floor(Date.parse(time) / 1000) },
    };
    const frozen = freezeReservationSnapshot(this.store, base, {
      purpose: 'authored',
      runId,
    });
    const source: Source & { runId: string } = {
      id: sourceId,
      runId,
      chatId,
      parentRevision: command.expectedRevision,
      text,
      hash: createHash('sha256').update(text).digest('hex'),
      createdAt: time,
    };
    validateSourceIdentity(source);
    const settled = {
      ...settleSnapshot(frozen),
      messageChanges: undefined,
    };
    const isOpening = Number(isAuthoredOpening(frozen));
    this.store
      .stmt(
        "INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,source_revision,usage,created_at,updated_at) VALUES(?,?,?,'completed',?,?,?,?,?,?,?,?)"
      )
      .run(
        runId,
        chatId,
        command.expectedRevision,
        command.request,
        json(settled),
        command.idempotencyKey,
        canonical,
        sourceId,
        json(usage),
        time,
        time
      );
    this.store
      .stmt(
        'INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,request_text,is_opening) VALUES(?,?,?,?,?,?,?,?,?)'
      )
      .run(
        source.id,
        source.chatId,
        runId,
        source.parentRevision,
        source.text,
        source.hash,
        source.createdAt,
        command.request || null,
        isOpening
      );
    if (options.updateHead !== false) {
      this.store.stmt('UPDATE chats SET head_revision=? WHERE id=?').run(source.id, source.chatId);
    }
    return source;
  }
  completePartialInTransaction(
    id: string,
    text: string,
    options: { nativeRisuExecution?: RunSnapshot['nativeRisuExecution'] } = {}
  ): Source {
    this.store.assertInTransaction();
    const stored = this.get(id);
    if (!canAcceptPartialRun(stored)) throw new AppError(409, 'RUN_ACCEPT_PARTIAL_UNAVAILABLE');
    if (
      this.db
        .prepare("SELECT 1 FROM runs WHERE chat_id=? AND status IN ('queued','running')")
        .get(stored.chatId)
    )
      throw new HttpError(409, 'A run already owns this head');
    const restored = restorePartialAcceptSnapshot(this.store, stored.snapshot);
    const snapshot: RunSnapshot = options.nativeRisuExecution
      ? { ...restored, nativeRisuExecution: options.nativeRisuExecution }
      : restored;
    return this.commitCompletionInTransaction(
      { ...stored, snapshot },
      text,
      stored.usage,
      undefined,
      { allowPartialAccept: true }
    );
  }
  private commitCompletionInTransaction(
    run: Run,
    text: string,
    usage: Usage,
    controls?: Controls,
    options: {
      allowPartialAccept?: boolean;
      writerWriteback?: WriterWritebackSubmission;
      deferCheckpoints?: boolean;
    } = {}
  ): Source {
    const id = run.id;
    const chat = this.validateCompletionInTransaction(run, options);
    const replacement = run.snapshot.replacement;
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
    if (!options.deferCheckpoints) {
      if (replacement) {
        captureSceneCheckpointInTransaction(this.store, source.chatId, replacement.sourceRevision);
      } else {
        ensureSceneCheckpointInTransaction(
          this.store,
          source.chatId,
          run.parentRevision ?? '__root__'
        );
      }
    }
    const native = run.snapshot.nativeRisuExecution;
    const isFlashback = run.snapshot.readScope?.mode === 'flashback';
    if ((native || replacement) && !isFlashback)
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
    const isOpening = Number(isAuthoredOpening(run.snapshot));
    this.store
      .stmt(
        'INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,request_text,is_opening) VALUES(?,?,?,?,?,?,?,?,?)'
      )
      .run(
        source.id,
        source.chatId,
        id,
        source.parentRevision,
        source.text,
        source.hash,
        source.createdAt,
        run.request || null,
        isOpening
      );
    this.store
      .stmt(
        "UPDATE runs SET status='completed',source_revision=?,partial_text=NULL,error=NULL,usage=?,updated_at=? WHERE id=?"
      )
      .run(source.id, json(usage), now(), id);
    this.store.stmt('DELETE FROM dismissed_reader_runs WHERE run_id=?').run(id);
    controls?.fail('source-transaction', run.chatId);
    this.store.stmt('UPDATE chats SET head_revision=? WHERE id=?').run(source.id, source.chatId);
    if (replacement) {
      this.cancelReplacedJobsInTransaction(source.chatId, replacement.sourceRevision);
    }
    if (
      !run.snapshot.packageStart &&
      !run.snapshot.transcriptImport &&
      !run.snapshot.nativeRisuAuthored
    ) {
      scheduleAutomaticIllustration(this.store, source);
    }
    if (!isFlashback) {
      retainCompletedLore(
        this.store,
        run,
        source,
        verifiedRunLoreReads(this.store, { ...run, status: 'completed', sourceRevision: source.id })
      );
    } else if (this.store.narrativeLedger) {
      this.store.narrativeLedger.recordSceneOverrideInTransaction(source.chatId, source.id, {
        kind: 'omitted',
      });
    }
    if (!options.deferCheckpoints) {
      captureSceneCheckpointInTransaction(this.store, source.chatId, source.id, {
        inheritWorkControlsFrom: run.parentRevision ?? null,
      });
    }
    if (options.writerWriteback && !isFlashback) {
      try {
        this.store.transaction(() =>
          applyWriterWritebackInTransaction(
            this.store,
            source.chatId,
            source.id,
            options.writerWriteback!,
            {
              parentRevision: run.parentRevision,
              isFlashback,
              runSnapshot: run.snapshot,
            }
          )
        );
      } catch (error) {
        reportUnexpectedFailure('writer-writeback.apply', error);
      }
    }
    this.scheduleAutoTranslationInTransaction(run, source);
    this.store.event(source.chatId, 'source.ready', source.id);
    this.store.event(source.chatId, 'run.completed', id);
    const visualReceipt = captureRunVisualReceipt(this.store, run.snapshot, source);
    this.store.stmt('UPDATE runs SET snapshot=? WHERE id=?').run(
      json({
        ...settleSnapshot(visualReceipt ? { ...run.snapshot, visualReceipt } : run.snapshot),
        messageChanges: captureNativeMessageChanges(this.store, run.snapshot, source),
      }),
      id
    );
    releaseCompletedRunInputs(this.db, id);
    return source;
  }
  recoverInTransaction(restoring: boolean): string[] {
    this.store.assertInTransaction();
    const resumed: string[] = [];
    for (const run of this.store
      .stmt("SELECT id,chat_id AS chatId FROM runs WHERE status IN ('queued','running')")
      .all() as { id: string; chatId: string }[]) {
      if (!restoring && recoverableBatchRun(this.store, run.id)) {
        this.store
          .stmt("UPDATE runs SET status='queued',error=NULL,updated_at=? WHERE id=?")
          .run(now(), run.id);
        this.store.event(run.chatId, 'run.queued', run.id);
        resumed.push(run.id);
        continue;
      }
      this.store
        .stmt("UPDATE runs SET status='interrupted',error=?,updated_at=? WHERE id=?")
        .run(
          restoring
            ? 'Backup restored; generation was not automatically replayed'
            : 'Server stopped; generation was not automatically replayed',
          now(),
          run.id
        );
      this.releaseEndedInTransaction(run.id);
      this.store.event(run.chatId, 'run.interrupted', run.id, { notify: !restoring });
    }
    return resumed;
  }
}
