import { describe, expect, it } from "vitest";
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import nextConfig from "../../next.config";

/** The headers Next would add to `path`, applying the rules' sources with Next's own matcher. */
async function headersFor(path: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of await nextConfig.headers!()) {
    if (getPathMatch(r.source)(path) !== false) for (const h of r.headers) out[h.key] = h.value;
  }
  return out;
}
const siteHeaders = () => headersFor("/connect");

describe("site-wide security headers", () => {
  it("send HSTS and a CSP floor that allows the upload page's direct PUT to Google", async () => {
    const h = await siteHeaders();
    expect(h["Strict-Transport-Security"]).toBe("max-age=63072000; includeSubDomains");
    const csp = h["Content-Security-Policy"]!;
    for (const d of [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self' https://www.googleapis.com",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ]) {
      expect(csp).toContain(d);
    }
    // form-action would block the consent form's redirect to the client's callback.
    expect(csp).not.toContain("form-action");
    expect(csp).not.toContain("unsafe-eval");
  });

  it("apply to every page but leave the consent page its own stricter CSP", async () => {
    for (const p of ["/", "/upload/abc", "/outbox", "/oauth/consent"]) expect((await headersFor(p))["Content-Security-Policy"], p).toBeTruthy();
    const consent = await headersFor("/oauth/google-callback");
    expect(consent["Content-Security-Policy"]).toBeUndefined();
    expect(consent["Strict-Transport-Security"]).toBeTruthy();
    expect(consent["X-Frame-Options"]).toBe("DENY");
  });
});
