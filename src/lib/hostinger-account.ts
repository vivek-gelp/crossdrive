/**
 * What a Hostinger Mail label keeps and how it is checked: its Mail API token (Account.secrets, inside the encrypted
 * accounts record, never returned by a tool or page), the one mailbox it works on (Account.hostingerMailbox), the
 * live check for `status` and /connect, and the small notes that remember which message a draft answers
 * (hostinger.ts DraftRefs; Hostinger's drafts cannot carry reply headers). No connect logic here (hostinger-connect.ts),
 * so mail.ts can import this without pulling in the admin flows.
 */
import { encKey } from "./config";
import { decryptJson, encryptJson } from "./crypto";
import { hostingerMailboxes, type DraftRefs, type DraftReply } from "./hostinger";
import { currentProviderFetch } from "./providers/env";
import { getStore, type Account } from "./store";

/** Name of the secret in Account.secrets. */
export const HOSTINGER_TOKEN_FIELD = "apiToken";

/** The label's Mail API token. Throws (without the value) when the record has none. */
export function hostingerToken(account: Pick<Account, "label" | "secrets">): string {
  const t = account.secrets?.[HOSTINGER_TOKEN_FIELD];
  if (!t) throw new Error(`No Hostinger API token is stored for ${account.label}; use "Replace token" on its card on /connect.`);
  return t;
}

/** The mailbox resource id the label is bound to. */
export function hostingerMailboxId(account: Pick<Account, "label" | "hostingerMailbox">): string {
  if (!account.hostingerMailbox) throw new Error(`No Hostinger mailbox is recorded for ${account.label}; reconnect it on /connect.`);
  return account.hostingerMailbox;
}

/** Live check for the `status` tool and /connect (registered in status.ts): the token still reaches the label's mailbox. */
export async function checkHostingerToken(account: Account): Promise<{ expiresInSec?: number }> {
  const id = hostingerMailboxId(account);
  const boxes = await hostingerMailboxes(hostingerToken(account), currentProviderFetch());
  if (!boxes.some((b) => b.resourceId === id)) throw new Error(`The Hostinger API token no longer covers the mailbox ${account.email}; replace the token on /connect.`);
  return {};
}

// ---- draft notes -------------------------------------------------------------------

export const HOSTINGER_DRAFT_PREFIX = "hostinger-drafts/";

const draftPath = (label: string, uid: number) => `${HOSTINGER_DRAFT_PREFIX}${label}/${uid}`;

/**
 * The message each draft of `label` answers, one small encrypted row per draft UID. A row holds that message's id
 * (folder and UID) and its Message-ID, never content. Rows go when the draft is sent, replaced or discarded through Crossdrive, and with
 * the account (removeHostingerDraftRefs); a draft sent or deleted in webmail leaves a row that nothing reads again.
 */
export function hostingerDraftRefs(label: string): DraftRefs {
  return {
    async get(uid) {
      const text = await getStore().read(draftPath(label, uid));
      if (!text) return undefined;
      try {
        const v = decryptJson<{ replyTo?: unknown; messageId?: unknown }>(text, encKey());
        if (typeof v.replyTo !== "string") return undefined;
        return { replyTo: v.replyTo, ...(typeof v.messageId === "string" ? { messageId: v.messageId } : {}) };
      } catch {
        return undefined;
      }
    },
    async set(uid, reply: DraftReply) {
      await getStore().write(draftPath(label, uid), encryptJson({ replyTo: reply.replyTo, ...(reply.messageId ? { messageId: reply.messageId } : {}) }, encKey()));
    },
    async remove(uid) {
      const store = getStore();
      if (store.remove) await store.remove(draftPath(label, uid));
      else await store.write(draftPath(label, uid), "");
    },
  };
}

/** Remove every draft note of a label (at disconnect). Crossdrive's own bookkeeping, never a user's mail. */
export async function removeHostingerDraftRefs(label: string): Promise<void> {
  const store = getStore();
  for (const path of await store.listPaths(`${HOSTINGER_DRAFT_PREFIX}${label}/`)) {
    if (store.remove) await store.remove(path);
    else await store.write(path, "");
  }
}
