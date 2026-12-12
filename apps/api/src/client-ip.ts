import { isIP } from "node:net";
import type { Request } from "express";

/** "::ffff:1.2.3.4" is the same client as "1.2.3.4". */
function normalise(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return mapped ? mapped[1]! : ip.toLowerCase();
}

/**
 * The caller's address, never taken from X-Forwarded-For (a client can send anything there, and `trust proxy` is off).
 * With CLIENT_IP_HEADER set (e.g. "x-real-ip", which the platform edge sets and overwrites) its first value is used when
 * it is a valid IPv4/IPv6 address; a missing or invalid value falls back to the socket address, as does an unset config.
 */
export function clientIp(req: Request, config: { CLIENT_IP_HEADER?: string }): string {
  const name = config.CLIENT_IP_HEADER;
  if (name) {
    const raw = req.headers[name];
    const first = (Array.isArray(raw) ? raw[0] : raw)?.split(",")[0]?.trim();
    if (first && isIP(first)) return normalise(first);
  }
  const socket = req.socket.remoteAddress;
  return socket && isIP(socket) ? normalise(socket) : "unknown";
}

/** Expands an IPv6 address to its 8 groups, or null if it is not one. */
function groups(ip: string): string[] | null {
  if (isIP(ip) !== 6) return null;
  const [head = "", tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill("0");
  return [...left, ...fill, ...right].map((g) => g.padStart(4, "0"));
}

/** What the per-IP limits count by: the address, or for IPv6 its /64 (one subscriber owns a whole /64). */
export function limitKeyOf(ip: string): string {
  const g = groups(ip);
  return g ? `${g.slice(0, 4).join(":")}::/64` : ip;
}
