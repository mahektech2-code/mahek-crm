import "server-only";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { privateAddress } from "./rules";

/*
 * A link is fetched from the open internet ONLY. Checking the host once and
 * then calling fetch() is not enough: a redirect (302 → 169.254.169.254, the
 * droplet's metadata service) or a DNS answer that changes between the check
 * and the connection both land inside the network. So the check sits in the
 * socket's own `lookup` — the address that is checked is the address that is
 * connected to — every redirect is followed by hand and checked again, and the
 * body is counted as it arrives rather than buffered and measured afterwards.
 */

export const LINK_MAX_BYTES = 10 * 1024 * 1024;
const MAX_HOPS = 5;

export type Fetched =
  | { ok: true; status: number; contentType: string; bytes: Uint8Array; finalUrl: URL }
  | { ok: false; error: "private" | "unreachable" | "too_big" | "too_many_redirects" | "not_found_host"; detail?: string };

class Refused extends Error {
  constructor(readonly kind: "private" | "not_found_host") {
    super(kind);
  }
}

/** dns.lookup, refusing any private answer. Used as the socket's lookup, so nothing else picks the address. */
function guardedLookup(hostname: string, options: object, callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(new Refused("not_found_host") as unknown as NodeJS.ErrnoException, "", 4);
    const list = addresses as LookupAddress[];
    if (!list.length || list.some((a) => privateAddress(a.address))) return callback(new Refused("private") as unknown as NodeJS.ErrnoException, "", 4);
    const all = (options as { all?: boolean }).all;
    if (all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

function once(url: URL, signal: AbortSignal): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: http.IncomingMessage }> {
  return new Promise((resolve, reject) => {
    if (isIP(url.hostname.replace(/^\[|\]$/g, "")) && privateAddress(url.hostname.replace(/^\[|\]$/g, ""))) return reject(new Refused("private"));
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.request(url, { method: "GET", lookup: guardedLookup as never, signal, headers: { "user-agent": "MahekOne-Meetings/1.0", accept: "*/*", "accept-encoding": "identity" } }, (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res }));
    req.on("error", reject);
    req.end();
  });
}

function readCapped(body: http.IncomingMessage, max: number): Promise<Uint8Array | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    body.on("data", (c: Buffer) => {
      n += c.length;
      if (n > max) {
        body.destroy();
        resolve(null);
        return;
      }
      chunks.push(c);
    });
    body.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    body.on("error", reject);
  });
}

export async function fetchPublic(start: URL, timeoutMs = 30_000): Promise<Fetched> {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = start;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, error: "unreachable", detail: "redirected away from the web" };
    let res: Awaited<ReturnType<typeof once>>;
    try {
      res = await once(url, signal);
    } catch (e) {
      if (e instanceof Refused) return { ok: false, error: e.kind };
      const cause = (e as { cause?: unknown }).cause;
      if (cause instanceof Refused) return { ok: false, error: cause.kind };
      return { ok: false, error: "unreachable" };
    }
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      res.body.resume();
      try {
        url = new URL(res.headers.location, url);
      } catch {
        return { ok: false, error: "unreachable" };
      }
      continue;
    }
    const declared = Number(res.headers["content-length"] ?? "");
    if (Number.isFinite(declared) && declared > LINK_MAX_BYTES) {
      res.body.destroy();
      return { ok: false, error: "too_big" };
    }
    let bytes: Uint8Array | null;
    try {
      bytes = await readCapped(res.body, LINK_MAX_BYTES);
    } catch {
      return { ok: false, error: "unreachable" };
    }
    if (!bytes) return { ok: false, error: "too_big" };
    const contentType = (String(res.headers["content-type"] ?? "")).split(";")[0].trim();
    return { ok: true, status: res.status, contentType, bytes, finalUrl: url };
  }
  return { ok: false, error: "too_many_redirects" };
}
