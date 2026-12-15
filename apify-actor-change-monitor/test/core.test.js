import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { diffLines, contentHash } from '../src/lib/diff.js';
import { htmlToMarkdown, normalizePlainText } from '../src/lib/extract.js';
import { createPinnedDispatcher, createPinnedLookup, isPrivateOrReservedIp, resolvePublicHost, validatePublicUrl } from '../src/lib/ssrf.js';
import { runMonitor, baselineKey, interpretPushResult, resolveUrlEntries, truncateToBytes } from '../src/lib/monitor.js';
import { createBrowserManager, screenshotKeyFor } from '../src/lib/screenshot.js';
import { detectBlockedPage, fetchPage } from '../src/lib/fetchPage.js';
import { sendWebhook } from '../src/lib/webhook.js';
import { PRICING } from '../src/lib/pricing.js';

test('pricing: launch prices stay in sync with pay_per_event.json', () => {
    assert.equal(PRICING.pageCheck.priceUsd, 0.001); // $1 per 1,000 checks
    assert.equal(PRICING.pageScreenshot.priceUsd, 0.003); // $3 per 1,000 screenshots
    assert.equal(PRICING.aiChangeSummary.priceUsd, 0.005); // phase 2, reserved
    const events = JSON.parse(readFileSync(new URL('../.actor/pay_per_event.json', import.meta.url), 'utf8'));
    const byName = Object.fromEntries(events.flatMap((entry) => Object.entries(entry)));
    assert.equal(byName[PRICING.pageCheck.eventName].eventPriceUsd, PRICING.pageCheck.priceUsd);
    assert.equal(byName[PRICING.pageScreenshot.eventName].eventPriceUsd, PRICING.pageScreenshot.priceUsd);
});

test('diff: identical text is unchanged', () => {
    const d = diffLines('a\nb', 'a\nb');
    assert.equal(d.changed, false);
    assert.equal(d.addedCount + d.removedCount, 0);
});

test('diff: added and removed lines detected', () => {
    const d = diffLines('Price: $10\nIn stock', 'Price: $12\nIn stock\nShips free');
    assert.equal(d.changed, true);
    assert.deepEqual(d.removedLines, ['Price: $10']);
    assert.deepEqual(d.addedLines, ['Price: $12', 'Ships free']);
});

test('diff: empty baseline counts everything as added', () => {
    const d = diffLines('', 'x\ny');
    assert.equal(d.addedCount, 2);
    assert.equal(d.removedCount, 0);
});

