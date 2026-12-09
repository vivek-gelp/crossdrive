/**
 * mail_merge: one personalised message per row of a Google Sheet (or of inline rows), each to its own recipient (never
 * visible to each other). Templates use {{column}} (header match, case-insensitive) and {{column|fallback}}; an
 * unknown placeholder refuses the whole merge with the list of columns. Values go into html HTML-escaped, into the
 * subject with CR/LF removed, into the plain part as they are.
 *
 * deliver: draft (default, one draft per row; mail mode draft is enough), send, schedule (a draft per row plus a
 * schedule row, mail-schedule.ts). dryRun defaults to true and returns the row count, the first three rendered
 * messages and every row's problems. Gates are in code: the mail mode, the recipient allow-list per row (send and
 * schedule), a daily cap per account for merged sends (CROSSDRIVE_MERGE_DAILY_CAP, default 400, counted in the store
 * under `mergecap/<label>/<day>/<mergeId>`), and a stop on the first provider rate or quota error. Long merges are
 * sliced: about 45 s per call, then `resume.startRow`.
 *
 * Audit: one mail_merge entry per call (counts, mode, sheet fileId), and per message an entry like mail_draft or
 * mail_send with the recipient addresses and the subject TEMPLATE: no bodies and no row values beyond the addresses.
 */
import { allowedRecipients, recipientAllowed, bareAddress } from "./access";
import { appendAudit } from "./audit";
import { env } from "./config";
import { prepareMergeTemplate, type AttachTemplateSpec, type MergeTemplate } from "./docgen";
import { compose, loadAttachments, mailAudit, mailCtxFor, mailWebLink, MAX_ATTACHMENT_BYTES, resolveSender, type AttachmentRef } from "./mail";
import { checkSendAt, listMailSchedules, newScheduleId, scheduleDraft } from "./mail-schedule";
import { htmlToText } from "./mime";
import { SCHEDULE_MAX_LEAD_MS, type SendAt } from "./services/schedule";
import { parseA1, quoteTab, type Cell } from "./sheets";
import { getStore } from "./store";
import { openOffice, officeTarget } from "./tools-office";
import { UNTRUSTED_NOTICE } from "./untrusted";

export const MERGE_MAX_ROWS = 500;
export const MERGE_DEFAULT_LIMIT = 100;
/** Default rows per call when every row also generates a document (attachTemplate). */
export const MERGE_TEMPLATE_DEFAULT_LIMIT = 20;
export const MERGE_DEFAULT_DAILY_CAP = 400;
/** A call stops taking rows after this long (the MCP route's maxDuration is 60 s). */
export const MERGE_BUDGET_MS = 45_000;
/** Largest sheet range read for a merge (data rows). */
export const MERGE_MAX_SHEET_ROWS = 10_000;
const CAP_PREFIX = "mergecap/";
const PREVIEW_CHARS = 500;
const MAX_LISTED = 200;

let clock: () => number = () => Date.now();
/** Test seam for the time budget. */
export function setMergeClock(f: (() => number) | undefined) {
  clock = f ?? (() => Date.now());
}

export function mergeDailyCap(src: Record<string, string | undefined> = process.env): number {
  const n = Number(env("MERGE_DAILY_CAP", src));
  return Number.isInteger(n) && n > 0 ? Math.min(n, 10_000) : MERGE_DEFAULT_DAILY_CAP;
}

// ---- templates -----------------------------------------------------------------------

