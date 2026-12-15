import { createHash, randomUUID } from 'node:crypto';
import { fetchPage } from './fetchPage.js';
import { EXTRACTOR_VERSION, htmlToMarkdown, normalizePlainText, validateSelectors } from './extract.js';
import { contentHash, diffLines } from './diff.js';
import { PRICING } from './pricing.js';

export const MAX_URLS_PER_RUN = 100;
const MAX_BASELINE_BYTES = 256 * 1024;

/**
 * Baseline identity: URL + full extraction config + extraction mode +
 * final URL + extractor version, so changing selector, ignore selectors,
 * or keywords (or upgrading the extractor) starts a fresh baseline instead
 * of diffing incompatible text. Mode ('html' | 'plain') and finalUrl are
 * included so a redirect-target or content-type switch starts a fresh
 * baseline instead of reporting a false change. They are null when the
 * key is computed before fetching (entry dedupe identity only).
 */
export function baselineKey(url, {
    selector = null,
    ignoreSelectors = [],
    keywords = [],
    mode = null,
    finalUrl = null,
    extractorVersion = EXTRACTOR_VERSION,
} = {}) {
    const fingerprint = JSON.stringify({
        url,
        selector,
        ignoreSelectors: [...ignoreSelectors].sort(),
        keywords: [...keywords].sort(),
        mode,
        finalUrl,
        extractorVersion,
    });
    return `baseline-${createHash('sha256').update(fingerprint).digest('hex')}`;
}

/**
 * Resolve input URL entries against the run-level extraction defaults.
 *
 * Each entry is either a URL string or an object:
 *   { url, selector?, ignoreSelectors?, keywords? }
 * A field absent (or undefined) inherits the run-level default. An explicit
 * empty array overrides ignoreSelectors/keywords to none; an explicit null
 * or empty/whitespace-only selector overrides to no selector (whole page).
 * Non-array ignoreSelectors/keywords values are ignored (inherit), matching
 * the documented input types. The returned effective config is what feeds
 * extraction and the baselineKey fingerprint, so entries whose effective
 * config differs never share a baseline.
 */
