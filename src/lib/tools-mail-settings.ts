/**
 * Mail settings tools (optional "Mail settings" grant): mail_filters, mail_autoreply (read); mail_filter_create,
 * mail_filter_remove, mail_autoreply_set (write). Filters are Gmail only and never forward. Logic in mail-settings.ts.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createFilter, getAutoReply, listFilters, mailSettingsCtxFor, removeFilter, setAutoReply } from "./mail-settings";
import { actorOf } from "./oauth";
import { label, wrap } from "./toolkit";
import { UNTRUSTED_NOTICE } from "./untrusted";

const dryRunArg = z.boolean().optional().describe("Check and report what would happen; change nothing");
const GRANT = 'Needs the optional Mail settings grant ("Reconnect (grant Mail settings)" on /connect).';

export function registerMailSettingsReadTools(server: McpServer) {
  server.registerTool(
    "mail_filters",
    {
      title: "List mail filters",
      description:
        `Gmail filters of one account: filterId, criteria (from, to, subject, query, hasAttachment, ...) and actions (addLabels, archive, markRead, star, trash; forwardsTo when a filter made in Gmail forwards). Gmail only; Outlook inbox rules are not supported. ${GRANT}`,
      inputSchema: z.object({ account: label }),
      annotations: { readOnlyHint: true },
    },
    wrap(async (a) => listFilters(await mailSettingsCtxFor(a.account, "read", { gmailOnly: true }))),
  );

  server.registerTool(
    "mail_autoreply",
    {
      title: "Read auto-reply",
      description:
        `The out-of-office reply of one account: enabled, subject (Gmail), reply text, start/end, and who gets it (Gmail restrictToContacts/restrictToDomain; Outlook status and externalAudience none/contactsOnly/all, plus the separate reply to outside senders). Gmail and Outlook. ${GRANT}`,
      inputSchema: z.object({ account: label }),
      annotations: { readOnlyHint: true },
    },
    wrap(async (a) => ({ notice: UNTRUSTED_NOTICE, ...(await getAutoReply(await mailSettingsCtxFor(a.account, "read"))) })),
  );
}

const crit = (what: string) => z.string().trim().min(1).max(500).optional().describe(what);

export function registerMailSettingsWriteTools(server: McpServer) {
  server.registerTool(
    "mail_filter_create",
    {
      title: "Create mail filter",
      description:
        "Create a Gmail filter for incoming mail. Criteria (at least one): from, to, subject, query (Gmail search syntax), hasAttachment. Actions (at least one): addLabels (existing user label names; create them first with mail_label_create), archive (skip the inbox), markRead, star. " +
        `There is no forwarding and no trash action (a filter that bins future mail is too easy to abuse). Idempotent: an identical filter is returned with created=false. Gmail only. Needs an account that may change mail (mode write, mail draft or send). dryRun=true checks and reports the filter without creating it. Audit-logged. ${GRANT}`,
      inputSchema: z.object({
        account: label,
        from: crit("Sender address, name or domain, as in Gmail's From field"),
        to: crit("Recipient address, as in Gmail's To field"),
        subject: crit("Words in the subject"),
        query: z.string().trim().min(1).max(1500).optional().describe("Gmail search query, e.g. list:news.example.com or \"invoice\" -from:me"),
        hasAttachment: z.boolean().optional().describe("Only messages with an attachment"),
        addLabels: z.array(z.string().trim().min(1).max(225)).max(10).optional().describe("User label names (or ids) to add"),
        archive: z.boolean().optional().describe("Skip the inbox (remove INBOX)"),
        markRead: z.boolean().optional().describe("Mark as read"),
        star: z.boolean().optional().describe("Star"),
        dryRun: dryRunArg,
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    wrap(async (a, ctx) => createFilter(await mailSettingsCtxFor(a.account, "modify", { gmailOnly: true }), a, a.dryRun === true, actorOf(ctx.http?.authInfo))),
  );

  server.registerTool(
    "mail_filter_remove",
    {
      title: "Remove mail filter",
      description:
        "Remove one Gmail filter (filterId from mail_filters). Only the rule goes: no message is changed, and the result carries the filter's criteria and actions so it can be recreated with mail_filter_create. " +
        `Gmail only. Needs an account that may change mail. dryRun=true shows the filter without removing it. Audit-logged. ${GRANT}`,
      inputSchema: z.object({ account: label, filterId: z.string().trim().min(1).max(200), dryRun: dryRunArg }),
      annotations: { destructiveHint: true, idempotentHint: false },
    },
    wrap(async (a, ctx) => removeFilter(await mailSettingsCtxFor(a.account, "modify", { gmailOnly: true }), a.filterId, a.dryRun === true, actorOf(ctx.http?.authInfo))),
  );

  const text = (what: string) => z.string().max(100_000).optional().describe(what);
  server.registerTool(
    "mail_autoreply_set",
    {
      title: "Set auto-reply",
      description:
        "Turn the out-of-office reply on (enabled=true) or off (enabled=false; the message is kept). Gmail: subject, body (plain text) and/or html, optional start/end, restrictToContacts or restrictToDomain (Workspace). " +
        "Outlook: body and/or html for everyone, externalBody/externalHtml for senders outside the organisation (default: the same), start and end together for a scheduled reply (none: until turned off), restrictToContacts (externalAudience contactsOnly) or restrictToDomain (none: no reply outside the organisation). " +
        "Without body or html the current message is kept. HTML is sanitised. The reply is sent automatically to people who write, so this needs mail mode send; when the server has a recipient allow-list, turning it on needs restrictToDomain or restrictToContacts (Outlook: restrictToDomain). dryRun=true reports the settings without changing them. " +
        `Audit-logged without the reply text (its length and a hash prefix only). ${GRANT}`,
      inputSchema: z.object({
        account: label,
        enabled: z.boolean().describe("true turns the auto-reply on, false off"),
        subject: z.string().max(998).optional().describe("Gmail only: the reply's subject"),
        body: text("Reply text (plain)"),
        html: text("Reply as HTML (sanitised)"),
        externalBody: text("Outlook only: reply text for senders outside the organisation"),
        externalHtml: text("Outlook only: the same as HTML"),
        start: z.string().optional().describe("RFC 3339 time with an offset, e.g. 2026-12-20T00:00:00+01:00"),
        end: z.string().optional().describe("RFC 3339 time with an offset; after start"),
        restrictToContacts: z.boolean().optional().describe("Reply only to people in the account's contacts"),
        restrictToDomain: z.boolean().optional().describe("Reply only inside the organisation (Gmail: Workspace domain; Outlook: no external replies)"),
        dryRun: dryRunArg,
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    wrap(async (a, ctx) => setAutoReply(await mailSettingsCtxFor(a.account, "send"), a, a.dryRun === true, actorOf(ctx.http?.authInfo))),
  );
}
