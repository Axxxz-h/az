import { Actor, log } from 'apify';
import { runMonitor } from './lib/monitor.js';
import { closeScreenshotBrowser, takeScreenshot } from './lib/screenshot.js';
import { sendWebhook } from './lib/webhook.js';

export const DEFAULT_BASELINE_STORE = 'bulk-website-change-monitor-baselines-v1';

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
    const storeName = input.baselineStoreName || DEFAULT_BASELINE_STORE;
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
            // Stable per-run id so charge idempotency keys are reproducible
            // on retry within the run (never timestamp-based).
            runId: Actor.getEnv().actorRunId || undefined,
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
    // NOTE: single fixed key — concurrent/overlapping schedules sharing this
    // store overwrite each other's summary (last writer wins). Baselines are
    // per-URL keys but also have no locking: do not overlap schedules that
    // monitor the same URLs with the same store. See README/DEPLOY.md.
    await kvStore.setValue('LAST_RUN_SUMMARY', { ...summaryCounts, finishedAt: new Date().toISOString() });

    if (input.webhookUrl) {
        await sendWebhook({
            webhookUrl: input.webhookUrl,
            webhookSecret: input.webhookSecret || null,
            summary,
            log,
        }).catch((err) => log.warning(`Webhook delivery failed: ${err?.message || err}`));
    }
} finally {
    await closeScreenshotBrowser();
    await Actor.exit();
}
