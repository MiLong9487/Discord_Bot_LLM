import dns from 'node:dns/promises';
import net from 'node:net';

export interface LookupAddress {
    address: string;
    family: number;
}

export type HostnameLookupFn = (hostname: string) => Promise<LookupAddress[]>;

export interface ValidateExternalUrlOptions {
    allowedDomains?: readonly string[];
    blockedDomains?: readonly string[];
    lookup?: HostnameLookupFn;
}

export type UrlValidationResult =
    | { ok: true; url: URL; resolvedIp: string; family: 4 | 6 }
    | { ok: false; reason: string };

/**
 * Strips credentials, query parameters, and fragments from a URL before logging
 * so signed CDN query tokens (e.g. Discord attachment auth params) or API keys never hit logs.
 */
export function sanitizeUrlForLog(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl);
        return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
        return '[invalid-url]';
    }
}

const BLOCKED_HOSTNAMES = new Set([
    'localhost',
    'localhost.localdomain',
    'ip6-localhost',
    'ip6-loopback',
    'metadata.google.internal',
    'metadata',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
    '.localhost',
    '.local',
    '.internal',
    '.home.arpa',
    '.lan',
];

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    const nums: number[] = [];
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const n = Number.parseInt(part, 10);
        if (n < 0 || n > 255) return null;
        nums.push(n);
    }
    return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateIpv4(ip: string): boolean {
    const octets = parseIpv4Octets(ip);
    if (!octets) return true;
    const [a, b, c] = octets;

    if (a === 0) return true; // 0.0.0.0/8 (this network)
    if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (a === 127) return true; // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
    if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark)
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
    if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
    return false;
}

function expandIpv6(rawIp: string): number[] | null {
    const zoneIndex = rawIp.indexOf('%');
    const clean = (zoneIndex >= 0 ? rawIp.slice(0, zoneIndex) : rawIp).toLowerCase();

    // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
    let normalized = clean;
    const lastColon = clean.lastIndexOf(':');
    const tail = lastColon >= 0 ? clean.slice(lastColon + 1) : '';
    if (tail.includes('.')) {
        const octets = parseIpv4Octets(tail);
        if (!octets) return null;
        const hi = ((octets[0] << 8) | octets[1]).toString(16);
        const lo = ((octets[2] << 8) | octets[3]).toString(16);
        normalized = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
    }

    const doubleColonParts = normalized.split('::');
    if (doubleColonParts.length > 2) return null;

    const left = doubleColonParts[0] ? doubleColonParts[0].split(':').filter(Boolean) : [];
    const right = doubleColonParts.length === 2 && doubleColonParts[1]
        ? doubleColonParts[1].split(':').filter(Boolean)
        : [];

    if (doubleColonParts.length === 1 && left.length !== 8) return null;
    if (left.length + right.length > 8) return null;

    const missing = 8 - (left.length + right.length);
    const full = [...left, ...Array<string>(missing).fill('0'), ...right];
    if (full.length !== 8) return null;

    const groups: number[] = [];
    for (const part of full) {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        groups.push(Number.parseInt(part, 16));
    }
    return groups;
}

