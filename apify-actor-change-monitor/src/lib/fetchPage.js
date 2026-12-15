import { fetch as undiciFetch } from 'undici';
import { createPinnedDispatcher, validatePublicUrl } from './ssrf.js';

export const USER_AGENT = 'BulkWebsiteChangeMonitor/0.1 (Apify Actor; website change monitoring; respects robots via user-selected URLs)';

const BLOCKED_STATUSES = new Set([401, 403, 407, 429, 451]);
// Strong bot-wall / soft-block phrases. A marker alone is not enough: a
// large readable page can embed a reCAPTCHA form next to real pricing
// text, and calling that "blocked" would silently stop monitoring (and
// the check would be free, hiding the miss). Markers only count when the
// page carries little other visible text — the shape of an actual
// challenge/interstitial page.
const STRONG_BLOCK_MARKERS = [
    'cf-challenge', 'challenge-platform', 'checking your browser',
    'are you a robot', 'verify you are human', 'verify that you are human',
    'please verify you are a human', 'attention required', 'access denied',
    'request blocked', 'your request has been blocked', 'bot detection',
    'unusual traffic', 'please enable javascript and cookies to continue',
    'ddos protection by', 'just a moment...',
];
// Captcha widgets are commonly embedded in normal pages (forms, comments),
// so they only indicate a challenge when there is almost no other text.
const CAPTCHA_WIDGET_MARKERS = ['g-recaptcha', 'h-captcha', 'hcaptcha', 'cf-turnstile'];
const STRONG_MARKER_MAX_TEXT = 2000;
const WIDGET_MARKER_MAX_TEXT = 500;

/** Rough visible-text extraction for block detection (not for diffing). */
export function visibleText(body) {
    return String(body)
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * True when a 200 response looks like a bot challenge / soft block rather
 * than real content: a strong marker with little visible text, or a
 * captcha widget with almost no visible text.
 */
export function detectBlockedPage(body) {
    const lower = String(body).slice(0, 100000).toLowerCase();
    const textLength = visibleText(body).length;
    if (textLength < STRONG_MARKER_MAX_TEXT
        && STRONG_BLOCK_MARKERS.some((m) => lower.includes(m))) return true;
    if (textLength < WIDGET_MARKER_MAX_TEXT
        && CAPTCHA_WIDGET_MARKERS.some((m) => lower.includes(m))) return true;
    return false;
}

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
    totalBudgetMs = 60000,
    maxBytes = 2 * 1024 * 1024,
    maxRedirects = 5,
    allowPrivate = false,
    fetchImpl = undiciFetch,
} = {}) {
    // Per-URL total time budget across all redirect hops (DNS validation
    // included), so a slow redirect chain cannot hold a worker slot for
    // maxRedirects * timeoutMs.
    const deadline = Date.now() + totalBudgetMs;
    let current = rawUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
            return { outcome: 'fetch_error', error: 'total_time_budget_exceeded', finalUrl: current };
        }
        const validation = await validatePublicUrl(current, { allowPrivate });
        if (!validation.ok) {
            // DNS failure is a fetch failure, not an SSRF block: the host
            // simply did not resolve (typo, NXDOMAIN, resolver outage).
            const outcome = validation.reason === 'invalid_url' || validation.reason === 'unsupported_scheme'
                ? 'invalid_url'
                : validation.reason === 'dns_lookup_failed'
                    ? 'fetch_error'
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
                    signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, deadline - Date.now()))),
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
            if (detectBlockedPage(body)) {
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
