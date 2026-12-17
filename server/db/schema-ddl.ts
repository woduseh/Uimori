import type { DatabaseSync } from 'node:sqlite';
import { defaultIllustrationSettings } from '../../core/illustration.js';
import { DEFAULT_LORE_CONTEXT } from '../../core/lore-context.js';
import { defaultPromptWorkspace } from '../library/prompt-workspace.js';

export function initHarnessHistory(db: DatabaseSync): void {
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS acp_sessions_remote ON acp_sessions(harness,remote_id) WHERE remote_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS acp_session_messages(
      seq INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES acp_sessions(id) ON DELETE CASCADE,
      body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS acp_session_messages_order ON acp_session_messages(session_id,seq);
  `);
}

export function initNarrativeGraphSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS sources_chat_identity
      ON sources(chat_id, id);

    CREATE TABLE IF NOT EXISTS narrative_entities (
      content_kind TEXT NOT NULL DEFAULT 'content' CHECK(content_kind='content'),
      content_id TEXT NOT NULL,
      id TEXT NOT NULL,
      slug TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('character','location','faction','item','rule','concept')),
      name TEXT NOT NULL,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      summary_md TEXT NOT NULL DEFAULT '',
      scene_brief_md TEXT NOT NULL DEFAULT '',
      canon_detail_md TEXT NOT NULL DEFAULT '',
      voice_profile_json TEXT NOT NULL DEFAULT '{}',
      projection_json TEXT NOT NULL DEFAULT '{}',
      sort_order INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(content_id, id),
      UNIQUE(content_id, slug),
      FOREIGN KEY(content_kind, content_id) REFERENCES versions(kind, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS narrative_entities_content_order
      ON narrative_entities(content_id, archived, sort_order, id);

    CREATE TABLE IF NOT EXISTS narrative_relations (
      content_id TEXT NOT NULL,
      id TEXT NOT NULL,
      from_entity_id TEXT NOT NULL,
      to_entity_id TEXT NOT NULL,
      relation_kind TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT 'directed' CHECK(direction IN ('directed','mutual')),
      summary_md TEXT NOT NULL DEFAULT '',
      voice_hint_md TEXT NOT NULL DEFAULT '',
      visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','secret','known-by')),
      epistemic_id TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(content_id, id),
      CHECK(from_entity_id <> to_entity_id),
      FOREIGN KEY(content_id, from_entity_id) REFERENCES narrative_entities(content_id, id) ON DELETE CASCADE,
      FOREIGN KEY(content_id, to_entity_id) REFERENCES narrative_entities(content_id, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS narrative_relations_from
      ON narrative_relations(content_id, from_entity_id);
    CREATE INDEX IF NOT EXISTS narrative_relations_to
      ON narrative_relations(content_id, to_entity_id);
    CREATE INDEX IF NOT EXISTS narrative_relations_epistemic
      ON narrative_relations(content_id, epistemic_id) WHERE epistemic_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS narrative_voice_seeds (
      content_id TEXT NOT NULL,
      id TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      channel TEXT NOT NULL DEFAULT 'dialogue' CHECK(channel IN ('dialogue','interior','narration','letter')),
      partner_ids_json TEXT NOT NULL DEFAULT '[]',
      situation_tags_json TEXT NOT NULL DEFAULT '[]',
      intent_tags_json TEXT NOT NULL DEFAULT '[]',
      visibility_json TEXT NOT NULL DEFAULT '{"kind":"public"}',
      text_md TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(content_id, id),
      FOREIGN KEY(content_id, entity_id) REFERENCES narrative_entities(content_id, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS narrative_voice_seeds_entity
      ON narrative_voice_seeds(content_id, entity_id, priority DESC, id);

    CREATE TABLE IF NOT EXISTS narrative_epistemics (
      content_kind TEXT NOT NULL DEFAULT 'content' CHECK(content_kind='content'),
      content_id TEXT NOT NULL,
      id TEXT NOT NULL,
      slug TEXT NOT NULL,
      subject_entity_id TEXT,
      title TEXT NOT NULL,
      truth_md TEXT NOT NULL,
      reveal_condition_md TEXT NOT NULL DEFAULT '',
      disclosure_policy TEXT NOT NULL DEFAULT 'dramatic_irony' CHECK(disclosure_policy IN ('strict','hint_only','dramatic_irony')),
      default_revealed INTEGER NOT NULL DEFAULT 0 CHECK(default_revealed IN (0,1)),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(content_id, id),
      UNIQUE(content_id, slug),
      FOREIGN KEY(content_kind, content_id) REFERENCES versions(kind, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS narrative_epistemics_subject
      ON narrative_epistemics(content_id, subject_entity_id) WHERE subject_entity_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS narrative_epistemic_holders (
      content_id TEXT NOT NULL,
      epistemic_id TEXT NOT NULL,
      holder_entity_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('knows','believes','suspects','unaware')),
      perceived_md TEXT NOT NULL DEFAULT '',
      observable_behavior_md TEXT NOT NULL DEFAULT '',
      cover_story_md TEXT NOT NULL DEFAULT '',
      permitted_clues_md TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY(content_id, epistemic_id, holder_entity_id),
      FOREIGN KEY(content_id, epistemic_id) REFERENCES narrative_epistemics(content_id, id) ON DELETE CASCADE,
      FOREIGN KEY(content_id, holder_entity_id) REFERENCES narrative_entities(content_id, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS narrative_epistemic_holders_holder
      ON narrative_epistemic_holders(content_id, holder_entity_id);

    CREATE TABLE IF NOT EXISTS narrative_ledger_events (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      source_id TEXT,
      source_hash TEXT,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('fact','epistemic','thread')),
      op TEXT NOT NULL CHECK(op IN ('assert','supersede','resolve','retract')),
      claim_id TEXT NOT NULL,
      supersedes_event_id TEXT,
      status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status IN ('confirmed','proposed')),
      origin TEXT NOT NULL CHECK(origin IN ('author','mcp','handover','reanchored','extracted')),
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(chat_id, source_id) REFERENCES sources(chat_id, id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS narrative_event_source_seq
      ON narrative_ledger_events(chat_id, source_id, seq) WHERE source_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS narrative_event_root_seq
      ON narrative_ledger_events(chat_id, seq) WHERE source_id IS NULL;
    CREATE INDEX IF NOT EXISTS narrative_ledger_chat_claim
      ON narrative_ledger_events(chat_id, claim_id, created_at, id);

    CREATE TABLE IF NOT EXISTS chat_turn_frame (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      head_source_id TEXT,
      defaults_json TEXT NOT NULL DEFAULT '{}',
      direction_json TEXT,
      revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
      updated_at TEXT NOT NULL
    );
  `);
}

