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
