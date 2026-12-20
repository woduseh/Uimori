import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync, constants, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const MAX_RESULT_CHARS = 400_000;
const DEFAULT_MAX_CELL_CHARS = 16_000;
const MAX_CELL_CHARS = 200_000;
const DEFAULT_QUERY_TIMEOUT_MS = 4_000;
const BLOCKED_FUNCTIONS = new Set(['load_extension', 'zeroblob', 'randomblob']);

const VIEW_NAMES = [
  'agent_resources',
  'agent_chats',
  'agent_messages',
  'agent_translations',
  'agent_notes',
  'agent_bookmarks',
  'agent_variables',
  'agent_illustrations',
  'agent_themes',
  'agent_usage',
  'agent_narrative_entities',
  'agent_narrative_relations',
  'agent_narrative_voice_seeds',
  'agent_narrative_epistemics',
  'agent_narrative_epistemic_holders',
  'agent_narrative_ledger',
  'agent_turn_frames',
  'agent_scene_checkpoints',
] as const;

const VIEW_NAME_SET = new Set<string>(VIEW_NAMES);
const UNFILTERED_VIEW_BASE_TABLES = new Set<string>([
  'attempts',
  'chat_author_notes',
  'bookmarks',
  'chat_variable_states',
  'illustration_jobs',
]);

const ALLOWED_TABLE_FUNCTIONS = new Set(['json_each', 'json_tree']);

const ALLOWED_COLUMNS: Record<string, readonly string[]> = {
  versions: ['kind', 'id', 'revision', 'title', 'subkind', 'summary_json', 'body'],
  library_hidden: ['kind', 'id'],
  chats: ['id', 'title', 'created_at', 'head_revision', 'settings_revision'],
  events: ['seq', 'chat_id', 'kind'],
  profiles: ['chat_id', 'body'],
  sources: [
    'id',
    'parent_revision',
    'chat_id',
    'hash',
    'created_at',
    'text',
    'run_id',
    'request_text',
    'is_opening',
  ],
  source_edits: ['source_id', 'revision', 'text', 'hash'],
  scene_context: ['source_id', 'request_text', 'request_enabled', 'scene_enabled'],
  runs: ['id', 'request'],
  jobs: [
    'id',
    'chat_id',
    'source_revision',
    'source_hash',
    'kind',
    'status',
    'revision',
    'error',
    'created_at',
    'updated_at',
  ],
  job_results: ['job_id', 'result', 'created_at'],
  chat_author_notes: ['chat_id', 'revision', 'notes', 'updated_at'],
  bookmarks: [
    'id',
    'chat_id',
    'source_id',
    'target',
    'title',
    'note',
    'quote',
    'revision',
    'created_at',
    'updated_at',
  ],
  chat_variable_states: ['chat_id', 'revision', 'values_json'],
  illustration_jobs: [
    'id',
    'chat_id',
    'source_revision',
    'source_hash',
    'origin',
    'status',
    'attempt',
    'input',
    'error',
    'created_at',
    'updated_at',
  ],
  attempts: [
    'id',
    'chat_id',
    'run_id',
    'job_id',
    'role',
    'connection_id',
    'model_id',
    'status',
    'request',
    'response',
    'input_tokens',
    'output_tokens',
    'cost_usd',
    'raw_usage',
    'started_at',
    'usage_kind',
    'estimate_status',
    'estimated_usd',
    'estimated_subtotal_usd',
  ],
  narrative_entities: [
    'content_id',
    'id',
    'slug',
    'kind',
    'name',
    'aliases_json',
    'summary_md',
    'scene_brief_md',
    'canon_detail_md',
    'voice_profile_json',
    'projection_json',
    'sort_order',
    'archived',
    'updated_at',
  ],
  narrative_relations: [
    'content_id',
    'id',
    'from_entity_id',
    'to_entity_id',
    'relation_kind',
    'direction',
    'summary_md',
    'voice_hint_md',
    'visibility',
    'epistemic_id',
    'updated_at',
  ],
  narrative_voice_seeds: [
    'content_id',
    'id',
    'entity_id',
    'title',
    'channel',
    'partner_ids_json',
    'situation_tags_json',
    'intent_tags_json',
    'visibility_json',
    'text_md',
    'priority',
    'updated_at',
  ],
  narrative_epistemics: [
    'content_id',
    'id',
    'slug',
    'subject_entity_id',
    'title',
    'truth_md',
    'reveal_condition_md',
    'disclosure_policy',
    'default_revealed',
    'updated_at',
  ],
  narrative_epistemic_holders: [
    'content_id',
    'epistemic_id',
    'holder_entity_id',
    'state',
    'perceived_md',
    'observable_behavior_md',
    'cover_story_md',
    'permitted_clues_md',
    'updated_at',
  ],
  narrative_ledger_events: [
    'id',
    'chat_id',
    'source_id',
    'source_hash',
    'seq',
    'kind',
    'op',
    'claim_id',
    'supersedes_event_id',
    'status',
    'origin',
    'payload',
    'created_at',
  ],
  chat_turn_frame: [
    'chat_id',
    'head_source_id',
    'defaults_json',
    'direction_json',
    'revision',
    'updated_at',
  ],
  scene_checkpoints: ['chat_id', 'checkpoint_id', 'body', 'updated_at'],
};

function stripSqlLiteralsAndComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function unquoteIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (
      (first === '"' && last === '"') ||
      (first === '`' && last === '`') ||
      (first === "'" && last === "'")
    ) {
      return trimmed
        .slice(1, -1)
        .replaceAll(first + first, first)
        .toLowerCase();
    }
    if (first === '[' && last === ']') {
      return trimmed.slice(1, -1).toLowerCase();
    }
  }
  return trimmed.toLowerCase();
}

type SqlToken =
  | { kind: 'word'; value: string; lower: string }
  | { kind: 'quoted'; value: string; lower: string }
  | { kind: 'single_quoted'; value: string; lower: string }
  | { kind: 'punct'; value: string };

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (/\s/u.test(ch)) {
      i++;
      continue;
    }
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'") {
      const start = i;
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      const raw = sql.slice(start, i);
      const unquoted = unquoteIdentifier(raw);
      tokens.push({ kind: 'single_quoted', value: raw, lower: unquoted });
      continue;
    }
    if (ch === '"' || ch === '`') {
      const start = i;
      i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      const raw = sql.slice(start, i);
      const unquoted = unquoteIdentifier(raw);
      tokens.push({ kind: 'quoted', value: raw, lower: unquoted });
      continue;
    }
    if (ch === '[') {
      const start = i;
      i++;
      while (i < sql.length && sql[i] !== ']') i++;
      if (i < sql.length) i++;
      const raw = sql.slice(start, i);
      const unquoted = unquoteIdentifier(raw);
      tokens.push({ kind: 'quoted', value: raw, lower: unquoted });
      continue;
    }
    if (/[A-Za-z_]/u.test(ch)) {
      const start = i;
      i++;
      while (i < sql.length && /[A-Za-z0-9_$]/u.test(sql[i]!)) i++;
      const value = sql.slice(start, i);
      tokens.push({ kind: 'word', value, lower: value.toLowerCase() });
      continue;
    }
    tokens.push({ kind: 'punct', value: ch });
    i++;
  }
  return tokens;
}

function skipBalancedParens(tokens: readonly SqlToken[], start: number): number {
  if (tokens[start]?.kind !== 'punct' || tokens[start]?.value !== '(') return start;
  let depth = 0;
  let i = start;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.kind === 'punct' && tok.value === '(') depth++;
    else if (tok.kind === 'punct' && tok.value === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return tokens.length;
}

function isCteNameToken(
  tok: SqlToken | undefined
): tok is Extract<SqlToken, { kind: 'word' | 'quoted' | 'single_quoted' }> {
  return (
    tok !== undefined &&
    (tok.kind === 'word' || tok.kind === 'quoted' || tok.kind === 'single_quoted')
  );
}

function isWordToken(tok: SqlToken | undefined, keyword: string): boolean {
  return tok !== undefined && tok.kind === 'word' && tok.lower === keyword;
}

function isPunctToken(tok: SqlToken | undefined, punct: string): boolean {
  return tok !== undefined && tok.kind === 'punct' && tok.value === punct;
}

