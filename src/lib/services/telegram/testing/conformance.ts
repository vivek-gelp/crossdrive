/** Telegram's entry for the kit's conformance test: a fresh fake, a working connect form and one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { telegram } from "../service";
import { CHANNEL, fakeTelegram, GROUP, TELEGRAM_TOKEN } from "./fakeTelegram";

export const conformance: ServiceConformance = {
  service: telegram,
  fake() {
    const f = fakeTelegram();
    return { fetch: f.fetch, writes: () => f.writes().length, hosts: () => f.hosts };
  },
  form: { token: TELEGRAM_TOKEN },
  samples: {
    telegram_me: {},
    telegram_chat: { chat: "@acmenews" },
    telegram_updates: {},
    telegram_chat_admins: { chat: String(GROUP) },
    telegram_message_send: { chat: "@acmenews", text: "Message text that must not reach the audit log" },
    telegram_photo_send: { chat: String(CHANNEL), photoUrl: "https://images.example.com/launch-photo.jpg", caption: "Caption that must not reach the audit log" },
    telegram_document_send: { chat: String(CHANNEL), documentUrl: "https://files.example.com/quarterly-report.pdf" },
    telegram_message_edit: { chat: String(CHANNEL), messageId: 10, text: "Edited text that must not reach the audit log" },
    telegram_message_pin: { chat: String(GROUP), messageId: 77 },
  },
};
