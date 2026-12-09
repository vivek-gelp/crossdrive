"use client";

import { useRef, useState, type DragEvent } from "react";

/*
 * The browser side of an upload (src/lib/browser-upload.ts). The server opens a Drive resumable session for this
 * page's origin; the file goes straight from this browser to Google in chunks (8 MiB), with a progress bar and
 * resume after network errors. If the browser cannot reach Google directly, it falls back to sending 4 MiB chunks
 * through Crossdrive (/upload/chunk), which forwards them to the same session. Every call to Crossdrive carries the
 * CSRF token; the session URL never leaves this page's memory.
 */

export interface LinkInfo {
  label: string;
  folderPath: string;
  name?: string;
  maxBytes: number;
  expiresAt: string;
}

export type UploaderProps =
  | { mode: "link"; csrf: string; token: string; link: LinkInfo }
  | { mode: "owner"; csrf: string; accounts: { label: string; email: string }[]; inbox: string; maxBytes: number };

interface Started {
  sessionUrl: string;
  name: string;
  size: number;
  received: number;
  chunkBytes: number;
  relayChunkBytes: number;
}

interface Finished {
  account: string;
  fileId: string;
  name: string;
  size: number;
  path: string;
  hint: string;
}

const MAX_TRIES = 6;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One PUT straight to Google. Resolves with the HTTP status (0 when the browser could not reach Google at all). */
function putDirect(url: string, body: Blob, range: string, onProgress: (loaded: number) => void): Promise<number> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Range", range);
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => resolve(xhr.status);
    xhr.onerror = () => resolve(0);
    xhr.ontimeout = () => resolve(0);
    xhr.send(body);
  });
}

