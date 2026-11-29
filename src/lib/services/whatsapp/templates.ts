/**
 * Message templates: reading them, describing their placeholders, and turning the values a caller gives into the
 * `components` of a template message, refusing anything that does not fit before Meta is asked.
 * Docs: templates/overview, templates/components, Graph reference whats-app-business-account/message_templates.
 */
import type { ServiceApi } from "../http";
import { graph } from "./api";

type Obj = Record<string, unknown>;

export interface TemplateButton {
  type?: string;
  text?: string;
  url?: string;
  phone_number?: string;
  example?: string[];
}

export interface TemplateComponent {
  type?: string;
  format?: string;
  text?: string;
  buttons?: TemplateButton[];
}

export interface Template {
  id: string;
  name: string;
  language: string;
  category?: string;
  status?: string;
  parameter_format?: string;
  components?: TemplateComponent[];
}

export const TEMPLATE_FIELDS = "id,name,language,category,status,parameter_format,components";

/** `{{1}}` / `{{first_name}}` in order of first appearance, without duplicates. */
export function placeholders(text: string | undefined): string[] {
  const out: string[] = [];
  for (const m of (text ?? "").matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) if (!out.includes(m[1]!)) out.push(m[1]!);
  return out;
}

const MEDIA_HEADERS = ["IMAGE", "VIDEO", "DOCUMENT"];
const PLAIN_BUTTONS = ["QUICK_REPLY", "URL", "PHONE_NUMBER", "VOICE_CALL"];

export interface TemplateShape {
  named: boolean;
  header: { format: string; placeholders: string[] } | null;
  body: string[];
  /** URL buttons whose link ends in a variable, by button index. */
  urlButtons: { index: number; text: string | null }[];
  /** Why the template cannot be sent with this tool (a location header, a copy-code or flow button, ...). */
  unsupported: string[];
}

export function shapeOf(t: Template): TemplateShape {
  const comps = t.components ?? [];
  const named = t.parameter_format?.toUpperCase() === "NAMED";
  const head = comps.find((c) => c.type?.toUpperCase() === "HEADER");
  const body = comps.find((c) => c.type?.toUpperCase() === "BODY");
  const buttons = comps.find((c) => c.type?.toUpperCase() === "BUTTONS")?.buttons ?? [];
  const unsupported: string[] = [];
  const format = head?.format?.toUpperCase() ?? "TEXT";
  if (head && !["TEXT", ...MEDIA_HEADERS].includes(format)) unsupported.push(`a ${format.toLowerCase()} header`);
  const urlButtons: TemplateShape["urlButtons"] = [];
  buttons.forEach((b, index) => {
    const type = (b.type ?? "").toUpperCase();
    if (!PLAIN_BUTTONS.includes(type)) unsupported.push(`a ${type.toLowerCase().replace(/_/g, " ") || "special"} button`);
    else if (type === "URL" && placeholders(b.url).length) urlButtons.push({ index, text: b.text ?? null });
  });
  return {
    named,
    header: head ? { format, placeholders: format === "TEXT" ? placeholders(head.text) : [] } : null,
    body: placeholders(body?.text),
    urlButtons,
    unsupported,
  };
}

/** What whatsapp_template(s) return for one template. */
export function describeTemplate(t: Template) {
  const s = shapeOf(t);
  const comp = (type: string) => (t.components ?? []).find((c) => c.type?.toUpperCase() === type);
  return {
    id: t.id,
    name: t.name,
    language: t.language,
    category: t.category ?? null,
    status: t.status ?? null,
    parameterFormat: s.named ? "named" : "positional",
    header: s.header ? { format: s.header.format, text: comp("HEADER")?.text ?? null, placeholders: s.header.placeholders } : null,
    body: comp("BODY")?.text ?? null,
    bodyPlaceholders: s.body,
    footer: comp("FOOTER")?.text ?? null,
    buttons: (comp("BUTTONS")?.buttons ?? []).map((b, i) => ({ index: i, type: b.type ?? null, text: b.text ?? null, url: b.url ?? null, phoneNumber: b.phone_number ?? null, needsValue: s.urlButtons.some((u) => u.index === i) })),
    sendable: t.status?.toUpperCase() === "APPROVED" && s.unsupported.length === 0,
    ...(s.unsupported.length ? { notSendableHere: `Uses ${s.unsupported.join(", ")}, which whatsapp_template_send does not support.` } : {}),
  };
}

/** Find one template by exact name and language (follows up to 5 pages of the name filter). */
export async function findTemplate(api: ServiceApi, wabaId: string, name: string, language: string): Promise<Template> {
  let after: string | undefined;
  const langs: string[] = [];
  for (let page = 0; page < 5; page++) {
    const r = await graph<{ data?: Template[]; paging?: { cursors?: { after?: string }; next?: string } }>(api, "reading message templates", `${wabaId}/message_templates`, { query: { name, fields: TEMPLATE_FIELDS, limit: 100, after } });
    for (const t of r.data ?? []) {
      if (t.name !== name) continue;
      if (t.language === language) return t;
      langs.push(t.language);
    }
    after = r.paging?.next ? r.paging.cursors?.after : undefined;
    if (!after) break;
  }
  if (langs.length) throw new Error(`Template "${name}" has no ${language} version (available: ${[...new Set(langs)].join(", ")}). Nothing was sent.`);
  throw new Error(`No template named "${name}" in this WhatsApp account. whatsapp_templates lists them. Nothing was sent.`);
}

