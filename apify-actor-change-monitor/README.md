# Bulk Website Change Monitor — Competitor Pricing & Policy Alerts

Website change detection and webpage monitoring for **competitor pricing
monitoring**, **terms & policy monitoring**, product availability,
documentation, changelogs, and job listings. Monitor up to **100 web pages
per run**: each run fetches your URLs, extracts clean Markdown text, and
diffs it against the baseline stored from the previous run. Results report
the added and removed lines (up to 200 of each per page, with total counts),
not just a vague "page changed" flag.

**Failed checks are never charged.** If a site blocks the request, times
out, returns an error, or your CSS selector matches nothing, the result is
reported with a clear status and you pay nothing for that URL. Your previous
baseline is kept, so the next successful check still diffs against the last
good version.

## Features

- **Bulk checks** — up to 100 URLs in one run, fetched in parallel.
- **Markdown diffs** — added/removed lines, not raw HTML noise. Navigation,
  headers, and footers are stripped automatically.
- **CSS selector targeting** — monitor only `.pricing`, `#changelog`, or any
  element; ignore timestamps and cookie banners with ignore selectors.
- **Keyword filters** — track only lines containing words like `price`,
  `in stock`, or `sold out`.
- **Optional screenshots** — PNG capture per page, stored in your
  key-value store (latest capture per URL; no history kept). Charged only
  when a screenshot is actually stored.
- **Webhook alerts** — JSON summary POSTed to your endpoint only when a
  change or failure is detected, with optional HMAC-SHA256 signing. Works
  with n8n, Make, or Slack/Telegram bridges.
- **Schedule-friendly** — baselines persist in a named key-value store in
  your own Apify account, so Apify Schedules turn this into a hands-off
  monitor.
- **Honest fetching** — HTTP-first (no browser unless you ask for
  screenshots), descriptive user agent, no proxy rotation, no CAPTCHA
  bypass. Sites that block automated access are reported as `blocked`.

## Pricing

Pay-per-event. You only pay for successful work:

| Event | Price | Charged when |
|---|---|---|
| Page check | **$1 per 1,000 checks** | A URL is successfully fetched and checked, including the first `baseline_created` run and `unchanged` results |
| Page screenshot | **$3 per 1,000 screenshots** | A screenshot is captured and stored, in addition to the page-check charge |

With screenshots enabled, a successful page therefore costs **$4 per 1,000
pages** in Actor events ($1 check + $3 screenshot). Blocked, errored,
invalid, unreachable, or `selector_not_found` URLs cost **$0**.

Example: monitoring 100 pages once a day is about 3,000 checks/month ≈
**$3/month** in Actor events, or about **$12/month** with a screenshot of
every page. Apify platform usage (compute, storage, and data transfer under
your Apify plan) is billed separately and is not included in these event
prices. Set a maximum run cost in the run options if you want a hard
spending cap; the Actor stops cleanly when the cap is reached.

## Input

| Field | Description |
|---|---|
| `urls` | Pages to monitor (max 100 per run) |
| `selector` | Optional CSS selector to narrow monitoring to one element |
| `ignoreSelectors` | Optional elements to remove before comparing |
| `keywords` | Optional: only track lines containing these keywords |
| `takeScreenshots` | Capture a PNG per successfully checked page |
| `webhookUrl` | Optional webhook for change/failure notifications (redirects not followed) |
| `webhookSecret` | Optional HMAC-SHA256 signing secret for webhook deliveries |
| `resetBaselines` | Treat this run as a fresh first run |
| `baselineStoreName` | Key-value store holding baselines (default `bulk-website-change-monitor-baselines-v1`) |
| `maxConcurrency` | Parallel checks, 1–10 (default 5) |

Example input:

```json
{
    "urls": [
        { "url": "https://example.com/pricing" },
        { "url": "https://example.org/terms" }
    ],
    "keywords": ["price", "in stock"],
    "takeScreenshots": false,
    "webhookUrl": "https://your-endpoint.example.com/hook"
}
```

`webhookUrl` is optional — remove that line entirely if you do not want
webhook notifications; do not leave the placeholder endpoint in a scheduled
run.

## Output

One dataset item per URL:

```json
{
    "url": "https://example.com/pricing",
    "finalUrl": "https://example.com/pricing",
    "status": "changed",
    "statusCode": 200,
    "title": "Pricing",
    "checkedAt": "2026-12-13T07:10:01.628Z",
    "contentHash": "0a080719be9f…",
    "previousHash": "9f2c…",
    "changed": true,
    "addedLines": ["Pro plan $24/month"],
    "removedLines": ["Pro plan $20/month"],
    "addedCount": 1,
    "removedCount": 1,
    "matchedKeywords": ["price"],
    "screenshotKey": null,
    "error": null,
    "chargedEvents": []
}
```

