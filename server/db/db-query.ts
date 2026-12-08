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
  'agent_outline',
  'agent_notes',
  'agent_bookmarks',
  'agent_world_state',
  'agent_variables',
  'agent_illustrations',
  'agent_themes',
  'agent_usage',
  'agent_helper_inputs',
] as const;

const ALLOWED_TABLE_FUNCTIONS = new Set(['json_each', 'json_tree']);

const ALLOWED_COLUMNS: Record<string, readonly string[]> = {
  versions: ['kind', 'id', 'revision', 'title', 'subkind', 'summary_json', 'body'],
  library_hidden: ['kind', 'id'],
  chats: ['id', 'title', 'created_at', 'head_revision', 'settings_revision'],
  events: ['seq', 'chat_id', 'kind'],
  profiles: ['chat_id', 'body'],
  sources: ['id', 'parent_revision', 'chat_id', 'hash', 'created_at', 'text', 'run_id'],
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
  outline_nodes: [
    'id',
    'chat_id',
    'parent_id',
    'level',
    'position',
    'title',
    'intent',
    'fixed',
    'revision',
    'created_at',
    'updated_at',
  ],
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
  chat_world_state: ['chat_id', 'revision', 'body', 'updated_at'],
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
    'model_id',
    'status',
    'input_tokens',
    'output_tokens',
    'cost_usd',
    'estimate_status',
    'estimated_usd',
    'estimated_subtotal_usd',
  ],
  helper_task_attempts: ['attempt_id', 'task_id', 'purpose', 'segment'],
  helper_events: ['seq', 'task_id', 'data', 'kind'],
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
    if ((first === '"' && last === '"') || (first === '`' && last === '`')) {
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

function stripSqlCommentsAndSingleQuotedStrings(sql: string): string {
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
    if (ch === "'") {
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
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function extractUserCteNames(sql: string): Set<string> {
  const cleaned = stripSqlCommentsAndSingleQuotedStrings(sql);
  const names = new Set<string>();
  const ident = '(?:"(?:[^"]|"")+"|`(?:[^`]|``)+`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$]*)';
  const head = new RegExp(
    `\\bWITH\\s+(?:RECURSIVE\\s+)?(${ident})\\s*(?:\\([^)]*\\)\\s*)?AS\\b`,
    'giu'
  );
  const sibling = new RegExp(
    `,\\s*(${ident})\\s*(?:\\([^)]*\\)\\s*)?AS\\s*(?:(?:NOT\\s+)?MATERIALIZED\\s*)?\\(`,
    'giu'
  );
  for (const rx of [head, sibling]) {
    for (const match of cleaned.matchAll(rx)) {
      if (match[1]) names.add(unquoteIdentifier(match[1]));
    }
  }
  return names;
}

function installViews(db: DatabaseSync, ancestryCteName: string) {
  db.exec(`
    CREATE TEMP VIEW agent_resources AS
      SELECT v.id,v.revision,json_extract(v.body,'$.kind') kind,json_extract(v.body,'$.kind') category,json_extract(v.body,'$.title') title,
        json_extract(v.body,'$.description') description,
        json_object('card',json_extract(v.body,'$.package.nativeRisu.card'),
                    'module',json_extract(v.body,'$.package.nativeRisu.module')) document
      FROM versions v WHERE v.kind='content' AND NOT EXISTS
        (SELECT 1 FROM library_hidden h WHERE h.kind=v.kind AND h.id=v.id)
      UNION ALL
      SELECT v.id,v.revision,'prompt',json_extract(v.body,'$.role'),json_extract(v.body,'$.title'),'Saved prompt',
        json_object('program',json_extract(v.body,'$.program'),'values',json_extract(v.body,'$.values'))
      FROM versions v WHERE v.kind='prompt-preset' AND NOT EXISTS
        (SELECT 1 FROM library_hidden h WHERE h.kind=v.kind AND h.id=v.id);
    CREATE TEMP VIEW agent_chats AS
      SELECT c.id,c.title,c.created_at,c.head_revision,
        COALESCE((SELECT MAX(seq) FROM events WHERE chat_id=c.id AND kind IN ('chat.title.manual','chat.title.generated')),0) AS title_revision,
        c.settings_revision,
        json_extract(p.body,'$.packageAttachments') attachments
      FROM chats c LEFT JOIN profiles p ON p.chat_id=c.id;
    CREATE TEMP VIEW agent_messages AS
      WITH RECURSIVE ${ancestryCteName}(chat_id,head_revision,id,depth) AS (
        SELECT c.id,c.head_revision,c.head_revision,0
        FROM chats c WHERE c.head_revision IS NOT NULL
        UNION ALL SELECT a.chat_id,a.head_revision,s.parent_revision,a.depth+1
        FROM ${ancestryCteName} a JOIN sources s ON s.id=a.id WHERE s.parent_revision IS NOT NULL
      )
      SELECT s.id,a.chat_id,a.head_revision,
        COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash) AS hash,s.created_at,
        row_number() OVER (PARTITION BY a.chat_id ORDER BY a.depth DESC) scene_number,
        CASE WHEN COALESCE(sc.request_enabled,1)=0 THEN NULL ELSE COALESCE(sc.request_text,r.request) END AS request,
        COALESCE((SELECT text FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.text) AS text
      FROM ${ancestryCteName} a JOIN sources s ON s.id=a.id JOIN runs r ON r.id=s.run_id
      LEFT JOIN scene_context sc ON sc.source_id=s.id WHERE COALESCE(sc.scene_enabled,1)=1;
    CREATE TEMP VIEW agent_helper_inputs AS
      SELECT seq,task_id, json_extract(data,'$.attemptId') attempt_id,
        json_extract(data,'$.helperCall') helper_call, json_extract(data,'$.segment') segment,
        json_extract(data,'$.estimatedInputTokens') estimated_input_tokens,
        json_extract(data,'$.componentEstimates.instructions') instructions_tokens,
        json_extract(data,'$.componentEstimates.toolSchemas') tool_schema_tokens,
        json_extract(data,'$.componentEstimates.history') history_tokens,
        json_extract(data,'$.componentEstimates.source') source_tokens,
        json_extract(data,'$.componentEstimates.toolResults') tool_result_tokens,
        json_extract(data,'$.preparationMs') preparation_ms,
        json_extract(data,'$.compactionMs') compaction_ms,
        json_extract(data,'$.estimator') estimator
      FROM helper_events WHERE kind='input.measured';
    CREATE TEMP VIEW agent_usage AS
      SELECT a.id,a.chat_id,a.run_id,a.job_id,a.role,a.model_id,a.status,a.input_tokens,a.output_tokens,
        a.cost_usd,a.estimate_status,a.estimated_usd,a.estimated_subtotal_usd,
        COALESCE(
          CASE WHEN a.cost_usd>=0 THEN a.cost_usd END,
          CASE WHEN a.estimate_status='estimated' AND a.estimated_usd>=0 THEN a.estimated_usd END,
          CASE WHEN a.estimate_status='partial' AND a.estimated_subtotal_usd>=0 THEN a.estimated_subtotal_usd END
        ) AS effective_usd,
        h.task_id helper_task_id,h.purpose,h.segment
      FROM attempts a LEFT JOIN helper_task_attempts h ON h.attempt_id=a.id;
    CREATE TEMP VIEW agent_translations AS
      SELECT j.id,j.chat_id,j.source_revision,j.source_hash,j.status,j.revision,j.error,j.created_at,j.updated_at,
        json_extract(r.result,'$.text') AS text
      FROM jobs j LEFT JOIN job_results r ON r.job_id=j.id
      WHERE j.kind='translation';
    CREATE TEMP VIEW agent_outline AS
      SELECT id,chat_id,parent_id,level,position,title,intent,fixed,revision,created_at,updated_at
      FROM outline_nodes;
    CREATE TEMP VIEW agent_notes AS
      SELECT chat_id,revision,notes,updated_at
      FROM chat_author_notes;
    CREATE TEMP VIEW agent_bookmarks AS
      SELECT id,chat_id,source_id,target,title,note,quote,revision,created_at,updated_at
      FROM bookmarks;
    CREATE TEMP VIEW agent_world_state AS
      SELECT chat_id,revision,body,updated_at
      FROM chat_world_state;
    CREATE TEMP VIEW agent_variables AS
      SELECT chat_id,revision,values_json
      FROM chat_variable_states;
    CREATE TEMP VIEW agent_illustrations AS
      SELECT id,chat_id,source_revision,source_hash,origin,status,attempt,
        json_extract(input,'$.task') AS task,
        json_extract(input,'$.generator') AS generator,
        error,created_at,updated_at
      FROM illustration_jobs;
    CREATE TEMP VIEW agent_themes AS
      SELECT v.id,v.revision,json_extract(v.body,'$.title') AS title,
        json_extract(v.body,'$.description') AS description,v.body
      FROM versions v WHERE v.kind='theme' AND NOT EXISTS
        (SELECT 1 FROM library_hidden h WHERE h.kind=v.kind AND h.id=v.id);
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
    const ancestryCteName = `ancestry_${randomBytes(8).toString('hex')}`;
    db.exec('PRAGMA cache_size=-8192; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=500; BEGIN');
    installViews(db, ancestryCteName);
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
          'SELECT helper_task_id,SUM(input_tokens) input_tokens,COUNT(*) calls FROM agent_usage WHERE helper_task_id IS NOT NULL GROUP BY helper_task_id ORDER BY input_tokens DESC LIMIT 10',
        ],
        guidance:
          'SELECT/CTE over these views only. agent_resources.document has roots card/module for content and program/values for prompt presets (SQL $.card maps to JSON Pointer /package/nativeRisu/card). Use resource_read or story_edit for exact full reads and edits.',
      };
    }

    if (typeof args.sql !== 'string' || args.sql.length > 12_000)
      throw new Error('DATA_STRING_INVALID: sql must be a string of at most 12000 characters');
    const sql = args.sql.trim().replace(/;\s*$/u, '');
    if (!sql) throw new Error('DATA_SQL_REQUIRED');
    const userCtes = extractUserCteNames(sql);
    for (const viewName of VIEW_NAMES) {
      if (userCtes.has(viewName)) {
        throw new Error(
          `DATA_VIEW_SHADOW_FORBIDDEN: CTE name "${viewName}" cannot shadow a built-in view`
        );
      }
    }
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
    db.setAuthorizer((action, table, fn, _database, view) => {
      if (action === constants.SQLITE_SELECT || action === constants.SQLITE_RECURSIVE)
        return constants.SQLITE_OK;
      if (action === constants.SQLITE_FUNCTION && !BLOCKED_FUNCTIONS.has((fn ?? '').toLowerCase()))
        return constants.SQLITE_OK;
      if (action === constants.SQLITE_READ) {
        if (
          (VIEW_NAMES as readonly string[]).includes(table ?? '') ||
          ALLOWED_TABLE_FUNCTIONS.has(table ?? '')
        )
          return constants.SQLITE_OK;
        if (
          ((VIEW_NAMES as readonly string[]).includes(view ?? '') || view === ancestryCteName) &&
          ALLOWED_COLUMNS[table ?? '']?.includes(fn ?? '')
        ) {
          if (table) authorizedViewTables.add(table);
          return constants.SQLITE_OK;
        }
        if (!fn && !view && table && authorizedViewTables.has(table)) return constants.SQLITE_OK;
        if (!fn && !_database && !view && table && userCtes.has(table.toLowerCase()))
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
