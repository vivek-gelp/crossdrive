/** Telegram personal accounts' entry for the kit's conformance test: the MTProto test double, a stored sign-in, one sample per tool. */
import type { ServiceConformance } from "../../testing/conformance";
import { telegramuser } from "../service";
import { FAKE_API_ID, fakeApiHash, fakeSession, fakeTelegramUser } from "./fakeTelegramUser";

export const conformance: ServiceConformance = {
  service: telegramuser,
  fake() {
    const f = fakeTelegramUser({ session: fakeSession(), apiHash: fakeApiHash() });
    const fetchNone = (async (input: string | URL | Request) => {
      throw new Error(`telegramuser makes no HTTP requests (got ${String(input)})`);
    }) as typeof fetch;
    return { fetch: fetchNone, writes: () => f.writes(), hosts: () => new Set<string>(), rpc: f.open };
  },
  form: {},
  account: { secrets: { session: fakeSession(), apiHash: fakeApiHash() }, config: { apiId: FAKE_API_ID, userId: "777" } },
  samples: {
    telegramuser_me: {},
    telegramuser_dialogs: {},
    telegramuser_chat: { chatId: "1001" },
    telegramuser_messages: { chatId: "1001", limit: 5 },
    telegramuser_search: { query: "message 2" },
    telegramuser_contacts_search: { query: "alex" },
    telegramuser_message_send: { chatId: "1001", text: "Message text that must not reach the audit log" },
    telegramuser_message_reply: { chatId: "-2002", messageId: 3, text: "Reply text that must not reach the audit log" },
    telegramuser_chat_mark_read: { chatId: "1001" },
  },
};
