/**
 * Builds a fake credential at runtime so that no literal in the repository matches a real provider token format
 * (secret scanners and GitHub push protection would flag it). Tests still get real-looking values for prefix checks.
 */
export function fakeToken(sep: string, ...parts: string[]): string {
  return parts.join(sep);
}
