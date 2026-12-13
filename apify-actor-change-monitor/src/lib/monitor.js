import { createHash } from 'node:crypto';
import { fetchPage } from './fetchPage.js';
import { htmlToMarkdown, normalizePlainText } from './extract.js';
import { contentHash, diffLines } from './diff.js';
import { PRICING } from './pricing.js';

export const MAX_URLS_PER_RUN = 100;
const MAX_BASELINE_BYTES = 256 * 1024;

/** Baseline identity: URL + extraction config, so changing selector/keywords starts a fresh baseline. */
export function baselineKey(url, { selector = null, keywords = [] } = {}) {
    const fingerprint = JSON.stringify({ url, selector, keywords: [...keywords].sort() });
    return `baseline-${createHash('sha256').update(fingerprint).digest('hex')}`;
}

/**
 * Core monitor logic with injected dependencies, so it runs identically
 * on Apify and in local tests.
 *
 * deps:
 *  - store: { get(key) -> value|null, set(key, value, opts?) }
 *  - charge(eventName, idempotencyKey) -> { chargedCount, eventChargeLimitReached }
 *  - pushItem(item)
 *  - takeScreenshot(url) -> { key } | { error }   (optional)
 *  - fetchImpl / allowPrivate: test hooks
 *
 * Charging policy (the product promise): a page-check event is charged
 * only after a successful fetch + extraction + dataset push. Blocked,
 * errored, invalid, or SSRF-rejected URLs are reported but never charged.
 * Screenshots are charged only after the image is stored.
 */