const PH_RE = /\{\{\s*([^{}|]*?)\s*(?:\|([^{}]*))?\}\}/g;
const EMAIL_RE = /^[^<>\s@,;]+@[^<>\s@,;]+\.[^<>\s@,;]+$/;
const NAMED_RE = /^[^<>]*<[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+>$/;

export function placeholderNames(template: string): string[] {
  return [...template.matchAll(PH_RE)].map((m) => m[1]!.trim());
}

export interface PlaceholderToken {
  /** The placeholder exactly as written, e.g. `{{ Name | there }}`. */
  token: string;
  name: string;
  fallback?: string;
}

/** Every placeholder in `text`, as written (doc_from_template replaces these tokens one by one). */
export function placeholderTokens(text: string): PlaceholderToken[] {
  return [...text.matchAll(PH_RE)].map((m) => ({ token: m[0], name: m[1]!.trim(), ...(m[2] !== undefined ? { fallback: m[2] } : {}) }));
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export type Row = Record<string, string>;

/** Fill {{column}} / {{column|fallback}} from `row` (keys lower-case). html: values escaped; subject: no CR/LF. */
export function renderTemplate(template: string, row: Row, kind: "html" | "text" | "subject"): string {
  const out = template.replace(PH_RE, (_m, name: string, fallback: string | undefined) => {
    const v = row[name.trim().toLowerCase()] ?? "";
    const value = v.trim() === "" ? (fallback ?? "") : v;
    return kind === "html" ? escapeHtml(value) : value;
  });
  return kind === "subject" ? out.replace(/[\r\n]+/g, " ").trim() : out;
}

// ---- sources -------------------------------------------------------------------------

export interface SheetSource {
  fileId: string;
  account?: string;
  range?: string;
  tab?: string;
}

interface Loaded {
  columns: string[];
  rows: Row[];
  sheet?: { account: string; fileId: string; name: string; sheetRef: string; headerRow: number; startCol: number; header: string[]; c: Awaited<ReturnType<typeof openOffice>>["c"]; sheets: Awaited<ReturnType<typeof openOffice>>["sheets"] };
}

const colNum = (s: string) => [...s.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
export function colLetters(n: number): string {
  let s = "";
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}
const cellText = (v: Cell | undefined) => (v === null || v === undefined ? "" : String(v));

async function loadSheet(src: SheetSource, defaultAccount: string): Promise<Loaded> {
  const account = src.account ?? defaultAccount;
  const { c, sheets } = await openOffice(account);
  const meta = await officeTarget(c, src.fileId, "sheet", false);
  let range = src.range;
  if (!range) {
    if (src.tab) range = quoteTab(src.tab);
    else {
      const first = (await sheets.tabs(src.fileId)).tabs[0];
      if (!first) throw new Error(`${meta.name} has no tabs.`);
      range = quoteTab(first.title);
    }
  }
  const got = await sheets.getValues(src.fileId, range);
  const a1 = parseA1(got.range);
  const header = (got.values[0] ?? []).map(cellText);
  if (!header.some((h) => h.trim())) throw new Error(`The first row of ${got.range} in ${meta.name} is empty; it must hold the column names (e.g. email, name).`);
  const data = got.values.slice(1);
  if (data.length > MERGE_MAX_SHEET_ROWS) throw new Error(`${got.range} has ${data.length} data rows; at most ${MERGE_MAX_SHEET_ROWS}. Give a smaller range.`);
  const keys = header.map((h) => h.trim().toLowerCase());
  const rows = data.map((r) => {
    const o: Row = {};
    keys.forEach((k, i) => {
      if (k && !(k in o)) o[k] = cellText(r[i]);
    });
    return o;
  });
  return {
    columns: header.map((h) => h.trim()).filter(Boolean),
    rows,
    sheet: { account, fileId: src.fileId, name: meta.name, sheetRef: a1.sheet ?? quoteTab(src.tab ?? ""), headerRow: a1.startRow ?? 1, startCol: a1.startCol ? colNum(a1.startCol) : 1, header: keys, c, sheets },
  };
}

function loadInline(rows: Record<string, unknown>[]): Loaded {
  const columns: string[] = [];
  const seen = new Set<string>();
  const out = rows.map((r) => {
    const o: Row = {};
    for (const [k, v] of Object.entries(r)) {
      const key = k.trim().toLowerCase();
      if (!key) continue;
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(k.trim());
      }
      o[key] = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
    }
    return o;
  });
  return { columns, rows: out };
}

// ---- the daily cap ----------------------------------------------------------------------

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

class CapCounter {
  private others = new Map<string, number>();
  private own = new Map<string, number>();
  constructor(
    private readonly label: string,
    readonly mergeId: string,
    readonly cap: number,
  ) {}

  private prefix(day: string) {
    return `${CAP_PREFIX}${this.label}/${day}/`;
  }

  async used(day: string): Promise<number> {
    if (!this.others.has(day)) {
      const store = getStore();
      let n = 0;
      for (const p of await store.listPaths(this.prefix(day))) {
        if (p.endsWith(`/${this.mergeId}`)) continue;
        n += Number((await store.read(p)) ?? 0) || 0;
      }
      this.others.set(day, n);
    }
    return this.others.get(day)! + (this.own.get(day) ?? 0);
  }

  async add(day: string): Promise<void> {
    const n = (this.own.get(day) ?? 0) + 1;
    this.own.set(day, n);
    await getStore().write(`${this.prefix(day)}${this.mergeId}`, String(n));
  }

  /** Counters of days before yesterday are Crossdrive's own bookkeeping; drop them. */
  async prune(now: number): Promise<void> {
    const store = getStore();
    if (!store.remove) return;
    const keep = dayOf(now - 86_400_000);
    for (const p of await store.listPaths(`${CAP_PREFIX}${this.label}/`)) {
      const day = p.slice(`${CAP_PREFIX}${this.label}/`.length, `${CAP_PREFIX}${this.label}/`.length + 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < keep) await store.remove(p).catch(() => undefined);
    }
  }
}

// ---- the merge ------------------------------------------------------------------------

export type MergeMode = "draft" | "send" | "schedule";

export interface MergeArgs {
  account: string;
  from?: string;
  signature?: boolean;
  subject: string;
  body?: string;
  html?: string;
  sheet?: SheetSource;
  rows?: Record<string, unknown>[];
  emailColumn?: string;
  ccColumn?: string;
  attachments?: AttachmentRef[];
  deliver?: MergeMode;
  sendAt?: string;
  spacingSeconds?: number;
  limit?: number;
  startRow?: number;
  trackColumn?: string;
  /** One generated document per row (doc_from_template with the row's values), attached to that row's message. */
  attachTemplate?: AttachTemplateSpec;
  /** Sheet column that receives the link of each row's generated document. */
  docColumn?: string;
  dryRun?: boolean;
}

interface RowPlan {
  /** 1-based data row (the first row after the header is 1). */
  row: number;
  to: string;
  cc: string[];
  problems: string[];
  empty: boolean;
  done?: string;
}

const STATUS_DONE_RE = /^(drafted|sent|scheduled)\b/i;
const statusLimit = (s: string) => s.slice(0, 200);

/** Rate limit or quota answer from Gmail/Outlook: stop the merge here, resume later. */
export function isQuotaError(e: unknown): boolean {
  const st = e && typeof e === "object" && "status" in e ? (e as { status: unknown }).status : undefined;
  const msg = e instanceof Error ? e.message : String(e);
  return st === 429 || (st === 403 && /quota|rate ?limit|ratelimit|limit exceeded|sending limit/i.test(msg)) || /\b429\b/.test(msg);
}

function validAddress(v: string): boolean {
  return EMAIL_RE.test(v) || NAMED_RE.test(v);
}

function check(a: MergeArgs) {
  if (!a.body && !a.html) throw new Error("Give body (plain-text template) and/or html (HTML template).");
  if (!!a.sheet === !!a.rows) throw new Error("Give exactly one recipient source: sheet {fileId, ...} or rows [...].");
  if (a.rows && a.rows.length > MERGE_MAX_ROWS) throw new Error(`rows has ${a.rows.length} entries; at most ${MERGE_MAX_ROWS}. Use a sheet, or split the list.`);
  const mode = a.deliver ?? "draft";
  if (mode === "schedule" && !a.sendAt) throw new Error('deliver "schedule" needs sendAt (ISO 8601 with offset).');
  if (mode !== "schedule" && a.sendAt) throw new Error('sendAt is only used with deliver "schedule".');
  if (mode !== "schedule" && a.spacingSeconds) throw new Error('spacingSeconds is only used with deliver "schedule".');
  if (a.trackColumn && !a.sheet) throw new Error("trackColumn needs a sheet source (the status is written back to that sheet).");
  if (a.docColumn && !a.attachTemplate) throw new Error("docColumn needs attachTemplate (it receives the link of each row's generated document).");
  if (a.docColumn && !a.sheet) throw new Error("docColumn needs a sheet source (the links are written back to that sheet).");
  return mode;
}

export async function runMerge(a: MergeArgs, actor: string) {
  const mode = check(a);
  const dryRun = a.dryRun !== false;
  const limit = Math.min(a.limit ?? (a.attachTemplate ? MERGE_TEMPLATE_DEFAULT_LIMIT : MERGE_DEFAULT_LIMIT), MERGE_MAX_ROWS);
  const startRow = Math.max(1, a.startRow ?? 1);
  const c = await mailCtxFor(a.account, mode === "draft" ? "draft" : "send");
  const base = mode === "schedule" ? checkSendAt(a.sendAt!) : undefined;
  const spacingMs = Math.max(0, a.spacingSeconds ?? 0) * 1000;
  const src = a.sheet ? await loadSheet(a.sheet, a.account) : loadInline(a.rows!);
  const lc = new Set(src.columns.map((x) => x.toLowerCase()));
  const listCols = () => (src.columns.length ? src.columns.join(", ") : "(none)");
  const emailCol = (a.emailColumn ?? "email").trim().toLowerCase();
  const ccCol = a.ccColumn?.trim().toLowerCase();
  const trackCol = a.trackColumn?.trim().toLowerCase();
  const docCol = a.docColumn?.trim().toLowerCase();

  const templateProblems: string[] = [];
  if (!lc.has(emailCol)) templateProblems.push(`emailColumn "${emailCol}" is not a column. Available columns: ${listCols()}`);
  if (ccCol && !lc.has(ccCol)) templateProblems.push(`ccColumn "${ccCol}" is not a column. Available columns: ${listCols()}`);
  if (trackCol && !lc.has(trackCol)) templateProblems.push(`trackColumn "${trackCol}" is not a column; add that header to the sheet first. Available columns: ${listCols()}`);
  const unknown = [...new Set([a.subject, a.body ?? "", a.html ?? ""].flatMap(placeholderNames).filter((n) => !lc.has(n.toLowerCase())))];
  if (unknown.length) templateProblems.push(`Unknown placeholder${unknown.length === 1 ? "" : "s"} ${unknown.map((n) => `{{${n}}}`).join(", ")}. Available columns: ${listCols()}`);

  if (docCol && !lc.has(docCol)) templateProblems.push(`docColumn "${docCol}" is not a column; add that header to the sheet first. Available columns: ${listCols()}`);
  const gen: MergeTemplate | undefined = a.attachTemplate ? await prepareMergeTemplate(a.attachTemplate, a.account, src.columns, emailCol) : undefined;
  if (gen) templateProblems.push(...gen.problems);

  // Track and doc columns: where they are, and whether the sheet's account may write them (checked before anything is sent).
  let track: { letter: string; account: string } | undefined;
  let docTrack: { letter: string } | undefined;
  let sheetWritable: string | undefined;
  if (src.sheet && ((trackCol && lc.has(trackCol)) || (docCol && lc.has(docCol)))) {
    try {
      await officeTarget(src.sheet.c, src.sheet.fileId, "sheet", true);
    } catch (e) {
      sheetWritable = `${src.sheet.account} cannot write ${src.sheet.name}: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  if (trackCol && src.sheet && lc.has(trackCol)) {
    if (sheetWritable) templateProblems.push(`trackColumn: ${sheetWritable}`);
    else track = { letter: colLetters(src.sheet.startCol + src.sheet.header.indexOf(trackCol)), account: src.sheet.account };
  }
  if (docCol && src.sheet && lc.has(docCol)) {
    if (sheetWritable) templateProblems.push(`docColumn: ${sheetWritable}`);
    else docTrack = { letter: colLetters(src.sheet.startCol + src.sheet.header.indexOf(docCol)) };
  }

  // Per-row checks over the whole list (duplicates count across slices).
  const allow = allowedRecipients();
  const sending = mode !== "draft";
  const seen = new Map<string, number>();
  const plans: RowPlan[] = src.rows.map((r, i) => {
    const row = i + 1;
    const empty = Object.values(r).every((v) => v.trim() === "");
    const to = (r[emailCol] ?? "").trim();
    const cc = ccCol ? (r[ccCol] ?? "").split(/[,;]/).map((s) => s.trim()).filter(Boolean) : [];
    const problems: string[] = [];
    if (!empty) {
      if (!to) problems.push("missing email");
      else if (!validAddress(to)) problems.push(`invalid email "${to.slice(0, 80)}"`);
      else {
        const key = bareAddress(to);
        const first = seen.get(key);
        if (first !== undefined) problems.push(`duplicate email (same as row ${first})`);
        else seen.set(key, row);
      }
      const badCc = cc.filter((x) => !validAddress(x));
      if (badCc.length) problems.push(`invalid cc ${badCc.map((x) => `"${x.slice(0, 80)}"`).join(", ")}`);
      if (sending && allow.length) {
        const refused = [to, ...cc].filter((x) => x && validAddress(x) && !recipientAllowed(x, allow));
        if (refused.length) problems.push(`not an allowed recipient: ${refused.map(bareAddress).join(", ")}`);
      }
      const docProblem = gen?.rowProblem(r);
      if (docProblem) problems.push(docProblem);
    }
    const done = trackCol ? (r[trackCol] ?? "").trim() : "";
    return { row, to, cc, problems, empty, ...(trackCol && STATUS_DONE_RE.test(done) ? { done } : {}) };
  });

  const slice = plans.filter((p) => p.row >= startRow).slice(0, limit);
  const rendered = (p: RowPlan) => {
    const r = src.rows[p.row - 1]!;
    return {
      subject: renderTemplate(a.subject, r, "subject"),
      ...(a.body ? { body: renderTemplate(a.body, r, "text") } : {}),
      ...(a.html ? { html: renderTemplate(a.html, r, "html") } : {}),
    };
  };
  const sendAtFor = (k: number): SendAt | undefined => (base ? { ...base, at: new Date(Date.parse(base.at) + k * spacingMs).toISOString() } : undefined);
  const sendable = slice.filter((p) => !p.empty && !p.done && p.problems.length === 0);
  if (base && sendable.length && Date.parse(sendAtFor(sendable.length - 1)!.at) - Date.now() > SCHEDULE_MAX_LEAD_MS) {
    templateProblems.push(`With spacingSeconds=${a.spacingSeconds} the last message of this call would go out more than 60 days ahead; lower spacingSeconds or limit.`);
  }
  const cap = new CapCounter(a.account, newScheduleId(), mergeDailyCap());
  const problemRows = plans.filter((p) => p.problems.length > 0);
  const source = a.sheet
    ? { sheet: { account: src.sheet!.account, fileId: a.sheet.fileId, name: src.sheet!.name, range: a.sheet.range ?? a.sheet.tab ?? "(first tab)" } }
    : { rows: src.rows.length };

  if (dryRun) {
    const capDay = dayOf(base ? Date.parse(base.at) : Date.now());
    const used = sending ? await cap.used(capDay) : 0;
    const previews = sendable.slice(0, 3).map((p) => {
      const m = rendered(p);
      const text = m.body ?? htmlToText(m.html ?? "");
      return {
        row: p.row,
        to: p.to,
        ...(p.cc.length ? { cc: p.cc } : {}),
        subject: m.subject,
        preview: text.slice(0, PREVIEW_CHARS),
        ...(text.length > PREVIEW_CHARS ? { previewTruncated: true } : {}),
        ...(gen ? { generatedAttachment: gen.fileName(src.rows[p.row - 1]!) } : {}),
      };
    });
    return {
      dryRun: true,
      notice: UNTRUSTED_NOTICE,
      account: a.account,
      deliver: mode,
      ...source,
      columns: src.columns,
      rowCount: src.rows.length,
      startRow,
      wouldProcess: slice.length,
      wouldWrite: sendable.length,
      ok: templateProblems.length === 0,
      ...(templateProblems.length ? { templateProblems } : {}),
      problems: problemRows.slice(0, MAX_LISTED).map((p) => ({ row: p.row, email: p.to, problems: p.problems })),
      ...(problemRows.length > MAX_LISTED ? { problemsTruncated: problemRows.length } : {}),
      ...(slice.some((p) => p.done) ? { alreadyDone: slice.filter((p) => p.done).map((p) => p.row) } : {}),
      previews,
      ...(sending ? { dailyCap: { cap: cap.cap, day: capDay, usedByMerges: used, remaining: Math.max(0, cap.cap - used) } } : {}),
      ...(base && sendable.length ? { schedule: { first: sendAtFor(0)!.at, last: sendAtFor(sendable.length - 1)!.at } } : {}),
      ...(track ? { trackColumn: { column: a.trackColumn, letter: track.letter, writesTo: `${src.sheet!.name}` } } : {}),
      ...(gen ? { attachTemplate: gen.info } : {}),
      ...(docTrack ? { docColumn: { column: a.docColumn, letter: docTrack.letter, writesTo: `${src.sheet!.name}` } } : {}),
      ...(slice.length && slice[slice.length - 1]!.row < plans.length ? { next: { startRow: slice[slice.length - 1]!.row + 1 } } : {}),
      hint: "Nothing was written. Fix the problems (rows with problems are skipped), then call again with dryRun=false.",
    };
  }
  if (templateProblems.length) throw new Error(`${templateProblems.join(". ")}. Nothing was written.`);

  const started = clock();
  const mergeId = cap.mergeId;
  await cap.prune(Date.now());
  const sender = await resolveSender(c, { from: a.from, signature: a.signature });
  const preloaded = await loadAttachments(a.attachments, a.account);
  let waiting = mode === "schedule" ? (await listMailSchedules(a.account)).filter((r) => r.state === "scheduled").length : 0;
  const counts = { drafted: 0, sent: 0, scheduled: 0, skipped: 0, failed: 0, alreadyDone: 0 };
  const results: { row: number; to: string; status: string; draftId?: string; messageId?: string; scheduleId?: string; sendAt?: string; document?: { fileId: string; name: string }; error?: string }[] = [];
  const statuses: (string | null)[] = [];
  const docLinks = new Map<number, string>();
  let stoppedBy: string | undefined;
  let resumeRow: number | undefined;
  let k = 0;
  // Generating a document per row is slow: stop before a row that would not fit in the budget.
  let slowest = 0;
  if (gen && sendable.length) await gen.open(actor, mergeId);
  let genTemp: Awaited<ReturnType<MergeTemplate["close"]>>;
  try {
    for (const p of slice) {
      if (clock() - started + (gen ? slowest : 0) > MERGE_BUDGET_MS) {
        stoppedBy = "time budget for one call";
        resumeRow = p.row;
        break;
      }
      if (p.empty) {
        statuses.push(null);
        continue;
      }
      if (p.done) {
        counts.alreadyDone++;
        statuses.push(null);
        results.push({ row: p.row, to: p.to, status: "already done", error: p.done.slice(0, 80) });
        continue;
      }
      if (p.problems.length) {
        counts.skipped++;
        statuses.push(statusLimit(`error: ${p.problems.join("; ")}`));
        results.push({ row: p.row, to: p.to, status: "skipped", error: p.problems.join("; ") });
        continue;
      }
      const when = sendAtFor(k);
      const capDay = dayOf(when ? Date.parse(when.at) : Date.now());
      if (sending && (await cap.used(capDay)) >= cap.cap) {
        stoppedBy = `daily merge cap of ${cap.cap} messages for ${a.account} on ${capDay} (CROSSDRIVE_MERGE_DAILY_CAP)`;
        resumeRow = p.row;
        break;
      }
      const m = rendered(p);
      const rowStarted = clock();
      let document: { fileId: string; name: string } | undefined;
      try {
        if (!m.subject) throw new Error("the subject renders empty");
        if (!(m.body ?? "").trim() && !(m.html ?? "").trim()) throw new Error("the body renders empty");
        let attach = preloaded;
        if (gen) {
          const g = await gen.generate(src.rows[p.row - 1]!, p.row, actor, mergeId);
          document = { fileId: g.file.fileId, name: g.file.name };
          docLinks.set(p.row, g.file.link);
          const total = preloaded.parts.reduce((n, x) => n + x.bytes.length, 0) + g.part.bytes.length;
          if (total > MAX_ATTACHMENT_BYTES) throw new Error(`attachments exceed ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB with the generated ${g.part.filename} (it stays in Drive)`);
          attach = { parts: [...preloaded.parts, g.part], summary: [...preloaded.summary, g.summary] };
        }
        const composed = await compose(c, { to: [p.to], ...(p.cc.length ? { cc: p.cc } : {}), ...m, preloaded: attach }, sender);
        const ids = { mergeId, note: `mail merge row ${p.row}` };
        if (mode === "send") {
          const sent = await c.client.sendMessage(composed.raw);
          await mailAudit(c, "mail_send", actor, composed, a.subject, { messageId: sent.id, threadId: sent.threadId, ...ids });
          await cap.add(capDay);
          counts.sent++;
          statuses.push("sent");
          results.push({ row: p.row, to: p.to, status: "sent", messageId: sent.id, ...(document ? { document } : {}) });
        } else {
          const draft = await c.client.createDraft(composed.raw);
          await mailAudit(c, "mail_draft", actor, composed, a.subject, { draftId: draft.id, messageId: draft.message.id, threadId: draft.message.threadId, ...ids });
          if (mode === "draft") {
            counts.drafted++;
            statuses.push("drafted");
            results.push({ row: p.row, to: p.to, status: "drafted", draftId: draft.id, ...(document ? { document } : {}) });
          } else {
            const s = await scheduleDraft(c, { draftId: draft.id, threadId: draft.message.threadId, sendAt: when!, recipients: composed.recipients, tool: "mail_merge", actor, subject: a.subject, mergeId, waiting: waiting++ });
            await cap.add(capDay);
            k++;
            counts.scheduled++;
            statuses.push(`scheduled ${s.sendAt}`);
            results.push({ row: p.row, to: p.to, status: "scheduled", draftId: draft.id, scheduleId: s.scheduleId, sendAt: s.sendAt, ...(document ? { document } : {}) });
          }
        }
      } catch (e) {
        const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        if (isQuotaError(e)) {
          stoppedBy = `the mail provider's rate or quota limit: ${msg}`;
          resumeRow = p.row;
          break;
        }
        counts.failed++;
        statuses.push(statusLimit(`error: ${msg}`));
        results.push({ row: p.row, to: p.to, status: "failed", ...(document ? { document } : {}), error: msg });
      } finally {
        slowest = Math.max(slowest, clock() - rowStarted);
      }
    }
  } finally {
    genTemp = gen ? await gen.close(actor) : undefined;
  }

  // Status back into the sheet: one write for the block of rows handled by this call (null leaves a cell as it is).
  let tracked: { range: string; cells: number } | { error: string } | undefined;
  if (track && src.sheet && statuses.some((s) => s !== null)) {
    const first = slice[0]!.row;
    const r1 = src.sheet.headerRow + first;
    const range = `${src.sheet.sheetRef}!${track.letter}${r1}:${track.letter}${r1 + statuses.length - 1}`;
    try {
      const w = await src.sheet.sheets.update(src.sheet.fileId, range, statuses.map((s) => [s]), "RAW");
      await appendAudit({
        tool: "sheet_update",
        account: src.sheet.account,
        fileId: src.sheet.fileId,
        name: src.sheet.name,
        actor,
        target: w.updatedRange ?? range,
        summary: `mail_merge status column: ${statuses.filter((s) => s !== null).length} cells`,
        mergeId,
      });
      tracked = { range: w.updatedRange ?? range, cells: statuses.filter((s) => s !== null).length };
    } catch (e) {
      tracked = { error: `Could not write the status column: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) };
    }
  }

  let docTracked: { range: string; cells: number } | { error: string } | undefined;
  if (docTrack && src.sheet && docLinks.size) {
    const first = slice[0]!.row;
    const r1 = src.sheet.headerRow + first;
    const cells = slice.slice(0, statuses.length).map((p) => [docLinks.get(p.row) ?? null]);
    const range = `${src.sheet.sheetRef}!${docTrack.letter}${r1}:${docTrack.letter}${r1 + cells.length - 1}`;
    try {
      const w = await src.sheet.sheets.update(src.sheet.fileId, range, cells, "RAW");
      await appendAudit({ tool: "sheet_update", account: src.sheet.account, fileId: src.sheet.fileId, name: src.sheet.name, actor, target: w.updatedRange ?? range, summary: `mail_merge document column: ${docLinks.size} links`, mergeId });
      docTracked = { range: w.updatedRange ?? range, cells: docLinks.size };
    } catch (e) {
      docTracked = { error: `Could not write the document column: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) };
    }
  }

  const lastHandled = resumeRow !== undefined ? resumeRow - 1 : (slice[slice.length - 1]?.row ?? startRow - 1);
  if (resumeRow === undefined && lastHandled < plans.length) resumeRow = lastHandled + 1;
  const done = resumeRow === undefined;
  const summary = `deliver ${mode}: rows ${startRow}-${lastHandled} of ${plans.length}; ${counts.drafted} drafted, ${counts.sent} sent, ${counts.scheduled} scheduled, ${counts.skipped} skipped, ${counts.failed} failed${stoppedBy ? `; stopped by ${stoppedBy}` : ""}`;
  const entry = await appendAudit({
    tool: "mail_merge",
    account: a.account,
    actor,
    ...(a.sheet ? { fileId: a.sheet.fileId } : {}),
    summary: summary.slice(0, 300),
    subject: a.subject,
    attachments: preloaded.summary.map((x) => x.filename),
    done,
    mergeId,
    ...(a.attachTemplate ? { target: a.attachTemplate.templateFileId } : {}),
    note: (a.sheet ? `sheet in ${src.sheet!.account}` : "inline rows") + (gen ? `; one document per row from template ${a.attachTemplate!.templateFileId} (${docLinks.size} generated)` : ""),
  });
  const resumeSendAt = base && !done ? sendAtFor(k)!.at : undefined;
  return {
    mergeId,
    account: a.account,
    deliver: mode,
    ...source,
    rowCount: plans.length,
    handledRows: lastHandled >= startRow ? { from: startRow, to: lastHandled } : null,
    ...counts,
    results: results.slice(0, MAX_LISTED),
    ...(results.length > MAX_LISTED ? { resultsTruncated: results.length } : {}),
    done,
    ...(done ? {} : { resume: { startRow: resumeRow!, ...(resumeSendAt ? { sendAt: resumeSendAt } : {}) } }),
    ...(stoppedBy ? { stoppedBy } : {}),
    ...(tracked ? { trackColumn: tracked } : {}),
    ...(docTracked ? { docColumn: docTracked } : {}),
    ...(gen ? { documents: docLinks.size, ...(genTemp ? { temporaryTemplate: genTemp } : {}) } : {}),
    webLink: mailWebLink(c, undefined, mode === "send" ? "all" : "drafts"),
    auditId: entry.id,
    ...(done ? {} : { hint: "Call mail_merge again with the same arguments and startRow=resume.startRow" + (resumeSendAt ? " and sendAt=resume.sendAt" : "") + " to continue." }),
  };
}

