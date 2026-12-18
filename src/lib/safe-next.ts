/**
 * Where to send the browser after an admin sign-in. `next` comes from a query string, so it is only followed when it
 * is a path on this site: one leading `/`, no backslash, no control character, and it resolves to `origin`.
 * Anything else (`//evil.example`, `/\evil.example`, `https://...`) lands on /connect.
 */
export function safeNext(next: string | null | undefined, origin: string): string {
  const fallback = "/connect";
  if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//")) return fallback;
  if (/[\\\u0000-\u001f\u007f]/.test(next)) return fallback;
  try {
    const base = new URL(origin).origin;
    const u = new URL(next, base);
    if (u.origin !== base) return fallback;
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return fallback;
  }
}
