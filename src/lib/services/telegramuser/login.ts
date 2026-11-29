/**
 * The multi-step sign-in behind /connect/telegramuser (admin only; the route files stay thin and do the session,
 * CSRF and Origin checks). Storage goes through the kit's connect helpers (connect.ts): the pending login is
 * encrypted with the accounts key for at most 10 minutes per step and 15 in all; the finished account is stored like any kit account
 * (level read, mail off).
 *
 * Step 1 `startLogin`: label, api_id, api_hash, phone -> Telegram sends a login code; the pending login keeps the
 *   api_id, api_hash, phone, phone code hash and the partial session.
 * Step 2 `finishLogin`: the code (and the two-step password, if the account has one) -> the session string and
 *   api_hash become the account's secrets, api_id and the user id its config. The password is passed to Telegram once
 *   and never stored or logged; the phone number is not kept after sign-in.
 */
import { env } from "../../config";
import { assertConnectableLabel, clearPendingConnect, readPendingConnect, savePendingConnect, storeConnectedService } from "../connect";
import { redact } from "../http";
import { TelegramUserError } from "./api";
import { openLogin, type LoginUser } from "./mtproto";
import { telegramuser } from "./service";

export const API_ID_RE = /^\d{3,12}$/;
export const API_HASH_RE = /^[0-9a-f]{32}$/;
export const PHONE_RE = /^\+[1-9]\d{6,14}$/;
export const CODE_RE = /^\d{5,6}$/;

export function telegramUserEnabled(src: Record<string, string | undefined> = process.env): boolean {
  return env("TELEGRAM_USER", src)?.trim() === "1";
}

function assertEnabled(): void {
  if (!telegramUserEnabled()) throw new Error("Telegram personal accounts are off on this server. Set CROSSDRIVE_TELEGRAM_USER=1 and redeploy to offer them.");
}

/** "+44 7700-900 123" -> "+447700900123". */
export function normalisePhone(raw: string): string {
  const p = raw.replace(/[\s().-]/g, "");
  return p.startsWith("00") ? `+${p.slice(2)}` : p;
}

export interface StartInput {
  label: string;
  apiId: string;
  apiHash: string;
  phone: string;
  reconnect: boolean;
}

export type StepResult = { step: "code"; label: string; via: string } | { step: "password"; label: string } | { step: "done"; label: string; identity: string };

function fail(e: unknown, secrets: string[]): never {
  const msg = e instanceof Error ? e.message : String(e);
  throw new Error(redact(msg, secrets));
}

function identityOf(u: LoginUser): string {
  return u.username ? `@${u.username}` : u.name;
}

export async function startLogin(input: StartInput, admin: string): Promise<StepResult> {
  assertEnabled();
  const label = input.label.trim().toLowerCase();
  const apiId = input.apiId.trim();
  const apiHash = input.apiHash.trim().toLowerCase();
  const phone = normalisePhone(input.phone.trim());
  await assertConnectableLabel(telegramuser, label, input.reconnect);
  if (!API_ID_RE.test(apiId)) throw new Error("api_id does not look right: the number shown as App api_id on my.telegram.org.");
  if (!API_HASH_RE.test(apiHash)) throw new Error("api_hash does not look right: 32 letters and digits (0-9, a-f) from my.telegram.org.");
  if (!PHONE_RE.test(phone)) throw new Error("The phone number does not look right: international format with +, e.g. +44 7700 900123.");
  const secrets = [apiHash];
  const client = await openLogin(Number(apiId), apiHash).catch((e) => fail(e, secrets));
  try {
    const sent = await client.sendCode(phone);
    secrets.push(sent.session);
    await savePendingConnect(telegramuser, label, admin, { apiId, apiHash, phone, phoneCodeHash: sent.phoneCodeHash, session: sent.session, step: "code", reconnect: input.reconnect ? "1" : "" });
    return { step: "code", label, via: sent.via };
  } catch (e) {
    fail(e, secrets);
  } finally {
    await client.close();
  }
}

export interface FinishInput {
  label: string;
  code?: string;
  password?: string;
}

async function complete(label: string, admin: string, st: Record<string, string>, user: LoginUser, session: string): Promise<StepResult> {
  const identity = identityOf(user);
  await storeConnectedService(
    telegramuser,
    label,
    { secrets: { session, apiHash: st.apiHash! }, config: { apiId: st.apiId!, userId: user.id } },
    { identity, detail: `${user.name}, user id ${user.id}` },
    admin,
    st.reconnect === "1",
  );
  await clearPendingConnect(telegramuser, label);
  return { step: "done", label, identity };
}

export async function finishLogin(input: FinishInput, admin: string): Promise<StepResult> {
  assertEnabled();
  const label = input.label.trim().toLowerCase();
  const st = await readPendingConnect(telegramuser, label, admin);
  const secrets = [st.apiHash ?? "", st.session ?? "", input.password ?? "", (input.code ?? "").replace(/\s/g, "")].filter((v) => v.length >= 4);
  const password = input.password ?? "";
  if (st.step === "password" && !password) throw new Error("Enter the two-step verification password of this Telegram account.");
  const code = (input.code ?? "").replace(/\s/g, "");
  if (st.step === "code" && !CODE_RE.test(code)) throw new Error("The login code does not look right: the 5 or 6 digits Telegram sent.");
  const client = await openLogin(Number(st.apiId), st.apiHash!, st.session).catch((e) => fail(e, secrets));
  try {
    if (st.step === "code") {
      try {
        const r = await client.signIn(st.phone!, st.phoneCodeHash!, code);
        secrets.push(r.session);
        return await complete(label, admin, st, r.user, r.session);
      } catch (e) {
        const code = e instanceof TelegramUserError ? e.code : undefined;
        if (code === "SESSION_PASSWORD_NEEDED") {
          const session = await client.session();
          secrets.push(session);
          await savePendingConnect(telegramuser, label, admin, { ...st, session, step: "password", phoneCodeHash: "" }, { continued: true });
          if (!password) return { step: "password", label };
          const r = await client.checkPassword(password);
          secrets.push(r.session);
          return await complete(label, admin, st, r.user, r.session);
        }
        if (code === "PHONE_CODE_EXPIRED") await clearPendingConnect(telegramuser, label);
        throw e;
      }
    }
    const r = await client.checkPassword(password);
    secrets.push(r.session);
    return await complete(label, admin, st, r.user, r.session);
  } catch (e) {
    fail(e, secrets);
  } finally {
    await client.close();
  }
}

/** Abandon a waiting sign-in (the "Start again" button). */
export async function cancelLogin(label: string): Promise<void> {
  await clearPendingConnect(telegramuser, label.trim().toLowerCase()).catch(() => undefined);
}
