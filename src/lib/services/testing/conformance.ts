/**
 * What each service ships for the kit's conformance test (src/lib/services/conformance.test.ts) in
 * `src/lib/services/<id>/testing/conformance.ts`, exported as `conformance`. The test finds these files by folder,
 * so a new service needs no edit to any shared test file.
 */
import type { ServiceDef } from "../types";

export interface ConformanceFake {
  /** Stands in for the network (installed with setProviderFetch). */
  fetch: typeof fetch;
  /** Non-GET/HEAD requests the fake has received so far. */
  writes(): number;
  /** Every hostname the fake has received a request for. */
  hosts(): Set<string>;
}

export interface ServiceConformance {
  service: ServiceDef;
  /** A fresh fake whose state lets every sample below succeed. */
  fake(): ConformanceFake;
  /** Fields as the /connect form posts them (secret and non-secret), accepted by the fake. */
  form: Record<string, string>;
  /** Arguments (without account and dryRun) that succeed against a fresh fake, for EVERY tool of the service. */
  samples: Record<string, Record<string, unknown>>;
}
