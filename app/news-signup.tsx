import Link from "next/link";
import { consentText, SIGNUP_MESSAGES, signupStoreReady, type SignupOutcome } from "@/lib/signup";
import { normalizeUtm } from "@/lib/stats";

type Params = Record<string, string | string[] | undefined>;

const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : undefined);

/** Fixed message for `?signup=`; anything else shows nothing. The submitted address is never echoed. */
export function signupStatus(v: string | undefined): SignupOutcome | null {
  return v === "ok" || v === "invalid" || v === "limited" || v === "unavailable" ? v : null;
}

/** The launch news form: plain HTML POST, no client script. Rendered only while CROSSDRIVE_SIGNUP=on. */
export function NewsSignupForm({ status, source, ready }: { status: SignupOutcome | null; source: string | null; ready: boolean }) {
  const msg = status ? SIGNUP_MESSAGES[status] : null;
  return (
    <section id="news" className="card stack" aria-labelledby="news-h">
      <h2 id="news-h" style={{ margin: 0 }}>
        Get Crossdrive news
      </h2>
      <p className="muted" style={{ margin: 0 }}>
        Release notes, security fixes and the occasional product update. No tracking pixels, no sharing your address.
      </p>
      {msg && (
        <div className={`notice notice-${msg.tone}`} role={msg.tone === "err" ? "alert" : "status"}>
          <p>{msg.text}</p>
        </div>
      )}
      {ready ? (
        <form method="post" action="/api/signup" className="stack">
          <div className="field">
            <label htmlFor="news-email">Email</label>
            <input id="news-email" name="email" type="email" required maxLength={254} autoComplete="email" inputMode="email" />
          </div>
          <div className="visually-hidden" aria-hidden="true">
            <label htmlFor="news-website">Leave this empty</label>
            <input id="news-website" name="website" type="text" tabIndex={-1} autoComplete="off" />
          </div>
          {source && <input type="hidden" name="source" value={source} />}
          <label className="row" style={{ alignItems: "flex-start", gap: 8, flexWrap: "nowrap" }}>
            <input type="checkbox" name="consent" value="yes" required />
            <span>
              {consentText()} See the <Link href="/privacy#news">privacy policy</Link>.
            </span>
          </label>
          <div className="row">
            <button type="submit" className="btn btn-primary">
              Sign up
            </button>
          </div>
        </form>
      ) : (
        <p style={{ margin: 0 }}>{SIGNUP_MESSAGES.unavailable.text}</p>
      )}
    </section>
  );
}

export async function NewsSignup({ searchParams }: { searchParams?: Promise<Params> }) {
  const sp = (await searchParams) ?? {};
  return <NewsSignupForm status={signupStatus(one(sp.signup))} source={normalizeUtm(one(sp.utm_source))} ready={signupStoreReady()} />;
}
