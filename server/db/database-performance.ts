import type { DatabaseSync } from 'node:sqlite';

// Keep the query and index expressions identical. SQLite can read each module array
// straight from the index, even for works whose bodies span thousands of pages.
const MODULES = `COALESCE(
  json_extract(body,'$.package.modules'),
  json_extract(body,'$.work.modules'),
  json_extract(body,'$.persona.modules'),
  json_extract(body,'$.module.modules')
)`;
const HAS_MODULES = `kind='content' AND json_valid(body) AND ${MODULES} IS NOT NULL`;
export const CONTENT_MODULE_LINKS_SQL = `
  SELECT v.id, json_extract(m.value,'$.id')
  FROM versions v INDEXED BY versions_content_modules
  JOIN json_each(${MODULES}) m
  WHERE ${HAS_MODULES}`;

export function initDatabaseReadIndexes(db: DatabaseSync): void {
  for (const [name, columns] of [
    ['versions_content_modules', `versions(${MODULES},id) WHERE ${HAS_MODULES}`],
    ['model_inputs_run_seq', 'model_inputs(run_id,seq)'],
    ['tool_events_run_seq', 'tool_events(run_id,seq)'],
    ['sources_chat', 'sources(chat_id)'],
    ['sources_parent_revision', 'sources(parent_revision,chat_id)'],
    ['chats_head_revision', 'chats(head_revision,id)'],
    ['runs_parent_revision', 'runs(parent_revision,chat_id)'],
    ['push_outbox_source', 'push_outbox(source_id)'],
    ['provider_batches_run', 'provider_batches(run_id)'],
    ['provider_batches_job', 'provider_batches(job_id)'],
    ['bookmarks_source', 'bookmarks(source_id)'],
    ['reading_positions_source', 'reading_positions(source_id)'],
    ['chat_lore_state_source', 'chat_lore_state(source_id)'],
    ['response_stream_tasks_run', 'response_stream_tasks(run_id)'],
    ['attempts_run', 'attempts(run_id)'],
    ['attempts_job', 'attempts(job_id) WHERE job_id IS NOT NULL'],
    ['attempts_chat_run', 'attempts(chat_id,run_id)'],
    [
      'attempts_chat_writing_status',
      "attempts(chat_id,status) WHERE job_id IS NULL AND usage_kind='writing'",
    ],
    ['runs_retry', "runs(chat_id,json_extract(command,'$.retryOf'),created_at DESC,id DESC)"],
    ['events_kind', 'events(chat_id,kind,seq)'],
    [
      'events_queued_entity',
      "events(chat_id,entity_id,kind,seq) WHERE kind='job.queued' OR kind='illustration.queued'",
    ],
    ['jobs_chat_status', 'jobs(chat_id,status)'],
    ['jobs_source_kind', 'jobs(source_revision,kind,source_hash)'],
    [
      'jobs_auto_translation_run',
      "jobs(CAST(json_extract(input,'$.autoTranslateRunId') AS TEXT)) WHERE kind='translation'",
    ],
    ['illustration_images_job', 'illustration_images(job_id,position)'],
    ['runs_updated_status', 'runs(status,updated_at DESC)'],
    ['illustration_jobs_updated_status', 'illustration_jobs(status,updated_at DESC)'],
    [
      'runs_activity_feed_updated',
      "runs(updated_at DESC,id DESC) WHERE status IN ('completed','failed','partial','refused','interrupted')",
    ],
    [
      'jobs_translation_activity_feed_updated',
      "jobs(updated_at DESC,id DESC) WHERE kind='translation' AND status IN ('completed','failed','partial','refused','interrupted')",
    ],
    [
      'illustration_jobs_activity_feed_updated',
      "illustration_jobs(updated_at DESC,id DESC) WHERE status IN ('completed','failed','partial','refused','interrupted')",
    ],
    [
      'illustration_jobs_non_completed',
      "illustration_jobs(status,updated_at) WHERE status!='completed'",
    ],
    [
      'illustration_jobs_completed_created',
      "illustration_jobs(created_at DESC,id DESC) WHERE status='completed'",
    ],
    ['runs_non_completed_updated', "runs(status,updated_at) WHERE status!='completed'"],
    ['jobs_non_completed_updated', "jobs(status,updated_at) WHERE status!='completed'"],
  ])
    db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${columns}`);
}
