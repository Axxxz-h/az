import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { diffLines, contentHash } from '../src/lib/diff.js';
import { htmlToMarkdown, normalizePlainText } from '../src/lib/extract.js';
import { isPrivateOrReservedIp, validatePublicUrl } from '../src/lib/ssrf.js';
import { runMonitor, baselineKey } from '../src/lib/monitor.js';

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
});