export async function runMonitor(input, deps) {
    const {
        urls = [],
        selector = null,
        ignoreSelectors = [],
        keywords = [],
        takeScreenshots = false,
        resetBaselines = false,
        maxConcurrency = 5,
    } = input;
    const { store, charge, pushItem, takeScreenshot = null, log = console } = deps;

    const uniqueUrls = [...new Set(urls.map((u) => String(u).trim()).filter(Boolean))];
    const truncated = uniqueUrls.length > MAX_URLS_PER_RUN;
    const queue = uniqueUrls.slice(0, MAX_URLS_PER_RUN);
    if (truncated) log.warning?.(`Input had ${uniqueUrls.length} URLs; only first ${MAX_URLS_PER_RUN} checked.`);

    const summary = {
        totalUrls: queue.length,
        truncatedInput: truncated,
        baselineCreated: 0,
        unchanged: 0,
        changed: 0,
        failed: 0,
        screenshotsTaken: 0,
        chargeLimitReached: false,
        items: [],
    };

    let cursor = 0;
    let chargeLimitReached = false;

    async function checkOne(url) {
        const checkedAt = new Date().toISOString();
        const base = { url, checkedAt, chargedEvents: [] };

        if (chargeLimitReached) {
            return { ...base, status: 'skipped_charge_limit', changed: false };
        }

        const fetched = await fetchPage(url, {
            allowPrivate: deps.allowPrivate ?? false,
            fetchImpl: deps.fetchImpl,
        });
        if (fetched.outcome !== 'ok') {
            // Failure-not-charged: report, keep old baseline untouched.
            return {
                ...base,
                status: fetched.outcome,
                finalUrl: fetched.finalUrl ?? url,
                statusCode: fetched.statusCode ?? null,
                error: fetched.error ?? fetched.outcome,
                changed: false,
            };
        }

        const isHtml = /html/i.test(fetched.contentType) || /^\s*</.test(fetched.body);
        const extracted = isHtml
            ? htmlToMarkdown(fetched.body, { selector, ignoreSelectors, keywords, baseUrl: fetched.finalUrl })
            : normalizePlainText(fetched.body, { keywords });

        if (selector && !extracted.selectorMatched) {
            return {
                ...base,
                status: 'selector_not_found',
                finalUrl: fetched.finalUrl,
                statusCode: fetched.statusCode,
                error: `CSS selector matched nothing: ${selector}`,
                changed: false,
            };
        }

        const markdown = extracted.markdown;
        const hash = contentHash(markdown);
        const key = baselineKey(url, { selector, keywords });
        const previous = resetBaselines ? null : await store.get(key);

        let status;
        let diff = { changed: false, addedLines: [], removedLines: [], addedCount: 0, removedCount: 0, truncated: false };
        if (!previous) {
            status = 'baseline_created';
        } else if (previous.hash === hash) {
            status = 'unchanged';
        } else {
            diff = diffLines(previous.markdown ?? '', markdown);
            status = diff.changed ? 'changed' : 'unchanged';
        }

        const item = {
            ...base,
            status,
            finalUrl: fetched.finalUrl,
            statusCode: fetched.statusCode,
            title: extracted.title,
            contentHash: hash,
            previousHash: previous?.hash ?? null,
            previousCheckedAt: previous?.checkedAt ?? null,
            changed: status === 'changed',
            addedLines: diff.addedLines,
            removedLines: diff.removedLines,
            addedCount: diff.addedCount,
            removedCount: diff.removedCount,
            diffTruncated: diff.truncated,
            matchedKeywords: extracted.matchedKeywords,
            screenshotKey: null,
            error: null,
        };

        // Screenshot before push so the item can reference the stored image;
        // charged only on success, after the check charge below succeeds.
        let screenshotOk = false;
        if (takeScreenshots && takeScreenshot) {
            try {
                const shot = await takeScreenshot(fetched.finalUrl);
                if (shot?.key) {
                    item.screenshotKey = shot.key;
                    screenshotOk = true;
                } else {
                    item.screenshotError = shot?.error ?? 'screenshot_failed';
                }
            } catch (err) {
                item.screenshotError = String(err?.message || err);
            }
        }

        // Persist new baseline only after a successful check.
        const baselineValue = {
            url,
            hash,
            markdown: markdown.slice(0, MAX_BASELINE_BYTES),
            markdownTruncated: markdown.length > MAX_BASELINE_BYTES,
            checkedAt,
            statusCode: fetched.statusCode,
        };
        await store.set(key, baselineValue);

        // Charge last, per unit, with an idempotency key a retry reproduces.
        const checkCharge = await charge(PRICING.pageCheck.eventName, `check-${key}-${checkedAt}`);
        if (checkCharge?.chargedCount > 0) item.chargedEvents.push(PRICING.pageCheck.eventName);
        if (checkCharge?.eventChargeLimitReached) chargeLimitReached = true;

        if (screenshotOk && !chargeLimitReached) {
            const shotCharge = await charge(PRICING.pageScreenshot.eventName, `shot-${key}-${checkedAt}`);
            if (shotCharge?.chargedCount > 0) item.chargedEvents.push(PRICING.pageScreenshot.eventName);
            if (shotCharge?.eventChargeLimitReached) chargeLimitReached = true;
            summary.screenshotsTaken += 1;
        }

        return item;
    }

    async function worker() {
        while (cursor < queue.length) {
            const url = queue[cursor++];
            let item;
            try {
                item = await checkOne(url);
            } catch (err) {
                item = {
                    url,
                    checkedAt: new Date().toISOString(),
                    status: 'fetch_error',
                    error: String(err?.message || err),
                    changed: false,
                    chargedEvents: [],
                };
            }
            // Every URL produces exactly one dataset item, charged or not.
            await pushItem(item).catch((err) => log.warning?.(`pushData failed for ${url}: ${err?.message || err}`));
            summary.items.push(item);
            if (item.status === 'baseline_created') summary.baselineCreated++;
            else if (item.status === 'unchanged') summary.unchanged++;
            else if (item.status === 'changed') summary.changed++;
            else if (item.status !== 'skipped_charge_limit') summary.failed++;
        }
    }

    const workers = Array.from(
        { length: Math.max(1, Math.min(maxConcurrency, queue.length || 1)) },
        () => worker(),
    );
    await Promise.all(workers);
    summary.chargeLimitReached = chargeLimitReached;
    // Stable output order = input order.
    summary.items.sort((a, b) => queue.indexOf(a.url) - queue.indexOf(b.url));
    return summary;
}
