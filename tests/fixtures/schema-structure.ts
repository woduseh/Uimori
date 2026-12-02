import { DatabaseSync } from 'node:sqlite';

export type SchemaObject = {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
};

type Row = Record<string, unknown>;

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

function canonicalSql(sql: string | null): string {
  return String(sql ?? '')
    .replace(/^(CREATE TABLE )'([A-Za-z_][A-Za-z0-9_]*)'/iu, '$1$2')
    .replace(/["`]([A-Za-z_][A-Za-z0-9_]*)["`]/gu, '$1')
    .replace(/\s+/gu, ' ')
    .replace(/\s*([(),=<>!|+*/-])\s*/gu, '$1')
    .trim();
}

function checkConstraints(sql: string): string[] {
  const text = canonicalSql(sql);
  const checks: string[] = [];
  for (const match of text.matchAll(/\bCHECK\(/giu)) {
    let depth = 1;
    let end = match.index + match[0].length;
    for (; end < text.length && depth > 0; end++) {
      if (text[end] === '(') depth++;
      else if (text[end] === ')') depth--;
    }
    checks.push(text.slice(match.index, end));
  }
  return checks.sort();
}

function tableStructure(db: DatabaseSync, name: string, sql: string | null) {
  const columns = (db.prepare(`PRAGMA table_xinfo(${quoted(name)})`).all() as Row[]).map((row) => ({
    name: String(row.name),
    type: String(row.type),
    notnull: Number(row.notnull),
    default: row.dflt_value === null ? null : String(row.dflt_value),
    pk: Number(row.pk),
    hidden: Number(row.hidden),
  }));
  const foreignKeyColumns = new Map<number, Row[]>();
  for (const row of db.prepare(`PRAGMA foreign_key_list(${quoted(name)})`).all() as Row[]) {
    const id = Number(row.id);
    foreignKeyColumns.set(id, [...(foreignKeyColumns.get(id) ?? []), row]);
  }
  const foreignKeys = [...foreignKeyColumns.values()]
    .map((rows) => ({
      parent: String(rows[0]!.table),
      columns: rows
        .sort((a, b) => Number(a.seq) - Number(b.seq))
        .map((row) => `${String(row.from)}->${String(row.to)}`),
      onUpdate: String(rows[0]!.on_update),
      onDelete: String(rows[0]!.on_delete),
      match: String(rows[0]!.match),
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const indexes = (db.prepare(`PRAGMA index_list(${quoted(name)})`).all() as Row[])
    .map((index) => ({
      name: index.origin === 'c' ? String(index.name) : null,
      origin: String(index.origin),
      unique: Number(index.unique),
      partial: Number(index.partial),
      columns: (db.prepare(`PRAGMA index_xinfo(${quoted(String(index.name))})`).all() as Row[])
        .filter((column) => Number(column.key) === 1)
        .map((column) => ({
          name: column.name === null ? null : String(column.name),
          descending: Number(column.desc),
          collation: String(column.coll),
        })),
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    columns,
    foreignKeys,
    indexes,
    checks: checkConstraints(String(sql ?? '')),
    autoincrement: /\bAUTOINCREMENT\b/iu.test(String(sql ?? '')),
  };
}

export function schemaStructure(db: DatabaseSync) {
  const objects = db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as SchemaObject[];
  const tableKinds = new Map(
    (
      db
        .prepare("SELECT name,type,wr,strict FROM pragma_table_list WHERE schema='main'")
        .all() as Row[]
    ).map((row) => [String(row.name), row])
  );
  const named = <T>(type: string, describe: (object: SchemaObject) => T) =>
    Object.fromEntries(
      objects
        .filter((object) => object.type === type)
        .map((object) => [object.name, describe(object)])
    );
  return {
    tables: named('table', (object) => {
      const kind = tableKinds.get(object.name)!;
      return {
        kind: String(kind.type),
        withoutRowid: Number(kind.wr),
        strict: Number(kind.strict),
        ...(kind.type === 'virtual' ? { module: canonicalSql(object.sql) } : {}),
        ...tableStructure(db, object.name, object.sql),
      };
    }),
    indexes: named('index', (object) => ({
      table: object.tbl_name,
      definition: canonicalSql(object.sql).replace(/^CREATE (UNIQUE )?INDEX \S+ ON /iu, ''),
    })),
    triggers: named('trigger', (object) => ({
      table: object.tbl_name,
      definition: canonicalSql(object.sql),
    })),
    views: named('view', (object) => ({ definition: canonicalSql(object.sql) })),
  };
}

export function schemaStatements(objects: readonly SchemaObject[]): string[] {
  const virtualTables = objects
    .filter((object) => /^CREATE VIRTUAL TABLE/iu.test(object.sql ?? ''))
    .map((object) => object.name);
  return objects.flatMap((object) =>
    object.sql &&
    !object.name.startsWith('sqlite_') &&
    !virtualTables.some((table) => object.name.startsWith(`${table}_`))
      ? [object.sql]
      : []
  );
}

const CREATION_ORDER = [
  /^CREATE (VIRTUAL )?TABLE /iu,
  /^CREATE (UNIQUE )?INDEX /iu,
  /^CREATE TRIGGER /iu,
  /^CREATE VIEW /iu,
];

export function createDatabaseFromStatements(
  path: string,
  statements: readonly string[],
  userVersion: number
): void {
  const unknown = statements.filter((sql) => !CREATION_ORDER.some((kind) => kind.test(sql)));
  if (unknown.length) throw new Error(`Unrecognized schema statement: ${unknown[0]}`);
  const db = new DatabaseSync(path);
  try {
    for (const kind of CREATION_ORDER)
      for (const sql of statements) if (kind.test(sql)) db.exec(sql);
    db.exec(`PRAGMA user_version=${userVersion}`);
  } finally {
    db.close();
  }
}
