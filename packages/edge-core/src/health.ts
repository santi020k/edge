import type { Context, Handler } from "hono";

export interface HealthProbeResult {
  detail?: string;
  ok: boolean;
}

export type HealthProbe = (context: Context) => Promise<HealthProbeResult> | HealthProbeResult;

export interface HealthRouteOptions {
  checks?: Record<string, HealthProbe>;
  revision?: string;
  service: string;
  version: string;
}

export function createHealthRoute(options: HealthRouteOptions): Handler {
  return async (context) => {
    const startedAt = Date.now();
    const checkEntries = Object.entries(options.checks ?? {});
    const checks: Record<string, { detail?: string; durationMs: number; ok: boolean }> = {};
    let healthy = true;

    const probeResults = await Promise.all(
      checkEntries.map(async ([name, probe]) => {
        const probeStart = Date.now();
        try {
          const outcome = await probe(context);
          return [
            name,
            {
              ...(outcome.detail ? { detail: outcome.detail } : {}),
              durationMs: Date.now() - probeStart,
              ok: outcome.ok,
            },
          ] as const;
        } catch {
          return [
            name,
            {
              detail: "probe_failed",
              durationMs: Date.now() - probeStart,
              ok: false,
            },
          ] as const;
        }
      }),
    );

    for (const [name, entry] of probeResults) {
      if (!entry.ok) {
        healthy = false;
      }
      checks[name] = entry;
    }

    context.header("Cache-Control", "no-store");
    return context.json(
      {
        ...(checkEntries.length > 0 ? { checks } : {}),
        durationMs: Date.now() - startedAt,
        ok: healthy,
        ...(options.revision ? { revision: options.revision } : {}),
        service: options.service,
        timestamp: new Date().toISOString(),
        version: options.version,
      },
      healthy ? 200 : 503,
    );
  };
}

export interface HealthD1Like {
  prepare: (query: string) => {
    bind: (...values: unknown[]) => {
      all: <T = Record<string, unknown>>() => Promise<{ results?: T[] }>;
    };
  };
}

export interface D1SchemaProbeOptions {
  /** The D1 binding, or a function that reads it from the request context, such as `(c) => c.env.DB`. */
  database: HealthD1Like | ((context: Context) => HealthD1Like);
  /**
   * Latest migration this deployment expects, by file name as `wrangler d1 migrations apply` records it, such as
   * `0004_add_invoices.sql`. The probe fails until that migration is applied.
   */
  migration?: string;
  /** Table where Wrangler records applied migrations. Defaults to `d1_migrations`. */
  migrationsTable?: string;
  /** Tables that must exist. */
  tables?: readonly string[];
}

const VALID_TABLE_NAME = /^[A-Za-z_]\w{0,62}$/u;

/**
 * Health probe that checks the deployed code and its D1 schema agree: every listed table exists and, when given, the
 * expected migration is applied. The failure detail names missing tables and the migration, never row data.
 */
export function createD1SchemaProbe(options: D1SchemaProbeOptions): HealthProbe {
  const tables = [...new Set(options.tables ?? [])];
  const migrationsTable = options.migrationsTable ?? "d1_migrations";
  if (tables.length === 0 && options.migration === undefined) {
    throw new RangeError("createD1SchemaProbe needs at least one table or a migration");
  }
  for (const table of [...tables, migrationsTable]) {
    if (!VALID_TABLE_NAME.test(table)) {
      throw new RangeError(`Invalid table name: ${table}`);
    }
  }

  return async (context) => {
    const database = typeof options.database === "function" ? options.database(context) : options.database;
    const problems: string[] = [];
    if (tables.length > 0) {
      const placeholders = tables.map(() => "?").join(", ");
      const { results = [] } = await database
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`)
        .bind(...tables)
        .all<{ name: string }>();
      const present = new Set(results.map((row) => row.name));
      const missing = tables.filter((table) => !present.has(table));
      if (missing.length > 0) {
        problems.push(`missing tables: ${missing.join(", ")}`);
      }
    }
    if (options.migration !== undefined) {
      let applied = false;
      try {
        const { results = [] } = await database
          .prepare(`SELECT name FROM ${migrationsTable} WHERE name = ? LIMIT 1`)
          .bind(options.migration)
          .all<{ name: string }>();
        applied = results.length > 0;
      } catch {
        // No migrations table yet means no migration has been applied.
      }
      if (!applied) {
        problems.push(`migration not applied: ${options.migration}`);
      }
    }
    return problems.length === 0 ? { ok: true } : { detail: problems.join("; "), ok: false };
  };
}