export function Uploader(props: UploaderProps) {
  const [file, setFile] = useState<File | null>(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(0);
  const [phase, setPhase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Finished | null>(null);
  const [account, setAccount] = useState(props.mode === "owner" ? (props.accounts[0]?.label ?? "") : "");
  const [path, setPath] = useState("");
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const maxBytes = props.mode === "link" ? props.link.maxBytes : props.maxBytes;

  async function api<T>(body: Record<string, unknown>): Promise<T> {
    const res = await fetch("/upload/action", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Csrf-Token": props.csrf },
      body: JSON.stringify(body),
      credentials: "same-origin",
    });
    const data = (await res.json().catch(() => ({ error: `Crossdrive answered ${res.status}.` }))) as T & { error?: string };
    if (!res.ok || data.error) throw new Error(data.error ?? `Crossdrive answered ${res.status}.`);
    return data;
  }

  async function relay(token: string, offset: number, body: Blob): Promise<{ received: number; complete: boolean }> {
    const res = await fetch("/upload/chunk", {
      method: "PUT",
      headers: { "X-Csrf-Token": props.csrf, "X-Upload-Token": token, "X-Upload-Offset": String(offset), "Content-Type": "application/octet-stream" },
      body,
      credentials: "same-origin",
    });
    const data = (await res.json().catch(() => ({ error: `Crossdrive answered ${res.status}.` }))) as { received: number; complete: boolean; error?: string };
    if (!res.ok || data.error) throw Object.assign(new Error(data.error ?? `Crossdrive answered ${res.status}.`), { status: res.status });
    return data;
  }

  function pick(f: File | undefined | null) {
    setError(null);
    setDone(null);
    if (!f) return;
    if (f.size > maxBytes) {
      setError(`${f.name} is ${formatBytes(f.size)}; the limit is ${formatBytes(maxBytes)}.`);
      setFile(null);
      return;
    }
    setFile(f);
  }

  function onDrop(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    setOver(false);
    if (busy) return;
    const files = e.dataTransfer.files;
    if (files.length > 1) {
      setError("Drop one file at a time: one link uploads one file.");
      return;
    }
    pick(files[0]);
  }

  async function upload() {
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    setSent(0);
    try {
      let token = props.mode === "link" ? props.token : "";
      if (props.mode === "owner") {
        setPhase("Preparing…");
        token = (await api<{ token: string }>({ action: "new", account, path })).token;
      }
      setPhase("Opening the upload…");
      const s = await api<Started>({ action: "start", token, name: file.name, mimeType: file.type, size: file.size });
      let offset = s.received;
      let viaServer = false;
      let directWorked = false;
      let tries = 0;
      setSent(offset);
      setPhase(`Uploading ${s.name}…`);
      let complete = offset >= s.size && s.size > 0;
      while (!complete) {
        const step = viaServer ? s.relayChunkBytes : s.chunkBytes;
        const end = Math.min(offset + step, s.size);
        const body = file.slice(offset, end);
        let ok = false;
        if (!viaServer) {
          const range = s.size === 0 ? "bytes */0" : `bytes ${offset}-${end - 1}/${s.size}`;
          const status = await putDirect(s.sessionUrl, body, range, (loaded) => setSent(offset + loaded));
          if (status === 308 || status === 200 || status === 201) {
            directWorked = true;
            ok = true;
            complete = status !== 308;
            offset = complete ? s.size : end;
          } else if (status === 0 && !directWorked) {
            // The browser could not reach Google (or Google refused CORS): send the chunks through Crossdrive instead.
            viaServer = true;
            setPhase(`Uploading ${s.name} through Crossdrive…`);
          } else if (status !== 0 && status < 500 && status !== 429 && status !== 408) {
            throw new Error(`Google refused the upload (HTTP ${status}). Ask Claude for a new link and try again.`);
          }
        }
        if (!ok && viaServer) {
          try {
            const r = await relay(token, offset, body);
            ok = true;
            complete = r.complete;
            offset = r.received;
          } catch (e) {
            const status = (e as { status?: number }).status ?? 0;
            if (status >= 400 && status < 500 && status !== 408 && status !== 429) throw e;
          }
        }
        if (ok) {
          tries = 0;
          setSent(offset);
          continue;
        }
        if (++tries > MAX_TRIES) throw new Error("The connection keeps failing. Check your network and pick the file again on this page to resume.");
        setPhase(`Connection problem; retrying (${tries} of ${MAX_TRIES})…`);
        await sleep(Math.min(1000 * 2 ** tries, 20_000));
        const st = await api<{ received: number; complete: boolean }>({ action: "status", token });
        offset = st.received;
        complete = st.complete;
        setSent(offset);
        setPhase(`Uploading ${s.name}${viaServer ? " through Crossdrive" : ""}…`);
      }
      setPhase("Checking the file in Drive…");
      setDone(await api<Finished>({ action: "finish", token }));
      setPhase("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase("");
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <section className="notice notice-ok stack" role="status">
        <p>
          <strong>Uploaded — go back to your chat.</strong> {done.name} ({formatBytes(done.size)}) is in <code>{done.path}</code>.
        </p>
        {props.mode === "owner" ? (
          <>
            <p>
              File id: <code translate="no">{done.fileId}</code>
            </p>
            <p className="row">
              <code translate="no">{done.hint}</code>{" "}
              <button
                type="button"
                className="btn"
                onClick={() => {
                  void navigator.clipboard?.writeText(done.hint).then(() => setCopied(true));
                }}
              >
                {copied ? "Copied" : "Copy"}
              </button>
            </p>
            <p className="muted small">Paste this into your chat so Claude attaches the file to an e-mail.</p>
          </>
        ) : (
          <p className="muted small">Claude can now get the file with upload_finish. You can close this page.</p>
        )}
      </section>
    );
  }

  const name = props.mode === "link" && props.link.name ? props.link.name : file?.name;
  return (
    <div className="stack">
      {props.mode === "owner" && (
        <div className="stack">
          <div className="field">
            <label htmlFor="up-account">Account</label>
            <select id="up-account" value={account} onChange={(e) => setAccount(e.target.value)} disabled={busy}>
              {props.accounts.map((a) => (
                <option key={a.label} value={a.label}>
                  {a.label} ({a.email})
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="up-path">Folder</label>
            <input id="up-path" type="text" value={path} placeholder={`${account}:/${props.inbox}`} onChange={(e) => setPath(e.target.value)} disabled={busy} spellCheck={false} />
            <span className="muted small">Leave empty for the {props.inbox} folder in My Drive (created when missing). Otherwise a path such as {account}:/Documents.</span>
          </div>
        </div>
      )}
      <label
        className={`drop${over ? " drop-over" : ""}${busy ? " drop-busy" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          if (!busy) setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
      >
        <input ref={input} type="file" className="visually-hidden" disabled={busy} onChange={(e) => pick(e.target.files?.[0])} />
        {file ? (
          <span>
            <strong>{file.name}</strong> · {formatBytes(file.size)}
            {name && name !== file.name ? (
              <>
                {" "}
                · saved as <strong>{name}</strong>
              </>
            ) : null}
          </span>
        ) : (
          <span>
            <strong>Choose a file</strong> or drop it here. One file, up to {formatBytes(maxBytes)}.
          </span>
        )}
      </label>
      {busy && (
        <div className="stack">
          <progress className="upload-progress" max={file?.size || 1} value={file?.size ? sent : 0} aria-label="Upload progress" />
          <p className="muted small" aria-live="polite">
            {phase} {file?.size ? `${formatBytes(sent)} of ${formatBytes(file.size)}` : ""}
          </p>
        </div>
      )}
      {error && (
        <p className="notice notice-err" role="alert">
          {error}
        </p>
      )}
      <p>
        <button type="button" className="btn btn-primary" onClick={() => void upload()} disabled={!file || busy || (props.mode === "owner" && !account)}>
          {busy ? "Uploading…" : "Upload"}
        </button>
      </p>
      {busy && <p className="muted small">Keep this page open until it says Uploaded.</p>}
    </div>
  );
}
