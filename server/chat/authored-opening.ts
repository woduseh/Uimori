import type { RunSnapshot } from '../../core/types.js';
import type { Store } from '../store.js';

export function isAuthoredOpening(
  snapshot: Pick<RunSnapshot, 'packageStart' | 'nativeRisuAuthored'>
): boolean {
  return (
    snapshot.packageStart?.mode === 'authored' || snapshot.nativeRisuAuthored?.greeting === true
  );
}

export function authoredOpeningSql(snapshot: string): string {
  return `(COALESCE(json_extract(${snapshot},'$.packageStart.mode')='authored',0) OR COALESCE(json_extract(${snapshot},'$.nativeRisuAuthored.greeting')=1,0))`;
}

export function isSourceAuthoredOpening(store: Pick<Store, 'db'>, sourceId: string): boolean {
  const row = store.db
    .prepare(
      `SELECT s.is_opening AS isOpening,
              ${authoredOpeningSql('r.snapshot')} AS runOpening
       FROM sources s
       LEFT JOIN runs r ON r.id = s.run_id
       WHERE s.id = ?`
    )
    .get(sourceId) as { isOpening: number | null; runOpening: number | null } | undefined;
  return Boolean(row && (row.isOpening === 1 || row.runOpening === 1));
}
