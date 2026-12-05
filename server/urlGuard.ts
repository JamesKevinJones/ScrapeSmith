import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * SSRF guard for every server-side fetch of a user-supplied URL.
 *
 * The URL's hostname is resolved and every address it maps to must be public.
 * Loopback, private, link-local (incl. cloud metadata at 169.254.169.254),
 * unspecified, multicast and other reserved ranges are refused, for IPv4 and IPv6.
 *
 * Known limit: the check resolves DNS separately from the fetch that follows it,
 * so a hostname with a very short TTL could answer differently the second time
 * (DNS rebinding). Closing that needs the connection itself pinned to the
 * checked address.
 */

export type HostResolver = (hostname: string) => Promise<string[]>;

export class UrlNotAllowedError extends Error {
  constructor(message = 'URL not allowed: the target must be a public http(s) address.') {
    super(message);
    this.name = 'UrlNotAllowedError';
  }
}

// Separate lists: one shared BlockList matches IPv4 queries against IPv6 rules
// (via the IPv4-mapped form), which would make ::ffff:0:0/96 block every IPv4 address.
const blockedV4 = new BlockList();
const blockedV6 = new BlockList();

const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8], // "this network", incl. unspecified 0.0.0.0
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. broadcast
];

const BLOCKED_V6: Array<[string, number]> = [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['::ffff:0:0', 96], // IPv4-mapped
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001:db8::', 32], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
];

for (const [net, prefix] of BLOCKED_V4) blockedV4.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of BLOCKED_V6) blockedV6.addSubnet(net, prefix, 'ipv6');

/** Expands an IPv6 address into its eight 16-bit groups. */
function expandIPv6(ip: string): number[] {
  let text = ip;
  const dottedTail = text.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dottedTail) {
    const [a, b, c, d] = dottedTail.slice(2).map(Number);
    text = `${dottedTail[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const toGroups = (part: string) => (part ? part.split(':').map((h) => Number.parseInt(h, 16)) : []);
  if (!text.includes('::')) return toGroups(text);
  const [head, tail] = text.split('::');
  const headGroups = toGroups(head);
  const tailGroups = toGroups(tail);
  return [...headGroups, ...Array(8 - headGroups.length - tailGroups.length).fill(0), ...tailGroups];
}

/** IPv4 address carried inside a NAT64 (64:ff9b::/96) or 6to4 (2002::/16) IPv6 address. */
function embeddedIPv4(ip: string): string | null {
  const g = expandIPv6(ip);
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4(g[6], g[7]);
  if (g[0] === 0x2002) return v4(g[1], g[2]);
  return null;
}

/** True when `ip` is not a public unicast address. Anything that is not an IP fails closed. */
export function isBlockedAddress(ip: string): boolean {
  const address = ip.split('%')[0]; // drop an IPv6 zone id such as fe80::1%eth0
  const family = isIP(address);
  if (family === 4) return blockedV4.check(address, 'ipv4');
  if (family === 6) {
    if (blockedV6.check(address, 'ipv6')) return true;
    const inner = embeddedIPv4(address);
    return inner !== null && blockedV4.check(inner, 'ipv4');
  }
  return true;
}

const systemResolver: HostResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/**
 * Throws UrlNotAllowedError unless `url` is http(s) and its host resolves only to public addresses.
 * DNS failures (e.g. ENOTFOUND) propagate unchanged, the same as a failed fetch would.
 */
export async function assertUrlAllowed(url: string | URL, resolver: HostResolver = systemResolver): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UrlNotAllowedError('URL not allowed: it could not be parsed.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UrlNotAllowedError('URL not allowed: only http and https are supported.');
  }

  const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1');
  if (!host) throw new UrlNotAllowedError();

  const addresses = isIP(host) ? [host] : await resolver(host);
  if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
    throw new UrlNotAllowedError(
      `URL not allowed: ${host} points to a private, loopback, link-local or reserved network address.`
    );
  }
}
