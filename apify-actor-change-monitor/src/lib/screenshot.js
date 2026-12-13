import { createHash } from 'node:crypto';
import { resolvePublicHost, validatePublicUrl } from './ssrf.js';
import { USER_AGENT } from './fetchPage.js';

/**
 * Optional screenshot capture via Playwright (dynamic import so HTTP-only
 * runs and local tests don't need a browser installed).
 * On Apify this requires a Playwright/Chromium base image (see Dockerfile;
 * the Playwright npm version is pinned to the base image tag — bump both
 * together).
 *
 * One browser instance is reused for the whole run, with at most
 * MAX_SCREENSHOT_CONCURRENCY pages capturing at once (1024MB default memory
 * does not tolerate many parallel Chromium pages). Call
 * closeScreenshotBrowser() at the end of the run.
 *
 * Screenshot keys are deterministic per URL (latest capture overwrites the
 * previous one), so stored screenshots are bounded by the number of
 * monitored URLs instead of growing every run. No screenshot history is
 * kept; copy the PNG out of the key-value store if you need an archive.
 *
 * SSRF: every browser request (main frame, subresources, redirects) is
 * checked — hostnames are resolved and blocked if any answer is
 * private/reserved. Residual risk: Chromium resolves DNS again when
 * connecting, so a hostile DNS server could still rebind between our check
 * and the browser's connect (TOCTOU). Unlike the HTTP path, browser DNS
 * cannot be pinned to validated IPs; this is documented in README/DEPLOY.
 *
 * storeBinary(key, buffer) persists the PNG; returns { key } or { error }.
 * Failures are reported, never charged (caller charges only on { key }).
 */

const MAX_SCREENSHOT_CONCURRENCY = 2;

let browserPromise = null;
let activeCaptures = 0;
const captureWaiters = [];

async function acquireCaptureSlot() {
    if (activeCaptures < MAX_SCREENSHOT_CONCURRENCY) {
        activeCaptures++;
        return;
    }
    await new Promise((resolve) => captureWaiters.push(resolve));
    activeCaptures++;
}

function releaseCaptureSlot() {
    activeCaptures--;
    captureWaiters.shift()?.();
}

async function getBrowser() {
    if (!browserPromise) {
        browserPromise = (async () => {
            const { chromium } = await import('playwright');
            return chromium.launch({ args: ['--no-sandbox'] });
        })().catch((err) => {
            browserPromise = null; // allow a later retry
            throw err;
        });
    }
    return browserPromise;
}

export async function closeScreenshotBrowser() {
    const pending = browserPromise;
    browserPromise = null;
    if (!pending) return;
    const browser = await pending.catch(() => null);
    await browser?.close().catch(() => {});
}

export function screenshotKeyFor(url) {
    return `screenshot-${createHash('sha256').update(url).digest('hex').slice(0, 16)}.png`;
}

export async function takeScreenshot(url, { storeBinary, timeoutMs = 30000, allowPrivate = false } = {}) {
    const validation = await validatePublicUrl(url, { allowPrivate });
    if (!validation.ok) return { error: `ssrf_blocked:${validation.reason}` };

    await acquireCaptureSlot();
    let context;
    try {
        let browser;
        try {
            browser = await getBrowser();
        } catch (err) {
            const message = String(err?.message || err);
            return {
                error: /cannot find|not installed|executable doesn't exist/i.test(message)
                    ? 'screenshot_unavailable:playwright_not_installed'
                    : `screenshot_failed:${message.slice(0, 200)}`,
            };
        }
        context = await browser.newContext({
            userAgent: USER_AGENT,
            viewport: { width: 1280, height: 800 },
        });
        const page = await context.newPage();
        // Resolve-and-block per request host (cached per capture). See the
        // residual-TOCTOU note in the module header.
        const hostVerdicts = new Map();
        await page.route('**/*', async (route) => {
            try {
                if (allowPrivate) return route.continue();
                const host = new URL(route.request().url()).hostname;
                if (!hostVerdicts.has(host)) {
                    hostVerdicts.set(host, resolvePublicHost(host).then((r) => r.ok, () => false));
                }
                if (!(await hostVerdicts.get(host))) return route.abort();
            } catch { /* unparseable request URL: fall through to continue */ }
            return route.continue();
        });
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
        const buffer = await page.screenshot({ type: 'png', fullPage: false });
        const key = screenshotKeyFor(url);
        await storeBinary(key, buffer);
        return { key };
    } catch (err) {
        return { error: `screenshot_failed:${String(err?.message || err).slice(0, 200)}` };
    } finally {
        await context?.close().catch(() => {});
        releaseCaptureSlot();
    }
}