test('extract: strips chrome, keeps headings/lists/tables/links', () => {
    const html = `<html><head><title>T</title><script>evil()</script></head><body>
        <nav>Menu noise</nav><main><h1>Pricing</h1><p>Pro plan $20/month</p>
        <ul><li>Feature A</li><li>Feature B</li></ul>
        <table><tr><td>Basic</td><td>$5</td></tr></table>
        <a href="/signup">Sign up</a></main><footer>Footer noise</footer></body></html>`;
    const { markdown, title } = htmlToMarkdown(html, { baseUrl: 'https://example.com/pricing' });
    assert.equal(title, 'T');
    assert.match(markdown, /# Pricing/);
    assert.match(markdown, /Pro plan \$20\/month/);
    assert.match(markdown, /- Feature A/);
    assert.match(markdown, /\| Basic \| \$5 \|/);
    assert.match(markdown, /\[Sign up\]\(https:\/\/example\.com\/signup\)/);
    assert.doesNotMatch(markdown, /Menu noise|Footer noise|evil/);
});

test('extract: selector narrows scope; missing selector reported', () => {
    const html = '<body><div class="a">Alpha</div><div class="b">Beta</div></body>';
    assert.match(htmlToMarkdown(html, { selector: '.b' }).markdown, /Beta/);
    assert.doesNotMatch(htmlToMarkdown(html, { selector: '.b' }).markdown, /Alpha/);
    assert.equal(htmlToMarkdown(html, { selector: '.missing' }).selectorMatched, false);
});

test('extract: keyword filter keeps only matching lines', () => {
    const html = '<body><p>Price $10</p><p>Unrelated</p><p>Now in stock</p></body>';
    const { markdown, matchedKeywords } = htmlToMarkdown(html, { keywords: ['price', 'in stock', 'sold out'] });
    assert.match(markdown, /Price \$10/);
    assert.match(markdown, /in stock/);
    assert.doesNotMatch(markdown, /Unrelated/);
    assert.deepEqual(matchedKeywords.sort(), ['in stock', 'price']);
});

test('extract: deterministic output for identical input', () => {
    const html = '<body><h1>X</h1><p>Y</p></body>';
    assert.equal(htmlToMarkdown(html).markdown, htmlToMarkdown(html).markdown);
    assert.equal(contentHash('abc'), contentHash('abc'));
});

test('plain text normalization + keywords', () => {
    const { markdown } = normalizePlainText('a  b\r\n\r\nPrice 5\n', { keywords: ['price'] });
    assert.equal(markdown, 'Price 5');
});

test('ssrf: private/reserved IPs blocked, public allowed', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.1.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1']) {
        assert.equal(isPrivateOrReservedIp(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) {
        assert.equal(isPrivateOrReservedIp(ip), false, ip);
    }
});

test('ssrf: URL validation rejects schemes, credentials, localhost, metadata IP', async () => {
    assert.equal((await validatePublicUrl('file:///etc/passwd')).ok, false);
    assert.equal((await validatePublicUrl('https://user:pass@example.com/')).ok, false);
    assert.equal((await validatePublicUrl('http://localhost:8080/')).ok, false);
    assert.equal((await validatePublicUrl('http://169.254.169.254/latest/meta-data/')).ok, false);
    assert.equal((await validatePublicUrl('http://[::1]/')).ok, false);
    assert.equal((await validatePublicUrl('not a url')).ok, false);
    assert.equal((await validatePublicUrl('https://93.184.216.34/')).ok, true);
});

test('baseline key depends on url + selector + keywords', () => {
    const a = baselineKey('https://example.com', {});
    assert.notEqual(a, baselineKey('https://example.com', { selector: 'main' }));
    assert.notEqual(a, baselineKey('https://example.org', {}));
    assert.equal(a, baselineKey('https://example.com', { keywords: [] }));
});

// --- Integration: mutable local fixture server + in-memory store ---

function memoryStore() {
    const map = new Map();
    return {
        map,
        get: async (k) => map.get(k) ?? null,
        set: async (k, v) => { map.set(k, v); },
    };
}

test('monitor: baseline -> unchanged -> changed; blocked not charged, baseline preserved', async () => {
    let pageBody = '<html><head><title>Shop</title></head><body><main><h1>Widget</h1><p>Price: $10</p><p>In stock</p></main></body></html>';
    let mode = 'ok';
    const server = http.createServer((req, res) => {
        if (mode === 'blocked') { res.writeHead(403); res.end('Forbidden'); return; }
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(pageBody);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/product`;
    try {
        const store = memoryStore();
        const charges = [];
        const items = [];
        const deps = {
            store,
            allowPrivate: true, // local fixture only
            charge: async (eventName) => { charges.push(eventName); return { chargedCount: 1, eventChargeLimitReached: false }; },
            pushItem: async (item) => { items.push(item); },
            log: {},
        };

        const run1 = await runMonitor({ urls: [url] }, deps);
        assert.equal(run1.items[0].status, 'baseline_created');
        assert.equal(charges.length, 1);
        assert.equal(run1.items[0].chargeable, true);
        assert.match(run1.items[0].chargeableReason, /^Billable: successful check \(baseline_created\)/);
        assert.equal(run1.items[0].screenshotChargeable, false);
        assert.match(run1.items[0].screenshotChargeableReason, /^Not charged:/);
        assert.equal(run1.chargedPageChecks, 1);
        assert.equal(run1.chargedScreenshots, 0);

        const run2 = await runMonitor({ urls: [url] }, deps);
        assert.equal(run2.items[0].status, 'unchanged');
        assert.equal(run2.items[0].changed, false);
        assert.equal(charges.length, 2);

        pageBody = pageBody.replace('Price: $10', 'Price: $12');
        const run3 = await runMonitor({ urls: [url] }, deps);
        assert.equal(run3.items[0].status, 'changed');
        assert.deepEqual(run3.items[0].addedLines, ['Price: $12']);
        assert.deepEqual(run3.items[0].removedLines, ['Price: $10']);
        assert.equal(charges.length, 3);

        mode = 'blocked';
        const run4 = await runMonitor({ urls: [url] }, deps);
        assert.equal(run4.items[0].status, 'blocked');
        assert.equal(charges.length, 3, 'blocked check must not be charged');
        assert.equal(run4.items[0].chargeable, false);
        assert.match(run4.items[0].chargeableReason, /^Not charged: check failed with status "blocked"/);
        assert.equal(run4.chargedPageChecks, 0);
        assert.equal(run4.chargedScreenshots, 0);

        mode = 'ok';
        const run5 = await runMonitor({ urls: [url] }, deps);
        assert.equal(run5.items[0].status, 'unchanged', 'baseline must survive a blocked run');
        // 5 check items + 4 billing receipts (blocked run gets no receipt:
        // no charge was attempted and its item already states not-charged).
        assert.equal(items.filter((i) => i.type !== 'billing_receipt').length, 5);
        const receipts = items.filter((i) => i.type === 'billing_receipt');
        assert.equal(receipts.length, 4);
        assert.ok(receipts.every((r) => assert.deepEqual(r.chargedEvents, ['page-check']) === undefined));
        assert.equal(run5.receiptsPushed, 1);
        assert.equal(run5.receiptPushFailures, 0);
    } finally {
        server.close();
    }
});

test('monitor: screenshot charged only on success; charge limit stops queue', async () => {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<body><p>Hello</p></body>');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const charges = [];
        const deps = {
            store: memoryStore(),
            allowPrivate: true,
            charge: async (eventName) => {
                charges.push(eventName);
                return { chargedCount: 1, eventChargeLimitReached: charges.length >= 2 };
            },
            pushItem: async () => {},
            takeScreenshot: async () => ({ key: 'shot.png' }),
            log: {},
        };
        const summary = await runMonitor(
            { urls: [`${base}/a`, `${base}/b`, `${base}/c`], takeScreenshots: true, maxConcurrency: 1 },
            deps,
        );
        assert.deepEqual(charges, ['page-check', 'page-screenshot']);
        assert.equal(summary.items[0].screenshotKey, 'shot.png');
        assert.equal(summary.items[0].chargeable, true);
        assert.equal(summary.items[0].screenshotChargeable, true);
        assert.match(summary.items[0].screenshotChargeableReason, /^Billable: screenshot captured and stored/);
        assert.equal(summary.chargedPageChecks, 1);
        assert.equal(summary.chargedScreenshots, 1);
        assert.ok(summary.items.slice(1).every((i) => i.chargeable === false
            && /charge limit was already reached/.test(i.chargeableReason)));
        assert.equal(summary.chargeLimitReached, true);
        assert.ok(summary.items.slice(1).every((i) => i.status === 'skipped_charge_limit'));
    } finally {
        server.close();
    }
});

test('monitor: invalid and SSRF URLs reported, never charged', async () => {
    const charges = [];
    const summary = await runMonitor(
        { urls: ['not-a-url', 'http://169.254.169.254/latest/meta-data/', 'file:///etc/passwd'] },
        {
            store: memoryStore(),
            charge: async (e) => { charges.push(e); return { chargedCount: 1 }; },
            pushItem: async () => {},
            log: {},
        },
    );
    assert.equal(charges.length, 0);
    assert.deepEqual(summary.items.map((i) => i.status).sort(), ['invalid_url', 'invalid_url', 'ssrf_blocked']);
    assert.ok(summary.items.every((i) => i.chargeable === false && /^Not charged:/.test(i.chargeableReason)));
    assert.equal(summary.chargedPageChecks, 0);
    assert.equal(summary.chargedScreenshots, 0);
});

// --- Review-fix regression tests: ordering, keys, SSRF pinning, webhook ---

async function fixtureServer(getBody) {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(getBody());
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, url: `http://127.0.0.1:${server.address().port}/page` };
}

test('ordering: push failure -> no charge, baseline not advanced, failure surfaced', async () => {
    const { server, url } = await fixtureServer(() => '<body><p>Price $10</p></body>');
    try {
        const store = memoryStore();
        const charges = [];
        const summary = await runMonitor({ urls: [url] }, {
            store,
            allowPrivate: true,
            runId: 'run-push-fail',
            charge: async (e) => { charges.push(e); return { chargedCount: 1 }; },
            pushItem: async () => { throw new Error('dataset unavailable'); },
            log: {},
        });
        assert.equal(charges.length, 0, 'must not charge when push fails');
        assert.equal(store.map.size, 0, 'baseline must not advance when push fails');
        assert.equal(summary.pushFailures, 1);
        assert.match(summary.items[0].pushError, /dataset unavailable/);
    } finally {
        server.close();
    }
});

test('ordering: charge limit -> baseline not advanced, change re-reports next run', async () => {
    let body = '<body><p>Price $10</p></body>';
    const { server, url } = await fixtureServer(() => body);
    try {
        const store = memoryStore();
        const okDeps = {
            store, allowPrivate: true, runId: 'run-ok',
            charge: async () => ({ chargedCount: 1, eventChargeLimitReached: false }),
            pushItem: async () => {}, log: {},
        };
        await runMonitor({ urls: [url] }, okDeps); // baseline $10

        body = '<body><p>Price $12</p></body>';
        const limited = await runMonitor({ urls: [url] }, {
            ...okDeps,
            runId: 'run-limited',
            charge: async () => ({ chargedCount: 0, eventChargeLimitReached: true }),
        });
        assert.equal(limited.items[0].status, 'changed');
        assert.equal(limited.items[0].chargeLimitReached, true);
        assert.equal(limited.chargeLimitReached, true);
        // Eligible (successful check) but the limit stopped the actual
        // charge: chargeable states eligibility, the summary counts only
        // charges that went through.
        assert.equal(limited.items[0].chargeable, true);
        assert.equal(limited.chargedPageChecks, 0);
        assert.equal(limited.chargedScreenshots, 0);

        // Baseline still holds $10, so the change reports again (not lost).
        const again = await runMonitor({ urls: [url] }, { ...okDeps, runId: 'run-again' });
        assert.equal(again.items[0].status, 'changed');
        assert.deepEqual(again.items[0].addedLines, ['Price $12']);
    } finally {
        server.close();
    }
});

test('ordering: charged but limit reached -> baseline advances, no re-charge next run', async () => {
    let body = '<body><p>Price $10</p></body>';
    const { server, url } = await fixtureServer(() => body);
    try {
        const store = memoryStore();
        const okDeps = {
            store, allowPrivate: true, runId: 'run-ok2',
            charge: async () => ({ chargedCount: 1, eventChargeLimitReached: false }),
            pushItem: async () => {}, log: {},
        };
        await runMonitor({ urls: [url] }, okDeps); // baseline $10

        body = '<body><p>Price $12</p></body>';
        const limited = await runMonitor({ urls: [url] }, {
            ...okDeps,
            runId: 'run-charged-limited',
            // This check was paid for, and it also exhausted the budget.
            charge: async () => ({ chargedCount: 1, eventChargeLimitReached: true }),
        });
        assert.equal(limited.items[0].status, 'changed');
        assert.equal(limited.items[0].chargeLimitReached, true);
        assert.equal(limited.chargeLimitReached, true);
        assert.deepEqual(limited.items[0].chargedEvents, ['page-check']);

        // Baseline advanced to $12: the paid-for change does not re-report
        // (and cannot be charged again) on the next run.
        const again = await runMonitor({ urls: [url] }, { ...okDeps, runId: 'run-after-limited' });
        assert.equal(again.items[0].status, 'unchanged');
    } finally {
        server.close();
    }
});

test('ordering: charge throws -> baseline not advanced, error surfaced', async () => {
    const { server, url } = await fixtureServer(() => '<body><p>Hello</p></body>');
    try {
        const store = memoryStore();
        const summary = await runMonitor({ urls: [url] }, {
            store, allowPrivate: true, runId: 'run-charge-throws',
            charge: async () => { throw new Error('billing down'); },
            pushItem: async () => {}, log: {},
        });
        assert.equal(store.map.size, 0);
        assert.match(summary.items[0].chargeError, /billing down/);
    } finally {
        server.close();
    }
});

test('ordering: push happens before charge, baseline write last', async () => {
    const { server, url } = await fixtureServer(() => '<body><p>Hello</p></body>');
    try {
        const order = [];
        const store = memoryStore();
        const origSet = store.set;
        store.set = async (k, v) => { order.push('baseline'); return origSet(k, v); };
        await runMonitor({ urls: [url] }, {
            store, allowPrivate: true, runId: 'run-order',
            charge: async () => { order.push('charge'); return { chargedCount: 1 }; },
            pushItem: async (item) => { order.push(item.type === 'billing_receipt' ? 'receipt' : 'push'); },
            log: {},
        });
        assert.deepEqual(order, ['push', 'charge', 'baseline', 'receipt']);
    } finally {
        server.close();
    }
});

test('idempotency keys: run-stable, no timestamp, distinct per event', async () => {
    const { server, url } = await fixtureServer(() => '<body><p>Hello</p></body>');
    try {
        const keys = [];
        const deps = {
            store: memoryStore(), allowPrivate: true, runId: 'run-123',
            charge: async (eventName, key) => { keys.push(key); return { chargedCount: 1 }; },
            pushItem: async () => {},
            takeScreenshot: async () => ({ key: 'shot.png' }),
            log: {},
        };
        await runMonitor({ urls: [url], takeScreenshots: true }, deps);
        await runMonitor({ urls: [url], takeScreenshots: true }, deps); // same runId = retry
        assert.equal(keys.length, 4);
        assert.equal(keys[0], keys[2], 'check key must reproduce on retry');
        assert.equal(keys[1], keys[3], 'screenshot key must reproduce on retry');
        assert.notEqual(keys[0], keys[1]);
        assert.match(keys[0], /^run-123:[0-9a-f]{16}:page-check$/);
        assert.match(keys[1], /^run-123:[0-9a-f]{16}:page-screenshot$/);
    } finally {
        server.close();
    }
});

test('baseline key sensitive to ignoreSelectors and extractor version', () => {
    const a = baselineKey('https://example.com', {});
    assert.notEqual(a, baselineKey('https://example.com', { ignoreSelectors: ['.ts'] }));
    assert.equal(
        baselineKey('https://example.com', { ignoreSelectors: ['.b', '.a'] }),
        baselineKey('https://example.com', { ignoreSelectors: ['.a', '.b'] }),
        'ignore selector order must not matter',
    );
    assert.notEqual(a, baselineKey('https://example.com', { extractorVersion: 'extract-v999' }));
});

test('baseline truncation is by bytes, not chars', () => {
    const text = '€'.repeat(100); // 3 bytes each
    const { text: out, truncated } = truncateToBytes(text, 10);
    assert.equal(truncated, true);
    assert.ok(Buffer.byteLength(out, 'utf8') <= 10);
    assert.equal(out, '€€€');
    assert.deepEqual(truncateToBytes('abc', 10), { text: 'abc', truncated: false });
});

test('screenshot key is deterministic per URL (latest-only retention)', () => {
    assert.equal(screenshotKeyFor('https://example.com/'), screenshotKeyFor('https://example.com/'));
    assert.notEqual(screenshotKeyFor('https://example.com/'), screenshotKeyFor('https://example.org/'));
    assert.match(screenshotKeyFor('https://example.com/'), /^screenshot-[0-9a-f]{16}\.png$/);
});

test('ssrf: pinned lookup returns only validated addresses, blocks private others', async () => {
    const lookupFn = createPinnedLookup('example.com', [{ address: '93.184.216.34', family: 4 }], {
        resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    const pinned = await new Promise((resolve, reject) =>
        lookupFn('example.com', { all: true }, (err, addrs) => (err ? reject(err) : resolve(addrs))));
    assert.deepEqual(pinned, [{ address: '93.184.216.34', family: 4 }]);

    const single = await new Promise((resolve, reject) =>
        lookupFn('example.com', {}, (err, address, family) => (err ? reject(err) : resolve([address, family]))));
    assert.deepEqual(single, ['93.184.216.34', 4]);

    // Other hostname resolving to private must be rejected, not returned.
    await assert.rejects(
        new Promise((resolve, reject) =>
            lookupFn('evil.example', { all: true }, (err, addrs) => (err ? reject(err) : resolve(addrs)))),
        /SSRF blocked/,
    );
    // Literal private IP rejected.
    await assert.rejects(
        new Promise((resolve, reject) =>
            lookupFn('169.254.169.254', { all: true }, (err, addrs) => (err ? reject(err) : resolve(addrs)))),
        /private/,
    );
});

test('ssrf: pinned dispatcher lookup is enforced by undici fetch', async () => {
    // A pin to a private address must be refused at connect time. (The
    // positive path — connecting to a validated public IP — cannot be
    // fixture-tested locally because fixtures live on 127.0.0.1, which the
    // pin correctly rejects; it needs the first platform run to confirm.)
    const { fetch: undiciFetch } = await import('undici');
    const dispatcher = createPinnedDispatcher('fixture.test', [{ address: '127.0.0.1', family: 4 }]);
    try {
        await assert.rejects(
            undiciFetch('http://fixture.test:18080/', { dispatcher, signal: AbortSignal.timeout(5000) }),
            (err) => /private|ESSRF/i.test(String(err?.cause?.message || err?.message || err)),
        );
    } finally {
        await dispatcher.close().catch(() => {});
    }
});

test('webhook: 3xx is a failure, not silent success', async () => {
    const server = http.createServer((req, res) => {
        res.writeHead(302, { location: 'https://example.com/elsewhere' });
        res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const summary = {
            runId: 'r1', totalUrls: 1, changed: 1, unchanged: 0, baselineCreated: 0, failed: 0,
            items: [{ url: 'https://example.com', changed: true, status: 'changed', addedCount: 1, removedCount: 0, addedLines: ['x'], removedLines: [], screenshotKey: null }],
        };
        await assert.rejects(
            sendWebhook({
                webhookUrl: `http://127.0.0.1:${server.address().port}/hook`,
                summary, log: {}, allowPrivate: true,
            }),
            /302 redirect/,
        );
    } finally {
        server.close();
    }
});

test('webhook: HMAC signature header verifies; quiet run skipped', async () => {
    let received = null;
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            received = { headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
            res.writeHead(200);
            res.end('ok');
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const summary = {
            runId: 'r2', totalUrls: 1, changed: 0, unchanged: 0, baselineCreated: 0, failed: 1,
            items: [{ url: 'https://example.com', changed: false, status: 'blocked', error: 'http_403' }],
        };
        const result = await sendWebhook({
            webhookUrl: `http://127.0.0.1:${server.address().port}/hook`,
            webhookSecret: 'test-secret',
            summary, log: {}, allowPrivate: true,
        });
        assert.equal(result.delivered, true);
        const ts = received.headers['x-webhook-timestamp'];
        const expected = 'sha256=' + createHmac('sha256', 'test-secret')
            .update(`${ts}.${received.body}`).digest('hex');
        assert.equal(received.headers['x-webhook-signature'], expected);

        const quiet = await sendWebhook({
            webhookUrl: `http://127.0.0.1:${server.address().port}/hook`,
            summary: { ...summary, failed: 0, items: [{ url: 'https://example.com', changed: false, status: 'unchanged' }] },
            log: {}, allowPrivate: true,
        });
        assert.deepEqual(quiet, { skipped: true });
    } finally {
        server.close();
    }
});

// --- Per-URL config overrides (selector / ignoreSelectors / keywords) ---

test('per-url config: resolution inherits defaults, explicit empty/null overrides', () => {
    const defaults = { selector: '.price', ignoreSelectors: ['.ts'], keywords: ['price'] };
    const [inherit, override, cleared, noSelector, emptySelector, fromString] = resolveUrlEntries([
        { url: 'https://example.com/a' },
        { url: 'https://example.com/b', selector: '.terms', ignoreSelectors: ['.banner'], keywords: ['refund'] },
        { url: 'https://example.com/c', ignoreSelectors: [], keywords: [] },
        { url: 'https://example.com/d', selector: null },
        { url: 'https://example.com/e', selector: '' },
        'https://example.com/f',
    ], defaults);

    assert.deepEqual(inherit, {
        url: 'https://example.com/a', selector: '.price', ignoreSelectors: ['.ts'], keywords: ['price'],
    });
    assert.deepEqual(override, {
        url: 'https://example.com/b', selector: '.terms', ignoreSelectors: ['.banner'], keywords: ['refund'],
    });
    // Explicit empty arrays clear the run-level defaults for that URL only;
    // the absent selector still inherits.
    assert.deepEqual(cleared, {
        url: 'https://example.com/c', selector: '.price', ignoreSelectors: [], keywords: [],
    });
    assert.equal(noSelector.selector, null, 'explicit null selector = whole page');
    assert.equal(emptySelector.selector, null, 'explicit empty selector = whole page');
    assert.deepEqual(fromString, {
        url: 'https://example.com/f', selector: '.price', ignoreSelectors: ['.ts'], keywords: ['price'],
    });

    // Different effective config => different baseline identity; identical
    // effective config (however expressed) => same identity.
    assert.notEqual(baselineKey(inherit.url, inherit), baselineKey(inherit.url, override));
    assert.equal(
        baselineKey(inherit.url, inherit),
        baselineKey(inherit.url, { selector: '.price', ignoreSelectors: ['.ts'], keywords: ['price'] }),
    );
});

async function multiPathServer(getBody) {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(getBody(req.url));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function monitorDeps(store, charges = []) {
    return {
        store,
        allowPrivate: true,
        charge: async (eventName, key) => {
            charges.push({ eventName, key });
            return { chargedCount: 1, eventChargeLimitReached: false };
        },
        pushItem: async () => {},
        log: {},
    };
}

test('per-url config: selector override applies only to that URL, absent inherits', async () => {
    let terms = 'Terms v1';
    const { server, base } = await multiPathServer(() =>
        `<body><div class="price"><p>Price $10</p></div><div class="terms"><p>${terms}</p></div></body>`);
    try {
        const store = memoryStore();
        const deps = monitorDeps(store);
        const input = {
            urls: [
                { url: `${base}/inherit` },
                { url: `${base}/override`, selector: '.terms' },
            ],
            selector: '.price',
            maxConcurrency: 1,
        };
        const run1 = await runMonitor(input, deps);
        assert.deepEqual(run1.items.map((i) => i.status), ['baseline_created', 'baseline_created']);
        assert.equal(store.map.size, 2);

        terms = 'Terms v2';
        const run2 = await runMonitor(input, deps);
        // Inherited entry watches .price only: terms change is invisible.
        assert.equal(run2.items[0].status, 'unchanged');
        // Override entry watches .terms: the change is reported.
        assert.equal(run2.items[1].status, 'changed');
        assert.deepEqual(run2.items[1].addedLines, ['Terms v2']);
        assert.deepEqual(run2.items[1].removedLines, ['Terms v1']);
    } finally {
        server.close();
    }
});

test('per-url config: empty keywords array clears run-level keyword filter', async () => {
    let shipping = 'Shipping free';
    const { server, base } = await multiPathServer(() =>
        `<body><p>Price $10</p><p>${shipping}</p></body>`);
    try {
        const store = memoryStore();
        const deps = monitorDeps(store);
        const input = {
            urls: [
                { url: `${base}/filtered` },
                { url: `${base}/all`, keywords: [] },
            ],
            keywords: ['price'],
            maxConcurrency: 1,
        };
        const run1 = await runMonitor(input, deps);
        assert.deepEqual(run1.items[0].matchedKeywords, ['price']);
        assert.deepEqual(run1.items[1].matchedKeywords, []);

        shipping = 'Shipping $5';
        const run2 = await runMonitor(input, deps);
        assert.equal(run2.items[0].status, 'unchanged', 'keyword-filtered entry ignores non-price lines');
        assert.equal(run2.items[1].status, 'changed', 'keywords: [] entry tracks all lines');
        assert.deepEqual(run2.items[1].addedLines, ['Shipping $5']);
    } finally {
        server.close();
    }
});

test('per-url config: null/empty selector = whole page; empty ignoreSelectors clears ignores', async () => {
    let promo = 'Promo A';
    let outside = 'Outside v1';
    const { server, base } = await multiPathServer(() =>
        `<body><div class="main"><p>Price $10</p><div class="noise"><p>${promo}</p></div></div><p>${outside}</p></body>`);
    try {
        const store = memoryStore();
        const deps = monitorDeps(store);
        const input = {
            urls: [
                { url: `${base}/inherit` },
                { url: `${base}/whole`, selector: null, ignoreSelectors: [] },
                { url: `${base}/whole-empty`, selector: '' },
            ],
            selector: '.main',
            ignoreSelectors: ['.noise'],
            maxConcurrency: 1,
        };
        const run1 = await runMonitor(input, deps);
        assert.deepEqual(run1.items.map((i) => i.status),
            ['baseline_created', 'baseline_created', 'baseline_created']);

        promo = 'Promo B';
        outside = 'Outside v2';
        const run2 = await runMonitor(input, deps);
        assert.equal(run2.items[0].status, 'unchanged', '.main scope + .noise ignored');
        assert.equal(run2.items[1].status, 'changed', 'whole page, ignores cleared');
        assert.ok(run2.items[1].addedLines.includes('Promo B'));
        assert.ok(run2.items[1].addedLines.includes('Outside v2'));
        assert.equal(run2.items[2].status, 'changed', 'empty selector = whole page');
        assert.ok(run2.items[2].addedLines.includes('Outside v2'));
        assert.ok(!run2.items[2].addedLines.includes('Promo B'), 'inherited ignoreSelectors still apply');
    } finally {
        server.close();
    }
});

test('per-url config: same URL under two configs = two checks, separate baselines', async () => {
    const { server, base } = await multiPathServer(() =>
        '<body><div class="price"><p>Price $10</p></div><p>Other text</p></body>');
    try {
        const store = memoryStore();
        const charges = [];
        const deps = monitorDeps(store, charges);
        const url = `${base}/page`;
        const input = {
            urls: [{ url }, { url, selector: '.price' }, { url }],
            maxConcurrency: 1,
        };
        const run1 = await runMonitor(input, deps);
        assert.equal(run1.totalUrls, 2, 'identical duplicate entry dedupes, different config does not');
        assert.deepEqual(run1.items.map((i) => i.status), ['baseline_created', 'baseline_created']);
        assert.equal(store.map.size, 2, 'separate baseline per effective config');
        assert.equal(charges.length, 2);
        assert.notEqual(charges[0].key, charges[1].key, 'distinct idempotency keys per config');

        const run2 = await runMonitor(input, deps);
        assert.deepEqual(run2.items.map((i) => i.status), ['unchanged', 'unchanged'],
            'baselines must not clobber each other');
    } finally {
        server.close();
    }
});

test('per-url config: backward compat for strings, {url} only, run-level config', async () => {
    let body = '<body><div class="price"><p>Price $10</p></div><p>Noise</p></body>';
    const { server, base } = await multiPathServer(() => body);
    try {
        const store = memoryStore();
        const deps = monitorDeps(store);
        // Mixed legacy forms in one run, run-level selector applies to both.
        const input = {
            urls: [`${base}/string`, { url: `${base}/object` }],
            selector: '.price',
            maxConcurrency: 1,
        };
        const run1 = await runMonitor(input, deps);
        assert.deepEqual(run1.items.map((i) => i.status), ['baseline_created', 'baseline_created']);

        body = body.replace('Noise', 'Different noise');
        const run2 = await runMonitor(input, deps);
        assert.deepEqual(run2.items.map((i) => i.status), ['unchanged', 'unchanged']);

        // Baseline identity includes effective config + mode + finalUrl.
        const key = baselineKey(`${base}/string`, {
            selector: '.price', ignoreSelectors: [], keywords: [],
            mode: 'html', finalUrl: `${base}/string`,
        });
        assert.ok(store.map.has(key));
    } finally {
        server.close();
    }
});

// --- External-review fixes: receipts, push trimming, config validation,
//     SSRF ranges, soft-block detection, budgets, browser restart ---

test('push result interpretation: trimmed vs pushed shapes', () => {
    // Legacy/local pushItem with no result.
    assert.equal(interpretPushResult(undefined).ok, true);
    assert.equal(interpretPushResult(null).ok, true);
    // Pushed, no synthetic dataset-item event configured (intended setup).
    assert.equal(interpretPushResult({ eventChargeLimitReached: false, chargedCount: 0 }).ok, true);
    // Pushed and synthetic event charged; budget now exhausted.
    assert.equal(interpretPushResult({ eventChargeLimitReached: true, chargedCount: 1 }).ok, true);
    // Trimmed by SDK: limit reached, nothing charged/pushed.
    assert.equal(interpretPushResult({ eventChargeLimitReached: true, chargedCount: 0 }).ok, false);
    assert.equal(interpretPushResult({ pushedCount: 0 }).ok, false);
    assert.equal(interpretPushResult({ itemsPushed: 0 }).ok, false);
    assert.equal(interpretPushResult({ pushed: false }).ok, false);
    assert.equal(interpretPushResult({ trimmed: true }).ok, false);
});

test('receipt: charge throws -> receipt proves no charge, baseline held', async () => {
    const { server, url } = await fixtureServer(() => '<body><p>Price $10</p></body>');
    try {
        const store = memoryStore();
        const pushed = [];
        const summary = await runMonitor({ urls: [url] }, {
            store, allowPrivate: true, runId: 'run-receipt-charge-throws',
            charge: async () => { throw new Error('billing down'); },
            pushItem: async (item) => { pushed.push(item); },
            log: {},
        });
        assert.equal(store.map.size, 0);
        const receipt = pushed.find((i) => i.type === 'billing_receipt');
        assert.ok(receipt, 'receipt must be pushed');
        assert.deepEqual(receipt.chargedEvents, []);
        assert.match(receipt.chargeError, /billing down/);
        assert.equal(receipt.screenshotCharged, false);
        assert.equal(summary.receiptsPushed, 1);
    } finally {
        server.close();
    }
});

test('receipt: screenshot charge skipped at limit -> screenshotCharged false', async () => {
    const { server, url } = await fixtureServer(() => '<body><p>Hello</p></body>');
    try {
        const pushed = [];
        const summary = await runMonitor({ urls: [url], takeScreenshots: true }, {
            store: memoryStore(), allowPrivate: true, runId: 'run-receipt-shot-skip',
            // Check charged and budget exhausted: screenshot charge skipped.
            charge: async () => ({ chargedCount: 1, eventChargeLimitReached: true }),
            pushItem: async (item) => { pushed.push(item); },
            takeScreenshot: async () => ({ key: 'shot.png' }),
            log: {},
        });
        const receipt = pushed.find((i) => i.type === 'billing_receipt');
        assert.deepEqual(receipt.chargedEvents, ['page-check']);
        assert.equal(receipt.screenshotCharged, false);
        assert.equal(receipt.chargeLimitReached, true);
        assert.equal(summary.chargedScreenshots, 0);
    } finally {
        server.close();
    }
});

test('receipt: receipt push failure surfaced in summary, not swallowed', async () => {
    const { server, url } = await fixtureServer(() => '<body><p>Hello</p></body>');
    try {
        const errors = [];
        const summary = await runMonitor({ urls: [url] }, {
            store: memoryStore(), allowPrivate: true, runId: 'run-receipt-push-fail',
            charge: async () => ({ chargedCount: 1, eventChargeLimitReached: false }),
            pushItem: async (item) => {
                if (item.type === 'billing_receipt') throw new Error('dataset unavailable');
            },
            log: { error: (m) => errors.push(m) },
        });
        assert.equal(summary.receiptPushFailures, 1);
        assert.equal(summary.receiptsPushed, 0);
        assert.match(summary.items[0].receiptPushError, /dataset unavailable/);
        assert.equal(errors.length, 1);
    } finally {
        server.close();
    }
});

test('push trimmed by SDK result -> no charge, no baseline advance', async () => {
    const { server, url } = await fixtureServer(() => '<body><p>Hello</p></body>');
    try {
        const store = memoryStore();
        const charges = [];
        const summary = await runMonitor({ urls: [url] }, {
            store, allowPrivate: true, runId: 'run-push-trimmed',
            charge: async (e) => { charges.push(e); return { chargedCount: 1 }; },
            // Synthetic dataset-item event cannot be covered: SDK trims.
            pushItem: async () => ({ eventChargeLimitReached: true, chargedCount: 0 }),
            log: {},
        });
        assert.equal(charges.length, 0, 'trimmed item must not be charged');
        assert.equal(store.map.size, 0, 'baseline must not advance');
        assert.equal(summary.pushFailures, 1);
        assert.match(summary.items[0].pushError, /dataset_push_trimmed/);
    } finally {
        server.close();
    }
});

test('baseline write failure after charge fails the run visibly', async () => {
    const { server, url } = await fixtureServer(() => '<body><p>Hello</p></body>');
    try {
        const pushed = [];
        const store = {
            get: async () => null,
            set: async () => { throw new Error('kv store unavailable'); },
        };
        await assert.rejects(
            runMonitor({ urls: [url] }, {
                store, allowPrivate: true, runId: 'run-baseline-fail',
                charge: async () => ({ chargedCount: 1, eventChargeLimitReached: false }),
                pushItem: async (item) => { pushed.push(item); },
                log: {},
            }),
            (err) => {
                assert.match(err.message, /Baseline write failed/);
                assert.equal(err.summary.baselineWriteFailures, 1);
                assert.equal(err.summary.runFailed, true);
                assert.equal(err.summary.chargedPageChecks, 1);
                return true;
            },
        );
        const receipt = pushed.find((i) => i.type === 'billing_receipt');
        assert.deepEqual(receipt.chargedEvents, ['page-check']);
        assert.match(receipt.baselineError, /kv store unavailable/);
    } finally {
        server.close();
    }
});

test('invalid selector config -> invalid_selector, not charged, no fetch needed', async () => {
    const charges = [];
    const summary = await runMonitor(
        { urls: [{ url: 'https://example.com/a', selector: 'div[' }, { url: 'https://example.com/b', ignoreSelectors: ['.ok', 'p['] }] },
        {
            store: memoryStore(),
            charge: async (e) => { charges.push(e); return { chargedCount: 1 }; },
            pushItem: async () => {},
            log: {},
        },
    );
    assert.deepEqual(summary.items.map((i) => i.status), ['invalid_selector', 'invalid_selector']);
    assert.equal(charges.length, 0);
    assert.ok(summary.items.every((i) => i.chargeable === false));
    assert.equal(summary.failed, 2);
});

test('plain-text response with selector -> selector_not_found, not charged', async () => {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('Price $10\nIn stock\n');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const charges = [];
        const summary = await runMonitor(
            { urls: [`http://127.0.0.1:${server.address().port}/feed`], selector: '.price' },
            {
                store: memoryStore(), allowPrivate: true,
                charge: async (e) => { charges.push(e); return { chargedCount: 1 }; },
                pushItem: async () => {}, log: {},
            },
        );
        assert.equal(summary.items[0].status, 'selector_not_found');
        assert.equal(charges.length, 0);
    } finally {
        server.close();
    }
});

test('baseline fingerprint includes mode and finalUrl', () => {
    const base = { selector: null, ignoreSelectors: [], keywords: [] };
    const a = baselineKey('https://example.com', { ...base, mode: 'html', finalUrl: 'https://example.com/' });
    assert.notEqual(a, baselineKey('https://example.com', { ...base, mode: 'plain', finalUrl: 'https://example.com/' }));
    assert.notEqual(a, baselineKey('https://example.com', { ...base, mode: 'html', finalUrl: 'https://example.com/new' }));
    assert.equal(a, baselineKey('https://example.com', { ...base, mode: 'html', finalUrl: 'https://example.com/' }));
});

test('ssrf: transition/compatible/site-local IPv6 ranges blocked', () => {
    for (const ip of [
        '2002:7f00:1::1', // 6to4 embedding 127.0.0.1
        '2002:808:808::1', // 6to4 embedding public v4: still blocked
        '64:ff9b::a9fe:a9fe', // NAT64 embedding metadata IP
        '64:ff9b:1::1', // local-use NAT64
        '2001::1', // Teredo
        '::7f00:1', // IPv4-compatible ::127.0.0.1
        '::808:808', // IPv4-compatible public: still blocked
        'fec0::1', // site-local
        'feff::1', // fec0::/10 upper edge
    ]) {
        assert.equal(isPrivateOrReservedIp(ip), true, ip);
    }
    // IPv4-mapped/translated judged by embedded address.
    assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:8.8.8.8'), false);
    assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);
});

test('ssrf: DNS lookup timeout is a fetch failure, not a hang', async () => {
    const started = Date.now();
    const result = await resolvePublicHost('slow.example', {
        resolve: () => new Promise(() => {}), // never answers
        timeoutMs: 50,
    });
    assert.deepEqual(result, { ok: false, reason: 'dns_lookup_failed' });
    assert.ok(Date.now() - started < 2000);
    const noAnswer = await resolvePublicHost('empty.example', { resolve: async () => [] });
    assert.deepEqual(noAnswer, { ok: false, reason: 'dns_lookup_failed' });
});

test('blocked detection: embedded captcha on readable page is not blocked', () => {
    const pricing = '<p>Pro plan $24/month with unlimited projects and priority support for growing teams.</p>'.repeat(40);
    const page = `<html><head><title>Pricing</title></head><body><main>${pricing}</main>`
        + '<form><div class="g-recaptcha" data-sitekey="x"></div></form></body></html>';
    assert.equal(detectBlockedPage(page), false);
    // Soft-block / challenge pages: marker + little other text.
    assert.equal(detectBlockedPage('<html><body><h1>Access denied</h1><p>Error 1020</p></body></html>'), true);
    assert.equal(detectBlockedPage('<html><body><p>Please verify you are human to continue.</p><div class="h-captcha"></div></body></html>'), true);
    assert.equal(detectBlockedPage('<html><head><title>Just a moment...</title></head><body><div class="cf-challenge"></div></body></html>'), true);
    assert.equal(detectBlockedPage('<html><body><h1>Request blocked</h1></body></html>'), true);
    // Normal small page without markers stays ok.
    assert.equal(detectBlockedPage('<html><body><p>Price $10</p></body></html>'), false);
});

test('fetch: soft-block 200 page reported blocked; readable captcha page ok', async () => {
    let mode = 'soft-block';
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        if (mode === 'soft-block') res.end('<html><body><h1>Access denied</h1><p>Your request has been blocked.</p></body></html>');
        else res.end(`<html><body>${'<p>Pro plan $24/month, Team plan $59/month, annual billing saves twenty percent.</p>'.repeat(40)}<div class="g-recaptcha"></div></body></html>`);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/page`;
    try {
        assert.equal((await fetchPage(url, { allowPrivate: true })).outcome, 'blocked');
        mode = 'readable';
        assert.equal((await fetchPage(url, { allowPrivate: true })).outcome, 'ok');
    } finally {
        server.close();
    }
});

test('fetch: total time budget spans redirect hops', async () => {
    const server = http.createServer((req, res) => {
        setTimeout(() => {
            res.writeHead(302, { location: '/next' });
            res.end();
        }, 120);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const started = Date.now();
        const result = await fetchPage(`http://127.0.0.1:${server.address().port}/start`, {
            allowPrivate: true, timeoutMs: 5000, totalBudgetMs: 250, maxRedirects: 10,
        });
        assert.equal(result.outcome, 'fetch_error');
        assert.ok(Date.now() - started < 2000, 'budget must cut the redirect chain');
    } finally {
        server.close();
    }
});

test('browser manager: disconnected browser is relaunched on next get', async () => {
    let launches = 0;
    const makeBrowser = () => {
        const handlers = {};
        return {
            connected: true,
            on: (event, fn) => { handlers[event] = fn; },
            isConnected() { return this.connected; },
            async close() { this.connected = false; },
            crash() { this.connected = false; handlers.disconnected?.(); },
        };
    };
    const manager = createBrowserManager(async () => { launches++; return makeBrowser(); });
    const first = await manager.get();
    assert.equal(await manager.get(), first, 'same browser reused while connected');
    first.crash();
    const second = await manager.get();
    assert.notEqual(second, first);
    assert.equal(launches, 2);
    await manager.close();
});

test('screenshot key: input URL + config fingerprint, config-separated', () => {
    const a = screenshotKeyFor('https://example.com/pricing', { selector: '.price' });
    assert.equal(a, screenshotKeyFor('https://example.com/pricing', { selector: '.price' }));
    assert.notEqual(a, screenshotKeyFor('https://example.com/pricing', { selector: '.terms' }));
    assert.notEqual(a, screenshotKeyFor('https://example.com/pricing'));
    assert.match(a, /^screenshot-[0-9a-f]{16}\.png$/);
});

test('maxConcurrency clamped to 1..10 with NaN guard', async () => {
    const { server, url } = await fixtureServer(() => '<body><p>Hello</p></body>');
    try {
        for (const bad of [Number.NaN, 'abc', undefined, 0, -3, 999]) {
            const summary = await runMonitor(
                { urls: [url], maxConcurrency: bad },
                {
                    store: memoryStore(), allowPrivate: true,
                    charge: async () => ({ chargedCount: 1 }),
                    pushItem: async () => {}, log: {},
                },
            );
            assert.equal(summary.items[0].status, 'baseline_created', `maxConcurrency=${bad}`);
        }
    } finally {
        server.close();
    }
});

test('webhook: changes and failures carry actual chargedEvents', async () => {
    let received = null;
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            received = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            res.writeHead(200);
            res.end('ok');
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        await sendWebhook({
            webhookUrl: `http://127.0.0.1:${server.address().port}/hook`,
            summary: {
                runId: 'r3', totalUrls: 2, changed: 1, unchanged: 0, baselineCreated: 0, failed: 1,
                chargedPageChecks: 1, chargedScreenshots: 0,
                items: [
                    {
                        url: 'https://example.com/pricing', finalUrl: 'https://example.com/pricing',
                        changed: true, status: 'changed', addedCount: 1, removedCount: 1,
                        addedLines: ['Pro $24'], removedLines: ['Pro $20'], screenshotKey: null,
                        chargedEvents: ['page-check'],
                    },
                    {
                        url: 'https://example.com/blocked', changed: false, status: 'blocked',
                        error: 'http_403', chargedEvents: [],
                    },
                ],
            },
            log: {}, allowPrivate: true,
        });
        assert.deepEqual(received.changes[0].chargedEvents, ['page-check']);
        assert.equal(received.changes[0].screenshotCharged, false);
        assert.deepEqual(received.failures[0].chargedEvents, []);
    } finally {
        server.close();
    }
});
