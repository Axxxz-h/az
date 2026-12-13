import { lookup } from 'node:dns/promises';
import net from 'node:net';

// SSRF guardrails: user-supplied URLs must never reach loopback, private,
// link-local (incl. cloud metadata 169.254.169.254), or reserved ranges.
// Every redirect hop is re-validated by the fetcher.
//
// Residual risk (documented for review): DNS is resolved here and again by
// fetch(), so a hostile DNS server could rebind between the two lookups
// (TOCTOU). Fully closing that requires connecting to the validated IP with
// SNI/Host pinning; noted as a hardening item before public listing.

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

/**
 * Validate a user-supplied URL for fetching.
 * Returns { ok: true, url } or { ok: false, reason }.
 * opts.allowPrivate is only for local tests against a fixture server.
 */
export async function validatePublicUrl(rawUrl, { allowPrivate = false, resolveDns = true } = {}) {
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
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!allowPrivate) {
        if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
            return { ok: false, reason: 'blocked_hostname' };
        }
        if (net.isIP(host)) {
            if (isPrivateOrReservedIp(host)) return { ok: false, reason: 'private_ip' };
        } else if (resolveDns) {
            let records;
            try {
                records = await lookup(host, { all: true, verbatim: true });
            } catch {
                return { ok: false, reason: 'dns_lookup_failed' };
            }
            if (!records.length || records.some((r) => isPrivateOrReservedIp(r.address))) {
                return { ok: false, reason: 'resolves_to_private_ip' };
            }
        }
    }
    return { ok: true, url };
}
