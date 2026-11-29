/**
 * fetch with throttling back-off for Microsoft Graph and Dropbox. Both answer
 * 429 (and Graph sometimes 503) with a Retry-After header in seconds; we
 * honour it (capped) and retry a few times before giving up with a
 * ProviderError that the transfer engine treats as transient.
 */
import { currentProviderFetch, providerSleep } from "./env";

export const MAX_RETRIES = 4;
/** Never sleep longer than this per attempt inside one request, so a slice keeps its time budget. */
export const MAX_RETRY_AFTER_MS = 30_000;
export const DEFAULT_BACKOFF_MS = [1000, 2000, 4000, 8000];

/** The wait a Retry-After header asks for, uncapped; undefined without a usable header. */
export function requestedWaitMs(res: Response): number | undefined {
  const h = res.headers.get("retry-after")?.trim();
  if (!h) return undefined;
  if (/^\d+(\.\d+)?$/.test(h)) return Number(h) * 1000;
  const at = Date.parse(h);
  return Number.isNaN(at) ? undefined : Math.max(at - Date.now(), 0);
}

export function retryAfterMs(res: Response, attempt: number): number {
  const h = res.headers.get("retry-after");
  if (h && /^\d+(\.\d+)?$/.test(h.trim())) return Math.min(Number(h) * 1000, MAX_RETRY_AFTER_MS);
  if (h) {
    const at = Date.parse(h);
    if (!Number.isNaN(at)) return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_AFTER_MS);
  }
  return DEFAULT_BACKOFF_MS[Math.min(attempt, DEFAULT_BACKOFF_MS.length - 1)]!;
}

/**
 * Perform a request, retrying on 429 and 503/504 (throttling / temporary
 * unavailability; the request was not applied). Other statuses are returned
 * to the caller untouched. `init` must be replayable (no one-shot streams).
 */
export interface RetryPolicy {
  /** Statuses that are retried. Default 429, 503, 504. */
  statuses?: readonly number[];
  /** When Retry-After asks for longer than this, the response is returned at once instead of waiting. */
  maxRequestedWaitMs?: number;
  /** True for a throttling answer that will not clear soon (a daily limit): returned at once, not retried. */
  giveUp?: (res: Response) => boolean;
  /** When there is no Retry-After header: the wait (ms) the response body asks for (given a clone). */
  bodyWaitMs?: (res: Response) => Promise<number | undefined>;
}

export async function fetchWithRetry(url: string, init: RequestInit = {}, retries = MAX_RETRIES, policy: RetryPolicy = {}): Promise<Response> {
  const f = currentProviderFetch();
  const statuses = policy.statuses ?? [429, 503, 504];
  for (let attempt = 0; ; attempt++) {
    const res = await f(url, init);
    if (!statuses.includes(res.status) || attempt >= retries) return res;
    if (policy.giveUp?.(res)) return res;
    const header = requestedWaitMs(res);
    const asked = header ?? (policy.bodyWaitMs ? await policy.bodyWaitMs(res.clone()) : undefined);
    if (policy.maxRequestedWaitMs !== undefined && asked !== undefined && asked > policy.maxRequestedWaitMs) return res;
    await res.arrayBuffer().catch(() => undefined);
    await providerSleep(header === undefined && asked !== undefined ? Math.min(asked, MAX_RETRY_AFTER_MS) : retryAfterMs(res, attempt));
  }
}

/** Wrap a web ReadableStream as an async iterable. */
export async function* iterateStream(stream: ReadableStream<Uint8Array> | null): AsyncGenerator<Uint8Array> {
  if (!stream) return;
  const reader = stream.getReader();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        return;
      }
      if (value && value.length) yield value;
    }
  } finally {
    // A consumer that stops early (slice budget) must not leave the HTTP body half-read.
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
