/**
 * What each service ships for the kit's conformance test (src/lib/services/conformance.test.ts) in
 * `src/lib/services/<id>/testing/conformance.ts`, exported as `conformance`. The test finds these files by folder,
 * so a new service needs no edit to any shared test file.
 */
import type { RpcOpener } from "../rpc";
import type { ServiceDef } from "../types";

export interface ConformanceFake {
  /** Stands in for the network (installed with setProviderFetch). */
  fetch: typeof fetch;
  /**
   * Requests that change data which the fake has received so far: every method but GET and HEAD, EXCEPT POSTs to the
   * service's declared `readOnlyPosts` (Notion search, a GraphQL query, ...). Count with
   * `isDeclaredReadOnlyPost(service, method, url)` from src/lib/services/index.ts, e.g.
   * `writes: () => requests.filter((r) => r.method !== "GET" && r.method !== "HEAD" && !isDeclaredReadOnlyPost(notion, r.method, r.url)).length`.
   * A GraphQL fake should count a request whose document holds a mutation as a write.
   */
  writes(): number;
  /** Every hostname the fake has received a request for. */
  hosts(): Set<string>;
  /**
   * Transport services (ServiceDef.transport) only: the test double of the connection, installed with setRpcOpener.
   * `writes()` must then also count every operation that changes data (each declared `write` operation it ran).
   * `fetch` still stands in for HTTP and should see nothing.
   */
  rpc?: RpcOpener;
}

export interface ServiceConformance {
  service: ServiceDef;
  /** A fresh fake whose state lets every sample below succeed. */
  fake(): ConformanceFake;
  /** Fields as the /connect form posts them (secret and non-secret), accepted by the fake. */
  form: Record<string, string>;
  /**
   * Services signed in on their own pages (auth kind "steps"): what a finished sign-in stores, accepted by the fake.
   * The test seeds its accounts with these instead of `form`.
   */
  account?: { secrets: Record<string, string>; config: Record<string, string> };
  /** Arguments (without account and dryRun) that succeed against a fresh fake, for EVERY tool of the service. */
  samples: Record<string, Record<string, unknown>>;
}
