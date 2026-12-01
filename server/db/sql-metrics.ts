import { AsyncLocalStorage } from 'node:async_hooks';
import { type DatabaseSync, StatementSync } from 'node:sqlite';

export type SqlUsage = { statements: number; elapsedMs: number };

const activeUsage = new AsyncLocalStorage<SqlUsage>();

export function isMeasuringSql(): boolean {
  return activeUsage.getStore() !== undefined;
}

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
  return new Proxy(statement, {
    get(target, prop, receiver) {
      if (prop === 'get' || prop === 'all' || prop === 'run') {
        const fn = target[prop] as (...args: unknown[]) => unknown;
        return (...args: unknown[]) => {
          const usage = activeUsage.getStore();
          if (!usage) return fn.apply(target, args);
          return measured(usage, 1, () => fn.apply(target, args));
        };
      }
      if (prop === 'iterate') {
        return (...args: Parameters<StatementSync['iterate']>) => {
          const usage = activeUsage.getStore();
          if (!usage) return target.iterate(...args);
          const iterator = measured(usage, 1, () => target.iterate(...args));
          const next = iterator.next;
          iterator.next = (...nextArgs) => measured(usage, 0, () => next.apply(iterator, nextArgs));
          return iterator;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function instrumentDatabase(db: DatabaseSync): DatabaseSync {
  const originalPrepare = db.prepare;
  db.prepare = function (this: DatabaseSync, ...args: Parameters<DatabaseSync['prepare']>) {
    const usage = activeUsage.getStore();
    if (!usage) return originalPrepare.apply(this, args);
    const statement = measured(usage, 0, () => originalPrepare.apply(this, args));
    return wrapMeasuredStatement(statement);
  };
  db.exec = countedCall(db.exec, 1);
  return db;
}
