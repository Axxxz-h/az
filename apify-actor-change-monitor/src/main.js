import { Actor, log } from 'apify';
import { runMonitor } from './lib/monitor.js';
import { takeScreenshot } from './lib/screenshot.js';
import { validatePublicUrl } from './lib/ssrf.js';

await Actor.init();

try {
    const input = (await Actor.getInput()) ?? {};
    const urls = (input.urls ?? []).map((u) => (typeof u === 'string' ? u : u?.url)).filter(Boolean);
    if (!urls.length) {
        throw new Error('Input "urls" must contain at least one URL.');
    }

    // Named key-value store in the runner's account: persists baselines
    // across scheduled runs of this Actor for that user. Each user's
    // baselines live in their own account storage.
    const storeName = input.baselineStoreName || 'change-monitor-baselines';
    const kvStore = await Actor.openKeyValueStore(storeName);
    const store = {
        get: (key) => kvStore.getValue(key),
        set: (key, value) => kvStore.setValue(key, value),
    };

    const summary = await runMonitor(
        {
            urls,
            selector: input.selector || null,
            ignoreSelectors: input.ignoreSelectors ?? [],
            keywords: input.keywords ?? [],
            takeScreenshots: Boolean(input.takeScreenshots),
            resetBaselines: Boolean(input.resetBaselines),
            maxConcurrency: input.maxConcurrency ?? 5,
        },
        {
            store,
            log,
            pushItem: (item) => Actor.pushData(item),
            charge: async (eventName, idempotencyKey) => {
                const result = await Actor.charge({ eventName, count: 1, idempotencyKey });
                return {
                    chargedCount: result?.chargedCount ?? 0,
                    eventChargeLimitReached: Boolean(result?.eventChargeLimitReached),
                };
            },
            takeScreenshot: (url) => takeScreenshot(url, {
                storeBinary: (key, buffer) => kvStore.setValue(key, buffer, { contentType: 'image/png' }),
            }),
        },
    );

    const { items, ...summaryCounts } = summary;
    log.info('Run summary', summaryCounts);
    await kvStore.setValue('LAST_RUN_SUMMARY', { ...summaryCounts, finishedAt: new Date().toISOString() });

    if (input.webhookUrl) {
        await sendWebhook(input.webhookUrl, summary).catch((err) =>
            log.warning(`Webhook delivery failed: ${err?.message || err}`));
    }
} finally {
    await Actor.exit();
}

async function sendWebhook(webhookUrl, summary) {
    const validation = await validatePublicUrl(webhookUrl);
    if (!validation.ok) throw new Error(`webhook URL rejected: ${validation.reason}`);
    const changedItems = summary.items.filter((i) => i.changed);
    // Only notify when something changed or failed, to avoid webhook spam
    // on every scheduled run. Documented in README.
    if (!changedItems.length && summary.failed === 0) {
        log.info('Webhook skipped: no changes or failures.');
        return;
    }
    const payload = {
        event: 'website-change-monitor.run',
        finishedAt: new Date().toISOString(),
        totalUrls: summary.totalUrls,
        changed: summary.changed,
        unchanged: summary.unchanged,
        baselineCreated: summary.baselineCreated,
        failed: summary.failed,
        changes: changedItems.map((i) => ({
            url: i.url,
            finalUrl: i.finalUrl,
            addedCount: i.addedCount,
            removedCount: i.removedCount,
            addedLines: i.addedLines.slice(0, 20),
            removedLines: i.removedLines.slice(0, 20),
            screenshotKey: i.screenshotKey,
        })),
        failures: summary.items
            .filter((i) => !['baseline_created', 'unchanged', 'changed'].includes(i.status))
            .map((i) => ({ url: i.url, status: i.status, error: i.error ?? null })),
    };
    const response = await fetch(validation.url, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(15000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
    });
    if (response.status >= 400) throw new Error(`webhook responded HTTP ${response.status}`);
}
