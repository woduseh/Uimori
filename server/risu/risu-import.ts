import type { FastifyInstance } from 'fastify';
import { RISU_IMPORT_BODY_LIMIT, risuEndpoints } from '#contracts';
import { type ApplyRisuInput, risuOperations } from '#contracts/operations';
import type { NativeTransferReceipt } from '../../core/native-transfer.js';
import type {
  RisuImportKind,
  RisuImportPreview,
  RisuImportResult,
} from '../../core/risu-import.js';
import { AppError, asAppError, HttpError } from '../app-errors.js';
import { readCharacterCard } from './character-card-file.js';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import { readImportReceipt, saveImportReceipt } from '../library/import-operations.js';
import { canonicalPayloadHash } from '../json-hash.js';
import { fields, record } from '../request-validation.js';
import {
  consumeRisuImportStaging,
  defaultReadStagedUpload,
  persistRisuCard,
  prepareRisuCard,
  storedRisuChat,
} from './risu-import-port.js';
import { discardPreparedRisuImport, prepareStoredRisuImport } from './risu-import-prepared.js';
import { analyzeNativeRisuImport } from './risu-native-import.js';
import type { Store } from '../store.js';
import { deleteUpload } from '../library/uploads.js';

type RisuReceiptRecord = {
  readonly receipt: NativeTransferReceipt;
  readonly chatId?: string;
};

function analyze(
  value: unknown,
  requestedKind?: RisuImportKind,
  readStaged?: (uploadId: string) => Buffer
) {
  return analyzeNativeRisuImport(readCharacterCard(value, requestedKind, readStaged));
}

export function prepareRisuImport(
  value: unknown,
  readStaged?: (uploadId: string) => Buffer
): RisuImportPreview {
  const body = record(value);
  fields(body, ['source', 'kind']);
  return analyze(body.source, body.kind as RisuImportKind | undefined, readStaged).preview;
}

export function discardRisuImport(dbPath: string, value: unknown) {
  const body = record(value);
  fields(body, ['preparedId', 'uploadId']);
  for (const id of [body.preparedId, body.uploadId]) {
    if (id !== undefined && (typeof id !== 'string' || !/^[a-f0-9]{32}$/u.test(id)))
      throw new AppError(400, 'RISU_IMPORT_INVALID_FILE');
  }
  if (body.preparedId !== undefined) discardPreparedRisuImport(dbPath, body.preparedId);
  if (body.uploadId !== undefined) {
    try {
      deleteUpload(dbPath, body.uploadId);
    } catch {}
  }
  return { discarded: true };
}

function parseRisuApplyInput(value: unknown): ApplyRisuInput {
  const parsed = risuOperations.apply.input.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  if (issue?.code === 'unrecognized_keys')
    throw new HttpError(400, `Unknown request field: ${issue.keys.join(', ')}`);
  const field = issue?.path[0];
  if (field === 'imageHandoffIds') throw new HttpError(400, 'RISU_IMPORT_IMAGE_HANDOFF_SELECTION');
  if (
    field === 'preparedId' ||
    field === 'createChat' ||
    field === 'allowPartial' ||
    field === 'kind'
  )
    throw new AppError(400, 'RISU_IMPORT_INVALID_FILE');
  throw new AppError(400, 'INVALID_REQUEST');
}

function replayRisuReceipt(store: Store, prior: RisuReceiptRecord): RisuImportResult {
  return {
    receipt: { ...prior.receipt, created: false },
    chat: storedRisuChat(store, prior.chatId),
  };
}

export async function applyRisuImport(
  store: Store,
  value: unknown,
  readStaged?: (id: string) => Buffer
): Promise<RisuImportResult> {
  try {
    const raw = record(value);
    const input = parseRisuApplyInput(raw);
    const receiptKey = `risu-result:${input.idempotencyKey}`;
    const digest = canonicalPayloadHash(raw);
    const prior = readImportReceipt<RisuReceiptRecord>(store, receiptKey, digest);
    if (prior) return replayRisuReceipt(store, prior);

    const reader = readStaged ?? defaultReadStagedUpload(store);
    let prepared: Awaited<ReturnType<typeof prepareRisuCard>> | undefined;
    let preparationError: { readonly error: unknown } | undefined;
    try {
      prepared = await prepareRisuCard(store, reader, input.digest, input);
    } catch (error) {
      const raced = readImportReceipt<RisuReceiptRecord>(store, receiptKey, digest);
      if (!raced) throw error;
      preparationError = { error };
    }

    const committed = store.transaction(() => {
      const raced = readImportReceipt<RisuReceiptRecord>(store, receiptKey, digest);
      if (raced) return { replayed: true as const, result: replayRisuReceipt(store, raced) };
      if (preparationError) throw preparationError.error;
      const result = persistRisuCard(
        store,
        prepared!,
        input.createChat !== false,
        input.idempotencyKey
      );
      saveImportReceipt(store, receiptKey, digest, {
        receipt: result.receipt,
        chatId: result.chat?.id,
      });
      return { replayed: false as const, result };
    });

    if (!committed.replayed && prepared)
      consumeRisuImportStaging(store, prepared.manifest?.id, prepared.uploadId);
    return committed.result;
  } catch (error) {
    throw asAppError(error);
  }
}

export function risuImportRoutes(app: FastifyInstance, store: Store) {
  const bodyLimit = RISU_IMPORT_BODY_LIMIT;

  registerRawRoute(
    app,
    { method: 'POST', url: '/api/risu-imports/discard', cache: 'no-store-refusals' },
    (_input, request) => discardRisuImport(store.path, request.body)
  );
  registerRawRoute(
    app,
    { method: 'POST', url: '/api/risu-imports/prepare', cache: 'no-store-refusals', bodyLimit },
    async (_input, request, reply) => {
      const abort = new AbortController();
      const closed = () => {
        if (!reply.raw.writableFinished) abort.abort();
      };
      reply.raw.once('close', closed);
      try {
        return await prepareStoredRisuImport(store.path, request.body, abort.signal);
      } finally {
        reply.raw.removeListener('close', closed);
      }
    }
  );
  registerEndpoint(
    app,
    risuEndpoints.apply,
    risuOperations.apply,
    async (input, _request, reply) => {
      const result = await applyRisuImport(store, input);
      reply.code(result.receipt.created ? 201 : 200);
      return result;
    }
  );
}
