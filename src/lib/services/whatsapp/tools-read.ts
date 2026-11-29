/**
 * Read tools of the WhatsApp service: the business number and its health, the business profile, the message
 * templates, and the inbox Crossdrive's webhook has recorded (inbox.ts). The Cloud API itself cannot list messages.
 */
import { z } from "zod";
import { baseUrl } from "../../config";
import { readTool } from "../types";
import { digitsOf, e164Arg, getPhoneNumber, graph, numberInWaba, WINDOW_MS } from "./api";
import { contactKey, conversation, conversations, inboxEnabled, webhookVerifyToken, windowFor } from "./inbox";
import { describeTemplate, findTemplate, TEMPLATE_FIELDS, type Template } from "./templates";

export function webhookUrl(label: string): string {
  return `${baseUrl()}/api/hooks/whatsapp/${label}`;
}

const TIERS: Record<string, string> = {
  TIER_50: "50 customers per 24 hours",
  TIER_250: "250 customers per 24 hours",
  TIER_1K: "1,000 customers per 24 hours",
  TIER_2K: "2,000 customers per 24 hours",
  TIER_10K: "10,000 customers per 24 hours",
  TIER_100K: "100,000 customers per 24 hours",
  TIER_UNLIMITED: "unlimited",
  TIER_NOT_SET: "not set yet (the number has not sent a message)",
};

export const whatsappNumber = readTool({
  name: "whatsapp_number",
  title: "Business number and health",
  description:
    "The connected business phone number: display number, verified business name and its review status, quality rating (GREEN, YELLOW, RED), messaging limit (how many customers it may start conversations with per rolling 24 hours, shared by all numbers of the business portfolio), connection status, throughput, WhatsApp's health status (whether it can send) with reasons, and the inbox webhook's setup (callback URL and verify token for Meta's app dashboard).",
  input: {},
  async run({ api, config, label }) {
    const p = await getPhoneNumber(api, config.phoneNumberId ?? "");
    const inWaba = await numberInWaba(api, config.wabaId ?? "", config.phoneNumberId ?? "");
    const tier = p.whatsapp_business_manager_messaging_limit ?? null;
    const enabled = await inboxEnabled(label);
    return {
      phoneNumberId: p.id,
      wabaId: config.wabaId ?? null,
      belongsToWaba: inWaba,
      displayNumber: p.display_phone_number ?? null,
      verifiedName: p.verified_name ?? null,
      nameStatus: p.name_status ?? null,
      qualityRating: p.quality_rating ?? null,
      messagingLimit: tier ? { tier, means: TIERS[tier] ?? tier } : null,
      status: p.status ?? null,
      codeVerificationStatus: p.code_verification_status ?? null,
      platform: p.platform_type ?? null,
      throughput: p.throughput?.level ?? null,
      health: p.health_status
        ? {
            canSendMessage: p.health_status.can_send_message ?? null,
            problems: (p.health_status.entities ?? [])
              .filter((e) => e.can_send_message && e.can_send_message !== "AVAILABLE")
              .map((e) => ({ entity: e.entity_type ?? null, id: e.id ?? null, canSendMessage: e.can_send_message ?? null, errors: (e.errors ?? []).map((x) => ({ code: x.error_code ?? null, description: x.error_description ?? null, solution: x.possible_solution ?? null })), info: e.additional_info ?? [] })),
          }
        : null,
      inbox: enabled
        ? {
            enabled: true,
            callbackUrl: webhookUrl(label),
            verifyToken: webhookVerifyToken(label),
            subscribeField: "messages",
            note: "Paste the callback URL and verify token in the Meta app dashboard (WhatsApp, Configuration, Webhook) and subscribe the messages field. The verify token only lets Meta confirm the URL; every delivery must also be signed with the app secret. Crossdrive sees only messages that arrive after this is set up.",
          }
        : { enabled: false, note: "No app secret is stored for this label, so the webhook is off: Crossdrive cannot see incoming messages and only approved templates can be sent. Add the app secret with Replace token on /connect to enable it." },
    };
  },
});

