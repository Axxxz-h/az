import { createHmac } from 'node:crypto';
import { fetch as undiciFetch } from 'undici';
import { createPinnedDispatcher, validatePublicUrl } from './ssrf.js';

/**
 * POST a JSON run summary to the user's webhook only when changes or
 * failures were detected (avoids webhook spam on schedules).
 *
 * Delivery rules:
 *  - URL is SSRF-validated and the connection is DNS-pinned to the
 *    validated addresses (no rebinding between validation and connect).
 *  - Redirects are NOT followed: a 3xx response is a delivery failure, not
 *    a silent success. Point the webhook at the final endpoint.
 *  - Optional HMAC-SHA256 signing: when webhookSecret is set, requests carry
 *    `x-webhook-timestamp` (unix seconds) and
 *    `x-webhook-signature: sha256=<hex HMAC of "<timestamp>.<body>">`.
 *    Receivers should verify the signature and reject stale timestamps.
 *
 * Returns { skipped: true } when nothing changed or failed,
 * { delivered: true, statusCode }
 * on 2xx; throws on validation failure, 3xx, or >= 400.
 * opts.fetchImpl / opts.allowPrivate are test hooks.
 */
export async function sendWebhook({ webhookUrl, webhookSecret = null, summary, log = console, fetchImpl = undiciFetch, allowPrivate = false }) {
    const changedItems = summary.items.filter((i) => i.changed);
    if (!changedItems.length && summary.failed === 0) {
        log.info?.('Webhook skipped: no changes or failures.');
        return { skipped: true };
    }

    const validation = await validatePublicUrl(webhookUrl, { allowPrivate });
    if (!validation.ok) throw new Error(`webhook URL rejected: ${validation.reason}`);

    const payload = {
        event: 'website-change-monitor.run',
        runId: summary.runId ?? null,
        finishedAt: new Date().toISOString(),
        totalUrls: summary.totalUrls,
        changed: summary.changed,
        unchanged: summary.unchanged,
        baselineCreated: summary.baselineCreated,
        failed: summary.failed,
        chargedPageChecks: summary.chargedPageChecks ?? null,
        chargedScreenshots: summary.chargedScreenshots ?? null,
        receiptPushFailures: summary.receiptPushFailures ?? null,
        baselineWriteFailures: summary.baselineWriteFailures ?? null,
        changes: changedItems.map((i) => ({
            url: i.url,
            finalUrl: i.finalUrl,
            addedCount: i.addedCount,
            removedCount: i.removedCount,
            addedLines: i.addedLines.slice(0, 20),
            removedLines: i.removedLines.slice(0, 20),
            screenshotKey: i.screenshotKey,
            // Actual charges for this URL (not just eligibility).
            chargedEvents: i.chargedEvents ?? [],
            screenshotCharged: (i.chargedEvents ?? []).includes('page-screenshot'),
            chargeError: i.chargeError ?? null,
            baselineError: i.baselineError ?? null,
        })),
        failures: summary.items
            .filter((i) => !['baseline_created', 'unchanged', 'changed'].includes(i.status))
            .map((i) => ({
                url: i.url,
                status: i.status,
                error: i.error ?? null,
                chargedEvents: i.chargedEvents ?? [],
                chargeError: i.chargeError ?? null,
                baselineError: i.baselineError ?? null,
            })),
    };
    const body = JSON.stringify(payload);
    const headers = { 'content-type': 'application/json' };
    if (webhookSecret) {
        const timestamp = Math.floor(Date.now() / 1000).toString();
        const signature = createHmac('sha256', webhookSecret)
            .update(`${timestamp}.${body}`)
            .digest('hex');
        headers['x-webhook-timestamp'] = timestamp;
        headers['x-webhook-signature'] = `sha256=${signature}`;
    }

    const dispatcher = validation.addresses?.length
        ? createPinnedDispatcher(validation.url.hostname, validation.addresses)
        : undefined;
    try {
        const response = await fetchImpl(validation.url, {
            method: 'POST',
            redirect: 'manual',
            signal: AbortSignal.timeout(15000),
            dispatcher,
            headers,
            body,
        });
        await response.body?.cancel().catch(() => {});
        if (response.status >= 300 && response.status < 400) {
            throw new Error(`webhook responded HTTP ${response.status} redirect (not followed; use the final endpoint URL)`);
        }
        if (response.status >= 400) throw new Error(`webhook responded HTTP ${response.status}`);
        return { delivered: true, statusCode: response.status };
    } finally {
        await dispatcher?.close().catch(() => {});
    }
}
