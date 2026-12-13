import { fetch as undiciFetch } from 'undici';
import { createPinnedDispatcher, validatePublicUrl } from './ssrf.js';

export const USER_AGENT = 'BulkWebsiteChangeMonitor/0.1 (Apify Actor; website change monitoring; respects robots via user-selected URLs)';

const BLOCKED_STATUSES = new Set([401, 403, 407, 429, 451]);
const CAPTCHA_MARKERS = [
    'cf-challenge', 'challenge-platform', 'g-recaptcha', 'h-captcha',
    'are you a robot', 'verify you are human', 'checking your browser',
];

/**
 * HTTP-first fetch with manual redirect handling (each hop SSRF-validated
 * and DNS-pinned to the validated addresses), timeout, and size cap.
 *
 * Returns one of:
 *  { outcome: 'ok', statusCode, finalUrl, contentType, body }
 *  { outcome: 'blocked' | 'http_error' | 'fetch_error' | 'invalid_url' | 'ssrf_blocked',
 *    statusCode?, finalUrl?, error }
 * Blocked/error outcomes are never charged by the caller.
 */
export async function fetchPage(rawUrl, {
    timeoutMs = 20000,
    maxBytes = 2 * 1024 * 1024,
    maxRedirects = 5,
    allowPrivate = false,
    fetchImpl = undiciFetch,
} = {}) {
    let current = rawUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
        const validation = await validatePublicUrl(current, { allowPrivate });
        if (!validation.ok) {
            const outcome = validation.reason === 'invalid_url' || validation.reason === 'unsupported_scheme'
                ? 'invalid_url'
                : 'ssrf_blocked';
            return { outcome, error: validation.reason, finalUrl: current };
        }
        const url = validation.url;
        // Pin the connection to the validated IPs (no DNS rebinding between
        // validation and connect). Null only for the allowPrivate test hook.
        const dispatcher = validation.addresses?.length
            ? createPinnedDispatcher(url.hostname, validation.addresses)
            : undefined;
        try {
            let response;
            try {
                response = await fetchImpl(url, {
                    method: 'GET',
                    redirect: 'manual',
                    signal: AbortSignal.timeout(timeoutMs),
                    dispatcher,
                    headers: {
                        'user-agent': USER_AGENT,
                        accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
                        'accept-language': 'en;q=0.9,*;q=0.5',
                    },
                });
            } catch (err) {
                return { outcome: 'fetch_error', error: String(err?.cause?.code || err?.name || err), finalUrl: url.href };
            }

            if ([301, 302, 303, 307, 308].includes(response.status)) {
                const location = response.headers.get('location');
                await response.body?.cancel().catch(() => {});
                if (!location) {
                    return { outcome: 'http_error', statusCode: response.status, error: 'redirect_without_location', finalUrl: url.href };
                }
                if (hop === maxRedirects) {
                    return { outcome: 'http_error', statusCode: response.status, error: 'too_many_redirects', finalUrl: url.href };
                }
                current = new URL(location, url).href;
                continue;
            }

            const statusCode = response.status;
            if (BLOCKED_STATUSES.has(statusCode)) {
                await response.body?.cancel().catch(() => {});
                return { outcome: 'blocked', statusCode, error: `http_${statusCode}`, finalUrl: url.href };
            }
            if (statusCode < 200 || statusCode >= 300) {
                await response.body?.cancel().catch(() => {});
                return { outcome: 'http_error', statusCode, error: `http_${statusCode}`, finalUrl: url.href };
            }

            const contentType = response.headers.get('content-type') || '';
            let body;
            try {
                body = await readBodyCapped(response, maxBytes);
            } catch (err) {
                return { outcome: 'fetch_error', statusCode, error: String(err?.message || err), finalUrl: url.href };
            }
            const lower = body.slice(0, 20000).toLowerCase();
            if (CAPTCHA_MARKERS.some((m) => lower.includes(m))) {
                return { outcome: 'blocked', statusCode, error: 'captcha_or_bot_challenge', finalUrl: url.href };
            }
            return { outcome: 'ok', statusCode, finalUrl: url.href, contentType, body };
        } finally {
            await dispatcher?.close().catch(() => {});
        }
    }
    return { outcome: 'http_error', error: 'too_many_redirects', finalUrl: current };
}

async function readBodyCapped(response, maxBytes) {
    if (!response.body) return '';
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error('response_too_large');
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
}