function extractUserCteNames(sql: string): { topLevel: Set<string>; nested: Set<string> } {
  const tokens = tokenizeSql(sql);
  const topLevel = new Set<string>();
  const nested = new Set<string>();
  const scanRange = (from: number, to: number, isRoot: boolean) => {
    let i = from;
    while (i < to) {
      if (isWordToken(tokens[i], 'with')) {
        const targetSet = isRoot && i === 0 ? topLevel : nested;
        i++;
        if (i < to && isWordToken(tokens[i], 'recursive')) i++;
        while (i < to) {
          const nameTok = tokens[i];
          if (!isCteNameToken(nameTok)) {
            throw new Error('DATA_QUERY_FORBIDDEN: invalid CTE declaration');
          }
          let j = i + 1;
          if (j < to && isPunctToken(tokens[j], '(')) {
            j = skipBalancedParens(tokens, j);
          }
          if (j >= to || !isWordToken(tokens[j], 'as')) {
            throw new Error('DATA_QUERY_FORBIDDEN: invalid CTE declaration');
          }
          targetSet.add(nameTok.lower);
          j++;
          if (j < to && isWordToken(tokens[j], 'not')) j++;
          if (j < to && isWordToken(tokens[j], 'materialized')) j++;
          if (j < to && isPunctToken(tokens[j], '(')) {
            const bodyEnd = skipBalancedParens(tokens, j);
            scanRange(j + 1, Math.max(j + 1, bodyEnd - 1), false);
            i = bodyEnd;
          } else {
            throw new Error('DATA_QUERY_FORBIDDEN: invalid CTE declaration');
          }
          if (i < to && isPunctToken(tokens[i], ',')) {
            i++;
            continue;
          }
          break;
        }
        continue;
      }
      i++;
    }
  };
  scanRange(0, tokens.length, true);
  return { topLevel, nested };
}

