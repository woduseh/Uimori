import type { FastifyInstance } from 'fastify';
import { RISU_IMPORT_BODY_LIMIT, risuPresetEndpoints } from '#contracts';
import { risuPresetOperations } from '#contracts/operations';
import type { NativeTransferReceipt } from '../../core/native-transfer.js';
import type { RisuPresetImportResult } from '../../core/risu-preset.js';
import { AppError, asAppError } from '../app-errors.js';
import { parseInput, registerEndpoint, registerRawRoute } from '../endpoint.js';
import { readImportReceipt, saveImportReceipt } from '../library/import-operations.js';
import { canonicalPayloadHash } from '../json-hash.js';
import { fields, record } from '../request-validation.js';
import { persistRisuBundle } from '../library/resource-bundle.js';
import { storedRisuPreset } from './risu-import-port.js';
import { analyzeRisuPreset } from './risu-preset-analysis.js';
import type { Store } from '../store.js';

type RisuPresetReceiptRecord = {
  readonly receipt: NativeTransferReceipt;
};

export function prepareRisuPresetImport(value: unknown) {
  const body = record(value);
  fields(body, ['source']);
  return analyzeRisuPreset(body.source).preview;
}

function replayPresetReceipt(store: Store, prior: RisuPresetReceiptRecord): RisuPresetImportResult {
  return {
    receipt: { ...prior.receipt, created: false },
    preset: storedRisuPreset(store, prior.receipt),
  };
}

export async function applyRisuPresetImport(
  store: Store,
  value: unknown
): Promise<RisuPresetImportResult> {
  try {
    const raw = record(value);
    const input = parseInput(risuPresetOperations.apply.input, raw);
    const { digest: _previewDigest, ...requestPayload } = raw;
    const receiptKey = `risu-preset:${input.idempotencyKey}`;
    const digest = canonicalPayloadHash(requestPayload);
    const prior = readImportReceipt<RisuPresetReceiptRecord>(store, receiptKey, digest);
    if (prior) return replayPresetReceipt(store, prior);

    const { bundle, preview } = analyzeRisuPreset(input.source);
    if (preview.digest !== input.digest) throw new AppError(409, 'RISU_IMPORT_DRAFT_CHANGED');
    if (!input.allowPartial && preview.findings.some((item) => item.level === 'unsupported'))
      throw new AppError(400, 'RISU_IMPORT_PARTIAL_REQUIRED');

    return store.transaction(() => {
      const raced = readImportReceipt<RisuPresetReceiptRecord>(store, receiptKey, digest);
      if (raced) return replayPresetReceipt(store, raced);
      const receipt = persistRisuBundle(store, bundle);
      saveImportReceipt(store, receiptKey, digest, { receipt });
      return { receipt, preset: storedRisuPreset(store, receipt) };
    });
  } catch (error) {
    throw asAppError(error);
  }
}

export function risuPresetImportRoutes(app: FastifyInstance, store: Store) {
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/risu-preset-imports/prepare',
      cache: 'no-store-refusals',
      bodyLimit: RISU_IMPORT_BODY_LIMIT,
    },
    (_input, request) => prepareRisuPresetImport(request.body)
  );
  registerEndpoint(app, risuPresetEndpoints.apply, risuPresetOperations.apply, (input) =>
    applyRisuPresetImport(store, input)
  );
}
