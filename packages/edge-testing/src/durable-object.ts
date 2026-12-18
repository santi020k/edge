export interface DurableObjectStorageLike {
  delete: (key: string) => Promise<boolean>;
  deleteAlarm: () => Promise<void>;
  deleteAll: () => Promise<void>;
  get: <T = unknown>(key: string) => Promise<T | undefined>;
  getAlarm: () => Promise<number | null>;
  put: <T>(key: string, value: T) => Promise<void>;
  setAlarm: (scheduledTime: number | Date) => Promise<void>;
}

export interface DurableObjectStateLike {
  blockConcurrencyWhile: <T>(callback: () => Promise<T>) => Promise<T>;
  id: { name?: string; toString: () => string };
  storage: DurableObjectStorageLike;
}

export interface MockDurableObjectState extends DurableObjectStateLike {
  /** Stored keys and values, for assertions. */
  dump: () => Record<string, unknown>;
}

/**
 * Durable Object state for unit tests: an in-memory, structured-clone storage with one alarm slot. It does not run
 * alarms by itself; call the object's `alarm()` from the test once `getAlarm()` says one is due.
 */
export function createMockDurableObjectState(options: { name?: string } = {}): MockDurableObjectState {
  const values = new Map<string, unknown>();
  let alarm: number | null = null;
  const name = options.name ?? "test";

  return {
    blockConcurrencyWhile: (callback) => callback(),
    dump: () => Object.fromEntries([...values.entries()].map(([key, value]) => [key, structuredClone(value)])),
    id: { name, toString: () => name },
    storage: {
      delete: (key) => Promise.resolve(values.delete(key)),
      deleteAlarm: () => {
        alarm = null;
        return Promise.resolve();
      },
      deleteAll: () => {
        values.clear();
        return Promise.resolve();
      },
      get: <T = unknown>(key: string) =>
        Promise.resolve(values.has(key) ? (structuredClone(values.get(key)) as T) : undefined),
      getAlarm: () => Promise.resolve(alarm),
      put: (key, value) => {
        values.set(key, structuredClone(value));
        return Promise.resolve();
      },
      setAlarm: (scheduledTime) => {
        alarm = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
        return Promise.resolve();
      },
    },
  };
}
