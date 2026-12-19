/**
 * Connecting a Hostinger mailbox (the logic behind POST /connect/hostinger; the route file stays thin). Admin-only:
 * the caller passes the admin e-mail from the session cookie.
 *
 * The owner pastes a Mail API token (hPanel: the e-mail domain, Agentic Mail, API access). It is read from the form
 * body only, checked against Hostinger (GET /api/v1/me), and stored in Account.secrets inside the encrypted accounts
 * record. It is never echoed back, put in a URL, logged or audited; errors name the HTTP status, never the value. One
 * label is one mailbox: a token that reaches several needs the mailbox's address. New mailboxes start with mail as
 * drafts only; a reconnect keeps the label's mode and mail setting.
 */
import { connectedAccountRecord } from "./accounts";
import { appendAudit } from "./audit";
import { isValidLabel } from "./config";
import { HostingerError, hostingerMailboxes, type HostingerMailbox } from "./hostinger";
import { HOSTINGER_TOKEN_FIELD } from "./hostinger-account";
import { isBareAddress } from "./mime";
import { assertLabelFree } from "./providers/connect";
import { currentProviderFetch } from "./providers/env";
import { upsertAccount } from "./store";

/** Names of the connect form's fields (the catalogue entry in connect-dashboard.ts uses the same). */
export const HOSTINGER_FORM = { token: HOSTINGER_TOKEN_FIELD, mailbox: "mailbox" } as const;

const MAX_TOKEN_CHARS = 4096;

/** Connect (or, with reconnect=1, replace the token of) a Hostinger mailbox label. Returns the label. */
export async function hostingerConnectWithToken(form: URLSearchParams, admin: string): Promise<string> {
  const label = (form.get("label") ?? "").trim().toLowerCase();
  const reconnect = form.get("reconnect") === "1";
  if (!isValidLabel(label)) throw new Error("label must match ^[a-z][a-z0-9-]{0,23}$ (lower-case letters, digits, dashes; starts with a letter)");
  const existing = await assertLabelFree(label, "hostinger");
  if (existing && !reconnect) throw new Error(`"${label}" is already connected. Use "Replace token" on its card, or pick another label.`);
  if (!existing && reconnect) throw new Error(`"${label}" is not connected; connect it as a new mailbox.`);

  const token = (form.get(HOSTINGER_FORM.token) ?? "").trim();
  if (!token) throw new Error("Paste the Mail API token from Hostinger.");
  if (token.length > MAX_TOKEN_CHARS || !/^[\x21-\x7e]+$/.test(token)) throw new Error("That does not look like an API token (it has spaces, line breaks or unusual characters). Nothing was connected.");
  const wanted = (form.get(HOSTINGER_FORM.mailbox) ?? "").trim().toLowerCase();
  if (wanted && !isBareAddress(wanted)) throw new Error("The mailbox must be one e-mail address, such as hello@example.com.");

  let boxes: HostingerMailbox[];
  try {
    boxes = await hostingerMailboxes(token, currentProviderFetch());
  } catch (e) {
    const status = e instanceof HostingerError ? ` (HTTP ${e.status})` : "";
    const kind = e instanceof HostingerError && (e.status === 401 || e.status === 403) ? " It must be a Mail API token (hPanel: your e-mail domain, Agentic Mail, API access); hPanel and Hostinger API tokens are not accepted." : "";
    throw new Error(`Hostinger did not accept the API token${status}.${kind} Nothing was connected.`);
  }
  const pinned = wanted || existing?.email.toLowerCase();
  const found = pinned ? boxes.find((b) => b.address === pinned) : boxes.length === 1 ? boxes[0] : undefined;
  if (!found) {
    const list = boxes.map((b) => b.address).join(", ");
    if (boxes.length === 0) throw new Error("The API token reaches no mailbox. Nothing was connected.");
    if (existing && !wanted) throw new Error(`The API token does not reach ${pinned}, the mailbox of "${label}" (it reaches ${list}). Nothing was changed.`);
    if (pinned) throw new Error(`The API token does not reach ${pinned} (it reaches ${list}). Nothing was connected.`);
    throw new Error(`The API token reaches ${boxes.length} mailboxes (${list}); give the mailbox address so the label is bound to exactly one. Nothing was connected.`);
  }
  if (existing && existing.email.toLowerCase() !== found.address) {
    throw new Error(`"${label}" is the mailbox ${existing.email}; connect ${found.address} under its own label.`);
  }

  const record = connectedAccountRecord({ label, email: found.address, refresh_token: "", scopes: ["mail"], provider: "hostinger" }, existing);
  await upsertAccount({ ...record, hostingerMailbox: found.resourceId, secrets: { [HOSTINGER_TOKEN_FIELD]: token } });
  await appendAudit({ tool: existing ? "admin_reconnect" : "admin_connect", account: label, actor: admin, email: found.address, note: "provider=hostinger; auth=api-token" }).catch(() => undefined);
  return label;
}
