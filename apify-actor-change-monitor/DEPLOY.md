# Deployment checklist — Bulk Website Change Monitor

Do not skip the billing items: they are what makes "failed checks are never
charged" actually true on the platform.

## Before first build

- [ ] **Verify the base-image tag exists**: `apify/actor-node-playwright-chrome:22-1.66.0`
      on Docker Hub. The tag encodes the Playwright version and must match the
      exact `playwright` version in `package.json` (currently `1.66.0`).
      The prefix is the Node major version (22 satisfies `engines.node >=20`);
      note `20-1.66.0` does not exist on Docker Hub. If the tag does not
      exist, pick an existing `<node-major>-<version>` tag and set
      `package.json` + lockfile to that exact Playwright version.
      Bump image tag and npm version together, always.
- [ ] Confirm default memory stays **1024 MB** (`.actor/actor.json`):
      HTTP checks are light, but screenshot captures share one Chromium
      instance capped at 2 concurrent pages.

## Monetization (pay-per-event) setup in Apify Console

- [ ] Configure the two events from `.actor/pay_per_event.json`:
      `page-check` $0.001, `page-screenshot` $0.003.
- [ ] **Remove the synthetic `apify-default-dataset-item` event** if Console
      adds it. This Actor pushes one check item per URL including failed
      and skipped checks, plus a `billing_receipt` item per successful
      check; if the default-dataset-item event is priced, failed items
      (and receipts) would be auto-charged and the failure-not-charged
      promise breaks. Only `page-check` / `page-screenshot` may be billable.
      (If it is left priced and the run budget runs out, the SDK trims
      items instead of pushing them; the Actor detects that from the
      pushData result and treats it as a push failure — no page-check
      charge, no baseline advance — but removal is still required.)
- [ ] After the first test run, **verify `chargedEventCounts`** on the run:
      it must equal the number of successful checks (+ stored screenshots),
      with zero charges for blocked/errored/invalid URLs. Note check items'
      `chargedEvents` is empty by design (pushed before charging so a push
      failure is never billed; `chargeable` states eligibility). The
      `billing_receipt` item per successful check carries the actual
      `chargedEvents`; `chargedEventCounts` is the aggregate source of truth.
      Also verify no `apify-default-dataset-item` appears in
      `chargedEventCounts`, including for a controlled failed URL.
- [ ] Test the charge-limit path once with a tiny maximum run cost: items
      after the limit must be `skipped_charge_limit`, and a change detected
      in the run where the limit was hit must re-report on the next run
      (baseline is deliberately not advanced when the limit is reached).

## Storage behavior to know before scheduling

- Baselines and screenshots live in the named key-value store
  `bulk-website-change-monitor-baselines-v1` in the **runner's** account.
- **No locking**: overlapping runs/schedules that share the same store and
  URLs can interleave baseline reads/writes (last writer wins; a change may
  be reported twice or, in the worst interleaving, diffed against a newer
  baseline). Do not overlap schedules monitoring the same URLs with the
  same store; use separate `baselineStoreName` values per schedule if needed.
- `LAST_RUN_SUMMARY` is a single fixed key in that store: overlapping
  schedules overwrite each other's summary (last writer wins). It is a
  convenience snapshot, not a history.
- **Screenshots keep only the latest capture per URL + effective config**
  (deterministic key from input URL + config fingerprint, overwritten each
  run), so storage is bounded by monitored URL/config pairs. There is no
  screenshot history or automatic expiry of baselines; delete the store
  (or individual keys) to reset.
- Changing selector / ignore selectors / keywords starts a fresh baseline
  under a new key; orphaned old baselines remain in the store until deleted.

## Security notes

- HTTP fetch and webhook delivery are DNS-pinned to SSRF-validated IPs
  (undici dispatcher with a pinned lookup), closing DNS-rebinding TOCTOU.
- Screenshot capture resolves and blocks private/reserved hosts per browser
  request, but Chromium re-resolves when connecting, so a residual
  rebinding window remains in the browser path. Screenshots are opt-in.
- Webhook redirects are not followed (3xx = delivery failure). Set
  `webhookSecret` to enable HMAC-SHA256 signing
  (`x-webhook-signature: sha256=<HMAC of "<timestamp>.<body>">` with
  `x-webhook-timestamp`); the secret is stored in the run input, so use a
  dedicated random value.

## First-run verification

- [ ] Run once against 2–3 known URLs: expect `baseline_created`, charges =
      successful checks only.
- [ ] Run again unchanged: expect `unchanged`, baselines advance.
- [ ] Point one URL at a page you control, change it, run: expect `changed`
      with correct added/removed lines; run again: `unchanged`.
- [ ] Include one blocked/invalid URL: expect a failure status and no charge
      for it in `chargedEventCounts`.
- [ ] If screenshots enabled: PNG appears in the key-value store under
      `screenshot-<hash>.png`, one `page-screenshot` charge per stored PNG.
- [ ] Confirm payout binding (贝宝) accepts the first payout when the $20
      threshold is reached; until then revenue is uncollected, not lost.