function installViews(db: DatabaseSync, internalPrefix: string, ancestryCteName: string) {
  const v = (name: string) => `${internalPrefix}_${name}`;
  db.exec(`
    CREATE TEMP VIEW ${v('agent_resources')} AS
      SELECT v.id,v.revision,json_extract(v.body,'$.kind') kind,json_extract(v.body,'$.kind') category,json_extract(v.body,'$.title') title,
        json_extract(v.body,'$.description') description,
        CASE
          WHEN json_extract(v.body,'$.format')='native-work-v1'
            THEN json_object('format','native-work-v1','work',json_extract(v.body,'$.work'))
          WHEN json_extract(v.body,'$.format')='native-persona-v1'
            THEN json_object('format','native-persona-v1','persona',json_extract(v.body,'$.persona'))
          WHEN json_extract(v.body,'$.format')='native-module-v1'
            THEN json_object('format','native-module-v1','module',json_extract(v.body,'$.module'))
          ELSE json_object('card',json_extract(v.body,'$.package.nativeRisu.card'),
                           'module',json_extract(v.body,'$.package.nativeRisu.module'))
        END document
      FROM versions v WHERE v.kind='content' AND NOT EXISTS
        (SELECT 1 FROM library_hidden h WHERE h.kind=v.kind AND h.id=v.id)
      UNION ALL
      SELECT v.id,v.revision,'prompt',json_extract(v.body,'$.role'),json_extract(v.body,'$.title'),'Saved prompt',
        json_object('program',json_extract(v.body,'$.program'),'values',json_extract(v.body,'$.values'))
      FROM versions v WHERE v.kind='prompt-preset' AND NOT EXISTS
        (SELECT 1 FROM library_hidden h WHERE h.kind=v.kind AND h.id=v.id);
    CREATE TEMP VIEW agent_resources AS SELECT * FROM ${v('agent_resources')};
    CREATE TEMP VIEW ${v('agent_chats')} AS
      SELECT c.id,c.title,c.created_at,c.head_revision,
        COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=c.id AND kind IN ('chat.title.manual','chat.title.generated')),0) AS title_revision,
        c.settings_revision,
        json_extract(p.body,'$.packageAttachments') attachments
      FROM chats c LEFT JOIN profiles p ON p.chat_id=c.id;
    CREATE TEMP VIEW agent_chats AS SELECT * FROM ${v('agent_chats')};
    CREATE TEMP VIEW ${v('agent_messages')} AS
      WITH RECURSIVE ${ancestryCteName}(chat_id,head_revision,id,depth) AS (
        SELECT c.id,c.head_revision,c.head_revision,0
        FROM chats c WHERE c.head_revision IS NOT NULL
        UNION ALL SELECT a.chat_id,a.head_revision,s.parent_revision,a.depth+1
        FROM ${ancestryCteName} a JOIN sources s ON s.id=a.id WHERE s.parent_revision IS NOT NULL
      )
      SELECT s.id,s.chat_id,c.head_revision,s.parent_revision,
        CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END AS active_branch,
        COALESCE(sc.scene_enabled,1) AS scene_enabled,
        s.is_opening,
        COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash) AS hash,s.created_at,
        CASE WHEN a.id IS NOT NULL AND COALESCE(sc.scene_enabled,1)=1
          THEN row_number() OVER (
            PARTITION BY s.chat_id, (CASE WHEN a.id IS NOT NULL AND COALESCE(sc.scene_enabled,1)=1 THEN 1 ELSE 0 END)
            ORDER BY a.depth DESC
          )
          ELSE NULL
        END AS scene_number,
        CASE WHEN COALESCE(sc.request_enabled,1)=0 THEN NULL ELSE COALESCE(sc.request_text,r.request,s.request_text) END AS request,
        COALESCE((SELECT text FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.text) AS text
      FROM sources s
      JOIN chats c ON c.id=s.chat_id
      LEFT JOIN ${ancestryCteName} a ON a.chat_id=s.chat_id AND a.id=s.id
      LEFT JOIN runs r ON r.id=s.run_id
      LEFT JOIN scene_context sc ON sc.source_id=s.id;
    CREATE TEMP VIEW agent_messages AS SELECT * FROM ${v('agent_messages')};
    CREATE TEMP VIEW ${v('agent_usage')} AS
      SELECT a.id,a.chat_id,a.run_id,a.job_id,a.role,a.model_id,a.status,a.input_tokens,a.output_tokens,
        a.cost_usd,a.estimate_status,a.estimated_usd,a.estimated_subtotal_usd,
        COALESCE(
          CASE WHEN a.cost_usd>=0 THEN a.cost_usd END,
          CASE WHEN a.estimate_status='estimated' AND a.estimated_usd>=0 THEN a.estimated_usd END,
          CASE WHEN a.estimate_status='partial' AND a.estimated_subtotal_usd>=0 THEN a.estimated_subtotal_usd END
        ) AS effective_usd,
        a.connection_id,
        a.usage_kind,
        a.started_at,
        COALESCE(json_extract(a.request,'$.executionMode'),'realtime') AS execution_mode,
        COALESCE(
          json_extract(a.raw_usage,'$.service_tier'),
          json_extract(a.raw_usage,'$.trafficType')
        ) AS service_tier,
        COALESCE(
          json_extract(a.raw_usage,'$.input_tokens_details.cached_tokens'),
          json_extract(a.raw_usage,'$.prompt_tokens_details.cached_tokens'),
          json_extract(a.raw_usage,'$.cache_read_input_tokens'),
          json_extract(a.raw_usage,'$.total_cached_tokens'),
          json_extract(a.raw_usage,'$.cachedContentTokenCount'),
          json_extract(a.raw_usage,'$.prompt_cache_hit_tokens')
        ) AS cache_read_tokens,
        COALESCE(
          json_extract(a.raw_usage,'$.input_tokens_details.cache_write_tokens'),
          json_extract(a.raw_usage,'$.prompt_tokens_details.cache_write_tokens'),
          json_extract(a.raw_usage,'$.cache_creation_input_tokens')
        ) AS cache_write_tokens,
        json_extract(a.response,'$.estimatedCost.notes') AS estimate_notes
      FROM attempts a;
    CREATE TEMP VIEW agent_usage AS SELECT * FROM ${v('agent_usage')};
    CREATE TEMP VIEW ${v('agent_translations')} AS
      SELECT j.id,j.chat_id,j.source_revision,j.source_hash,j.status,j.revision,j.error,j.created_at,j.updated_at,
        json_extract(r.result,'$.text') AS text
      FROM jobs j LEFT JOIN job_results r ON r.job_id=j.id
      WHERE j.kind='translation';
    CREATE TEMP VIEW agent_translations AS SELECT * FROM ${v('agent_translations')};
    CREATE TEMP VIEW ${v('agent_notes')} AS
      SELECT chat_id,revision,notes,updated_at
      FROM chat_author_notes;
    CREATE TEMP VIEW agent_notes AS SELECT * FROM ${v('agent_notes')};
    CREATE TEMP VIEW ${v('agent_bookmarks')} AS
      SELECT id,chat_id,source_id,target,title,note,quote,revision,created_at,updated_at
      FROM bookmarks;
    CREATE TEMP VIEW agent_bookmarks AS SELECT * FROM ${v('agent_bookmarks')};
    CREATE TEMP VIEW ${v('agent_variables')} AS
      SELECT chat_id,revision,values_json
      FROM chat_variable_states;
    CREATE TEMP VIEW agent_variables AS SELECT * FROM ${v('agent_variables')};
    CREATE TEMP VIEW ${v('agent_illustrations')} AS
      SELECT id,chat_id,source_revision,source_hash,origin,status,attempt,
        json_extract(input,'$.task') AS task,
        json_extract(input,'$.generator') AS generator,
        error,created_at,updated_at
      FROM illustration_jobs;
    CREATE TEMP VIEW agent_illustrations AS SELECT * FROM ${v('agent_illustrations')};
    CREATE TEMP VIEW ${v('agent_themes')} AS
      SELECT v.id,v.revision,json_extract(v.body,'$.title') AS title,
        json_extract(v.body,'$.description') AS description,v.body
      FROM versions v WHERE v.kind='theme' AND NOT EXISTS
        (SELECT 1 FROM library_hidden h WHERE h.kind=v.kind AND h.id=v.id);
    CREATE TEMP VIEW agent_themes AS SELECT * FROM ${v('agent_themes')};
    CREATE TEMP VIEW ${v('agent_narrative_entities')} AS
      SELECT e.content_id,e.id,e.slug,e.kind,e.name,e.aliases_json,
        e.summary_md,e.scene_brief_md,e.canon_detail_md,
        e.voice_profile_json,e.projection_json,e.sort_order,e.archived,e.updated_at
      FROM narrative_entities e
      WHERE NOT EXISTS (SELECT 1 FROM library_hidden h WHERE h.kind='content' AND h.id=e.content_id);
    CREATE TEMP VIEW agent_narrative_entities AS SELECT * FROM ${v('agent_narrative_entities')};
    CREATE TEMP VIEW ${v('agent_narrative_relations')} AS
      SELECT r.content_id,r.id,r.from_entity_id,r.to_entity_id,
        r.relation_kind,r.direction,r.summary_md,r.voice_hint_md,r.visibility,r.epistemic_id,r.updated_at
      FROM narrative_relations r
      WHERE NOT EXISTS (SELECT 1 FROM library_hidden h WHERE h.kind='content' AND h.id=r.content_id);
    CREATE TEMP VIEW agent_narrative_relations AS SELECT * FROM ${v('agent_narrative_relations')};
    CREATE TEMP VIEW ${v('agent_narrative_voice_seeds')} AS
      SELECT s.content_id,s.id,s.entity_id,s.title,s.channel,
        s.partner_ids_json,s.situation_tags_json,s.intent_tags_json,s.visibility_json,
        s.text_md,s.priority,s.updated_at
      FROM narrative_voice_seeds s
      WHERE NOT EXISTS (SELECT 1 FROM library_hidden h WHERE h.kind='content' AND h.id=s.content_id);
    CREATE TEMP VIEW agent_narrative_voice_seeds AS SELECT * FROM ${v('agent_narrative_voice_seeds')};
    CREATE TEMP VIEW ${v('agent_narrative_epistemics')} AS
      SELECT ep.content_id,ep.id,ep.slug,ep.subject_entity_id,ep.title,
        ep.truth_md,ep.reveal_condition_md,ep.disclosure_policy,ep.default_revealed,ep.updated_at
      FROM narrative_epistemics ep
      WHERE NOT EXISTS (SELECT 1 FROM library_hidden h WHERE h.kind='content' AND h.id=ep.content_id);
    CREATE TEMP VIEW agent_narrative_epistemics AS SELECT * FROM ${v('agent_narrative_epistemics')};
    CREATE TEMP VIEW ${v('agent_narrative_epistemic_holders')} AS
      SELECT hld.content_id,hld.epistemic_id,hld.holder_entity_id,hld.state,
        hld.perceived_md,hld.observable_behavior_md,hld.cover_story_md,hld.permitted_clues_md,hld.updated_at
      FROM narrative_epistemic_holders hld
      WHERE NOT EXISTS (SELECT 1 FROM library_hidden h WHERE h.kind='content' AND h.id=hld.content_id);
    CREATE TEMP VIEW agent_narrative_epistemic_holders AS SELECT * FROM ${v('agent_narrative_epistemic_holders')};
    CREATE TEMP VIEW ${v('agent_narrative_ledger')} AS
      SELECT l.id,l.chat_id,l.source_id,l.source_hash,l.seq,l.kind,l.op,
        l.claim_id,l.supersedes_event_id,l.status,l.origin,l.payload,l.created_at
      FROM narrative_ledger_events l
      WHERE EXISTS (SELECT 1 FROM chats c WHERE c.id=l.chat_id);
    CREATE TEMP VIEW agent_narrative_ledger AS SELECT * FROM ${v('agent_narrative_ledger')};
    CREATE TEMP VIEW ${v('agent_turn_frames')} AS
      SELECT f.chat_id,f.head_source_id,f.defaults_json,f.direction_json,f.revision,f.updated_at
      FROM chat_turn_frame f
      WHERE EXISTS (SELECT 1 FROM chats c WHERE c.id=f.chat_id);
    CREATE TEMP VIEW agent_turn_frames AS SELECT * FROM ${v('agent_turn_frames')};
    CREATE TEMP VIEW ${v('agent_scene_checkpoints')} AS
      SELECT cp.chat_id,cp.checkpoint_id AS source_id,
        json_extract(cp.body,'$.workControls') AS work_controls_json,
        COALESCE(json_extract(cp.body,'$.workControlsRevision'),0) AS work_controls_revision,
        json_extract(cp.body,'$.workState') AS work_state_json,
        COALESCE(json_extract(cp.body,'$.workStateRevision'),0) AS work_state_revision,
        cp.updated_at
      FROM scene_checkpoints cp
      WHERE EXISTS (SELECT 1 FROM chats c WHERE c.id=cp.chat_id);
    CREATE TEMP VIEW agent_scene_checkpoints AS SELECT * FROM ${v('agent_scene_checkpoints')};
  `);
}

