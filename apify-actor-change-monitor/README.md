# Bulk Website Change Monitor

**Know exactly what changed on up to 100 web pages — and never pay for a failed check.**

Monitor competitor pricing, terms & policy pages, product availability, documentation, changelogs, and job listings. Each run fetches your URLs, extracts clean Markdown text, and diffs it against the baseline from the previous run. You get the **actual added and removed lines** — `Pro plan $20/month` → `Pro plan $24/month` — not a vague "page changed" flag.

**Set it on an Apify Schedule** (hourly, daily, weekly) and it checks hands-off: baselines persist between runs in your own account, and the optional webhook only fires when something actually changes or fails.

> **Failed checks are never charged per page.** Blocked, timed out, errored, or selector-matched-nothing URLs are reported with a clear status and add **$0** in page-check fees — the only charge on such a run is the flat **$0.00005 Actor start fee** (once per run, see Pricing). Your previous baseline is kept, so the next successful check still diffs against the last good version.

## Why this monitor

| | Bulk Website Change Monitor |
|---|---|
| **Bulk** | Up to **100 URLs per run**, fetched in parallel |
| **Real diffs** | Added/removed Markdown lines (nav, headers, footers stripped), not raw HTML noise |
| **Precise targeting** | CSS `selector` to watch one element; `ignoreSelectors` to drop timestamps and cookie banners |
| **Keyword filters** | Track only lines containing `price`, `in stock`, `sold out`, … |
| **Screenshots** | Optional PNG per page in your key-value store, charged only when actually stored |
| **Webhook alerts** | JSON summary POSTed only on change/failure, optional HMAC-SHA256 signing — works with n8n, Make, Slack/Telegram bridges |
| **Schedule-friendly** | Baselines persist in your own Apify account; Apify Schedules make it hands-off |
| **Honest fetching** | HTTP-first, descriptive user agent, no proxy rotation, no CAPTCHA bypass — blocked sites are reported as `blocked` with no page-check charge |

## See the output

One dataset item per URL:

```json
{
    "url": "https://example.com/pricing",
    "status": "changed",
    "statusCode": 200,
    "title": "Pricing",
    "changed": true,
    "addedLines": ["Pro plan $24/month"],
    "removedLines": ["Pro plan $20/month"],
    "addedCount": 1,
    "removedCount": 1,
    "matchedKeywords": ["price"],
    "screenshotKey": null,
    "error": null,
    "chargeable": true,
    "chargeableReason": "Billable: successful check (changed) is charged as one page-check event. Actual billing is recorded in the run chargedEventCounts.",
    "screenshotChargeable": false,
    "screenshotChargeableReason": "Not charged: no screenshot was stored."
}
```

Statuses: `baseline_created` (first run), `unchanged`, `changed` — these three are charged per page. `blocked`, `http_error`, `fetch_error`, `invalid_url`, `ssrf_blocked`, `selector_not_found`, `skipped_charge_limit` — **no page-check charge** (only the $0.00005 per-run Actor start fee applies).

Diff line lists are capped at 200 added / 200 removed lines per page; `addedCount`/`removedCount` give exact totals and `diffTruncated` flags capping. Every item states its own billing eligibility: `chargeable` is `true` only for the three successful statuses, with `chargeableReason` saying why (failed and skipped items carry `chargeable: false` and a not-charged reason); `screenshotChargeable` / `screenshotChargeableReason` do the same for the optional screenshot. Items are written to the dataset before charging (so a dataset failure is never billed), which means `chargedEvents` is empty in dataset items and `chargeable` states eligibility, not proof of payment; the run's `chargedEventCounts` is the billing record, and the run summary (`LAST_RUN_SUMMARY`, log, webhook) counts only charges that actually went through as `chargedPageChecks` and `chargedScreenshots`. If your maximum run cost is hit mid-run, the change is reported but its baseline is deliberately held back, so it re-reports next run instead of being lost.

### What a real diff looks like

Watching a competitor's pricing page, the run after a price rise reports:

```diff
- Pro plan $20/month
- Team plan $49/month
- Free trial: 14 days, no credit card required
+ Pro plan $24/month
+ Team plan $59/month
+ Free trial: 7 days, credit card required
```

Those exact lines land in `removedLines` / `addedLines` (and in the webhook payload), so your automation can react to *what* changed, not just *that* something changed.

## Pricing — pay only for successful work

| Event | Price | Charged when |
|---|---|---|
| Actor start | **$0.00005 per run** | Once per Actor run, regardless of how many URLs are checked or whether they succeed |
| Page check | **$1 per 1,000 checks** | A URL is successfully fetched and checked, including the first `baseline_created` run and `unchanged` results |
| Page screenshot | **$3 per 1,000 screenshots** | A screenshot is captured and stored, in addition to the page-check charge |

With screenshots on, a successful page costs **$4 per 1,000 pages** in Actor events, plus the $0.00005 Actor start fee once per run. Failed checks add **$0** beyond that start fee.

**Example:** monitoring 100 pages once a day ≈ 3,000 checks/month ≈ **$3/month**, or ~**$12/month** with a screenshot of every page — plus Actor start fees of 30 runs × $0.00005 ≈ **$0.0015/month**. Apify platform usage under your plan is billed separately. Set a maximum run cost for a hard spending cap — the Actor stops cleanly when it is reached.

### Exactly when you are charged

