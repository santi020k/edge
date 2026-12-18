import type { EdgeLogger } from "./logger.js";

/** The parts of Cloudflare's `ScheduledController` that jobs need. */
export interface ScheduledControllerLike {
  readonly cron: string;
  readonly scheduledTime: number;
}

/** The parts of Cloudflare's `ExecutionContext` that jobs need. */
export interface ScheduledExecutionContextLike {
  waitUntil: (promise: Promise<unknown>) => void;
}

export interface ScheduledTrigger {
  /** The cron expression that fired, exactly as written in the Wrangler configuration. */
  cron: string;
  scheduledTime: Date;
}

export interface ScheduledJobContext<Env> extends ScheduledTrigger {
  ctx: ScheduledExecutionContextLike;
  env: Env;
}

export interface ScheduledJob<Env> {
  /** Cron expressions, exactly as in `triggers.crons`, that run this job. */
  crons?: readonly string[];
  /** Picks triggers another way, for example by the UTC hour of `scheduledTime`. */
  matches?: (trigger: ScheduledTrigger) => boolean;
  /** Names the job in logs and errors. */
  name: string;
  run: (context: ScheduledJobContext<Env>) => Promise<unknown> | unknown;
}

export interface ScheduledHandlerOptions<Env> {
  jobs: readonly ScheduledJob<Env>[];
  logger?: EdgeLogger;
  now?: () => number;
}

export type ScheduledHandler<Env> = (
  controller: ScheduledControllerLike,
  env: Env,
  ctx: ScheduledExecutionContextLike,
) => Promise<void>;

/**
 * Builds a Worker's `scheduled` handler from named jobs. Each trigger runs every job whose `crons` lists it or whose
 * `matches` accepts it, one after another, so one failing job never skips the others. Each job logs
 * `scheduled_job_completed` or `scheduled_job_failed` with its duration. When any job fails, the handler rejects
 * afterwards, so Cloudflare records the invocation as failed. A trigger that runs no job is a configuration mistake
 * and rejects too.
 */
export function createScheduledHandler<Env>(options: ScheduledHandlerOptions<Env>): ScheduledHandler<Env> {
  const names = new Set<string>();
  for (const job of options.jobs) {
    if (!job.name || names.has(job.name)) {
      throw new TypeError(`Scheduled job names must be unique and non-empty: "${job.name}"`);
    }
    names.add(job.name);
    if ((!job.crons || job.crons.length === 0) && !job.matches) {
      throw new TypeError(`Scheduled job "${job.name}" needs crons or matches`);
    }
  }
  const now = options.now ?? (() => Date.now());
  const { logger } = options;

  return async (controller, env, ctx) => {
    const trigger: ScheduledTrigger = { cron: controller.cron, scheduledTime: new Date(controller.scheduledTime) };
    const due = options.jobs.filter((job) => job.crons?.includes(trigger.cron) || job.matches?.(trigger));
    if (due.length === 0) {
      logger?.error("scheduled_no_job", { cron: trigger.cron });
      throw new Error(`No scheduled job runs for cron "${trigger.cron}"`);
    }

    const failures: { error: unknown; name: string }[] = [];
    for (const job of due) {
      const startedAt = now();
      try {
        // biome-ignore lint/performance/noAwaitInLoops: jobs run in order so they never compete for D1 or the CPU limit.
        await job.run({ ...trigger, ctx, env });
        logger?.info("scheduled_job_completed", { cron: trigger.cron, durationMs: now() - startedAt, job: job.name });
      } catch (error) {
        failures.push({ error, name: job.name });
        logger?.error("scheduled_job_failed", {
          cron: trigger.cron,
          durationMs: now() - startedAt,
          errorMessage: error instanceof Error ? error.message : String(error),
          errorName: error instanceof Error ? error.name : typeof error,
          job: job.name,
        });
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((failure) => failure.error),
        `Scheduled jobs failed: ${failures.map((failure) => failure.name).join(", ")}`,
      );
    }
  };
}
