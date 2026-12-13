import { createHash } from 'node:crypto';
import net from 'node:net';
import { isPrivateOrReservedIp, validatePublicUrl } from './ssrf.js';
import { USER_AGENT } from './fetchPage.js';

/**
 * Optional screenshot capture via Playwright (dynamic import so HTTP-only
 * runs and local tests don't need a browser installed).
 * On Apify this requires a Playwright/Chromium base image (see Dockerfile).
 *
 * storeBinary(key, buffer) persists the PNG; returns { key } or { error }.
 * Failures are reported, never charged (caller charges only on { key }).
 */
export async function takeScreenshot(url, { storeBinary, timeoutMs = 30000, allowPrivate = false } = {}) {
    const validation = await validatePublicUrl(url, { allowPrivate });
    if (!validation.ok) return { error: `ssrf_blocked:${validation.reason}` };

    let chromium;
    try {
        ({ chromium } = await import('playwright'));
    } catch {
        return { error: 'screenshot_unavailable:playwright_not_installed' };
    }

    let browser;
    try {
        browser = await chromium.launch({ args: ['--no-sandbox'] });
        const context = await browser.newContext({
            userAgent: USER_AGENT,
            viewport: { width: 1280, height: 800 },
        });
        const page = await context.newPage();
        // Block subresource/redirect requests to literal private IPs.
        // (Hostname-based rebinding inside the browser remains a residual
        // risk; see ssrf.js note.)
        await page.route('**/*', (route) => {
            try {
                const host = new URL(route.request().url()).hostname.replace(/^\[|\]$/g, '');
                if (!allowPrivate && net.isIP(host) && isPrivateOrReservedIp(host)) {
                    return route.abort();
                }
            } catch { /* fall through */ }
            return route.continue();
        });
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
        const buffer = await page.screenshot({ type: 'png', fullPage: false });
        const key = `screenshot-${createHash('sha256').update(url).digest('hex').slice(0, 16)}-${Date.now()}.png`;
        await storeBinary(key, buffer);
        return { key };
    } catch (err) {
        return { error: `screenshot_failed:${String(err?.message || err).slice(0, 200)}` };
    } finally {
        await browser?.close().catch(() => {});
    }
}