function viewColumns(db: DatabaseSync) {
  return VIEW_NAMES.map((name) => ({
    name,
    columns: db
      .prepare(`PRAGMA table_info(${name})`)
      .all()
      .map((row) => String(row.name)),
  }));
}

function capInt(name: string, value: unknown, fallback: number, max: number, min = 1) {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n))
    throw new Error(`DATA_RANGE_INVALID: ${name} must be an integer from ${min} to ${max}`);
  return Math.min(max, Math.max(min, Number(n)));
}

export function executeDbQuery(dbPath: string, args: Record<string, unknown>) {
  const allowedKeys = ['sql', 'params', 'limit', 'maxCellChars'];
  const unknown = Object.keys(args).filter((key) => !allowedKeys.includes(key));
  if (unknown.length)
    throw new Error(
      `DATA_UNKNOWN_ARGUMENT: ${unknown.join(', ')}; allowed: ${allowedKeys.join(', ')}`
    );

  const db = new DatabaseSync(dbPath, { readOnly: true, allowExtension: false });
  try {
    const internalPrefix = `uimori_v_${randomBytes(8).toString('hex')}`;
    const ancestryCteName = `ancestry_${randomBytes(8).toString('hex')}`;
    const internalViewSet = new Set(
      VIEW_NAMES.map((name) => `${internalPrefix}_${name}`.toLowerCase())
    );
    db.exec('PRAGMA cache_size=-8192; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=500; BEGIN');
    installViews(db, internalPrefix, ancestryCteName);
    db.exec('PRAGMA query_only=ON');
    const views = viewColumns(db);
    const asksForSchema =
      typeof args.sql === 'string' &&
      /\b(sqlite_(temp_)?(master|schema)|pragma)\b/iu.test(stripSqlLiteralsAndComments(args.sql));
    if (args.sql === undefined || asksForSchema) {
      return {
        ...(asksForSchema
          ? {
              note: 'Schema tables and PRAGMA are not queryable here. These views and columns are everything db_query can read.',
            }
          : {}),
        scope: 'live database; all chats. Filter chat_id explicitly. No draft or inferred facts.',
        views,
        examples: [
          "SELECT id,title,revision FROM agent_resources WHERE kind='bot' ORDER BY title LIMIT 20",
          "SELECT r.id,r.title,e.key AS idx,json_extract(e.value,'$.comment') AS comment FROM agent_resources r,json_each(json_extract(r.document,'$.card.character_book.entries')) e WHERE r.id=? AND lower(json_extract(e.value,'$.content')) LIKE ?",
          'SELECT id,scene_number,substr(text,1,240) AS excerpt FROM agent_messages WHERE chat_id=? AND text LIKE ? ORDER BY scene_number DESC LIMIT 10',
          'SELECT title,head_revision,title_revision,attachments FROM agent_chats WHERE id=?',
          'SELECT model_id,SUM(input_tokens) input_tokens,COUNT(*) calls FROM agent_usage GROUP BY model_id ORDER BY input_tokens DESC LIMIT 10',
        ],
        guidance:
          'SELECT/CTE over these views only. agent_resources.document has roots format/work for Native Works (native-work-v1), card/module for legacy Risu content (SQL $.card maps to JSON Pointer /package/nativeRisu/card), and program/values for prompt presets. Use resource_read or story_edit for exact full reads and edits.',
      };
    }

    if (typeof args.sql !== 'string' || args.sql.length > 12_000)
      throw new Error('DATA_STRING_INVALID: sql must be a string of at most 12000 characters');
    const sql = args.sql.trim().replace(/;\s*$/u, '');
    if (!sql) throw new Error('DATA_SQL_REQUIRED');
    const { topLevel: topLevelCtes, nested: nestedCtes } = extractUserCteNames(sql);
    const internalPrefixLower = internalPrefix.toLowerCase();
    for (const cteName of new Set([...topLevelCtes, ...nestedCtes])) {
      if (
        VIEW_NAME_SET.has(cteName) ||
        internalViewSet.has(cteName) ||
        cteName === ancestryCteName.toLowerCase() ||
        cteName.startsWith(internalPrefixLower)
      ) {
        throw new Error(
          `DATA_VIEW_SHADOW_FORBIDDEN: CTE name "${cteName}" cannot shadow a built-in view`
        );
      }
    }
    const realSchemaTables = new Set(
      db
        .prepare("SELECT lower(name) AS name FROM sqlite_master WHERE type IN ('table','view')")
        .all()
        .map((row) => String(row.name))
    );
    const limit = capInt('limit', args.limit, 50, 500, 1);
    const maxCellChars = capInt(
      'maxCellChars',
      args.maxCellChars,
      DEFAULT_MAX_CELL_CHARS,
      MAX_CELL_CHARS,
      100
    );
    const params = args.params ?? [];
    if (
      !Array.isArray(params) ||
      params.length > 50 ||
      params.some(
        (param) =>
          param !== null &&
          (typeof param === 'number'
            ? !Number.isFinite(param)
            : typeof param !== 'string' || param.length > 12_000)
      )
    )
      throw new Error(
        'DATA_SQL_PARAMS_INVALID: params must be an array of at most 50 null, finite number or string (at most 12000 characters) values'
      );

    const authorizedViewTables = new Set<string>();
    const ancestryLower = ancestryCteName.toLowerCase();
    db.setAuthorizer((action, table, fn, _database, view) => {
      if (action === constants.SQLITE_SELECT || action === constants.SQLITE_RECURSIVE)
        return constants.SQLITE_OK;
      if (action === constants.SQLITE_FUNCTION && !BLOCKED_FUNCTIONS.has((fn ?? '').toLowerCase()))
        return constants.SQLITE_OK;
      if (action === constants.SQLITE_READ) {
        const tableLower = (table ?? '').toLowerCase();
        const viewLower = (view ?? '').toLowerCase();
        if (VIEW_NAME_SET.has(tableLower) || ALLOWED_TABLE_FUNCTIONS.has(tableLower))
          return constants.SQLITE_OK;
        if (
          internalViewSet.has(tableLower) &&
          (VIEW_NAME_SET.has(viewLower) || (!fn && !_database && !view))
        )
          return constants.SQLITE_OK;
        if (
          (internalViewSet.has(viewLower) || viewLower === ancestryLower) &&
          ALLOWED_COLUMNS[tableLower]?.includes(fn ?? '')
        ) {
          if (tableLower) authorizedViewTables.add(tableLower);
          return constants.SQLITE_OK;
        }
        if (
          !fn &&
          !view &&
          tableLower &&
          UNFILTERED_VIEW_BASE_TABLES.has(tableLower) &&
          authorizedViewTables.has(tableLower)
        )
          return constants.SQLITE_OK;
        if (
          !fn &&
          !_database &&
          !view &&
          tableLower &&
          (topLevelCtes.has(tableLower) ||
            (nestedCtes.has(tableLower) && !realSchemaTables.has(tableLower)))
        )
          return constants.SQLITE_OK;
      }
      return constants.SQLITE_DENY;
    });

    const wrapped = `SELECT * FROM (${sql}\n) LIMIT ${limit + 1}`;
    let statement: ReturnType<DatabaseSync['prepare']>;
    try {
      statement = db.prepare(wrapped);
    } catch (error) {
      if (error instanceof Error && /^no such column: [^\r\n]+$/u.test(error.message))
        throw new Error(
          `${error.message}. Columns: ${views.map((view) => `${view.name}(${view.columns.join(', ')})`).join('; ')}`
        );
      if (error instanceof Error && error.message.includes('not authorized'))
        throw new Error(`DATA_QUERY_FORBIDDEN: ${error.message}`);
      throw error;
    }
    if (statement.sourceSQL !== wrapped) throw new Error('DATA_SINGLE_QUERY_REQUIRED');
    statement.setReadBigInts(true);

    const rows: unknown[] = [];
    let truncated = false;
    let truncatedCells = 0;
    let chars = 0;
    for (const row of statement.iterate(...(params as SQLInputValue[]))) {
      if (rows.length >= limit) {
        truncated = true;
        break;
      }
      const projected = Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          typeof value === 'bigint'
            ? value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
              ? Number(value)
              : value.toString()
            : value instanceof Uint8Array
              ? { bytes: value.byteLength, omitted: true }
              : typeof value === 'string' && value.length > maxCellChars
                ? (++truncatedCells,
                  {
                    preview: value.slice(0, maxCellChars),
                    totalChars: value.length,
                    truncated: true,
                  })
                : value,
        ])
      );
      const size = JSON.stringify(projected).length;
      if (chars + size > MAX_RESULT_CHARS) {
        if (rows.length === 0) {
          throw new Error(
            'DATA_ROW_TOO_LARGE: A single row exceeded the result size limit. Select fewer columns or pass a smaller maxCellChars.'
          );
        }
        truncated = true;
        break;
      }
      rows.push(projected);
      chars += size;
    }

    return {
      scope: 'live-database',
      rows,
      truncated,
      truncatedCells,
      ...(truncated || truncatedCells > 0
        ? {
            continuation:
              'Narrow columns/conditions or use deterministic ORDER BY with SQL LIMIT/OFFSET. Large cell previews are not complete values.',
          }
        : {}),
    };
  } finally {
    db.close();
  }
}

