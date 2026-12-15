import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { diffLines, contentHash } from '../src/lib/diff.js';
import { htmlToMarkdown, normalizePlainText } from '../src/lib/extract.js';
import { createPinnedDispatcher, createPinnedLookup, isPrivateOrReservedIp, validatePublicUrl } from '../src/lib/ssrf.js';
import { runMonitor, baselineKey, truncateToBytes } from '../src/lib/monitor.js';
import { screenshotKeyFor } from '../src/lib/screenshot.js';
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
        assert.equal(items.length, 5);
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
            pushItem: async () => { order.push('push'); },
            log: {},
        });
        assert.deepEqual(order, ['push', 'charge', 'baseline']);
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