export const whatsappProfile = readTool({
  name: "whatsapp_profile",
  title: "Business profile",
  description: "The business profile customers see for this number: about text, description, address, e-mail, websites, category (vertical) and profile picture URL.",
  input: {},
  async run({ api, config }) {
    const r = await graph<{ data?: Record<string, unknown>[] }>(api, "reading the business profile", `${config.phoneNumberId}/whatsapp_business_profile`, { query: { fields: "about,address,description,email,profile_picture_url,websites,vertical" } });
    const p = r.data?.[0] ?? {};
    return {
      about: p.about ?? null,
      description: p.description ?? null,
      address: p.address ?? null,
      email: p.email ?? null,
      websites: Array.isArray(p.websites) ? p.websites : [],
      vertical: p.vertical ?? null,
      profilePictureUrl: p.profile_picture_url ?? null,
    };
  },
});

const STATUSES = ["APPROVED", "PENDING", "REJECTED", "PAUSED", "DISABLED", "IN_APPEAL", "PENDING_DELETION", "LIMIT_EXCEEDED"] as const;
const CATEGORIES = ["MARKETING", "UTILITY", "AUTHENTICATION"] as const;

export const whatsappTemplates = readTool({
  name: "whatsapp_templates",
  title: "Message templates",
  description:
    "The WhatsApp account's message templates (name, language, category, status, parameter format, header/body/footer text, buttons and the placeholders each needs). Only APPROVED templates can be sent. Filter by status, category, language or a name fragment; follow `after` for more.",
  input: {
    status: z.enum(STATUSES).optional().describe("Only templates with this status"),
    category: z.enum(CATEGORIES).optional(),
    language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/).optional().describe("Language code, e.g. en_US, de, pt_BR"),
    name: z.string().trim().min(1).max(512).optional().describe("Name or part of it"),
    limit: z.number().int().min(1).max(100).default(25),
    after: z.string().max(500).optional().describe("Cursor from a previous call's `after`"),
  },
  pagingHint: "Use a smaller limit or filter by status, category or name.",
  async run({ api, config }, a) {
    const r = await graph<{ data?: Template[]; paging?: { cursors?: { after?: string }; next?: string } }>(api, "listing message templates", `${config.wabaId}/message_templates`, {
      query: { fields: TEMPLATE_FIELDS, limit: a.limit, status: a.status, category: a.category, language: a.language, name: a.name, after: a.after },
    });
    return { templates: (r.data ?? []).map(describeTemplate), after: r.paging?.next ? (r.paging.cursors?.after ?? null) : null };
  },
});

export const whatsappTemplate = readTool({
  name: "whatsapp_template",
  title: "One message template",
  description: "One template by exact name and language, with its components and the values whatsapp_template_send needs: header (text placeholder or media link), body placeholders ({{1}}.. in order, or names), and link buttons that end in a variable.",
  input: {
    name: z.string().trim().regex(/^[a-z0-9_]{1,512}$/, "template names are lower-case letters, digits and _").describe("Template name, exactly"),
    language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/).describe("Language code, e.g. en_US"),
  },
  async run({ api, config }, a) {
    return describeTemplate(await findTemplate(api, config.wabaId ?? "", a.name, a.language));
  },
});

export const whatsappInbox = readTool({
  name: "whatsapp_inbox",
  title: "Recent incoming messages",
  description:
    "What customers wrote to this number, as recorded by Crossdrive's webhook in the last 7 days (at most 500 messages per label; WhatsApp itself offers no way to list messages). Without `contact`: recent conversations with the last incoming time and whether the 24-hour customer service window is open (free-form replies are possible only then). With `contact`: that conversation's incoming messages (text, captions, button replies; media as type and id only) and status updates of messages sent to them. Only messages that arrived after the webhook was set up are known.",
  input: {
    contact: e164Arg.optional().describe("Only this conversation: the customer's number in E.164 form"),
    limit: z.number().int().min(1).max(200).default(50),
  },
  pagingHint: "Use a smaller limit or pick one contact.",
  async run({ label }, a) {
    if (!(await inboxEnabled(label))) {
      return { enabled: false, note: "The inbox is off for this label: no app secret is stored, so Crossdrive accepts no webhook deliveries. Only approved templates can be sent. The owner can add the app secret with Replace token on /connect, then set up the webhook (whatsapp_number shows the URL)." };
    }
    if (!a.contact) return { enabled: true, conversations: await conversations(label, a.limit), windowHours: WINDOW_MS / 3_600_000 };
    const w = await windowFor(label, a.contact);
    return { enabled: true, contact: a.contact, window: w, items: await conversation(label, contactKey(digitsOf(a.contact), null), a.limit) };
  },
});

export const WHATSAPP_READ_TOOLS = [whatsappNumber, whatsappProfile, whatsappTemplates, whatsappTemplate, whatsappInbox];
