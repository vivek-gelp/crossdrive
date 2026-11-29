/**
 * Saving a rotated OAuth refresh token when several server instances may refresh the same label at once.
 *
 * Shared by the service kit (services/oauth.ts) and Supabase organisations (providers/supabase-auth.ts). The store
 * write is compare-and-set (store.replaceRefreshToken resolves false when the stored token changed meanwhile), so
 * the answer must be honoured, not treated as success.
 *
 * The rule on a conflict, after re-reading the stored token `cur`:
 * - `cur === next`: someone already saved our token. Saved.
 * - `cur === used`: the store holds the token we just spent (it was written back meanwhile, e.g. a retry or a
 *   reconnect with the same value). With single-use rotation that token is now dead at the provider and we hold its
 *   successor, so we replace it (compare-and-set against `cur`).
 * - anything else: another instance rotated first and saved its own successor. It wins and is not overwritten:
 *   first writer wins keeps every instance converging on one stored value. Our just-issued ACCESS token is still
 *   valid for this call. Which refresh token the provider still honours depends on the provider: with a grace
 *   window (Xero lets the previous refresh token be reused for 30 minutes, so two instances that both used it each
 *   get a valid successor) both stay valid until used; a provider that honours only the most recently issued token
 *   may have invalidated the stored one. The caller therefore keeps our successor in memory as a fallback: the next
 *   refresh on this instance tries the stored token first and, only if the provider rejects it as a grant error,
 *   ours, and then saves the result. We never overwrite a stored token we cannot prove is dead.
 * A store failure is retried; if every attempt fails the error is thrown so the caller fails loudly.
 */
import { getAccount, replaceRefreshToken } from "../store";

export type RotationOutcome = "saved" | "superseded";

export async function persistRotatedRefreshToken(label: string, t: { stored: string; used: string; next: string }, attempts = 3): Promise<RotationOutcome> {
  let expected = t.stored;
  let lastErr: unknown = new Error("the stored refresh token kept changing");
  for (let i = 0; i < attempts; i++) {
    try {
      if (await replaceRefreshToken(label, expected, t.next)) return "saved";
      const cur = (await getAccount(label, { fresh: true })).refresh_token;
      if (cur === t.next) return "saved";
      if (cur === t.used && cur !== expected) {
        expected = cur;
        continue;
      }
      return "superseded";
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}
