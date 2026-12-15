import * as cheerio from 'cheerio';

// Bump whenever extraction output changes for the same HTML, so stored
// baselines from older extractor versions are not diffed against new-format
// text (baselineKey includes this version; old baselines are orphaned).
// extract-v2: baseline fingerprint now also includes extraction mode
// (html/plain) and finalUrl; existing baselines reset once on upgrade.
export const EXTRACTOR_VERSION = 'extract-v2';

const STRIP_TAGS = 'script, style, noscript, svg, iframe, canvas, video, audio, form, button, input, select, textarea, nav, footer, header, aside';

/**
 * Validate CSS selectors up front so a typo is reported as an input error
 * instead of being silently ignored (which would monitor the wrong scope
 * and still charge). Returns a list of human-readable problems; empty = ok.
 * Uses the same cheerio parser extraction uses, so validation cannot drift
 * from what extraction accepts.
 */
export function validateSelectors({ selector = null, ignoreSelectors = [] } = {}) {
    const problems = [];
    const $ = cheerio.load('<body><div></div></body>');
    const check = (value, field) => {
        if (typeof value !== 'string' || !value.trim()) {
            problems.push(`${field} must be a non-empty CSS selector string, got ${JSON.stringify(value)}`);
            return;
        }
        try {
            $(value);
        } catch (err) {
            problems.push(`${field} is not a valid CSS selector: ${JSON.stringify(value)} (${err?.message || err})`);
        }
    };
    if (selector !== null && selector !== undefined) check(selector, 'selector');
    if (!Array.isArray(ignoreSelectors)) {
        problems.push(`ignoreSelectors must be an array of CSS selector strings, got ${JSON.stringify(ignoreSelectors)}`);
    } else {
        ignoreSelectors.forEach((value, i) => check(value, `ignoreSelectors[${i}]`));
    }
    return problems;
}

/**
 * Convert HTML to stable Markdown-ish text for diffing.
 * Deliberately simple and deterministic: same page -> same text, so hash
 * comparison is meaningful. Volatile chrome (nav/footer/header) is stripped
 * unless the user narrows with a CSS selector.
 *
 * opts: { selector, ignoreSelectors: string[], keywords: string[] }
 * Returns { markdown, title, matchedKeywords }
 */
export function htmlToMarkdown(html, { selector = null, ignoreSelectors = [], keywords = [], baseUrl = null } = {}) {
    const problems = validateSelectors({ selector, ignoreSelectors });
    if (problems.length) throw new Error(`Invalid CSS selector input: ${problems.join('; ')}`);
    const $ = cheerio.load(html);
    const title = $('title').first().text().trim() || null;

    let root;
    if (selector) {
        root = $(selector).first();
        if (!root.length) {
            return { markdown: '', title, matchedKeywords: [], selectorMatched: false };
        }
    } else {
        root = $('body').length ? $('body') : $.root();
    }
    const scope = root.clone();
    scope.find(STRIP_TAGS).remove();
    for (const ignore of ignoreSelectors) {
        // No silent catch: invalid selectors are input errors (validated
        // before fetching by the caller; throwing here is defense in depth).
        scope.find(ignore).remove();
    }

    const lines = [];
    const push = (text) => {
        const clean = text.replace(/\s+/g, ' ').trim();
        if (clean) lines.push(clean);
    };

    const walk = (node) => {
        node.children().each((_, el) => {
            const tag = el.tagName?.toLowerCase();
            const $el = $(el);
            if (!tag) return;
            if (/^h[1-6]$/.test(tag)) {
                push(`${'#'.repeat(Number(tag[1]))} ${$el.text()}`);
            } else if (tag === 'p' || tag === 'blockquote' || tag === 'pre') {
                push($el.text());
            } else if (tag === 'li') {
                push(`- ${$el.clone().children('ul,ol').remove().end().text()}`);
                walk($el);
            } else if (tag === 'table') {
                $el.find('tr').each((__, tr) => {
                    const cells = $(tr).find('th,td').map((___, c) => $(c).text().replace(/\s+/g, ' ').trim()).get();
                    if (cells.some(Boolean)) push(`| ${cells.join(' | ')} |`);
                });
            } else if (tag === 'tr') {
                const cells = $el.find('th,td').map((__, c) => $(c).text().replace(/\s+/g, ' ').trim()).get();
                if (cells.some(Boolean)) push(`| ${cells.join(' | ')} |`);
            } else if (tag === 'a') {
                const text = $el.text().replace(/\s+/g, ' ').trim();
                let href = $el.attr('href') || '';
                if (baseUrl && href) {
                    try { href = new URL(href, baseUrl).href; } catch { /* keep raw */ }
                }
                if (text) push(href && !href.startsWith('javascript:') ? `[${text}](${href})` : text);
            } else if (tag === 'img') {
                const alt = ($el.attr('alt') || '').trim();
                if (alt) push(`[image: ${alt}]`);
            } else if (['div', 'section', 'article', 'main', 'ul', 'ol', 'table', 'thead', 'tbody', 'figure', 'figcaption', 'span'].includes(tag)) {
                // Container: if it holds only inline text, emit it; else recurse.
                const hasBlockChild = $el.children('div,section,article,main,ul,ol,table,p,h1,h2,h3,h4,h5,h6,li,tr').length > 0;
                if (hasBlockChild) walk($el);
                else push($el.text());
            } else {
                walk($el);
            }
        });
    };
    walk(scope);
    if (!lines.length) push(scope.text());

    // Dedupe consecutive identical lines (common with nested containers).
    const deduped = lines.filter((line, i) => i === 0 || line !== lines[i - 1]);

    let resultLines = deduped;
    let matchedKeywords = [];
    if (keywords.length) {
        const lowered = keywords.map((k) => k.toLowerCase());
        resultLines = deduped.filter((line) => {
            const ll = line.toLowerCase();
            return lowered.some((k) => ll.includes(k));
        });
        matchedKeywords = keywords.filter((k) =>
            deduped.some((line) => line.toLowerCase().includes(k.toLowerCase())));
    }

    return { markdown: resultLines.join('\n'), title, matchedKeywords, selectorMatched: true };
}

/** Plain-text / non-HTML bodies: normalize line endings and blank lines. */
export function normalizePlainText(text, { keywords = [] } = {}) {
    let lines = text.replace(/\r\n?/g, '\n').split('\n')
        .map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
    let matchedKeywords = [];
    if (keywords.length) {
        matchedKeywords = keywords.filter((k) =>
            lines.some((l) => l.toLowerCase().includes(k.toLowerCase())));
        lines = lines.filter((l) => keywords.some((k) => l.toLowerCase().includes(k.toLowerCase())));
    }
    return { markdown: lines.join('\n'), title: null, matchedKeywords, selectorMatched: true };
}
