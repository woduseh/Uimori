import type { Job, Source } from '../../core/types.js';
import { TRANSLATION_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import type { Store } from '../store.js';
import { fields, record, text } from '../request-validation.js';

export function successfulTranslation(
  store: Store,
  source: Pick<Source, 'id' | 'hash'>,
  view: 'execution' | 'reader' = 'execution'
) {
  const row = store.db
    .prepare(
      "SELECT j.id FROM jobs j JOIN job_results r ON r.job_id=j.id WHERE j.source_revision=? AND j.source_hash=? AND j.kind='translation' AND j.status='completed' ORDER BY j.revision DESC,j.created_at DESC,j.id DESC LIMIT 1"
    )
    .get(source.id, source.hash) as { id: string } | undefined;
  return row ? store.job(row.id, view) : null;
}

export function successfulTranslationsBatch(store: Store, chatId: string): Map<string, string> {
  const result = new Map<string, string>();
  const rows = store
    .stmt(
      `WITH ranked AS (
        SELECT j.source_revision AS sourceId,
          j.source_hash AS sourceHash,
          r.result,
          ROW_NUMBER() OVER (
            PARTITION BY j.source_revision, j.source_hash
            ORDER BY j.revision DESC, j.created_at DESC, j.id DESC
          ) AS rn
        FROM jobs j
        JOIN job_results r ON r.job_id = j.id
        WHERE j.chat_id = ?
          AND j.kind = 'translation'
          AND j.status = 'completed'
      )
      SELECT sourceId, sourceHash, result
      FROM ranked
      WHERE rn = 1`
    )
    .all(chatId) as { sourceId: string; sourceHash: string; result: string }[];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.result) as { text?: unknown };
      if (typeof parsed?.text === 'string') {
        result.set(`${row.sourceId}\0${row.sourceHash}`, parsed.text);
      }
    } catch {}
  }
  return result;
}
export function validateTranslationArtifact(
  job: Pick<Job, 'result' | 'sourceHash'>,
  source: Pick<Source, 'id' | 'hash'>
): void {
  const result = record(job.result);
  fields(result, ['mock', 'manual', 'text', 'sourceRevision', 'sourceHash']);
  if (
    result.sourceRevision !== source.id ||
    result.sourceHash !== source.hash ||
    job.sourceHash !== source.hash ||
    typeof result.mock !== 'boolean'
  )
    throw new Error('Translation dependency mismatch');
  if (result.manual !== undefined && (result.manual !== true || result.mock))
    throw new Error('Invalid authored marker');
  text(result.text, 'translation', TRANSLATION_TEXT_MAX_CHARS);
}
