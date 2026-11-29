/**
 * WhatsApp Business (BETA): the official WhatsApp Business Platform Cloud API only, one label per business phone
 * number. Token auth with a System User access token (whatsapp_business_messaging + whatsapp_business_management), the
 * number's phone number id and its WhatsApp Business Account id; an optional app secret turns on the inbox webhook
 * (webhook.ts) and is used for nothing else. Only graph.facebook.com is reachable, pinned to one Graph API version.
 * Personal WhatsApp accounts have no official API and are not supported. See docs/services/whatsapp.md.
 */
import { defineService } from "../types";
import { GRAPH_API, GRAPH_HOST, getPhoneNumber, numberInWaba } from "./api";
import { webhookVerifyToken } from "./inbox";
import { WHATSAPP_READ_TOOLS, webhookUrl } from "./tools-read";
import { WHATSAPP_WRITE_TOOLS } from "./tools-write";

export const TOKEN_RE = /^EA[A-Za-z0-9]{30,1000}$/;

export const whatsapp = defineService({
  id: "whatsapp",
  name: "WhatsApp Business",
  category: "Social & messaging",
  blurb: "See who wrote to your business numbers, check templates and number health; reply and send approved templates, with your approval.",
  beta: true,
  auth: {
    kind: "token",
    fields: [
      {
        name: "token",
        label: "System User access token",
        secret: true,
        placeholder: "EAA…",
        pattern: TOKEN_RE,
        patternHint: "a Meta access token: starts with EA, then letters and digits only.",
        help: "Business Settings, Users, System users, Generate token: permissions whatsapp_business_messaging and whatsapp_business_management.",
      },
      { name: "phoneNumberId", label: "Phone number ID", secret: false, placeholder: "106540352242922", pattern: /^\d{5,25}$/, patternHint: "digits only (Meta app dashboard, WhatsApp, API Setup).", help: "Not the phone number itself: the id shown next to it in API Setup or WhatsApp Manager." },
      { name: "wabaId", label: "WhatsApp Business Account ID", secret: false, placeholder: "102290129340398", pattern: /^\d{5,25}$/, patternHint: "digits only (API Setup or WhatsApp Manager, Account overview)." },
      {
        name: "appSecret",
        label: "App secret (optional, for the inbox)",
        secret: true,
        optional: true,
        pattern: /^[0-9a-fA-F]{32}$/,
        patternHint: "32 hexadecimal characters (App settings, Basic, App secret).",
        help: "Only used to check that webhook deliveries come from Meta. Without it Crossdrive cannot see incoming messages and only templates can be sent.",
      },
    ],
    createUrl: "https://business.facebook.com/settings/system-users",
    steps: [
      "In the Meta app dashboard (developers.facebook.com/apps), open the app with the WhatsApp product (or create one with the use case Connect with customers through WhatsApp) and copy the Phone number ID and WhatsApp Business Account ID from WhatsApp, API Setup.",
      "In Meta Business Settings, Users, System users: Add a system user (role Employee is enough), then Assign assets: the app (Manage app) and the WhatsApp account (Manage WhatsApp account, or at least messaging and templates).",
      "Click Generate token, pick the app, choose Never as expiry, tick whatsapp_business_messaging and whatsapp_business_management, and copy the token.",
      "Optional, for the inbox: App settings, Basic, App secret, Show. Paste it here; then set up the webhook as whatsapp_number and the docs describe.",
      "Paste everything here with one label per business number. The label starts read only.",
    ],
    readPermissions: ["whatsapp_business_management: the number, its health and profile, message templates", "whatsapp_business_messaging is needed by the token as well (Meta grants the System User both together)"],
    writePermissions: ["whatsapp_business_messaging: send replies and templates, mark messages read", "No other permission; Crossdrive never creates, edits or removes templates, numbers or webhooks"],
    headers: (c) => ({ Authorization: `Bearer ${c.secrets.token ?? ""}` }),
  },
  apiBase: GRAPH_API,
  apiHosts: [GRAPH_HOST],
  async verify(api, creds) {
    const id = creds.config.phoneNumberId ?? "";
    const p = await getPhoneNumber(api, id, "id,display_phone_number,verified_name,quality_rating,whatsapp_business_manager_messaging_limit");
    if (!(await numberInWaba(api, creds.config.wabaId ?? "", id))) throw new Error(`phone number id ${id} is not one of the numbers of WhatsApp account ${creds.config.wabaId ?? ""}; check both ids in API Setup.`);
    const detail = [p.verified_name, p.quality_rating ? `quality ${p.quality_rating}` : "", p.whatsapp_business_manager_messaging_limit ?? ""].filter(Boolean).join(", ");
    return { identity: p.display_phone_number ?? id, ...(detail ? { detail } : {}) };
  },
  levels: {
    read: "Reads the number's health, profile and templates, and the incoming messages Crossdrive's webhook recorded (no history).",
    approve: "The AI prepares replies and template messages; nothing is sent until you approve it on the Outbox page.",
    write: "Sends replies and templates from this number directly, without asking you. Never deletes anything or changes templates, numbers or settings.",
  },
  defaultRaiseTo: "approve",
  adminDetails: ({ label, secretNames }) =>
    secretNames.includes("appSecret")
      ? {
          title: "Inbox webhook (for the Meta app dashboard)",
          note: "In the Meta app dashboard open WhatsApp, Configuration, Webhook, paste the callback URL and the verify token, then subscribe the messages field. Only you see the verify token here; the AI client never gets it.",
          items: [
            { name: "Callback URL", value: webhookUrl(label) },
            { name: "Verify token", value: webhookVerifyToken(label) },
            { name: "Field", value: "messages" },
          ],
        }
      : { title: "Inbox webhook: off", note: "No app secret is stored, so Crossdrive accepts no webhook deliveries and only approved templates can be sent. Add the app secret with Replace token to turn the inbox on.", items: [] },
  instructions:
    "One label per business phone number (official WhatsApp Business Platform; personal accounts are not supported). Recipients are E.164 numbers (+14155550123). Free-form replies (whatsapp_text_send, whatsapp_media_send) work only within 24 hours of the customer's last message as recorded in whatsapp_inbox; otherwise send an APPROVED template with whatsapp_template_send (check its placeholders with whatsapp_template first). Meta charges per delivered message. Media goes by an https URL the user gave.",
  docs: "services/whatsapp.md",
  tools: [...WHATSAPP_READ_TOOLS, ...WHATSAPP_WRITE_TOOLS],
});
