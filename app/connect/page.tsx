import { cookies } from "next/headers";
import { baseUrl, env, googleClientProblem, VERSION } from "@/lib/config";
import { allServiceSetups, parseGroupBy } from "@/lib/connect-dashboard";
import { prefillEmail, prefillLabel } from "@/lib/connect-ui";
import { csrfToken } from "@/lib/csrf";
import { ADMIN_COOKIE, adminEmail } from "@/lib/http";
import { accountStatus, NO_ACCOUNTS_WARNING } from "@/lib/status";
import { adminDetailsFor } from "@/lib/services/connect";
import { pendingCount } from "@/lib/services/outbox";
import { getStore, loadAccounts } from "@/lib/store";
import { AdminView, SignedOutView } from "./view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/*
 * Admin page. Two steps, kept visibly separate: signing in (admin session only) and connecting each cloud account
 * under a label. Data is gathered here; the view model is src/lib/connect-dashboard.ts and the markup ./view.tsx.
 */
export default async function ConnectPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const str = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : null);
  const error = str("error");
  const email = await adminEmail();
  const googleProblem = googleClientProblem();

  if (!email) return <SignedOutView error={error} googleProblem={googleProblem} />;

  const session = (await cookies()).get(ADMIN_COOKIE)?.value ?? "";
  const csrf = csrfToken(session, env("JWT_SECRET") ?? "");
  const status = await accountStatus();
  const waiting = await pendingCount().catch(() => null);
  const stored = await loadAccounts().catch(() => []);
  const details = adminDetailsFor(stored);
  const mailIdentity = Object.fromEntries(
    stored.filter((a) => a.mailFromName || a.mailSignature).map((a) => [a.label, { fromName: a.mailFromName, signature: a.mailSignature }]),
  );

  return (
    <AdminView
      email={email}
      csrf={csrf}
      accounts={status.accounts}
      warnings={status.warnings.filter((w) => w !== NO_ACCOUNTS_WARNING)}
      setups={allServiceSetups()}
      storage={getStore().kind}
      version={VERSION}
      mcpUrl={`${baseUrl()}/api/mcp`}
      connected={str("connected")}
      notice={str("notice")}
      error={error}
      prefill={{ label: prefillLabel(sp.label), email: prefillEmail(sp.email) }}
      waiting={waiting}
      details={details}
      mailIdentity={mailIdentity}
      by={parseGroupBy(sp.by)}
      {...(typeof sp.open === "string" && /^[a-z][a-z0-9-]{0,23}$/.test(sp.open) ? { open: sp.open } : {})}
    />
  );
}
