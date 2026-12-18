export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
  event: string;
  fields?: Record<string, unknown>;
  level: LogLevel;
  service: string;
  timestamp: string;
}

export interface LoggerOptions {
  redactKeys?: readonly string[];
  service: string;
  sink?: (record: LogRecord) => void;
}

const DEFAULT_SENSITIVE_PATTERN =
  /(secret|token|password|authorization|cookie|api[-_]?key|private[-_]?key|signature)/iu;

function redactObject(
  value: Record<string, unknown>,
  extraKeys: ReadonlySet<string>,
  depth = 0,
): Record<string, unknown> {
  if (depth > 4) {
    return { truncated: true };
  }
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (extraKeys.has(key.toLowerCase()) || DEFAULT_SENSITIVE_PATTERN.test(key)) {
      output[key] = "[REDACTED]";
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      output[key] = redactObject(item as Record<string, unknown>, extraKeys, depth + 1);
      continue;
    }
    output[key] = item;
  }
  return output;
}

export interface EdgeLogger {
  debug: (event: string, fields?: Record<string, unknown>) => void;
  error: (event: string, fields?: Record<string, unknown>) => void;
  info: (event: string, fields?: Record<string, unknown>) => void;
  warn: (event: string, fields?: Record<string, unknown>) => void;
}

export function createLogger(options: LoggerOptions): EdgeLogger {
  const extraKeys = new Set((options.redactKeys ?? []).map((key) => key.toLowerCase()));
  const sink =
    options.sink ??
    ((record: LogRecord) => {
      const line = JSON.stringify(record);
      if (record.level === "error") {
        console.error(line);
      } else if (record.level === "warn") {
        console.warn(line);
      } else {
        console.info(line);
      }
    });

  const emit = (level: LogLevel, event: string, fields?: Record<string, unknown>) => {
    const record: LogRecord = {
      event,
      ...(fields ? { fields: redactObject(fields, extraKeys) } : {}),
      level,
      service: options.service,
      timestamp: new Date().toISOString(),
    };
    sink(record);
  };

  return {
    debug: (event, fields) => emit("debug", event, fields),
    error: (event, fields) => emit("error", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
  };
}