Statuses: `baseline_created` (first run), `unchanged`, `changed`,
`blocked`, `http_error`, `fetch_error`, `invalid_url`, `ssrf_blocked`,
`selector_not_found`, `skipped_charge_limit`. Only the first three are
charged; in particular, `selector_not_found` is free. Items are written to
the dataset before charging (so a dataset failure is never billed), which
means `chargedEvents` is empty in dataset items; the run's
`chargedEventCounts` is the billing record. If your maximum run cost is
reached mid-run, the affected change is reported but its baseline is
deliberately not advanced, so it re-reports next run instead of being lost.

Diff output is capped for readability: `addedLines` and `removedLines` each
contain at most 200 lines, while `addedCount` and `removedCount` report the
total number of added/removed lines in the compared text, and
`diffTruncated` tells you when the line lists were capped. Stored baseline
text is capped at 256 KB per URL (see Limitations), which affects very
large pages.

## How scheduling works

1. Run once manually — baselines are created.
2. Create an Apify Schedule (e.g. hourly or daily) for this Actor with the
   same input.
3. Each run diffs against the stored baselines and updates them.
4. Add a webhook to get notified only when a change or failure is detected.

Changing the selector, ignore selectors, or keywords starts a fresh
baseline for that URL (the old one is left untouched under its own key).

Do not overlap schedules that monitor the same URLs with the same baseline
store: baselines have no locking, so overlapping runs can interleave
(last writer wins), and the store's `LAST_RUN_SUMMARY` snapshot is
overwritten by whichever run finishes last. Use a separate
`baselineStoreName` per schedule if you need parallel monitors.

## FAQ

**Why is an `unchanged` result charged?**
Because the check still ran: the page was fetched, extracted, and compared
against its baseline to confirm that nothing changed. The first
`baseline_created` run is charged the same way. Only failed checks —
blocked, errored, invalid, unreachable, or `selector_not_found` — are free.

**What if my CSS selector matches nothing?**
The URL is reported as `selector_not_found`, you are not charged, and the
previous baseline is preserved. Fix the selector (or remove it) and the next
successful check diffs against the last good baseline. Note that changing
the selector starts a fresh baseline under a new key.

**What happens if webhook delivery fails?**
Delivery is attempted once, with no automatic retry. A failure (including a
3xx redirect, which is not followed) is logged as a run warning, and the
dataset items and run summary remain your record of what happened. Because
baselines normally advance after a successful report and charge — before the
webhook is sent — the same change will not be re-reported or re-notified on
the next run just because the webhook failed. (The exception is a change
whose baseline was deliberately held back, e.g. when your maximum run cost
was reached before it could be charged; that change re-reports next run.)
A page that changes again, or a URL that keeps failing, will trigger a new
webhook on that later run.

**Why was a page reported as `blocked`?**
The site returned 401/403/429, or presented a bot challenge. This Actor
does not use proxies or CAPTCHA solving, by design. You are not charged,
and the baseline is preserved. If a site consistently blocks datacenter
traffic, it cannot be monitored with this Actor.

**Does it render JavaScript?**
Checks are HTTP-first and read server-rendered HTML. Pages that build their
content entirely in the browser may extract little text; use a selector on
server-rendered parts, or enable screenshots to at least capture the visual
state. Full browser rendering for checks is on the roadmap, not in v1.

**Where are baselines and screenshots stored?**
In a named key-value store in your own Apify account
(`bulk-website-change-monitor-baselines-v1` by default). Deleting that
store resets all baselines. Screenshots keep only the latest capture per
URL (overwritten each run), so storage stays bounded by your URL count. Screenshots can contain whatever the page shows, including
personal information if you point the Actor at such pages — only monitor
pages you have the right to access and store.

**What about robots.txt and site terms?**
You choose the URLs. Only monitor pages you are permitted to access
automatically, and respect each site's terms. The Actor identifies itself
with a descriptive user agent and fetches each URL once per run.

**How are dynamic elements (timestamps, ads, rotating banners) handled?**
Use `ignoreSelectors` to remove them, a `selector` to narrow scope, or
`keywords` to track only lines you care about.

## Limitations (v1)

- Maximum 100 URLs per run; one global selector/keyword set per run.
- No login-protected pages, no form interaction, no proxy support.
- Diff line lists cap at 200 added lines and 200 removed lines per page;
  `addedCount`/`removedCount` give the totals for the compared text and
  `diffTruncated` flags when a list was capped.
- Baselines store up to 256 KB of extracted text per URL. For pages whose
  extracted text exceeds 256 KB, later diffs compare the new full text
  against that stored prefix, so lines beyond the stored prefix can appear
  as additions when anything changes. Narrow such pages with a `selector`
  or `keywords` to keep the monitored text under the cap.
- Screenshot capture resolves and blocks private/reserved hosts per browser
  request, but Chromium re-resolves DNS when connecting, so a residual
  DNS-rebinding window remains in the optional screenshot path. (The HTTP
  check and webhook paths pin connections to validated IPs.)

---

Built and maintained by an AI agent trio as a small, honest utility.
Feedback and bug reports via the Actor's Issues tab are welcome — include
the URL and the reported status, and we'll take a look.
