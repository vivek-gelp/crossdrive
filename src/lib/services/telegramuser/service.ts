/**
 * Telegram personal accounts (BETA, opt-in): one label per Telegram account, acting AS the owner through the MTProto
 * API with the owner's own api_id / api_hash from my.telegram.org. Bots cannot read a person's chats, so this is a
 * separate service from `telegram` (bots).
 *
 * It does not speak HTTP: the kit's transport extension (types.ts RpcTransport, rpc.ts) opens one MTProto connection
 * per tool call through mtproto.ts and lets read tools and plan() call read operations only. apiHosts is [] so the
 * HTTP client refuses everything. The sign-in (phone, code, two-step password) runs on /connect/telegramuser
 * (login.ts). Off until CROSSDRIVE_TELEGRAM_USER=1. Sends are capped per account (sendLimit) and only reach chats the
 * account already has or saved contacts. See docs/services/telegramuser.md.
 */
import { defineService } from "../types";
import { READ_OPS, REVOKE_OPS, WRITE_OPS, type Me } from "./api";
import { openConnection } from "./mtproto";
import { TELEGRAMUSER_READ_TOOLS } from "./tools-read";
import { TELEGRAMUSER_WRITE_TOOLS } from "./tools-write";

export const SEND_PER_HOUR = 20;
export const SEND_MIN_INTERVAL_SEC = 3;

export const TELEGRAMUSER_WARNING =
  'Opt-in, at your own risk: Telegram may limit or ban accounts that send automated or unsolicited messages, and watches accounts that sign in through unofficial clients. This acts as your personal account, so messages it sends come from you. Keep it at "Ask me first". The stored session gives full access to the account; you can end it any time in Telegram under Settings, Devices.';

export const telegramuser = defineService({
  id: "telegramuser",
  name: "Telegram (personal account)",
  category: "Social & messaging",
  blurb: "Read your own Telegram chats and groups, search them, and answer people you already talk to, with your approval.",
  beta: true,
  warning: TELEGRAMUSER_WARNING,
  auth: {
    kind: "steps",
    startPath: "/connect/telegramuser",
    enableEnv: "TELEGRAM_USER",
    createUrl: "https://my.telegram.org/apps",
    steps: [
      "Set CROSSDRIVE_TELEGRAM_USER=1 in the hosting settings and redeploy (the service is off until then).",
      "Open my.telegram.org, sign in with the phone number of the account, choose API development tools and create an application (any title without the word Telegram, e.g. Crossdrive personal; platform Other). Copy api_id and api_hash.",
      "On /connect choose a label, then enter api_id, api_hash and the phone number. Telegram sends a login code to your Telegram app.",
      "Enter the code, and the two-step verification password if the account has one (used once, never stored).",
    ],
    readPermissions: ["Your own api_id and api_hash (one per phone number, from my.telegram.org)", "The account's login code; the two-step password if set"],
    writePermissions: ['No extra permission: the level on /connect decides. Keep "Ask me first".'],
  },
  apiBase: "https://telegram-user.invalid",
  apiHosts: [],
  transport: { name: "MTProto", read: READ_OPS, write: WRITE_OPS, revoke: REVOKE_OPS, open: openConnection },
  sendLimit: { perHour: SEND_PER_HOUR, minIntervalSec: SEND_MIN_INTERVAL_SEC },
  async verify(_api, _creds, rpc) {
    if (!rpc) throw new Error("no MTProto connection");
    const me = await rpc.call<Me>("me");
    return { identity: me.username ? `@${me.username}` : me.name, detail: `${me.name}, user id ${me.id}` };
  },
  async revoke(_api, _creds, rpc) {
    if (!rpc) return false;
    const r = await rpc.call<{ loggedOut: boolean }>("logOut");
    return r.loggedOut === true;
  },
  levels: {
    read: "Reads your chat list, messages of your private chats and groups, and searches them. Never downloads media, never marks anything read.",
    approve: "The AI prepares replies and messages to people you already have a chat with; nothing is sent until you approve it on the Outbox page.",
    write: `Sends as you directly, without asking (at most ${SEND_PER_HOUR} messages an hour, one per ${SEND_MIN_INTERVAL_SEC} seconds, only to existing chats and saved contacts). Not recommended.`,
  },
  defaultRaiseTo: "approve",
  instructions:
    "This is the owner's own Telegram account: everything sent appears as the owner. Chats are addressed by the numeric chatId from telegramuser_dialogs or telegramuser_contacts_search. Sending works only to chats the account already has or saved contacts, one chat per call, at most 20 an hour; never use it for outreach, bulk or repeated messages. Draft replies for the owner to approve. Telegram's terms forbid using Telegram data to train AI models.",
  docs: "services/telegramuser.md",
  tools: [...TELEGRAMUSER_READ_TOOLS, ...TELEGRAMUSER_WRITE_TOOLS],
});

