/**
 * Raw REST client for the Google Sheets v4 and Docs v1 APIs over fetch, with the account's Drive access token (the
 * `drive` scope covers both APIs). Retries like the Drive client (retry.ts). A 403 SERVICE_DISABLED (the API is not
 * enabled in the owner's Google Cloud project) becomes ServiceDisabledError with a message naming the API to enable.
 */
import type { FetchLike } from "./drive";
import { fetchWithRetry, isIdempotentMethod } from "./retry";

export type OfficeApi = "sheets" | "docs";

export const OFFICE_APIS: Record<OfficeApi, { name: string; host: string }> = {
  sheets: { name: "Google Sheets API", host: "sheets.googleapis.com" },
  docs: { name: "Google Docs API", host: "docs.googleapis.com" },
};

export class OfficeApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

/** The API is not enabled in the Google Cloud project that holds Crossdrive's OAuth client. */
export class ServiceDisabledError extends OfficeApiError {}

export function serviceDisabledMessage(api: OfficeApi, project?: string): string {
  const a = OFFICE_APIS[api];
  const link = `https://console.cloud.google.com/apis/library/${a.host}${project ? `?project=${project}` : ""}`;
  return (
    `The ${a.name} is not enabled in the Google Cloud project that holds Crossdrive's OAuth client${project ? ` (project ${project})` : ""}, so nothing was changed. ` +
    `The owner enables it once: Google Cloud console > APIs & Services > Library > ${a.name} > Enable (${link}), waits a minute or two, then retries. ` +
    "No new consent is needed. See docs/setup-google.md, step 2."
  );
}

interface GoogleErrorBody {
  error?: {
    message?: string;
    status?: string;
    errors?: { reason?: string }[];
    details?: { reason?: string; metadata?: Record<string, string> }[];
  };
}

/** The project number when a 403 body says the API is disabled (SERVICE_DISABLED / accessNotConfigured), else undefined. */
export function serviceDisabled(status: number, body: GoogleErrorBody): { project?: string } | undefined {
  if (status !== 403) return undefined;
  const e = body.error ?? {};
  const msg = e.message ?? "";
  const detail = e.details?.find((d) => d.reason === "SERVICE_DISABLED");
  const legacy = (e.errors ?? []).some((x) => x.reason === "accessNotConfigured");
  if (!detail && !legacy && !/has not been used in project|SERVICE_DISABLED/i.test(msg)) return undefined;
  const project = detail?.metadata?.consumer?.replace(/^projects\//, "") ?? /project (\d+)/.exec(msg)?.[1];
  return { project };
}

export class OfficeClient {
  private readonly base: string;

  constructor(
    private readonly api: OfficeApi,
    private readonly accessToken: string,
    private readonly fetchImpl: FetchLike = fetch,
    base?: string,
  ) {
    this.base = (base ?? `https://${OFFICE_APIS[api].host}`).replace(/\/$/, "");
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers = new Headers({ Authorization: `Bearer ${this.accessToken}` });
    if (body !== undefined) headers.set("Content-Type", "application/json; charset=UTF-8");
    const res = await fetchWithRetry(
      this.fetchImpl,
      `${this.base}${path}`,
      { method, headers, body: body === undefined ? undefined : JSON.stringify(body) },
      { idempotent: isIdempotentMethod(method) },
    );
    if (!res.ok) {
      let parsed: GoogleErrorBody = {};
      try {
        parsed = (await res.json()) as GoogleErrorBody;
      } catch {
        /* ignore */
      }
      const off = serviceDisabled(res.status, parsed);
      if (off) throw new ServiceDisabledError(serviceDisabledMessage(this.api, off.project), res.status);
      const detail = parsed.error?.message ?? "";
      throw new OfficeApiError(`${OFFICE_APIS[this.api].name} ${res.status}${detail ? `: ${detail}` : ""}`, res.status);
    }
    return (await res.json()) as T;
  }
}
