/**
 * Telegram bots (BETA): one label per bot. Token auth with the token @BotFather gives; the Bot API takes it in the URL
 * path (`https://api.telegram.org/bot<token>/<method>`), so the token is declared as the kit's pathSecret and the kit
 * inserts and redacts it. Only api.telegram.org is reachable. Every write publishes, so "Ask me first" is suggested.
 * See docs/services/telegram.md.
 */
import { defineService } from "../types";
import { BOT_TOKEN_RE, getMe, retryAfterInBody, TELEGRAM_API, TELEGRAM_HOST, userName } from "./api";
import { TELEGRAM_READ_TOOLS } from "./tools-read";
import { TELEGRAM_WRITE_TOOLS } from "./tools-write";

export const telegram = defineService({
  id: "telegram",
  name: "Telegram bots",
  category: "Social & messaging",
  blurb: "Read what your bot receives and its channels and groups; send, edit and pin messages and media by URL, with your approval.",
  beta: true,
  auth: {
    kind: "token",
    fields: [
      {
        name: "token",
        label: "Bot token",
        secret: true,
        placeholder: "123456789:AA…",
        pattern: BOT_TOKEN_RE,
        patternHint: "the token @BotFather gave you: digits, a colon, then about 35 letters, digits, - and _.",
        help: "From @BotFather in Telegram. One label per bot.",
      },
    ],
    createUrl: "https://t.me/BotFather",
    steps: [
      "In Telegram, open @BotFather and send /newbot (or /mybots to pick an existing bot).",
      "Choose a name and a username ending in bot; BotFather replies with the token. Paste it here.",
      "For a channel: add the bot to the channel as an administrator and allow Post messages (and Edit messages of others to edit or pin).",
      "For a group: add the bot to the group. To pin, make it an administrator with Pin messages. With privacy mode on (the default) it only receives commands, replies to it and mentions.",
      "Optional: /setjoingroups in @BotFather to stop strangers adding the bot to their groups.",
    ],
    readPermissions: ["A bot token has no scopes: what the bot can read depends on the chats it is in.", "Telegram delivers only new messages (no history), kept for 24 hours"],
    writePermissions: ["Channels: the bot is an administrator with Post messages (Edit messages of others to edit or pin)", "Groups: the bot is a member; Pin messages as administrator to pin"],
    headers: () => ({}),
    pathSecret: (c) => `bot${c.secrets.token ?? ""}`,
  },
  apiBase: TELEGRAM_API,
  apiHosts: [TELEGRAM_HOST],
  retryAfterInBody,
  async verify(api) {
    const me = await getMe(api);
    if (!me.is_bot) throw new Error("this token does not belong to a bot");
    return { identity: me.username ? `@${me.username}` : userName(me), detail: `${userName(me)}, bot id ${me.id}` };
  },
  levels: {
    read: "Reads the bot's identity, its chats and their administrators, and the messages Telegram delivered to it (no history).",
    approve: "The AI prepares messages, photos, documents, edits and pins; nothing is sent until you approve it on the Outbox page.",
    write: "Sends, edits and pins as the bot directly, without asking you. Never deletes messages, bans members or changes chat settings.",
  },
  defaultRaiseTo: "approve",
  instructions:
    "One label per Telegram bot. Chats are addressed by numeric id (channels and supergroups start with -100) or @channelusername; telegram_chat shows the bot's rights there. A bot cannot read history: telegram_updates shows only messages delivered to it in the last 24 hours and never confirms them. Media is sent by an https URL that Telegram fetches; use only URLs the user gave.",
  docs: "services/telegram.md",
  tools: [...TELEGRAM_READ_TOOLS, ...TELEGRAM_WRITE_TOOLS],
});
