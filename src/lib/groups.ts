/**
 * Company grouping: an optional free-text group (a company or brand name) on any connected account, set by the owner
 * on /connect and never by a tool. Pure helpers; the action lives in accounts.ts (setAccountGroup).
 */

/** Letters, digits, spaces, dots, underscores and hyphens; starts with a letter or digit; up to 40 characters. */
export const GROUP_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;
export const GROUP_PATTERN = "[A-Za-z0-9][A-Za-z0-9 ._\\-]{0,39}";
export const GROUP_RULE = "A company or brand name: letters, digits, spaces, dots, underscores and hyphens, starting with a letter or digit; up to 40 characters. Leave empty to remove it.";

/** The form value as stored: trimmed, inner spaces collapsed; undefined clears it. Throws on anything else. */
export function normaliseGroup(value: string | null | undefined): string | undefined {
  const v = (value ?? "").trim().replace(/\s+/g, " ");
  if (!v) return undefined;
  if (!GROUP_RE.test(v)) throw new Error(`The company name does not look right. ${GROUP_RULE}`);
  return v;
}

/** Accounts grouped by company (case-insensitive, first spelling wins), companies A-Z, accounts without one last. */
export function byCompany<T extends { label: string; group?: string }>(accounts: readonly T[]): { company: string | null; accounts: T[] }[] {
  const map = new Map<string, { company: string; accounts: T[] }>();
  const none: T[] = [];
  for (const a of accounts) {
    if (!a.group) {
      none.push(a);
      continue;
    }
    const key = a.group.toLowerCase();
    const g = map.get(key) ?? { company: a.group, accounts: [] };
    g.accounts.push(a);
    map.set(key, g);
  }
  const out: { company: string | null; accounts: T[] }[] = [...map.values()].sort((x, y) => x.company.localeCompare(y.company));
  if (none.length) out.push({ company: null, accounts: none });
  return out;
}

/** One sentence for the MCP instructions, or null when no account has a group. */
export function companySentence(accounts: readonly { label: string; group?: string }[]): string | null {
  const groups = byCompany(accounts).filter((g) => g.company !== null);
  if (!groups.length) return null;
  const list = groups.map((g) => `${g.company} → ${g.accounts.map((a) => a.label).join(", ")}`).join("; ");
  return `Labels by company: ${list}. When the user names a company, act on its labels only (the accounts and status tools show each label's group); only the owner sets groups, on /connect.`;
}
