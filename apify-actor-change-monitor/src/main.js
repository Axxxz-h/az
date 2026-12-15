import { Actor, log } from 'apify';
import { runMonitor } from './lib/monitor.js';
import { closeScreenshotBrowser, takeScreenshot } from './lib/screenshot.js';
import { sendWebhook } from './lib/webhook.js';

export const DEFAULT_BASELINE_STORE = 'bulk-website-change-monitor-baselines-v1';

await Actor.init();

let runFailure = null;
try {
    const input = (await Actor.getInput()) ?? {};
    // Entries pass through untouched (strings or { url, selector?,
    // ignoreSelectors?, keywords? }); runMonitor resolves per-URL overrides
    // against the run-level defaults below.
    const urls = (input.urls ?? []).filter((u) =>
        (typeof u === 'string' && u.trim()) || (typeof u?.url === 'string' && u.url.trim()));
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

    let summary;
    try {
        summary = await runMonitor(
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
            // Return the SDK ChargeResult: runMonitor interprets it to
            // detect items trimmed by the synthetic dataset-item event.
            pushItem: (item) => Actor.pushData(item),
            charge: async (eventName, idempotencyKey) => {
                const result = await Actor.charge({ eventName, count: 1, idempotencyKey });
                return {
                    chargedCount: result?.chargedCount ?? 0,
                    eventChargeLimitReached: Boolean(result?.eventChargeLimitReached),
                };
            },
            takeScreenshot: (url, opts = {}) => takeScreenshot(url, {
                storeBinary: (key, buffer) => kvStore.setValue(key, buffer, { contentType: 'image/png' }),
                keyUrl: opts.keyUrl,
                config: opts.config,
            }),
        },
        );
    } catch (err) {
        // Baseline write failure after report+charge: runMonitor throws
        // with the summary attached. Persist summary + webhook as usual,
        // then fail the run visibly below instead of ending normally.
        if (!err?.summary) throw err;
        summary = err.summary;
        runFailure = err;
        log.error(`Run failed: ${err.message}`);
    }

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
    if (runFailure) {
        await Actor.fail(runFailure.message);
    } else {
        await Actor.exit();
    }
}
