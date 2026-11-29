/**
 * WhatsApp's entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool.
 *
 * The free-form sends need an inbound message from the recipient in the last 24 hours, which only Crossdrive's webhook
 * records. The harness gives each run a fresh store and no hook to seed it, so this fake stands in for Meta having
 * delivered one: before passing a request on, it records an inbound message from CUSTOMER for the conformance labels
 * in the current store (once per store). The plans read the number before checking the window, so this runs first.
 */
import type { ServiceConformance } from "../../testing/conformance";
import { getStore, type TextStore } from "../../../store";
import { recordInbound } from "../inbox";
import { whatsapp } from "../service";
import { APP_SECRET, CUSTOMER, fakeWhatsApp, PHONE_ID, WABA_ID, WHATSAPP_TOKEN } from "./fakeWhatsApp";

const seeded = new WeakSet<TextStore>();

async function seedInbound(): Promise<void> {
  const store = getStore();
  if (seeded.has(store)) return;
  seeded.add(store);
  for (const label of ["svc-write", "svc-approve", "svc-read", "fresh"]) {
    await recordInbound(label, { id: `wamid.conformance${label.replace(/-/g, "")}0001`, from: CUSTOMER.slice(1), userId: null, name: "Customer", at: new Date(Date.now() - 3_600_000).toISOString(), type: "text", text: "Hello, is my order on its way?", mediaId: null, replyTo: null });
  }
}

export const conformance: ServiceConformance = {
  service: whatsapp,
  fake() {
    const f = fakeWhatsApp();
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      await seedInbound();
      return f.fetch(input, init);
    }) as typeof globalThis.fetch;
    return { fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { token: WHATSAPP_TOKEN, phoneNumberId: PHONE_ID, wabaId: WABA_ID, appSecret: APP_SECRET },
  samples: {
    whatsapp_number: {},
    whatsapp_profile: {},
    whatsapp_templates: { status: "APPROVED" },
    whatsapp_template: { name: "order_update", language: "en_US" },
    whatsapp_inbox: {},
    whatsapp_text_send: { to: CUSTOMER, text: "Your order ships tomorrow morning, thank you!" },
    whatsapp_media_send: { to: CUSTOMER, kind: "document", mediaUrl: "https://files.example.com/invoice-1042.pdf", caption: "Invoice for your order", filename: "invoice-1042.pdf" },
    whatsapp_template_send: { to: CUSTOMER, name: "order_update", language: "en_US", header: "A-1042", body: ["Dana Customer", "on its way"], buttons: ["A-1042-track"] },
    whatsapp_message_mark_read: { messageId: "wamid.HBgLMTQxNTU1NTAxMjMVAgASGBQzQTdGRkU1" },
  },
};