export function initCredentialsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS credentials(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,value TEXT);
    CREATE TABLE IF NOT EXISTS access_sessions(token_hash TEXT PRIMARY KEY,authority_hash TEXT NOT NULL,last_seen_at INTEGER NOT NULL DEFAULT 0);
  `);
}

export function initResponseStreamsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS response_stream_tasks (
      task_kind TEXT NOT NULL, task_id TEXT NOT NULL,
      chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
      run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
      owner TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(task_kind, task_id)
    );
    CREATE TABLE IF NOT EXISTS response_stream_chunks (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      task_kind TEXT NOT NULL, task_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
      segment INTEGER NOT NULL, offset INTEGER NOT NULL, text TEXT NOT NULL,
      FOREIGN KEY(task_kind, task_id) REFERENCES response_stream_tasks(task_kind, task_id) ON DELETE CASCADE,
      UNIQUE(task_kind, task_id, attempt_id, segment, offset)
    );
    CREATE INDEX IF NOT EXISTS response_stream_cursor ON response_stream_chunks(task_kind, task_id, seq);
    CREATE TABLE IF NOT EXISTS response_stream_sequence (
      id INTEGER PRIMARY KEY CHECK(id=1),
      seq INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO response_stream_sequence(id,seq) VALUES(1,0);
  `);
}

