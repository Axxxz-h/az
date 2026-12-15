import { createHash, randomUUID } from 'node:crypto';
import { fetchPage } from './fetchPage.js';
import { EXTRACTOR_VERSION, htmlToMarkdown, normalizePlainText } from './extract.js';
import { contentHash, diffLines } from './diff.js';
import { PRICING } from './pricing.js';

export const MAX_URLS_PER_RUN = 100;
const MAX_BASELINE_BYTES = 256 * 1024;

/**
 * Baseline identity: URL + full extraction config + extractor version, so
 * changing selector, ignore selectors, or keywords (or upgrading the
 * extractor) starts a fresh baseline instead of diffing incompatible text.
 */
export function baselineKey(url, {
    selector = null,
    ignoreSelectors = [],
    keywords = [],
    extractorVersion = EXTRACTOR_VERSION,
} = {}) {
    const fingerprint = JSON.stringify({
        url,
        selector,
        ignoreSelectors: [...ignoreSelectors].sort(),
        keywords: [...keywords].sort(),
        extractorVersion,
    });
    return `baseline-${createHash('sha256').update(fingerprint).digest('hex')}`;
}

/** Truncate to at most maxBytes of UTF-8 (never splits a code point). */
export function truncateToBytes(text, maxBytes) {
    const buf = Buffer.from(text, 'utf8');
    if (buf.length <= maxBytes) return { text, truncated: false };
    // toString replaces a split trailing sequence with U+FFFD; drop it.
    const sliced = buf.subarray(0, maxBytes).toString('utf8').replace(/�$/, '');
    return { text: sliced, truncated: true };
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
 *  - runId: stable id for this run (idempotency keys); generated if absent
 *  - fetchImpl / allowPrivate: test hooks
 *
 * Ordering guarantee (billing/baseline safety): for a successful check the
 * dataset item is pushed first, then the page-check event is charged, and
 * only then is the baseline advanced. Consequences:
 *  - push failure: no charge, baseline untouched, failure surfaced on the
 *    item (pushError) and in summary.pushFailures — never swallowed.
 *  - charge limit reached: baseline NOT advanced, so the change re-reports
 *    next run. We undercharge rather than lose a change.
 *  - charge throws: baseline NOT advanced, error surfaced (chargeError).
 * Blocked, errored, invalid, or SSRF-rejected URLs are reported but never
 * charged, and their baselines are preserved. Screenshots are charged only
 * after the image is stored and the check charge succeeded.
 *
 * Note: because push precedes charge, the pushed dataset item's
 * chargedEvents is still empty; the in-memory summary item (and webhook)
 * carries the final chargedEvents. Verify billing via the run's
 * chargedEventCounts, not the dataset field. Each item therefore also
 * carries chargeable / chargeableReason (and screenshotChargeable /
 * screenshotChargeableReason), decided deterministically before the push:
 * chargeable=true means the check succeeded and is billable as one
 * page-check event, chargeable=false means it failed or was skipped and
 * is never billed. It states eligibility, not proof of payment — if the
 * run charge limit stops the actual charge, chargedEventCounts (and the
 * summary's chargedPageChecks / chargedScreenshots, which count only
 * charges that actually went through) remain the billing record.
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
    const runId = deps.runId || input.runId || randomUUID();

    const uniqueUrls = [...new Set(urls.map((u) => String(u).trim()).filter(Boolean))];
    const truncated = uniqueUrls.length > MAX_URLS_PER_RUN;
    const queue = uniqueUrls.slice(0, MAX_URLS_PER_RUN);
    if (truncated) log.warning?.(`Input had ${uniqueUrls.length} URLs; only first ${MAX_URLS_PER_RUN} checked.`);

    const summary = {
        runId,
        totalUrls: queue.length,
        truncatedInput: truncated,
        baselineCreated: 0,
        unchanged: 0,
        changed: 0,
        failed: 0,
        pushFailures: 0,
        screenshotsTaken: 0,
        chargedPageChecks: 0,
        chargedScreenshots: 0,
        chargeLimitReached: false,
        items: [],
    };

    let cursor = 0;
    let chargeLimitReached = false;

    // Run-level stable idempotency key: a retried charge call within this
    // run reproduces the same key (no timestamp), so it cannot double-charge.
    const idempotencyKey = (url, eventName) =>
        `${runId}:${createHash('sha256').update(url).digest('hex').slice(0, 16)}:${eventName}`;

    // Returns { item, pushed } — pushed=true when checkOne already pushed
    // the item as part of the push -> charge -> advance-baseline sequence.
    async function checkOne(url) {
        const checkedAt = new Date().toISOString();
        const base = {
            url,
            checkedAt,
            chargedEvents: [],
            chargeable: false,
            chargeableReason: 'Not charged: check did not succeed.',
            screenshotChargeable: false,
            screenshotChargeableReason: 'Not charged: no screenshot was stored.',
        };

        if (chargeLimitReached) {
            return {
                item: {
                    ...base,
                    status: 'skipped_charge_limit',
                    changed: false,
                    chargeableReason: 'Not charged: skipped because the run charge limit was already reached.',
                },
                pushed: false,
            };
        }

        const fetched = await fetchPage(url, {
            allowPrivate: deps.allowPrivate ?? false,
            fetchImpl: deps.fetchImpl,
        });
        if (fetched.outcome !== 'ok') {
            // Failure-not-charged: report, keep old baseline untouched.
            return {
                item: {
                    ...base,
                    status: fetched.outcome,
                    finalUrl: fetched.finalUrl ?? url,
                    statusCode: fetched.statusCode ?? null,
                    error: fetched.error ?? fetched.outcome,
                    changed: false,
                    chargeableReason: `Not charged: check failed with status "${fetched.outcome}"; only successful checks are billed.`,
                },
                pushed: false,
            };
        }

        const isHtml = /html/i.test(fetched.contentType) || /^\s*</.test(fetched.body);
        const extracted = isHtml
            ? htmlToMarkdown(fetched.body, { selector, ignoreSelectors, keywords, baseUrl: fetched.finalUrl })
            : normalizePlainText(fetched.body, { keywords });

        if (selector && !extracted.selectorMatched) {
            return {
                item: {
                    ...base,
                    status: 'selector_not_found',
                    finalUrl: fetched.finalUrl,
                    statusCode: fetched.statusCode,
                    error: `CSS selector matched nothing: ${selector}`,
                    changed: false,
                    chargeableReason: 'Not charged: selector matched nothing; only successful checks are billed.',
                },
                pushed: false,
            };
        }

        const markdown = extracted.markdown;
        const hash = contentHash(markdown);
        const key = baselineKey(url, { selector, ignoreSelectors, keywords });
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
            chargeable: true,
            chargeableReason: `Billable: successful check (${status}) is charged as one page-check event. Actual billing is recorded in the run chargedEventCounts.`,
        };

        // Screenshot before push so the item can reference the stored image;
        // charged only on success, after the check charge below succeeds.
        let screenshotOk = false;
        if (takeScreenshots && takeScreenshot) {
            try {
                const shot = await takeScreenshot(fetched.finalUrl);
                if (shot?.key) {
                    item.screenshotKey = shot.key;
                    item.screenshotChargeable = true;
                    item.screenshotChargeableReason = 'Billable: screenshot captured and stored, charged as one page-screenshot event after the page check. Actual billing is recorded in the run chargedEventCounts.';
                    screenshotOk = true;
                } else {
                    item.screenshotError = shot?.error ?? 'screenshot_failed';
                    item.screenshotChargeableReason = 'Not charged: screenshot was not stored.';
                }
            } catch (err) {
                item.screenshotError = String(err?.message || err);
                item.screenshotChargeableReason = 'Not charged: screenshot was not stored.';
            }
        }

        // 1) Push first. On failure: no charge, no baseline advance, and the
        //    failure is surfaced instead of swallowed.
        try {
            await pushItem(item);
        } catch (err) {
            item.pushError = String(err?.message || err);
            summary.pushFailures++;
            log.warning?.(`pushData failed for ${url}: ${item.pushError} (not charged, baseline not advanced)`);
            return { item, pushed: true };
        }

        // 2) Charge the page check. Charge error, or limit reached with
        //    nothing charged: baseline stays put so the change re-reports
        //    next run (undercharge, never lose a change). But if the check
        //    WAS charged and the limit was also reached, the report is paid
        //    for: advance the baseline (below) and stop the queue, instead
        //    of re-reporting and re-charging the same change next run.
        let checkCharge;
        try {
            checkCharge = await charge(
                PRICING.pageCheck.eventName,
                idempotencyKey(url, PRICING.pageCheck.eventName),
            );
        } catch (err) {
            item.chargeError = String(err?.message || err);
            log.warning?.(`Charge failed for ${url}: ${item.chargeError} (baseline not advanced)`);
            return { item, pushed: true };
        }
        if (checkCharge?.chargedCount > 0) item.chargedEvents.push(PRICING.pageCheck.eventName);
        const checkLimitReached = Boolean(checkCharge?.eventChargeLimitReached);
        if (checkLimitReached) {
            chargeLimitReached = true;
            item.chargeLimitReached = true;
            if (!(checkCharge?.chargedCount > 0)) {
                return { item, pushed: true };
            }
        }

        // Screenshot charge after the check charge. A limit here stops the
        // queue but does not block baseline advance: the check itself was
        // reported and paid for. Skipped when the check already hit the
        // limit: no further charges this run.
        if (screenshotOk && !checkLimitReached) {
            try {
                const shotCharge = await charge(
                    PRICING.pageScreenshot.eventName,
                    idempotencyKey(url, PRICING.pageScreenshot.eventName),
                );
                if (shotCharge?.chargedCount > 0) item.chargedEvents.push(PRICING.pageScreenshot.eventName);
                if (shotCharge?.eventChargeLimitReached) {
                    chargeLimitReached = true;
                    item.chargeLimitReached = true;
                }
                summary.screenshotsTaken += 1;
            } catch (err) {
                item.chargeError = String(err?.message || err);
                log.warning?.(`Screenshot charge failed for ${url}: ${item.chargeError}`);
            }
        }

        // 3) Only now advance the baseline.
        const { text: baselineMarkdown, truncated: markdownTruncated } =
            truncateToBytes(markdown, MAX_BASELINE_BYTES);
        try {
            await store.set(key, {
                url,
                hash,
                markdown: baselineMarkdown,
                markdownTruncated,
                checkedAt,
                statusCode: fetched.statusCode,
            });
        } catch (err) {
            // Already reported and charged; a failed baseline write means the
            // change may re-report next run. Surface it, don't hide it.
            item.baselineError = String(err?.message || err);
            log.warning?.(`Baseline write failed for ${url}: ${item.baselineError}`);
        }

        return { item, pushed: true };
    }

    async function worker() {
        while (cursor < queue.length) {
            const url = queue[cursor++];
            let item;
            let pushed = false;
            try {
                ({ item, pushed } = await checkOne(url));
            } catch (err) {
                item = {
                    url,
                    checkedAt: new Date().toISOString(),
                    status: 'fetch_error',
                    error: String(err?.message || err),
                    changed: false,
                    chargedEvents: [],
                    chargeable: false,
                    chargeableReason: 'Not charged: check failed with status "fetch_error"; only successful checks are billed.',
                    screenshotChargeable: false,
                    screenshotChargeableReason: 'Not charged: no screenshot was stored.',
                };
            }
            if (!pushed) {
                // Failure/skip items are still reported, never charged. Push
                // failures are surfaced, not swallowed.
                try {
                    await pushItem(item);
                } catch (err) {
                    item.pushError = String(err?.message || err);
                    summary.pushFailures++;
                    log.warning?.(`pushData failed for ${url}: ${item.pushError}`);
                }
            }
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
    // Count only charges that actually went through (chargedCount > 0),
    // as opposed to chargeable items whose charge the limit stopped.
    summary.chargedPageChecks = summary.items
        .filter((i) => i.chargedEvents.includes(PRICING.pageCheck.eventName)).length;
    summary.chargedScreenshots = summary.items
        .filter((i) => i.chargedEvents.includes(PRICING.pageScreenshot.eventName)).length;
    // Stable output order = input order.
    summary.items.sort((a, b) => queue.indexOf(a.url) - queue.indexOf(b.url));
    return summary;
}
