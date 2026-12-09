/** Tests that check what a call wrote: the audit log without failed-call entries (failure-log.ts adds those on every refusal). */
import { readAudit as readAll } from "../audit";

export function readAudit(limit?: number, date?: string) {
  return readAll(limit, date, undefined, "exclude");
}