export function initV16MigrationTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_story_guides(
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      config TEXT NOT NULL,
      brief TEXT,
      cards TEXT
    );
    CREATE TABLE IF NOT EXISTS attachment_blobs (
      hash TEXT PRIMARY KEY,bytes BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS scene_context (
      source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      request_text TEXT,
      request_enabled INTEGER NOT NULL DEFAULT 1 CHECK(request_enabled IN (0,1)),
      scene_enabled INTEGER NOT NULL DEFAULT 1 CHECK(scene_enabled IN (0,1))
    );
    CREATE TABLE IF NOT EXISTS execution_tool_diagnostics (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
      job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
      illustration_job_id TEXT REFERENCES illustration_jobs(id) ON DELETE CASCADE,
      generation INTEGER,worker TEXT,origin TEXT NOT NULL,data TEXT NOT NULL,
      CHECK ((run_id IS NOT NULL) + (job_id IS NOT NULL) + (illustration_job_id IS NOT NULL) = 1)
    );
    CREATE INDEX IF NOT EXISTS execution_diagnostics_run ON execution_tool_diagnostics(run_id,seq);
    CREATE INDEX IF NOT EXISTS execution_diagnostics_job ON execution_tool_diagnostics(job_id,seq);
    CREATE INDEX IF NOT EXISTS execution_diagnostics_illustration ON execution_tool_diagnostics(illustration_job_id,seq);
    CREATE TABLE IF NOT EXISTS theme_assets(
      hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('font','image')),
      mime TEXT NOT NULL,
      bytes BLOB,
      byte_length INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS library_folder_covers(
      folder_id TEXT PRIMARY KEY REFERENCES library_folders(id) ON DELETE CASCADE,
      hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS event_sequence (
      id INTEGER PRIMARY KEY CHECK(id=1),
      seq INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prompt_workspace_state (
      id INTEGER PRIMARY KEY CHECK(id=1),
      seq INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS scene_titles (
      source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
      title TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dismissed_reader_runs (
      run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS illustration_presentations (
      source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS illustration_continuity (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activity_acknowledgements (
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      key_hash TEXT NOT NULL,
      activity_key TEXT NOT NULL,
      PRIMARY KEY(chat_id, key_hash)
    );
    CREATE TABLE IF NOT EXISTS bot_defaults (
      bot_id TEXT PRIMARY KEY,
      body TEXT NOT NULL
    );
  `);
}

export function initV18MigrationTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS resource_undo_entries (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      saved_revision INTEGER NOT NULL,
      model TEXT NOT NULL,
      PRIMARY KEY(kind, id, seq)
    );
    CREATE INDEX IF NOT EXISTS resource_undo_entries_revision
      ON resource_undo_entries(kind, id, saved_revision);
  `);
}

export function initProviderBatchesSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_batches(
      attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),
      owner_kind TEXT NOT NULL CHECK(owner_kind IN ('run','job')),
      run_id TEXT REFERENCES runs(id),
      job_id TEXT REFERENCES jobs(id),
      protocol TEXT NOT NULL CHECK(protocol IN ('anthropic-messages-v1','google-gemini-v1','vertex-gemini-v1')),
      ordinal INTEGER NOT NULL,
      batch_id TEXT,
      custom_id TEXT NOT NULL,
      request_sha256 TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(
        (owner_kind='run' AND run_id IS NOT NULL AND job_id IS NULL)
        OR (owner_kind='job' AND job_id IS NOT NULL AND run_id IS NULL)
      ),
      UNIQUE(protocol, batch_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS provider_batches_run_ordinal
      ON provider_batches(run_id, ordinal) WHERE owner_kind='run';
    CREATE UNIQUE INDEX IF NOT EXISTS provider_batches_job_ordinal
      ON provider_batches(job_id, ordinal) WHERE owner_kind='job';
  `);
}

export const CHAT_VARIABLE_TABLES = {
  chat_variable_states:
    'chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,revision INTEGER NOT NULL,values_json TEXT NOT NULL',
  chat_variable_journal:
    'chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,request_key TEXT NOT NULL,payload_hash TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(chat_id,request_key)',
  chat_variable_outputs:
    'source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,body TEXT NOT NULL',
} as const;

export function createCanonicalSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT NOT NULL, head_revision TEXT, settings_revision INTEGER NOT NULL, settings TEXT NOT NULL, created_at TEXT NOT NULL, pinned_at TEXT, forked_from_chat_id TEXT, forked_from_source_id TEXT);
    CREATE TABLE runs (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), parent_revision TEXT, status TEXT NOT NULL, request TEXT NOT NULL, snapshot TEXT NOT NULL, request_key TEXT NOT NULL, command TEXT NOT NULL, source_revision TEXT, error TEXT, usage TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, partial_text TEXT, UNIQUE(chat_id,request_key));
    CREATE UNIQUE INDEX one_active_run_per_chat ON runs(chat_id) WHERE status IN ('queued','running');
    CREATE INDEX runs_chat_activity ON runs(chat_id,created_at DESC);
    CREATE TABLE sources (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), run_id TEXT UNIQUE REFERENCES runs(id), parent_revision TEXT REFERENCES sources(id), text TEXT NOT NULL, hash TEXT NOT NULL, created_at TEXT NOT NULL, request_text TEXT, is_opening INTEGER NOT NULL DEFAULT 0 CHECK(is_opening IN (0,1)));
    CREATE TABLE jobs (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), source_revision TEXT NOT NULL REFERENCES sources(id), source_hash TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('translation','status','image')), status TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0, owner TEXT, input TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, UNIQUE(source_revision,kind,revision));
    CREATE TABLE job_results (job_id TEXT PRIMARY KEY REFERENCES jobs(id), generation INTEGER NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE model_inputs (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id), input TEXT NOT NULL);
    CREATE TABLE tool_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id), event TEXT NOT NULL);
    CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL REFERENCES chats(id), kind TEXT NOT NULL, entity_id TEXT NOT NULL, at TEXT NOT NULL);
    CREATE INDEX chat_events ON events(chat_id,seq);
    CREATE TABLE provider_connection_tests (id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, model_id TEXT NOT NULL, model_revision INTEGER NOT NULL, status TEXT NOT NULL, sent_at TEXT, body TEXT NOT NULL);
    CREATE UNIQUE INDEX one_active_connection_test_per_model ON provider_connection_tests(model_id) WHERE status='running';

    CREATE TABLE app_metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE image_blobs(hash TEXT PRIMARY KEY,mime TEXT NOT NULL,bytes BLOB,byte_length INTEGER);
    CREATE TABLE image_metadata(hash TEXT PRIMARY KEY REFERENCES image_blobs(hash) ON DELETE CASCADE,body TEXT NOT NULL);
    CREATE TABLE scene_checkpoints(
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      checkpoint_id TEXT NOT NULL,
      body TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(chat_id, checkpoint_id)
    );
    CREATE TABLE import_operations(key TEXT PRIMARY KEY,digest TEXT NOT NULL,result TEXT NOT NULL);
    CREATE TABLE maintenance(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER NOT NULL,status TEXT NOT NULL CHECK(status IN ('open','closed')),reason TEXT,updated_at TEXT NOT NULL);
    CREATE TABLE image_cleanup_candidates(hash TEXT PRIMARY KEY);

    CREATE TABLE versions (kind TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,body TEXT NOT NULL,title TEXT,subkind TEXT,summary_json TEXT,PRIMARY KEY(kind,id));
    CREATE TABLE provider_settings (kind TEXT NOT NULL CHECK(kind IN ('connection','model')),id TEXT NOT NULL,revision INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(kind,id));
    CREATE TABLE profiles (chat_id TEXT PRIMARY KEY REFERENCES chats(id),body TEXT NOT NULL);
    CREATE TABLE prompt_workspace (id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL);
    CREATE TABLE library_hidden (kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id));
    CREATE TABLE attempts (id TEXT PRIMARY KEY,chat_id TEXT REFERENCES chats(id),run_id TEXT REFERENCES runs(id),job_id TEXT REFERENCES jobs(id),role TEXT NOT NULL,connection_id TEXT NOT NULL,model_id TEXT NOT NULL,status TEXT NOT NULL,request TEXT NOT NULL,response TEXT,input_tokens INTEGER,output_tokens INTEGER,cost_usd REAL,raw_usage TEXT,price_revision TEXT,error TEXT,started_at TEXT,usage_kind TEXT NOT NULL DEFAULT 'unclassified',is_synthetic INTEGER NOT NULL DEFAULT 0,usage_detached INTEGER NOT NULL DEFAULT 0,estimated_usd REAL,estimated_subtotal_usd REAL,estimate_status TEXT);
    CREATE INDEX attempts_usage_period ON attempts(is_synthetic,started_at);
    CREATE INDEX attempts_usage_model ON attempts(connection_id,model_id,started_at);
    CREATE TABLE assets (id TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES chats(id),body TEXT NOT NULL,hash TEXT NOT NULL REFERENCES image_blobs(hash));
    CREATE TABLE source_edits(source_id TEXT NOT NULL REFERENCES sources(id),revision INTEGER NOT NULL,text TEXT NOT NULL,hash TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(source_id,revision));
    CREATE TABLE font_assets(id TEXT PRIMARY KEY, metadata TEXT NOT NULL, bytes BLOB, byte_length INTEGER);

    CREATE TABLE library_organization_state(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL CHECK(revision>0));
    CREATE TABLE library_folders(id TEXT PRIMARY KEY,category TEXT NOT NULL CHECK(category IN ('bot','persona','module','prompts')),title TEXT NOT NULL,sort_position INTEGER NOT NULL CHECK(sort_position>=0));
    CREATE TABLE library_placements(kind TEXT NOT NULL CHECK(kind IN ('content','prompt-preset')),id TEXT NOT NULL,category TEXT NOT NULL CHECK(category IN ('bot','persona','module','prompts')),folder_id TEXT REFERENCES library_folders(id),PRIMARY KEY(kind,id));
    CREATE INDEX library_placements_folder ON library_placements(folder_id);

    CREATE TABLE chat_organization(chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,bot_id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),sort_position INTEGER NOT NULL);
    CREATE INDEX chat_organization_bot ON chat_organization(bot_id,sort_position);
    CREATE TABLE chat_prompt_options(chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,revision INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE TABLE chat_option_pending(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL UNIQUE REFERENCES chats(id) ON DELETE CASCADE,body TEXT NOT NULL);
    CREATE TABLE chat_lore_state(chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,body TEXT NOT NULL);
    CREATE TABLE lore_context_defaults(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL CHECK(revision>0),body TEXT NOT NULL);
    ${Object.entries(CHAT_VARIABLE_TABLES)
      .map(([table, definition]) => `CREATE TABLE ${table}(${definition});`)
      .join('\n    ')}

    CREATE TABLE chat_author_notes(
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 1,
      notes TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE context_checkpoints(id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,chat_id TEXT REFERENCES chats(id),revision INTEGER NOT NULL,hash TEXT NOT NULL,origin TEXT NOT NULL,plan TEXT NOT NULL,created_at TEXT NOT NULL,activated INTEGER NOT NULL);
    CREATE TABLE context_heads(scope_key TEXT PRIMARY KEY,chat_id TEXT REFERENCES chats(id),revision INTEGER NOT NULL,checkpoint_id TEXT REFERENCES context_checkpoints(id));
    CREATE TABLE context_commands(scope_key TEXT NOT NULL,chat_id TEXT NOT NULL REFERENCES chats(id),request_key TEXT NOT NULL,command_hash TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(scope_key,request_key));
    CREATE TABLE context_jobs(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES chats(id),request_key TEXT NOT NULL,command TEXT NOT NULL,status TEXT NOT NULL,snapshot TEXT,checkpoint TEXT,error TEXT,noop INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(chat_id,request_key));
    CREATE UNIQUE INDEX one_active_context_job ON context_jobs(chat_id) WHERE status IN ('queued','running');
    CREATE TABLE context_job_attempts(job_id TEXT NOT NULL REFERENCES context_jobs(id),attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id),PRIMARY KEY(job_id,attempt_id));

    CREATE TABLE acp_sessions(
      id TEXT PRIMARY KEY,
      scope_key TEXT NOT NULL,
      chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
      scope TEXT NOT NULL,
      title TEXT NOT NULL,
      model_id TEXT,
      thought_level TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      harness TEXT NOT NULL DEFAULT 'agy' CHECK(harness IN ('agy','codex','claude')),
      remote_id TEXT
    );
    CREATE INDEX acp_sessions_scope ON acp_sessions(chat_id,updated_at DESC);

    CREATE TABLE illustration_settings (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
    CREATE TABLE illustration_references (chat_id TEXT PRIMARY KEY REFERENCES chats(id), revision INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE TABLE illustration_jobs (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), source_revision TEXT NOT NULL REFERENCES sources(id), source_hash TEXT NOT NULL, origin TEXT NOT NULL CHECK(origin IN ('automatic','manual')), status TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0, owner TEXT, attempt INTEGER NOT NULL DEFAULT 1, input TEXT NOT NULL, diagnostic TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX illustration_jobs_source ON illustration_jobs(source_revision,created_at);
    CREATE INDEX illustration_jobs_chat ON illustration_jobs(chat_id,created_at);
    CREATE TABLE illustration_images (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES illustration_jobs(id), chat_id TEXT NOT NULL REFERENCES chats(id), position INTEGER NOT NULL, mime TEXT NOT NULL, hash TEXT NOT NULL REFERENCES image_blobs(hash), body TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE INDEX illustration_images_job ON illustration_images(job_id,position);

    CREATE TABLE reading_positions(
      client_id TEXT NOT NULL,chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      target TEXT NOT NULL,revision INTEGER NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(client_id,chat_id)
    );
    CREATE INDEX reading_position_recent ON reading_positions(chat_id,updated_at DESC);
    CREATE TABLE bookmarks(
      id TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      target TEXT NOT NULL,title TEXT NOT NULL,note TEXT NOT NULL,quote TEXT NOT NULL,revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL
    );
    CREATE INDEX bookmarks_chat ON bookmarks(chat_id,created_at,id);
  `);

  initCredentialsSchema(db);
  initResponseStreamsSchema(db);
  initV16MigrationTables(db);
  initV18MigrationTables(db);
  initProviderBatchesSchema(db);

  db.exec(`
    CREATE TABLE push_subscriptions(
      id TEXT PRIMARY KEY,client_id TEXT NOT NULL,session_hash TEXT NOT NULL REFERENCES access_sessions(token_hash) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,keys TEXT NOT NULL,preferences TEXT NOT NULL,origin TEXT NOT NULL,
      revision INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,last_error TEXT,
      UNIQUE(session_hash,client_id)
    );
    CREATE TABLE push_outbox(
      id INTEGER PRIMARY KEY,subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
      event_key TEXT NOT NULL,chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
      source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
      kind TEXT NOT NULL,representation TEXT NOT NULL DEFAULT 'original',status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,next_at TEXT NOT NULL,expires_at TEXT NOT NULL,created_at TEXT NOT NULL,
      UNIQUE(subscription_id,event_key)
    );
    CREATE INDEX push_outbox_due ON push_outbox(status,next_at);
    CREATE INDEX push_outbox_chat ON push_outbox(chat_id);
  `);

  initHarnessHistory(db);
  initNarrativeGraphSchema(db);
  db.prepare('INSERT INTO prompt_workspace(id,body) VALUES(1,?)').run(
    JSON.stringify(defaultPromptWorkspace())
  );
  db.prepare('INSERT INTO lore_context_defaults(id,revision,body) VALUES(1,1,?)').run(
    JSON.stringify(DEFAULT_LORE_CONTEXT)
  );
  db.prepare('INSERT INTO library_organization_state(id,revision) VALUES(1,1)').run();
  db.prepare('INSERT OR IGNORE INTO illustration_settings(id,body) VALUES(1,?)').run(
    JSON.stringify(defaultIllustrationSettings())
  );
  db.prepare('INSERT OR IGNORE INTO event_sequence(id,seq) VALUES(1,0)').run();
}
