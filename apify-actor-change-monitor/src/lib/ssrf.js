import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { Agent } from 'undici';

// SSRF guardrails: user-supplied URLs must never reach loopback, private,
// link-local (incl. cloud metadata 169.254.169.254), or reserved ranges.
// Every redirect hop is re-validated by the fetcher.
//
// DNS TOCTOU (rebinding) is closed for HTTP fetch and webhook delivery:
// validatePublicUrl returns the exact addresses it validated, and
// createPinnedDispatcher() builds an undici dispatcher whose DNS lookup
// only ever returns those addresses for the validated hostname (any other
// hostname is resolved and re-checked against the same blocklist). The
// connection therefore goes to a validated IP while TLS SNI / Host still
// use the original hostname. The browser screenshot path cannot pin DNS
// this way; it resolves and blocks private results per request, which
// leaves a documented residual TOCTOU window inside Chromium.

const BLOCKED_HOSTNAMES = new Set(['localhost', 'metadata.google.internal']);
const BLOCKED_SUFFIXES = ['.local', '.internal', '.localhost', '.home.arpa'];

/**
 * Parse an IPv6 literal into 8 hextets (numbers), or null if unparseable.
 * Handles "::" compression and an embedded dotted-quad tail.
 */
function parseIpv6(ip) {
    let addr = ip.toLowerCase().split('%')[0]; // strip zone id if present
    const v4 = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
    if (v4) {
        if (!net.isIPv4(v4[1])) return null;
        const [a, b, c, d] = v4[1].split('.').map(Number);
        addr = `${addr.slice(0, -v4[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const halves = addr.split('::');
    if (halves.length > 2) return null;
    const parsePart = (part) => (part === '' ? [] : part.split(':').map((h) => {
        if (!/^[0-9a-f]{1,4}$/.test(h)) return NaN;
        return parseInt(h, 16);
    }));
    let hextets;
    if (halves.length === 2) {
        const left = parsePart(halves[0]);
        const right = parsePart(halves[1]);
        if (left.length + right.length > 7) return null;
        hextets = [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
    } else {
        hextets = parsePart(addr);
        if (hextets.length !== 8) return null;
    }
    return hextets.some((h) => Number.isNaN(h)) ? null : hextets;
}

export function isPrivateOrReservedIp(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        if (a === 0 || a === 10 || a === 127) return true; // this-host, private, loopback
        if (a === 169 && b === 254) return true; // link-local incl. cloud metadata
        if (a === 172 && b >= 16 && b <= 31) return true; // private
        if (a === 192 && b === 168) return true; // private
        if (a === 192 && b === 0) return true; // IETF special registry / TEST-NET-1-ish
        if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
        if (a === 198 && b === 51) return true; // TEST-NET-2
        if (a === 203 && b === 0) return true; // TEST-NET-3
        if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT shared space
        if (a >= 224) return true; // multicast + reserved
        return false;
    }
    if (net.isIPv6(ip)) {
        const h = parseIpv6(ip);
        if (!h) return true; // unparseable IPv6 -> unsafe
        const [h0, h1, h2, h3, h4, h5, h6, h7] = h;
        const embeddedV4 = () => `${h6 >> 8}.${h6 & 0xff}.${h7 >> 8}.${h7 & 0xff}`;
        if (h.every((x) => x === 0)) return true; // :: unspecified
        if (h.slice(0, 7).every((x) => x === 0) && h7 === 1) return true; // ::1 loopback
        // IPv4-mapped ::ffff:0:0/96 and IPv4-translated ::ffff:0:0:0/96:
        // judge by the embedded IPv4 address.
        if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
            return isPrivateOrReservedIp(embeddedV4()); // ::ffff:a.b.c.d mapped
        }
        if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
            return isPrivateOrReservedIp(embeddedV4()); // ::ffff:0:a.b.c.d translated (SIIT)
        }
        if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
            return true; // ::/96 IPv4-compatible (deprecated; embeds an IPv4 address)
        }
        if ((h0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
        if (h0 === 0x0064 && h1 === 0xff9b) return true; // 64:ff9b::/96 NAT64 + 64:ff9b:1::/48 local-use NAT64
        if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true; // 100::/64 discard-only
        if (h0 === 0x2001 && h1 === 0x0000) return true; // 2001::/32 Teredo (embeds IPv4)
        if (h0 === 0x2001 && h1 === 0x0002 && h2 === 0) return true; // 2001:2::/48 benchmarking
        if (h0 === 0x2001 && h1 === 0x0db8) return true; // 2001:db8::/32 documentation
        if (h0 === 0x2001 && (h1 & 0xfff0) === 0x0010) return true; // 2001:10::/28 ORCHID (deprecated)
        if (h0 === 0x2001 && (h1 & 0xfff0) === 0x0020) return true; // 2001:20::/28 ORCHIDv2
        if (h0 === 0x2002) return true; // 2002::/16 6to4 (embeds IPv4, may be private)
        if (h0 === 0x3fff && (h1 & 0xf000) === 0) return true; // 3fff::/20 documentation
        if (h0 === 0x5f00) return true; // 5f00::/16 SRv6 SIDs
        if ((h0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
        if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
        if ((h0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
        return false;
    }
    return true; // not an IP at all -> treat as unsafe when used as one
}

function normalizeHost(hostname) {
    return String(hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

/**
 * Resolve a hostname and check every answer against the blocklist.
 * Returns { ok: true, addresses: [{ address, family }] } or { ok: false, reason }.
 * opts.resolve is a test hook with dns.lookup(all) semantics.
 */
export async function resolvePublicHost(hostname, { resolve = lookup, timeoutMs = 5000 } = {}) {
    const host = normalizeHost(hostname);
    if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
        return { ok: false, reason: 'blocked_hostname' };
    }
    if (net.isIP(host)) {
        if (isPrivateOrReservedIp(host)) return { ok: false, reason: 'private_ip' };
        return { ok: true, addresses: [{ address: host, family: net.isIP(host) }] };
    }
    let records;
    try {
        // Bounded DNS wait: a hanging resolver must not stall the run.
        // Timeout is reported as dns_lookup_failed (fetch failure, not an
        // SSRF block) via the same reason callers already map.
        records = await Promise.race([
            resolve(host, { all: true, verbatim: true }),
            new Promise((_, reject) => {
                const timer = setTimeout(
                    () => reject(new Error(`dns_lookup_timeout after ${timeoutMs}ms`)), timeoutMs);
                timer.unref?.();
            }),
        ]);
    } catch {
        return { ok: false, reason: 'dns_lookup_failed' };
    }
    if (!records?.length) {
        // No answers at all is a DNS failure, not an SSRF block; callers
        // report it as fetch_error.
        return { ok: false, reason: 'dns_lookup_failed' };
    }
    if (records.some((r) => isPrivateOrReservedIp(r.address))) {
        return { ok: false, reason: 'resolves_to_private_ip' };
    }
    return { ok: true, addresses: records.map((r) => ({ address: r.address, family: r.family })) };
}

/**
 * Validate a user-supplied URL for fetching.
 * Returns { ok: true, url, addresses } or { ok: false, reason }.
 * `addresses` are the exact DNS answers that were validated; pass them to
 * createPinnedDispatcher() so the connection cannot rebind to another IP.
 * addresses is null when validation was skipped (allowPrivate test hook or
 * resolveDns: false).
 */
export async function validatePublicUrl(rawUrl, { allowPrivate = false, resolveDns = true, resolve, dnsTimeoutMs } = {}) {
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        return { ok: false, reason: 'invalid_url' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return { ok: false, reason: 'unsupported_scheme' };
    }
    if (url.username || url.password) {
        return { ok: false, reason: 'credentials_in_url' };
    }
    if (allowPrivate) return { ok: true, url, addresses: null };
    const host = normalizeHost(url.hostname);
    if (!resolveDns) {
        // Still enforce hostname/IP literal rules without DNS.
        if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
            return { ok: false, reason: 'blocked_hostname' };
        }
        if (net.isIP(host) && isPrivateOrReservedIp(host)) return { ok: false, reason: 'private_ip' };
        return { ok: true, url, addresses: null };
    }
    const resolved = await resolvePublicHost(host, { resolve, timeoutMs: dnsTimeoutMs });
    if (!resolved.ok) return resolved;
    return { ok: true, url, addresses: resolved.addresses };
}

/**
 * Build a dns.lookup-compatible function that pins `pinnedHostname` to the
 * previously validated `pinnedAddresses`. Any other hostname (should not
 * happen for a single-host dispatcher, but defense in depth) is resolved
 * fresh and rejected if any answer is private/reserved.
 */
export function createPinnedLookup(pinnedHostname, pinnedAddresses, { resolve = lookup } = {}) {
    const pinnedHost = normalizeHost(pinnedHostname);
    return (hostname, options, callback) => {
        if (typeof options === 'function') {
            callback = options;
            options = {};
        }
        const done = (addresses) => {
            if (options?.all) {
                callback(null, addresses.map((a) => ({ address: a.address, family: a.family })));
            } else {
                callback(null, addresses[0].address, addresses[0].family);
            }
        };
        const fail = (message) => {
            const err = new Error(message);
            err.code = 'ESSRF_BLOCKED';
            callback(err);
        };
        const host = normalizeHost(hostname);
        if (host === pinnedHost) {
            if (!pinnedAddresses?.length) return fail(`no validated addresses pinned for ${host}`);
            // Re-check pinned answers too, in case a caller passes junk.
            if (pinnedAddresses.some((a) => isPrivateOrReservedIp(a.address))) {
                return fail(`pinned address for ${host} is private/reserved`);
            }
            return done(pinnedAddresses);
        }
        if (net.isIP(host)) {
            if (isPrivateOrReservedIp(host)) return fail(`private/reserved IP ${host}`);
            return done([{ address: host, family: net.isIP(host) }]);
        }
        resolvePublicHost(host, { resolve }).then(
            (resolved) => (resolved.ok ? done(resolved.addresses) : fail(`SSRF blocked: ${host} ${resolved.reason}`)),
            (err) => callback(err),
        );
    };
}

/**
 * Undici dispatcher that connects only to validated IPs for `hostname`.
 * Caller must close() it after the response body is consumed.
 */
export function createPinnedDispatcher(hostname, addresses) {
    return new Agent({
        connect: { lookup: createPinnedLookup(hostname, addresses) },
    });
}
