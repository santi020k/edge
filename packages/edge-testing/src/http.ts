export interface RecordedRequest {
  body: string | null;
  bodyBytes: Uint8Array | null;
  headers: Record<string, string>;
  method: string;
  url: string;
}

export type FetchMockHandler = (request: RecordedRequest) => Promise<Response> | Response;

export interface FetchMock {
  calls: readonly RecordedRequest[];
  fetch: typeof globalThis.fetch;
  reset: () => void;
}

const decoder = new TextDecoder();

export function createFetchMock(handler: FetchMockHandler): FetchMock {
  const calls: RecordedRequest[] = [];

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { signal } = request;
    signal.throwIfAborted();
    const send = async () => {
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      // The signal stops a pending upload as well as the wait for the handler.
      const stream = request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal });
      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      const bodyBytes = hasBody ? new Uint8Array(await new Response(stream).arrayBuffer()) : null;
      signal.throwIfAborted();
      const recorded: RecordedRequest = {
        body: bodyBytes === null ? null : decoder.decode(bodyBytes),
        bodyBytes,
        headers,
        method: request.method,
        url: request.url,
      };
      calls.push(recorded);
      const response = await handler(recorded);
      if (signal.aborted) {
        void response.body?.cancel().catch(() => undefined);
        signal.throwIfAborted();
      }
      return response;
    };
    let rejectAbort: (reason: unknown) => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const onAbort = () => rejectAbort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await Promise.race([aborted, send()]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };

  return {
    calls,
    fetch: mockFetch,
    reset: () => {
      calls.length = 0;
    },
  };
}

export interface TestClock {
  advance: (milliseconds: number) => number;
  date: () => Date;
  now: () => number;
  set: (epochMilliseconds: number) => void;
}

export function createTestClock(initialEpochMs = Date.UTC(2026, 11, 18, 12, 0, 0)): TestClock {
  let current = initialEpochMs;
  return {
    advance: (milliseconds) => {
      current += milliseconds;
      return current;
    },
    date: () => new Date(current),
    now: () => current,
    set: (epochMilliseconds) => {
      current = epochMilliseconds;
    },
  };
}
