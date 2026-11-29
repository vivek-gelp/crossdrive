import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { docsUrl } from "@/lib/brand";
import { env, isValidLabel } from "@/lib/config";
import { csrfToken } from "@/lib/csrf";
import { ADMIN_COOKIE, adminEmail } from "@/lib/http";
import { telegramUserEnabled } from "@/lib/services/telegramuser/login";
import { TELEGRAMUSER_WARNING } from "@/lib/services/telegramuser/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Connect a Telegram account", robots: { index: false, follow: false } };

const VIA: Record<string, string> = { app: "in your Telegram app (a message from Telegram)", sms: "by SMS", call: "by a phone call", flash_call: "by a phone call", email: "by e-mail" };

/**
 * Admin only: the multi-step sign-in of a Telegram personal account (service kit, BETA). Each form posts to
 * /connect/telegramuser/step; this page only shows the step named in the URL (no secrets ever reach the URL).
 */
export default async function TelegramUserConnectPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const str = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  const label = str("label").trim().toLowerCase();
  const reconnect = str("reconnect") === "1";
  const step = str("step");
  const error = str("error");
  if (!(await adminEmail())) {
    const next = `/connect/telegramuser?${new URLSearchParams({ ...(isValidLabel(label) ? { label } : {}), ...(reconnect ? { reconnect: "1" } : {}) }).toString()}`;
    return (
      <main className="stack" aria-labelledby="page-h">
        <h1 id="page-h">Connect a Telegram account</h1>
        <p>This page is for the owner of this Crossdrive.</p>
        <p>
          <a className="btn btn-primary" href={`/connect/login?next=${encodeURIComponent(next)}`}>
            Sign in
          </a>
        </p>
      </main>
    );
  }
  const session = (await cookies()).get(ADMIN_COOKIE)?.value ?? "";
  const csrf = csrfToken(session, env("JWT_SECRET") ?? "");
  const hidden = (
    <>
      <input type="hidden" name="csrf" value={csrf} />
      {reconnect && <input type="hidden" name="reconnect" value="1" />}
    </>
  );
  const cancel = isValidLabel(label) && (step === "code" || step === "password") && (
    <form method="post" action="/connect/telegramuser/step">
      {hidden}
      <input type="hidden" name="label" value={label} />
      <input type="hidden" name="action" value="cancel" />
      <button type="submit" className="btn btn-quiet">
        Start again
      </button>
    </form>
  );
  return (
    <main className="stack page-connect" aria-labelledby="page-h">
      <header className="page-head">
        <h1 id="page-h">Connect a Telegram account{isValidLabel(label) ? <> as <code>{label}</code></> : null}</h1>
        <p className="lede">Your own account, through Telegram&apos;s API with your own api_id. Beta.</p>
      </header>
      <p className="notice notice-warn">{TELEGRAMUSER_WARNING}</p>
      {error && (
        <p className="notice notice-err" role="alert">
          {error}
        </p>
      )}
      {!telegramUserEnabled() ? (
        <p className="notice notice-err">
          Telegram personal accounts are off on this server. Set <code>CROSSDRIVE_TELEGRAM_USER=1</code> in the hosting settings and redeploy. See the{" "}
          <a href={docsUrl("services/telegramuser.md")} rel="noopener">
            setup guide
          </a>
          .
        </p>
      ) : step === "code" || step === "password" ? (
        <form method="post" action="/connect/telegramuser/step" className="connect-form card stack" autoComplete="off">
          {hidden}
          <input type="hidden" name="label" value={label} />
          <input type="hidden" name="action" value="finish" />
          <input type="hidden" name="step" value={step} />
          {step === "code" ? (
            <>
              <p>Telegram sent a login code {VIA[str("via")] ?? "to the account"}. It is valid for a few minutes; this page waits at most 10 minutes per step and 15 for the whole sign-in.</p>
              <label className="field" htmlFor="tg-code">
                <span>Login code</span>
                <input id="tg-code" name="code" inputMode="numeric" pattern="[0-9 ]{5,7}" required autoComplete="one-time-code" autoFocus />
              </label>
              <label className="field" htmlFor="tg-pw">
                <span>
                  Two-step verification password <span className="optional">(only if the account has one)</span>
                </span>
                <input id="tg-pw" name="password" type="password" autoComplete="off" />
                <small>Passed to Telegram once to finish the sign-in. Never stored or logged.</small>
              </label>
            </>
          ) : (
            <>
              <p>This account has two-step verification. Enter its password to finish signing in.</p>
              <label className="field" htmlFor="tg-pw">
                <span>Two-step verification password</span>
                <input id="tg-pw" name="password" type="password" required autoComplete="off" autoFocus />
                <small>Passed to Telegram once. Never stored or logged.</small>
              </label>
            </>
          )}
          <button type="submit" className="btn btn-primary">
            Finish sign-in
          </button>
        </form>
      ) : (
        <form method="post" action="/connect/telegramuser/step" className="connect-form card stack" autoComplete="off">
          {hidden}
          <input type="hidden" name="action" value="start" />
          {reconnect && isValidLabel(label) ? (
            <input type="hidden" name="label" value={label} />
          ) : (
            <label className="field" htmlFor="tg-label">
              <span>Label</span>
              <input id="tg-label" name="label" defaultValue={isValidLabel(label) ? label : ""} placeholder="tg-personal" pattern="[a-z][a-z0-9\-]{0,23}" required autoCapitalize="none" spellCheck={false} />
            </label>
          )}
          <p>
            From <a href="https://my.telegram.org/apps" rel="noopener">my.telegram.org</a>, API development tools (create an application once; its title must not contain the word Telegram).
          </p>
          <label className="field" htmlFor="tg-apiid">
            <span>api_id</span>
            <input id="tg-apiid" name="apiId" inputMode="numeric" pattern="[0-9]{3,12}" required />
          </label>
          <label className="field" htmlFor="tg-apihash">
            <span>api_hash</span>
            <input id="tg-apihash" name="apiHash" type="password" pattern="[0-9a-fA-F]{32}" required autoComplete="off" />
            <small>Stored encrypted; treat it like a password.</small>
          </label>
          <label className="field" htmlFor="tg-phone">
            <span>Phone number of the account</span>
            <input id="tg-phone" name="phone" type="tel" placeholder="+44 7700 900123" required autoComplete="off" />
            <small>International format. Used only to ask Telegram for the login code; not kept after sign-in.</small>
          </label>
          <button type="submit" className="btn btn-primary">
            Send the login code
          </button>
        </form>
      )}
      {cancel}
      <p className="page-links">
        <Link href="/connect">Back to /connect</Link>
      </p>
    </main>
  );
}
