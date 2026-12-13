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
        const lower = ip.toLowerCase();
        if (lower === '::1' || lower === '::') return true; // loopback / unspecified
        if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // fe80::/10 link-local
        if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // fc00::/7 unique local
        if (lower.startsWith('ff')) return true; // multicast
        if (lower.startsWith('2001:db8')) return true; // documentation
        // IPv4-mapped IPv6, e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1
        const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
        if (mapped) return isPrivateOrReservedIp(mapped[1]);
        const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
        if (mappedHex) {
            const hi = parseInt(mappedHex[1], 16);
            const lo = parseInt(mappedHex[2], 16);
            return isPrivateOrReservedIp(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
        }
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
export async function resolvePublicHost(hostname, { resolve = lookup } = {}) {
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
        records = await resolve(host, { all: true, verbatim: true });
    } catch {
        return { ok: false, reason: 'dns_lookup_failed' };
    }
    if (!records?.length || records.some((r) => isPrivateOrReservedIp(r.address))) {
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
export async function validatePublicUrl(rawUrl, { allowPrivate = false, resolveDns = true, resolve } = {}) {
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
    const resolved = await resolvePublicHost(host, { resolve });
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
