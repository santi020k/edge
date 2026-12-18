import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export interface D1Meta {
  changes: number;
  last_row_id: number;
}

export interface D1Result<T = Record<string, unknown>> {
  meta: D1Meta;
  results: T[];
  success: true;
}

export interface D1PreparedStatementLike {
  all: <T = Record<string, unknown>>() => Promise<D1Result<T>>;
  bind: (...values: unknown[]) => D1PreparedStatementLike;
  first: <T = Record<string, unknown>>(columnName?: string) => Promise<T | null>;
  run: () => Promise<D1Result<never>>;
}

export interface D1DatabaseLike {
  batch: <T = Record<string, unknown>>(statements: readonly D1PreparedStatementLike[]) => Promise<D1Result<T>[]>;
  exec: (query: string) => Promise<{ count: number; duration: number }>;
  prepare: (query: string) => D1PreparedStatementLike;
}

export interface MockD1Database extends D1DatabaseLike {
  close: () => void;
}

function normalizeSqlValue(value: unknown): SQLInputValue {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  return JSON.stringify(value);
}

function cloneRow<T>(row: Record<string, unknown>): T {
  return { ...row } as T;
}

export function createMockD1Database(): MockD1Database {
  const sqlite = new DatabaseSync(":memory:");

  const makeStatement = (query: string, boundValues: readonly unknown[]): D1PreparedStatementLike => ({
    all: <T = Record<string, unknown>>(): Promise<D1Result<T>> => {
      const statement = sqlite.prepare(query);
      const params = boundValues.map(normalizeSqlValue);
      const rows = statement.all(...params) as Record<string, unknown>[];
      return Promise.resolve({
        meta: { changes: 0, last_row_id: 0 },
        results: rows.map((row) => cloneRow<T>(row)),
        success: true,
      });
    },
    bind: (...values: unknown[]) => makeStatement(query, values),
    first: <T = Record<string, unknown>>(columnName?: string): Promise<T | null> => {
      const statement = sqlite.prepare(query);
      const params = boundValues.map(normalizeSqlValue);
      const row = statement.get(...params) as Record<string, unknown> | undefined;
      if (!row) {
        return Promise.resolve(null);
      }
      if (columnName !== undefined) {
        return Promise.resolve((row[columnName] as T | undefined) ?? null);
      }
      return Promise.resolve(cloneRow<T>(row));
    },
    run: (): Promise<D1Result<never>> => {
      const statement = sqlite.prepare(query);
      const params = boundValues.map(normalizeSqlValue);
      const result = statement.run(...params);
      return Promise.resolve({
        meta: {
          changes: Number(result.changes),
          last_row_id: Number(result.lastInsertRowid),
        },
        results: [],
        success: true,
      });
    },
  });

  return {
    batch: async <T = Record<string, unknown>>(statements: readonly D1PreparedStatementLike[]) => {
      const results: D1Result<T>[] = [];
      sqlite.exec("BEGIN");
      try {
        for (const statement of statements) {
          results.push(await statement.all<T>());
        }
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      return results;
    },
    close: () => {
      sqlite.close();
    },
    exec: (query: string) => {
      const start = Date.now();
      sqlite.exec(query);
      return Promise.resolve({ count: 1, duration: Date.now() - start });
    },
    prepare: (query: string) => makeStatement(query, []),
  };
}
