/**
 * Outbound HTTP to addresses that users or clients supply (a Nextcloud instance URL in multi-instance
 * mode, a client metadata document URL) must not reach this server's private network.
 *
 * The address check runs inside the connection's DNS lookup, so it holds for every connection,
 * also when a hostname later resolves to something else (DNS rebinding). IP literals skip DNS
 * lookup in Node, so URLs are checked up front as well. Redirects are refused: a public host
 * could otherwise bounce the request to a private one.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}

/** True for addresses on the public internet. */
export function isPublicAddress(address: string): boolean {
  const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPublicAddress(mapped[1]);
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) return !blocked.check(address, "ipv6");
  return false;
}

export class BlockedAddressError extends Error {
  constructor(host: string) {
    super(`"${host}" points to a private or reserved network address, which this server does not connect to.`);
    this.name = "BlockedAddressError";
  }
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

function guardedLookup(hostname: string, options: { all?: boolean; family?: number }, callback: LookupCallback) {
  dnsLookup(hostname, { all: true, family: options.family ?? 0 }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const bad = addresses.find((a) => !isPublicAddress(a.address));
    if (bad || !addresses.length) return callback(Object.assign(new BlockedAddressError(hostname), { code: "EBLOCKED" }), "", 0);
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

const agent = new Agent({ connect: { lookup: guardedLookup as never }, connectTimeout: 10_000 });

/** Throws when the URL is not http(s) or names a private IP literal. */
export function assertPublicUrl(url: URL): void {
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`Only http and https URLs are supported, not ${url.protocol}`);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host)) throw new BlockedAddressError(host);
}

/** fetch that only reaches public addresses and never follows redirects. */
export const publicFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  assertPublicUrl(url);
  try {
    return await undiciFetch(url, { ...(init as object), redirect: "manual", dispatcher: agent } as never);
  } catch (err) {
    // undici wraps connection errors; surface the blocked-address reason.
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof BlockedAddressError) throw cause;
    throw err;
  }
}) as unknown as typeof fetch;
