export interface RecordedRequest {
  body: string | null;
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

export function createFetchMock(handler: FetchMockHandler): FetchMock {
  const calls: RecordedRequest[] = [];

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const body = request.method === "GET" || request.method === "HEAD" ? null : await request.text();
    const recorded: RecordedRequest = {
      body,
      headers,
      method: request.method,
      url: request.url,
    };
    calls.push(recorded);
    return handler(recorded);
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