export function resolveUrlEntries(urls, defaults = {}) {
    const normalizeSelector = (value) =>
        (typeof value === 'string' && value.trim() ? value.trim() : null);
    const normalizeList = (value, fallback) =>
        (Array.isArray(value) ? [...value] : [...fallback]);
    const runDefaults = {
        selector: normalizeSelector(defaults.selector ?? null),
        ignoreSelectors: normalizeList(defaults.ignoreSelectors, []),
        keywords: normalizeList(defaults.keywords, []),
    };
    const entries = [];
    for (const raw of urls ?? []) {
        const obj = typeof raw === 'string' ? { url: raw } : raw;
        const url = typeof obj?.url === 'string' ? obj.url.trim() : '';
        if (!url) continue;
        const has = (field) => Object.prototype.hasOwnProperty.call(obj, field) && obj[field] !== undefined;
        entries.push({
            url,
            selector: has('selector') ? normalizeSelector(obj.selector) : runDefaults.selector,
            ignoreSelectors: has('ignoreSelectors')
                ? normalizeList(obj.ignoreSelectors, runDefaults.ignoreSelectors)
                : [...runDefaults.ignoreSelectors],
            keywords: has('keywords')
                ? normalizeList(obj.keywords, runDefaults.keywords)
                : [...runDefaults.keywords],
        });
    }
    return entries;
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
 * Interpret an Actor.pushData() result (ChargeResult shape from the Apify
 * SDK). When the synthetic apify-default-dataset-item event is still
 * configured and the run budget cannot cover it, the SDK trims the item
 * instead of pushing it and returns
 * { eventChargeLimitReached: true, chargedCount: 0 } without throwing.
 * That must be treated as a push failure: the item is not in the dataset,
 * so charging the page check or advancing the baseline would bill for a
 * report the user never received.
 *
 * Pushed (ok) shapes:
 *  - null/undefined (legacy/local pushItem with no result)
 *  - { eventChargeLimitReached: false, chargedCount: 0 } — pushed, no
 *    synthetic event configured (the intended configuration)
 *  - { eventChargeLimitReached: true, chargedCount: >=1 } — pushed and
 *    the synthetic event was charged; budget now exhausted
 * Not pushed:
 *  - { eventChargeLimitReached: true, chargedCount: 0 } — trimmed
 *  - explicit pushedCount/itemsPushed of 0, pushed: false, or trimmed: true
 */
export function interpretPushResult(result) {
    if (!result || typeof result !== 'object') return { ok: true };
    if (result.trimmed === true || result.pushed === false
        || result.pushedCount === 0 || result.itemsPushed === 0) {
        return { ok: false, reason: 'dataset_push_trimmed' };
    }
    if (result.eventChargeLimitReached === true && !(result.chargedCount > 0)) {
        return { ok: false, reason: 'dataset_push_trimmed_charge_limit' };
    }
    return { ok: true };
}

/**
 * Core monitor logic with injected dependencies, so it runs identically
 * on Apify and in local tests.
 *
 * input.urls entries are URL strings or { url, selector?, ignoreSelectors?,
 * keywords? } objects; per-entry fields override the run-level selector /
 * ignoreSelectors / keywords defaults for that URL only (see
 * resolveUrlEntries). Extraction and the baseline fingerprint both use the
 * effective per-URL config.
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
 * Note: because push precedes charge, the pushed check item's
 * chargedEvents is still empty. Each check item therefore carries
 * chargeable / chargeableReason (and screenshotChargeable /
 * screenshotChargeableReason), decided deterministically before the push:
 * chargeable=true means the check succeeded and is billable as one
 * page-check event, chargeable=false means it failed or was skipped and
 * is never billed. That is eligibility, not proof of payment. Proof is
 * the second dataset item pushed after charging for every successful
 * check: { type: 'billing_receipt', url, status, chargedEvents (actual),
 * chargeError, chargeLimitReached, screenshotCharged, baselineError }.
 * A receipt push failure is counted in summary.receiptPushFailures and
 * logged as an error, never swallowed. The run's chargedEventCounts and
 * the summary's chargedPageChecks / chargedScreenshots (charges that
 * actually went through) remain the aggregate billing record.
 *
 * Push results are interpreted (interpretPushResult): if the SDK trims
 * the item because the synthetic apify-default-dataset-item event cannot
 * be covered by the run budget, that is a push failure — no page-check
 * charge, no baseline advance.
 *
 * A baseline write failure after report+charge fails the whole run:
 * runMonitor throws (error.summary carries the summary, with
 * baselineWriteFailures / runFailed set) so the failure is visible
 * instead of the run ending normally with a stale baseline that will
 * re-report and re-charge the same change next run.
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

    // Effective per-URL config (run-level defaults + per-entry overrides).
    // Identical URL + identical effective config dedupes to one check, as
    // plain duplicate URLs did before; the same URL under two different
    // configs is two checks with two baselines.
    const resolved = resolveUrlEntries(urls, { selector, ignoreSelectors, keywords });
    const seen = new Set();
    const uniqueEntries = resolved.filter((entry) => {
        const identity = baselineKey(entry.url, entry);
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
    });
    const truncated = uniqueEntries.length > MAX_URLS_PER_RUN;
    const queue = uniqueEntries.slice(0, MAX_URLS_PER_RUN);
    if (truncated) log.warning?.(`Input had ${uniqueEntries.length} URL entries; only first ${MAX_URLS_PER_RUN} checked.`);

    const summary = {
        runId,
        totalUrls: queue.length,
        truncatedInput: truncated,
        baselineCreated: 0,
        unchanged: 0,
        changed: 0,
        failed: 0,
        pushFailures: 0,
        receiptPushFailures: 0,
        receiptsPushed: 0,
        baselineWriteFailures: 0,
        runFailed: false,
        screenshotsTaken: 0,
        chargedPageChecks: 0,
        chargedScreenshots: 0,
        chargeLimitReached: false,
        items: [],
    };

    let cursor = 0;
    let chargeLimitReached = false;
    const parsedConcurrency = Number(maxConcurrency);
    const concurrency = Number.isFinite(parsedConcurrency)
        ? Math.min(10, Math.max(1, Math.floor(parsedConcurrency)))
        : 5;
    const logError = (msg) => (log.error ? log.error(msg) : log.warning?.(msg));

    // Returns { item, pushed } — pushed=true when checkOne already pushed
    // the item as part of the push -> charge -> advance-baseline sequence.
    async function checkOne(entry) {
        const { url, selector, ignoreSelectors, keywords } = entry;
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

        // Validate the effective extraction config before fetching: a typo'd
        // selector must be reported as a config error, never silently
        // ignored (which would monitor the wrong scope and still charge)
        // and never charged.
        const configProblems = validateSelectors({ selector, ignoreSelectors });
        if (keywords.some((k) => typeof k !== 'string')) {
            configProblems.push('keywords must be an array of strings');
        }
        if (configProblems.length) {
            return {
                item: {
                    ...base,
                    status: 'invalid_selector',
                    finalUrl: url,
                    statusCode: null,
                    error: configProblems.join('; '),
                    changed: false,
                    chargeableReason: 'Not charged: invalid selector configuration; only successful checks are billed.',
                },
                pushed: false,
            };
        }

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
        if (!isHtml && selector) {
            // A CSS selector cannot match a plain-text response; reporting
            // success would diff unscoped text against a scoped baseline.
            return {
                item: {
                    ...base,
                    status: 'selector_not_found',
                    finalUrl: fetched.finalUrl,
                    statusCode: fetched.statusCode,
                    error: `CSS selector configured (${selector}) but response is not HTML`,
                    changed: false,
                    chargeableReason: 'Not charged: selector cannot match a plain-text response; only successful checks are billed.',
                },
                pushed: false,
            };
        }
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
        const key = baselineKey(url, {
            selector, ignoreSelectors, keywords,
            mode: isHtml ? 'html' : 'plain', finalUrl: fetched.finalUrl,
        });
        // Run-stable idempotency key (no timestamp): a retried charge call
        // within this run reproduces the same key, so it cannot
        // double-charge. Keyed on the baseline identity (URL + effective
        // config), so the same URL checked under two configs in one run
        // still charges as two distinct checks.
        const idempotencyKey = (eventName) =>
            `${runId}:${createHash('sha256').update(key).digest('hex').slice(0, 16)}:${eventName}`;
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
                const shot = await takeScreenshot(fetched.finalUrl, {
                    keyUrl: url,
                    config: { selector, ignoreSelectors, keywords },
                });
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

        // After charging, push a billing receipt so the actual charge
        // outcome is provable per URL in the dataset (the check item was
        // pushed before charging and only states eligibility). Receipt
        // push failure is surfaced in the summary and log, not swallowed.
        const pushReceipt = async () => {
            const receipt = {
                type: 'billing_receipt',
                url,
                status,
                checkedAt,
                finalUrl: item.finalUrl,
                chargedEvents: [...item.chargedEvents],
                chargeError: item.chargeError ?? null,
                chargeLimitReached: Boolean(item.chargeLimitReached),
                screenshotCharged: item.chargedEvents.includes(PRICING.pageScreenshot.eventName),
                baselineError: item.baselineError ?? null,
            };
            try {
                const result = await pushItem(receipt);
                const verdict = interpretPushResult(result);
                if (!verdict.ok) throw new Error(verdict.reason);
                summary.receiptsPushed++;
            } catch (err) {
                item.receiptPushError = String(err?.message || err);
                summary.receiptPushFailures++;
                logError(`billing receipt push failed for ${url}: ${item.receiptPushError}`);
            }
        };

        // 1) Push first. On failure (including SDK trimming the item when
        //    the synthetic dataset-item event cannot be covered): no
        //    charge, no baseline advance, failure surfaced, not swallowed.
        try {
            const result = await pushItem(item);
            const verdict = interpretPushResult(result);
            if (!verdict.ok) throw new Error(verdict.reason);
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
                idempotencyKey(PRICING.pageCheck.eventName),
            );
        } catch (err) {
            item.chargeError = String(err?.message || err);
            log.warning?.(`Charge failed for ${url}: ${item.chargeError} (baseline not advanced)`);
            await pushReceipt();
            return { item, pushed: true };
        }
        if (checkCharge?.chargedCount > 0) item.chargedEvents.push(PRICING.pageCheck.eventName);
        const checkLimitReached = Boolean(checkCharge?.eventChargeLimitReached);
        if (checkLimitReached) {
            chargeLimitReached = true;
            item.chargeLimitReached = true;
            if (!(checkCharge?.chargedCount > 0)) {
                await pushReceipt();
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
                    idempotencyKey(PRICING.pageScreenshot.eventName),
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
            // Already reported and charged; a failed baseline write means
            // the same change will re-report and re-charge next run. That
            // must fail the run visibly (see end of runMonitor), not end
            // normally.
            item.baselineError = String(err?.message || err);
            summary.baselineWriteFailures++;
            logError(`Baseline write failed for ${url}: ${item.baselineError} (run will fail)`);
        }

        await pushReceipt();
        return { item, pushed: true };
    }

    const indexedItems = [];

    async function worker() {
        while (cursor < queue.length) {
            const index = cursor++;
            const entry = queue[index];
            const { url } = entry;
            let item;
            let pushed = false;
            try {
                ({ item, pushed } = await checkOne(entry));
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
                // failures (including SDK trimming) are surfaced, not swallowed.
                try {
                    const result = await pushItem(item);
                    const verdict = interpretPushResult(result);
                    if (!verdict.ok) throw new Error(verdict.reason);
                } catch (err) {
                    item.pushError = String(err?.message || err);
                    summary.pushFailures++;
                    log.warning?.(`pushData failed for ${url}: ${item.pushError}`);
                }
            }
            indexedItems.push({ index, item });
            if (item.status === 'baseline_created') summary.baselineCreated++;
            else if (item.status === 'unchanged') summary.unchanged++;
            else if (item.status === 'changed') summary.changed++;
            else if (item.status !== 'skipped_charge_limit') summary.failed++;
        }
    }

    const workers = Array.from(
        { length: Math.max(1, Math.min(concurrency, queue.length || 1)) },
        () => worker(),
    );
    await Promise.all(workers);
    summary.chargeLimitReached = chargeLimitReached;
    // Stable output order = input order (the same URL may appear more than
    // once under different per-URL configs, so order by queue index).
    summary.items = indexedItems.sort((a, b) => a.index - b.index).map(({ item }) => item);
    // Count only charges that actually went through (chargedCount > 0),
    // as opposed to chargeable items whose charge the limit stopped.
    summary.chargedPageChecks = summary.items
        .filter((i) => i.chargedEvents.includes(PRICING.pageCheck.eventName)).length;
    summary.chargedScreenshots = summary.items
        .filter((i) => i.chargedEvents.includes(PRICING.pageScreenshot.eventName)).length;
    if (summary.baselineWriteFailures > 0) {
        summary.runFailed = true;
        const err = new Error(
            `Baseline write failed for ${summary.baselineWriteFailures} URL(s) after report+charge; `
            + 'the affected change(s) will re-report next run. Failing the run so this is not silent.',
        );
        err.summary = summary;
        throw err;
    }
    return summary;
}
