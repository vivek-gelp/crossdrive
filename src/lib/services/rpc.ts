/**
 * The guarded client for services that do not speak HTTP (ServiceDef.transport; Telegram user accounts over MTProto).
 * The counterpart of http.ts for them, and the only way such a service's tools reach the network:
 * - every operation must be declared on the transport as `read`, `write` or `revoke`; anything else is refused;
 * - read tools, plan() and verify() get a view that calls `read` operations only; write tools' run() also `write`
 *   ones; `revoke` operations are callable only from the kit's disconnect path;
 * - one connection per tool call, opened on the first operation and closed by the kit when the call ends;
 * - error messages are redacted of every secret value.
 * Tests swap the transport's opener for a test double with setRpcOpener() (like setProviderFetch for HTTP).
 */
import { redact } from "./http";
import type { RpcConnection, RpcTransport, ServiceCreds } from "./types";

export type RpcOpener = (service: string, creds: ServiceCreds) => Promise<RpcConnection>;

let opener: RpcOpener | undefined;

/** Test seam: every transport service opens its connections through `f` until reset with undefined. */
export function setRpcOpener(f: RpcOpener | undefined): void {
  opener = f;
}

type Access = "read" | "write" | "revoke";

interface Shared {
  conn?: Promise<RpcConnection>;
  closed: boolean;
}

export interface ServiceRpcOptions {
  service: { id: string; name: string };
  transport: RpcTransport;
  creds: ServiceCreds;
  /** Values that must never appear in an error message. */
  secrets: string[];
  access: Access;
  /** Called right before a declared `write` operation is sent (see ServiceApiOptions.onWriteAttempt). */
  onWriteAttempt?: () => void;
}

export class ServiceRpc {
  readonly readOnly: boolean;
  private readonly shared: Shared;

  constructor(
    private readonly o: ServiceRpcOptions,
    shared?: Shared,
  ) {
    this.readOnly = o.access === "read";
    this.shared = shared ?? { closed: false };
  }

  /** The same connection, restricted to `read` operations. */
  readOnlyView(): ServiceRpc {
    return new ServiceRpc({ ...this.o, access: "read" }, this.shared);
  }

  private allowed(method: string): Access | undefined {
    const t = this.o.transport;
    if (t.read.includes(method)) return "read";
    if (t.write.includes(method)) return "write";
    if (t.revoke?.includes(method)) return "revoke";
    return undefined;
  }

  private check(method: string): void {
    const kind = this.allowed(method);
    const name = this.o.service.name;
    if (!kind) throw new Error(`${name}: operation "${method}" is not declared by the service and was refused; nothing was done.`);
    if (kind === "read") return;
    if (kind === "write" && this.o.access === "write") return;
    if (kind === "revoke" && this.o.access === "revoke") return;
    if (kind === "revoke") throw new Error(`${name}: operation "${method}" is only used when the owner disconnects the account; it was refused.`);
    throw new Error(`${name}: this step may only read; operation "${method}" was refused and nothing was changed.`);
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.check(method);
    if (this.shared.closed) throw new Error(`${this.o.service.name}: the connection for this call is already closed.`);
    try {
      if (!this.shared.conn) {
        const open = opener ? (c: ServiceCreds) => opener!(this.o.service.id, c) : (c: ServiceCreds) => this.o.transport.open(c);
        this.shared.conn = open(this.o.creds);
        this.shared.conn.catch(() => undefined);
      }
      const conn = await this.shared.conn;
      if (this.allowed(method) === "write") this.o.onWriteAttempt?.();
      return (await conn.call(method, params)) as T;
    } catch (e) {
      throw new Error(redact(e instanceof Error ? e.message : String(e), this.o.secrets));
    }
  }

  /** Close the connection (when one was opened). Safe to call twice; never throws. */
  async close(): Promise<void> {
    if (this.shared.closed) return;
    this.shared.closed = true;
    const conn = this.shared.conn;
    if (!conn) return;
    await conn.then((c) => c.close()).catch(() => undefined);
  }
}

/** A guarded client for `creds`, or undefined for an HTTP service. */
export function rpcFor(def: { id: string; name: string; transport?: RpcTransport }, creds: ServiceCreds, access: Access, secrets: string[] = [], onWriteAttempt?: () => void): ServiceRpc | undefined {
  if (!def.transport) return undefined;
  return new ServiceRpc({ service: { id: def.id, name: def.name }, transport: def.transport, creds, secrets: [...Object.values(creds.secrets), ...secrets], access, ...(onWriteAttempt ? { onWriteAttempt } : {}) });
}
