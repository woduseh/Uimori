import { AsyncLocalStorage } from 'node:async_hooks';
import { type DatabaseSync, StatementSync } from 'node:sqlite';

export type SqlUsage = { statements: number; elapsedMs: number };

const activeUsage = new AsyncLocalStorage<SqlUsage>();

export function measureSql<T>(usage: SqlUsage, run: () => T): T {
  return activeUsage.run(usage, run);
}

function measured<T>(usage: SqlUsage, statements: number, run: () => T): T {
  const startedAt = performance.now();
  try {
    return run();
  } finally {
    usage.statements += statements;
    usage.elapsedMs += performance.now() - startedAt;
  }
}

function countedCall<This, Args extends unknown[], Result>(
  original: (this: This, ...args: Args) => Result,
  statements: number
) {
  return function (this: This, ...args: Args): Result {
    const usage = activeUsage.getStore();
    if (!usage) return original.apply(this, args);
    return measured(usage, statements, () => original.apply(this, args));
  };
}

function wrapMeasuredStatement(statement: StatementSync): StatementSync {
  const originalGet = statement.get;
  const originalAll = statement.all;
  const originalRun = statement.run;
  const originalIterate = statement.iterate;
  statement.get = ((...args: unknown[]) => {
    const usage = activeUsage.getStore();
    if (!usage) return originalGet.apply(statement, args as Parameters<StatementSync['get']>);
    return measured(usage, 1, () =>
      originalGet.apply(statement, args as Parameters<StatementSync['get']>)
    );
  }) as StatementSync['get'];
  statement.all = ((...args: unknown[]) => {
    const usage = activeUsage.getStore();
    if (!usage) return originalAll.apply(statement, args as Parameters<StatementSync['all']>);
    return measured(usage, 1, () =>
      originalAll.apply(statement, args as Parameters<StatementSync['all']>)
    );
  }) as StatementSync['all'];
  statement.run = ((...args: unknown[]) => {
    const usage = activeUsage.getStore();
    if (!usage) return originalRun.apply(statement, args as Parameters<StatementSync['run']>);
    return measured(usage, 1, () =>
      originalRun.apply(statement, args as Parameters<StatementSync['run']>)
    );
  }) as StatementSync['run'];
  statement.iterate = ((...args: unknown[]) => {
    const usage = activeUsage.getStore();
    if (!usage)
      return originalIterate.apply(statement, args as Parameters<StatementSync['iterate']>);
    const iterator = measured(usage, 1, () =>
      originalIterate.apply(statement, args as Parameters<StatementSync['iterate']>)
    );
    const next = iterator.next;
    iterator.next = (...nextArgs) => measured(usage, 0, () => next.apply(iterator, nextArgs));
    return iterator;
  }) as StatementSync['iterate'];
  return statement;
}

export function instrumentDatabase(db: DatabaseSync): DatabaseSync {
  const originalPrepare = db.prepare;
  db.prepare = function (this: DatabaseSync, ...args: Parameters<DatabaseSync['prepare']>) {
    const usage = activeUsage.getStore();
    const statement = usage
      ? measured(usage, 0, () => originalPrepare.apply(this, args))
      : originalPrepare.apply(this, args);
    return wrapMeasuredStatement(statement);
  };
  db.exec = countedCall(db.exec, 1);
  return db;
}
