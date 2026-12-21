import { sha256Hex } from '../core/sha256.js';
import type { Store } from './store.js';
import { HttpError } from './request-validation.js';
import { chatActivities } from './chat/chat-activity.js';
import {
  activityAcknowledgementKey,
  normalizeActivityAcknowledgementKey,
  type ActivityFeed,
  type ActivityFeedItem,
} from '../core/activity-feed.js';

const baselineKey = 'activity-feed:baseline:v1';

export function acknowledgedActivities(store: Store, chatId: string): string[] {
  store.chat(chatId);
  const rows = store.db
    .prepare('SELECT activity_key FROM activity_acknowledgements WHERE chat_id=?')
    .all(chatId) as { activity_key: string }[];
  return [...new Set(rows.map((row) => normalizeActivityAcknowledgementKey(row.activity_key)))];
}
export function acknowledgeActivities(store: Store, chatId: string, keys: unknown): void {
  store.chat(chatId);
  if (
    !Array.isArray(keys) ||
    keys.length > 100 ||
    keys.some((key) => typeof key !== 'string' || key.length > 1024 || key.length < 2)
  )
    throw new HttpError(400, 'Invalid activity keys');
  const save = store.db.prepare(
    'INSERT OR IGNORE INTO activity_acknowledgements(chat_id,key_hash,activity_key) VALUES(?,?,?)'
  );
  let saved = 0;
  store.transaction(() => {
    for (const key of new Set(
      (keys as string[]).map((raw) => normalizeActivityAcknowledgementKey(raw))
    ))
      saved += Number(save.run(chatId, sha256Hex(key), key).changes);
  });
  if (saved) store.invalidated('activity');
}

type OutcomeRow = {
  id: string;
  chatId: string;
  kind: ActivityFeedItem['kind'];
  status: string;
  at: string;
  sourceId: string | null;
  generation: number;
  autoRunId: string | null;
  uncertain: number;
};
const success = (status: string) => status === 'completed';

export function initializeActivityFeed(store: Store): void {
  store.db
    .prepare('INSERT OR IGNORE INTO app_metadata(key,value) VALUES(?,?)')
    .run(baselineKey, new Date().toISOString());
}

export const ACTIVITY_FEED_UNION_SQL = `
    SELECT r.id,r.chat_id AS chatId,'main' AS kind,r.status,r.updated_at AS at,
      r.source_revision AS sourceId,0 AS generation,
      NULL AS autoRunId,(r.status='interrupted' OR COALESCE(r.error,'') LIKE '%PROVIDER_UNCERTAIN%') AS uncertain
    FROM runs r INDEXED BY runs_activity_feed_updated WHERE r.updated_at>=? AND r.status IN ('completed','failed','partial','refused','interrupted')
      AND (r.status!='completed' OR EXISTS(SELECT 1 FROM attempts a INDEXED BY attempts_run WHERE a.run_id=r.id AND a.is_synthetic=0))
      AND NOT (r.status='completed' AND EXISTS(SELECT 1 FROM jobs j WHERE j.kind='translation' AND CAST(json_extract(j.input,'$.autoTranslateRunId') AS TEXT)=r.id))
      AND NOT (r.source_revision IS NULL AND EXISTS(SELECT 1 FROM runs newer WHERE newer.chat_id=r.chat_id AND json_extract(newer.command,'$.retryOf')=r.id))
    UNION ALL
    SELECT j.id,j.chat_id,j.kind,j.status,j.updated_at,
      j.source_revision,j.generation,json_extract(j.input,'$.autoTranslateRunId'),
      (j.status='interrupted' OR COALESCE(j.error,'') LIKE '%PROVIDER_UNCERTAIN%')
    FROM jobs j INDEXED BY jobs_translation_activity_feed_updated JOIN sources s ON s.id=j.source_revision
    WHERE j.updated_at>=? AND j.kind='translation'
      AND j.status IN ('completed','failed','partial','refused','interrupted')
      AND j.source_hash=COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash)
      AND (j.status!='completed' OR EXISTS(SELECT 1 FROM attempts a WHERE a.job_id=j.id AND a.is_synthetic=0))
      AND NOT (j.kind='translation' AND j.status!='completed' AND EXISTS(SELECT 1 FROM jobs newer WHERE newer.kind='translation' AND newer.source_revision=j.source_revision AND newer.source_hash=j.source_hash AND newer.status='completed' AND (newer.revision,newer.created_at,newer.id)>(j.revision,j.created_at,j.id)))
    UNION ALL
    SELECT j.id,j.chat_id,'illustration',j.status,j.updated_at,
      j.source_revision,j.generation,NULL,(j.status='interrupted')
    FROM illustration_jobs j INDEXED BY illustration_jobs_activity_feed_updated JOIN sources s ON s.id=j.source_revision
    WHERE j.updated_at>=? AND j.status IN ('completed','failed','partial','refused','interrupted')
      AND j.source_hash=COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash)
      AND (j.status!='completed' OR EXISTS(SELECT 1 FROM illustration_images i WHERE i.job_id=j.id))
    ORDER BY at DESC,id DESC LIMIT 500
  `;

export function activityFeed(store: Store): ActivityFeed {
  const baseline = String(
    store.db.prepare('SELECT value FROM app_metadata WHERE key=?').get(baselineKey)!.value
  );
  const rows = store.db
    .prepare(ACTIVITY_FEED_UNION_SQL)
    .all(baseline, baseline, baseline) as OutcomeRow[];
  const known = new Map<string, Set<string>>();
  const distinctChatIds = [...new Set(rows.map((row) => row.chatId))];
  if (distinctChatIds.length > 0) {
    const ackRows = store.db
      .prepare(
        `SELECT chat_id AS chatId, activity_key AS activityKey
         FROM activity_acknowledgements
         WHERE chat_id IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(distinctChatIds)) as { chatId: string; activityKey: string }[];
    for (const ack of ackRows) {
      let set = known.get(ack.chatId);
      if (!set) {
        set = new Set();
        known.set(ack.chatId, set);
      }
      set.add(normalizeActivityAcknowledgementKey(ack.activityKey));
    }
  }
  const items: ActivityFeedItem[] = [];
  for (const row of rows) {
    const acknowledgementKey = activityAcknowledgementKey(row);
    if (known.get(row.chatId)?.has(acknowledgementKey)) continue;
    items.push({
      chatId: row.chatId,
      acknowledgementKey,
      kind: row.kind,
      status: row.status,
      at: row.at,
      sourceId: row.sourceId,
      representation:
        row.kind === 'translation' && success(row.status) ? 'translation' : 'original',
      actionable: !success(row.status),
      canAcknowledge: true,
    });
  }
  return { items, running: chatActivities(store) };
}