export interface TemplateValues {
  header?: string;
  headerMediaUrl?: string;
  body?: string[] | Record<string, string>;
  buttons?: string[];
}

const MAX_PARAM = 1024;

function check(where: string, want: string[], named: boolean, given: string[] | Record<string, string> | undefined): Obj[] {
  if (!want.length) {
    const n = Array.isArray(given) ? given.length : Object.keys(given ?? {}).length;
    if (n) throw new Error(`The template's ${where} has no placeholders, but ${n} value(s) were given. Nothing was sent.`);
    return [];
  }
  if (named) {
    if (Array.isArray(given) || !given) throw new Error(`The template's ${where} uses named placeholders (${want.map((w) => `{{${w}}}`).join(", ")}): pass an object of name -> value. Nothing was sent.`);
    const extra = Object.keys(given).filter((k) => !want.includes(k));
    const missing = want.filter((k) => !(k in given));
    if (missing.length || extra.length) throw new Error(`The template's ${where} needs exactly ${want.join(", ")}${missing.length ? `; missing ${missing.join(", ")}` : ""}${extra.length ? `; unknown ${extra.join(", ")}` : ""}. Nothing was sent.`);
    return want.map((k) => ({ type: "text", parameter_name: k, text: value(where, given[k]!) }));
  }
  const nums = want.map(Number);
  const n = Math.max(...nums);
  if (!nums.every((x) => Number.isInteger(x) && x >= 1) || nums.length !== n) throw new Error(`The template's ${where} has placeholders WhatsApp numbers 1..n; these are ${want.join(", ")}. Nothing was sent.`);
  const list = Array.isArray(given) ? given : given ? null : [];
  if (!list) throw new Error(`The template's ${where} uses numbered placeholders {{1}}..{{${n}}}: pass a list of ${n} value(s) in order. Nothing was sent.`);
  if (list.length !== n) throw new Error(`The template's ${where} needs ${n} value(s) for {{1}}..{{${n}}}; ${list.length} given. Nothing was sent.`);
  return list.map((v) => ({ type: "text", text: value(where, v) }));
}

function value(where: string, v: string): string {
  if (!v.trim()) throw new Error(`An empty value was given for the template's ${where}; WhatsApp refuses empty parameters. Nothing was sent.`);
  if (v.length > MAX_PARAM) throw new Error(`A value for the template's ${where} is longer than ${MAX_PARAM} characters. Nothing was sent.`);
  if (/[\n\t]/.test(v) && where === "header") throw new Error("Header values may not contain new lines or tabs. Nothing was sent.");
  return v;
}

/** Validate the values against the template and build the `components` of the send call. */
export function buildComponents(t: Template, v: TemplateValues): Obj[] {
  const s = shapeOf(t);
  if (s.unsupported.length) throw new Error(`Template "${t.name}" uses ${s.unsupported.join(", ")}, which whatsapp_template_send does not support. Nothing was sent.`);
  const out: Obj[] = [];
  if (s.header && MEDIA_HEADERS.includes(s.header.format)) {
    if (!v.headerMediaUrl) throw new Error(`Template "${t.name}" has a ${s.header.format.toLowerCase()} header: pass headerMediaUrl (an https link the user gave you). Nothing was sent.`);
    if (v.header) throw new Error(`Template "${t.name}" has a media header; header text values do not apply. Nothing was sent.`);
    const kind = s.header.format.toLowerCase();
    out.push({ type: "header", parameters: [{ type: kind, [kind]: { link: v.headerMediaUrl } }] });
  } else {
    if (v.headerMediaUrl) throw new Error(`Template "${t.name}" has no media header; headerMediaUrl does not apply. Nothing was sent.`);
    const hp = s.header?.placeholders ?? [];
    if (hp.length > 1) throw new Error(`Template "${t.name}" has more than one header placeholder, which WhatsApp does not allow. Nothing was sent.`);
    if (hp.length && v.header === undefined) throw new Error(`Template "${t.name}" needs a header value for {{${hp[0]}}}. Nothing was sent.`);
    if (!hp.length && v.header !== undefined) throw new Error(`Template "${t.name}" has no header placeholder; header does not apply. Nothing was sent.`);
    if (hp.length) out.push({ type: "header", parameters: [{ type: "text", ...(s.named ? { parameter_name: hp[0] } : {}), text: value("header", v.header!) }] });
  }
  const body = check("body", s.body, s.named, v.body);
  if (body.length) out.push({ type: "body", parameters: body });
  const given = v.buttons ?? [];
  if (given.length !== s.urlButtons.length) {
    throw new Error(
      s.urlButtons.length
        ? `Template "${t.name}" has ${s.urlButtons.length} link button(s) ending in a variable (${s.urlButtons.map((b) => b.text ?? `#${b.index}`).join(", ")}): pass ${s.urlButtons.length} value(s) in buttons. Nothing was sent.`
        : `Template "${t.name}" has no link button with a variable; buttons does not apply. Nothing was sent.`,
    );
  }
  s.urlButtons.forEach((b, i) => out.push({ type: "button", sub_type: "url", index: String(b.index), parameters: [{ type: "text", text: value("button", given[i]!) }] }));
  return out;
}
