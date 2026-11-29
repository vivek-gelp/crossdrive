/** HubSpot's entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { hubspot } from "../service";
import { fakeHubspot, HS_TOKEN } from "./fakeHubspot";

export const conformance: ServiceConformance = {
  service: hubspot,
  fake() {
    const f = fakeHubspot();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { token: HS_TOKEN },
  samples: {
    hubspot_records: { objectType: "contacts", query: "ada" },
    hubspot_record: { objectType: "contacts", id: "101" },
    hubspot_engagements: { objectType: "contacts", id: "101" },
    hubspot_pipelines: { objectType: "deals" },
    hubspot_owners: {},
    hubspot_properties: { objectType: "contacts" },
    hubspot_record_create: { objectType: "contacts", properties: { firstname: "Alan", lastname: "Turing", email: "alan@bletchley.example" } },
    hubspot_record_update: { objectType: "deals", id: "301", stage: "Qualified to buy", properties: { amount: 7500 } },
    hubspot_note_create: { objectType: "contacts", id: "101", body: "Note body that must not reach the audit log" },
    hubspot_task_create: { subject: "Follow up", body: "Task body that must not reach the audit log", dueAt: "2026-12-01T09:00:00Z", owner: "sam@agency.example", record: { objectType: "contacts", id: "101" } },
    hubspot_association_create: { from: { objectType: "contacts", id: "102" }, to: { objectType: "companies", id: "201" } },
  },
};