function isPrivateIpv6(ip: string): boolean {
    const groups = expandIpv6(ip);
    if (!groups) return true;

    const allZero = groups.every(g => g === 0);
    if (allZero) return true; // :: unspecified
    if (groups.slice(0, 7).every(g => g === 0) && groups[7] === 1) return true; // ::1 loopback

    // IPv4-mapped ::ffff:0:0/96 -> validate mapped IPv4
    if (
        groups[0] === 0 &&
        groups[1] === 0 &&
        groups[2] === 0 &&
        groups[3] === 0 &&
        groups[4] === 0 &&
        groups[5] === 0xffff
    ) {
        const hi = groups[6]!;
        const lo = groups[7]!;
        const mapped = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateIpv4(mapped);
    }

    // NAT64 well-known prefix 64:ff9b::/96 -> validate embedded IPv4
    if (
        groups[0] === 0x0064 &&
        groups[1] === 0xff9b &&
        groups[2] === 0 &&
        groups[3] === 0 &&
        groups[4] === 0 &&
        groups[5] === 0
    ) {
        const hi = groups[6]!;
        const lo = groups[7]!;
        const mapped = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateIpv4(mapped);
    }

    const first = groups[0]!;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
    if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 Site-Local (deprecated)
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
    if (first === 0x2001 && groups[1] === 0x0db8) return true; // 2001:db8::/32 Documentation
    if (first === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true; // Discard

    return false;
}

/**
 * Returns true if an IPv4 or IPv6 address belongs to a private, loopback, link-local,
 * multicast, metadata, or otherwise non-publicly-routable address range.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
    const trimmed = rawIp.trim().replace(/^\[|\]$/g, '');
    const family = net.isIP(trimmed);
    if (family === 4) return isPrivateIpv4(trimmed);
    if (family === 6) return isPrivateIpv6(trimmed);
    return true;
}

export function isBlockedHostname(rawHostname: string): boolean {
    const normalized = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
    if (!normalized) return true;
    if (BLOCKED_HOSTNAMES.has(normalized)) return true;
    return BLOCKED_HOSTNAME_SUFFIXES.some(suffix => normalized.endsWith(suffix));
}

export function matchesDomainList(rawHostname: string, domains: readonly string[]): boolean {
    const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
    if (!host) return false;
    return domains.some(rawDomain => {
        const domain = rawDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
        if (!domain) return false;
        return host === domain || host.endsWith(`.${domain}`);
    });
}

const defaultLookup: HostnameLookupFn = async hostname => {
    const entries = await dns.lookup(hostname, { all: true, verbatim: true });
    return entries.map(entry => ({ address: entry.address, family: entry.family }));
};

/**
 * Validates that a URL is safe for server-side read-only fetching (SSRF defense).
 * Blocks non-HTTP(S) schemes, embedded credentials, localhost/internal hostnames,
 * private/reserved IPs, and DNS records resolving to private/reserved IPs.
 */
export async function validateExternalUrl(
    rawUrl: string,
    options: ValidateExternalUrlOptions = {},
): Promise<UrlValidationResult> {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return { ok: false, reason: 'invalid_url' };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, reason: 'disallowed_protocol' };
    }

    if (parsed.username || parsed.password) {
        return { ok: false, reason: 'credentials_not_allowed' };
    }

    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) {
        return { ok: false, reason: 'missing_hostname' };
    }

    if (isBlockedHostname(host)) {
        return { ok: false, reason: 'blocked_hostname' };
    }

    if (options.blockedDomains && options.blockedDomains.length > 0) {
        if (matchesDomainList(host, options.blockedDomains)) {
            return { ok: false, reason: 'blocked_domain' };
        }
    }

    if (options.allowedDomains && options.allowedDomains.length > 0) {
        if (!matchesDomainList(host, options.allowedDomains)) {
            return { ok: false, reason: 'domain_not_in_allowlist' };
        }
    }

    const ipFamily = net.isIP(host);
    if (ipFamily !== 0) {
        if (isPrivateOrReservedIp(host)) {
            return { ok: false, reason: 'private_ip_literal' };
        }
        return { ok: true, url: parsed, resolvedIp: host, family: ipFamily as 4 | 6 };
    }

    const lookup = options.lookup ?? defaultLookup;
    let addresses: LookupAddress[];
    try {
        addresses = await lookup(host);
    } catch {
        return { ok: false, reason: 'dns_lookup_failed' };
    }

    if (!addresses || addresses.length === 0) {
        return { ok: false, reason: 'dns_no_records' };
    }

    for (const addr of addresses) {
        if (isPrivateOrReservedIp(addr.address)) {
            return { ok: false, reason: 'dns_resolved_private_ip' };
        }
    }

    const chosen = addresses[0]!;
    const chosenFamily = (chosen.family === 6 || net.isIP(chosen.address) === 6 ? 6 : 4) as 4 | 6;
    return { ok: true, url: parsed, resolvedIp: chosen.address, family: chosenFamily };
}