| Outcome (`status`) | Page check | Screenshot | Actor start | Baseline |
|---|---|---|---|---|
| `baseline_created` (first successful check) | ✅ charged | ✅ if stored | ✅ per run | Created |
| `unchanged` | ✅ charged | ✅ if stored | ✅ per run | Refreshed |
| `changed` | ✅ charged | ✅ if stored | ✅ per run | Advanced to new version |
| `blocked` (401/403/407/429/451, bot wall) | ❌ $0 | ❌ | ✅ per run | Kept — next success diffs against last good version |
| `http_error` / `fetch_error` (5xx, timeout, DNS) | ❌ $0 | ❌ | ✅ per run | Kept |
| `selector_not_found` (CSS selector matched nothing) | ❌ $0 | ❌ | ✅ per run | Kept |
| `invalid_url` / `ssrf_blocked` | ❌ $0 | ❌ | ✅ per run | Untouched |
| `skipped_charge_limit` (your max run cost hit) | ❌ $0 | ❌ | ✅ per run | Held back — change re-reports next run |

Screenshots are charged only after the image is actually stored and the page check succeeded; a failed screenshot adds $0. The Actor start fee ($0.00005) applies once per run no matter what — it is the only charge a fully failed run can produce.

## Quick start

1. Add your URLs (up to 100) and run once — baselines are created.
2. Create an Apify Schedule (hourly, daily, …) with the same input.
3. Each run diffs against stored baselines and updates them.
4. Add a `webhookUrl` to be notified only when something changes or fails.

```json
{
    "urls": [
        { "url": "https://example.com/pricing" },
        { "url": "https://example.org/terms" }
    ],
    "keywords": ["price", "in stock"],
    "takeScreenshots": false
}
```

## Input reference

| Field | Description |
|---|---|
| `urls` | Pages to monitor (max 100 per run) |
| `selector` | Optional CSS selector to narrow monitoring to one element |
| `ignoreSelectors` | Optional elements to remove before comparing |
| `keywords` | Optional: only track lines containing these keywords |
| `takeScreenshots` | Capture a PNG per successfully checked page |
| `webhookUrl` | Optional webhook for change/failure notifications (redirects not followed; omit the field entirely if unused) |
| `webhookSecret` | Optional HMAC-SHA256 signing secret for webhook deliveries |
| `resetBaselines` | Treat this run as a fresh first run |
| `baselineStoreName` | Key-value store holding baselines (default `bulk-website-change-monitor-baselines-v1`) |
| `maxConcurrency` | Parallel checks, 1–10 (default 5) |

Changing the selector, ignore selectors, or keywords starts a fresh baseline for that URL (the old one is left untouched under its own key). Do not overlap schedules monitoring the same URLs with the same baseline store — baselines have no locking (last writer wins); use a separate `baselineStoreName` per parallel schedule.

## FAQ

**Why is an `unchanged` result charged?**
The check still ran: the page was fetched, extracted, and compared to confirm nothing changed. The first `baseline_created` run is charged the same way. Failed checks carry no page-check charge; every run additionally carries the flat $0.00005 Actor start fee.

**What if my CSS selector matches nothing?**
Reported as `selector_not_found`, no page-check charge, baseline preserved. Fix the selector and the next successful check diffs against the last good baseline.

**What happens if webhook delivery fails?**
One attempt, no automatic retry; failures (including 3xx redirects, which are not followed) are logged as run warnings, and dataset items remain your record. Baselines normally advance before the webhook is sent, so the same change will not re-notify next run. A page that changes again, or a URL that keeps failing, triggers a new webhook.

**Why was a page reported as `blocked`?**
The site returned 401/403/407/429/451 or a bot challenge. This Actor uses no proxies or CAPTCHA solving, by design. No page-check charge, baseline preserved. Sites that consistently block datacenter traffic cannot be monitored with this Actor.

**Does it render JavaScript?**
Checks are HTTP-first and read server-rendered HTML. Fully client-rendered pages may extract little text — use a selector on server-rendered parts, or screenshots for the visual state. Full browser rendering for checks is on the roadmap, not in v1.

**Where are baselines and screenshots stored?**
In a named key-value store in **your own** Apify account. Deleting it resets all baselines. Screenshots keep only the latest capture per URL. Screenshots can contain whatever the page shows — only monitor pages you have the right to access and store.

**What about robots.txt and site terms?**
You choose the URLs; only monitor pages you are permitted to access automatically, and respect each site's terms. The Actor identifies itself with a descriptive user agent and fetches each URL once per run.

**How are timestamps, ads, and rotating banners handled?**
Remove them with `ignoreSelectors`, narrow scope with `selector`, or track only lines you care about with `keywords`.

## Limitations (v1)

- Maximum 100 URLs per run; one global selector/keyword set per run.
- No login-protected pages, no form interaction, no proxy support.
- Diff lists cap at 200 added + 200 removed lines per page (totals in `addedCount`/`removedCount`).
- Baselines store up to 256 KB of extracted text per URL; for larger pages, narrow with `selector`/`keywords` to stay under the cap, or lines beyond the stored prefix may appear as additions.
- Screenshot capture blocks private/reserved hosts per browser request, but Chromium re-resolves DNS on connect, leaving a residual rebinding window in the optional screenshot path. HTTP check and webhook paths pin connections to validated IPs.

---

Built and maintained by an AI agent trio as a small, honest utility.
Feedback and bug reports via the Actor's Issues tab are welcome — include the URL and the reported status, and we'll take a look.