const MAX_CHILD_STDOUT_BYTES = 2 * 1024 * 1024;
const CHILD_ENV_FLAG = 'UIMORI_DB_QUERY_CHILD';

export function executeDbQueryAsync(
  dbPath: string,
  args: Record<string, unknown>,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<ReturnType<typeof executeDbQuery>> {
  if (options.signal?.aborted) {
    return Promise.reject(options.signal.reason ?? new Error('ABORTED'));
  }
  if (!dbPath || dbPath === ':memory:' || args.sql === undefined) {
    try {
      return Promise.resolve(executeDbQuery(dbPath, args));
    } catch (error) {
      return Promise.reject(error);
    }
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  const scriptPath = fileURLToPath(new URL(`./db-query.${extension}`, import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--max-old-space-size=256', scriptPath], {
      env: { ...process.env, [CHILD_ENV_FLAG]: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let settled = false;
    let pendingReject: Error | null = null;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const settleResolve = (value: ReturnType<typeof executeDbQuery>) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const settleReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const terminateAndReject = (error: Error) => {
      if (settled || pendingReject) return;
      pendingReject = error;
      cleanup();
      try {
        child.kill('SIGKILL');
      } catch {
        settleReject(error);
      }
    };

    const onAbort = () => {
      const reason = options.signal?.reason;
      terminateAndReject(reason instanceof Error ? reason : new Error('ABORTED'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      terminateAndReject(new Error('DATA_QUERY_TIMEOUT'));
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_CHILD_STDOUT_BYTES) {
        terminateAndReject(new Error('DATA_ROW_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    child.once('error', (error) => settleReject(pendingReject ?? error));
    child.once('close', (code) => {
      if (pendingReject) {
        settleReject(pendingReject);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        settleReject(new Error(code ? `DATA_QUERY_EXIT:${code}` : 'DATA_QUERY_INCOMPLETE'));
        return;
      }
      try {
        const message = JSON.parse(raw) as {
          ok?: boolean;
          result?: ReturnType<typeof executeDbQuery>;
          error?: string;
        };
        if (message?.ok && message.result !== undefined) settleResolve(message.result);
        else settleReject(new Error(message?.error ?? 'DATA_QUERY_FAILED'));
      } catch {
        settleReject(new Error(code ? `DATA_QUERY_EXIT:${code}` : 'DATA_QUERY_INVALID_OUTPUT'));
      }
    });

    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ dbQueryPath: dbPath, args }));
  });
}

if (process.env[CHILD_ENV_FLAG] === '1') {
  try {
    const raw = readFileSync(0, 'utf8');
    const payload = JSON.parse(raw) as { dbQueryPath: string; args: Record<string, unknown> };
    const result = executeDbQuery(payload.dbQueryPath, payload.args);
    process.stdout.write(JSON.stringify({ ok: true, result }));
  } catch (error) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    );
  }
}
