# n8n template submission pack — Keyword monitor → Telegram

Status: **draft, not yet import-tested.** Per n8n's rules, Hang must import this
exact JSON into a fresh workflow, follow the setup steps below, and confirm the
output before submitting. AI-assisted templates are welcome, but the creator
must review and test every node and is responsible for the result.

## Proposed title

Monitor a web page or feed for keywords and send Telegram alerts

Note: n8n's Creator portal generates the library title and description
automatically, so this title is a reference for the workflow name. The text
reviewers and users actually read is the yellow overview sticky note on the
canvas (186 words, with `### How it works`, `### Setup`, `### Customization`).

## Description (reference copy)

**Who it is for.** Anyone who checks the same page, RSS feed, or JSON API by
hand waiting for a word to appear: an "in stock" label coming back, a job
posting, a "sold out" or "maintenance" status word, a name in release notes.
It watches for words appearing or disappearing, not for numeric values
changing — a price that changes while the same keywords stay on the page
does not trigger an alert.

**How it works.** Every 30 minutes the workflow fetches one configured URL as
text, strips markup, and searches for comma-separated keywords. It sends a
Telegram alert only when the matched keyword set changes, or again after a
configurable repeat-alert cooldown (default 24 hours; `0` means never repeat).
The last matched set is remembered in workflow static data, so an unchanged
page does not alert on every run, and a keyword that disappears and later
reappears alerts again.

**Setup.** Connect a Telegram bot credential, then set the source URL, label,
keywords, and chat ID in one settings node.

**Limitations.** One source per workflow copy. No login-protected pages, no
JavaScript rendering, no CAPTCHA bypass. Fetch failures surface as execution
errors rather than Telegram messages.

## What the user must fill in

All values live in the **Set monitor settings** node:

| Field | Example in template | What to set |
| --- | --- | --- |
| `sourceUrl` | `https://example.com` | The web page, RSS feed, or JSON API to watch |
| `sourceLabel` | `Example Domain` | Short name shown in the alert |
| `keywords` | `example domain` | Comma-separated words/phrases (newlines and semicolons also work) |
| `telegramChatId` | `REPLACE_WITH_YOUR_CHAT_ID` | Numeric chat ID the bot should message |
| `caseSensitive` | `false` | `true` for exact-case matching |
| `repeatAlertCooldownHours` | `24` | Hours before re-alerting an unchanged match; `0` = never repeat |

Plus one credential: **Telegram account** on the **Send Telegram alert** node.
Create a bot with BotFather, then add the token as an n8n Telegram credential.
The token never goes into a node, the JSON, or this document.

To find a chat ID: message the bot once, then open
`https://api.telegram.org/bot<token>/getUpdates` in a browser and read
`message.chat.id`. That URL contains the bot token, so treat it as a secret:
do not share it, screenshot it, or paste it anywhere. For a group, add the bot to the group first; group chat IDs
are negative numbers.

## Setup steps (as the reviewer/user follows them)

1. Import `keyword-monitor-telegram.json` into a fresh workflow.
2. Open **Send Telegram alert** and connect your Telegram credential.
3. In **Set monitor settings**, replace the chat ID with your own. Leave the
   example URL and keyword for the first test.
4. Run the workflow manually. `example domain` should match, take the true
   branch of **New keyword match?**, and deliver a Telegram message.
5. Change the keyword to something absent and run again: it should take the
   **No alert needed** branch and send nothing.
6. Set your real source URL, label, and keywords. Adjust the schedule in
   **Check every 30 minutes** if needed.
7. Publish/activate the workflow. The schedule only runs, and deduplication
   state only persists, for production executions of a published workflow —
   manual test runs do not save static data, so repeat-match suppression can
   only be verified across two scheduled runs. Expect the first scheduled
   run to alert once more even if your manual test already sent an alert —
   the manual run saved no deduplication state, so this is not a dedup bug.

## How it works, node by node

1. **Check every 30 minutes** (Schedule Trigger) — starts the check.
2. **Set monitor settings** (Edit Fields) — every value the user changes.
3. **Fetch source content** (HTTP Request) — GETs the URL as text with a
   15-second timeout.
4. **Match keywords and deduplicate** (Code) — strips HTML/scripts/styles,
   decodes basic entities, finds matched keywords, extracts a context snippet,
   compares the matched set with workflow static data, builds the alert text.
   It only reads state and decides; it does not mark anything as alerted.
5. **New keyword match?** (IF) — routes on `shouldAlert`.
6. **Send Telegram alert** (Telegram, retries up to 3 times) followed by
   **Remember sent alert** (Code), which writes the alerted set to static
   data only after Telegram accepts the message — if sending fails, the
   match is not marked as alerted and the next run retries it. The false
   branch goes to **No alert needed** (NoOp). The HTTP fetch also retries
   up to 3 times.

Canvas documentation: one yellow overview sticky (top-left, 186 words) and
three white section stickies (15–16 words each) grouping configure / fetch and
match / alert, per n8n's sticky-note guidelines for workflows with 4+ nodes.

## Limitations

- One URL per workflow copy; duplicate the workflow for more sources.
- Public, server-rendered content only: no login, cookies, JavaScript
  rendering, or CAPTCHA handling. Some sites block non-browser clients.
- Matching is substring-based on extracted plain text; it does not understand
  page structure, and very dynamic pages may match navigation/footer text.
- Deduplication remembers the matched keyword *set*, not page content: if the
  same keyword stays present while surrounding text changes, no new alert is
  sent until the cooldown expires.
- Keywords are comma-separated (newlines and semicolons also work), so a
  single keyword cannot itself contain a comma, semicolon, or newline.
- Static data persists only for production runs of a published workflow.
  Deduplication state for an alert is saved only after Telegram accepts the
  message; a failed send leaves the match unmarked so the next scheduled
  run alerts again instead of the alert being lost for the cooldown.
- Fetch errors (DNS, timeout, HTTP error status) fail the execution visibly;
  they do not send a Telegram message.

## Submission requirements checked against official sources

Verified 2026-12-12 against n8n's own pages:

- Creator Hub overview: a template is a workflow plus setup instructions;
  someone else must be able to import it, follow the instructions, and get the
  expected result. The Creator portal generates title and description
  automatically. AI assistance is welcome if reviewed and tested.
  https://n8n.notion.site/n8n-Creator-hub-7bd2cbe0fce0449198ecb23ff4a2f76f
- Submission guidelines: solve a specific useful problem with enough substance
  (not a trigger plus a single action); original work; descriptive node
  names; review every AI-generated node/expression/claim; test with
  representative inputs before submitting.
  https://n8n.notion.site/Template-submission-guidelines-9959894476734da3b402c90b124b1f77
- Sticky-note guidelines: exactly one yellow overview note, top-left,
  100–300 words, with `### How it works` and `### Setup` headings
  (`### Customization` optional); white section notes under 50 words for
  workflows with 4+ nodes; red warning notes sparingly (none used here).
  https://n8n.notion.site/Add-sticky-notes-to-templates-2aa5b6e0c94f8058b0aefddd02655887
- Creator program rules: submit and track in the Creator Dashboard; review
  usually within a week; new creators submit one template at a time; after
  3 approved templates you become a verified creator and may publish paid
  templates. Export JSON with secrets, personal data, and account references
  removed; re-import the exported JSON into a fresh workflow and test by
  following your own instructions before submitting.
  https://support.n8n.io/article/becoming-an-n8n-template-creator-and-getting-help

How this draft complies: descriptive node names throughout; no secrets, chat
IDs, or account references in the JSON (Telegram credential is a name-only
placeholder, chat ID is `REPLACE_WITH_YOUR_CHAT_ID`); overview sticky 186
words with the required headings; three section stickies under 50 words;
reusable logic beyond a single action (settings node, text extraction,
keyword matching, snippet, deduplication, branching).

## What was validated locally, and what was not

Validated without an n8n instance:

- JSON parses; node names unique; every connection targets an existing node.
- No token/key-shaped strings in the file; Telegram credential carries no ID.
- Overview sticky is 186 words; section stickies are 15–16 words.
- The Code nodes' JavaScript parses and was simulated with stubbed n8n
  globals: first match alerts without writing state, a simulated failed
  Telegram send leaves the match unmarked so the next run re-alerts, after
  the post-send commit an unchanged match is suppressed, cooldown expiry
  re-alerts, no-match clears state, reappearance alerts again, a source URL
  containing `&` is HTML-escaped in the alert text, case-differing duplicate
  keywords collapse to one, JSON-API-shaped responses match.

Not tested (needs a real n8n instance before submission):

- Import into n8n: node `typeVersion`s (Schedule Trigger 1.2, Edit Fields
  3.4, HTTP Request 4.2, Code 2, IF 2.2, Telegram 1.2), parameter schemas
  (HTTP response-format options, IF boolean condition, Telegram
  `additionalFields.parse_mode`), and sticky-note colors (overview set to
  color 4, sections to color 7 — confirm on canvas that the overview renders
  yellow and sections white/gray, adjust if the palette mapping differs).
- Live fetch of a real page/feed/API and the exact HTTP output shape.
- Real Telegram delivery with Hang's bot credential and chat ID.
- Schedule firing and static-data deduplication across two production runs,
  including that the post-Telegram Code node can read the match node's
  output and that a failed Telegram send really leaves state unmarked.
- Whether a similar keyword-monitor template already exists in the library
  (guidelines ask creators to search first and fill a gap or improve on
  existing approaches) — check before submitting.

## Pre-submission checklist for Hang

1. Register the n8n Creator account (Hang does this himself).
2. Import the JSON into a fresh n8n workflow; fix any import warnings.
3. Confirm sticky colors: one yellow overview top-left, white section notes.
4. Connect a Telegram bot credential; set a real chat ID; run the match and
   no-match tests in the setup steps above.
5. Publish, wait for two scheduled runs against a page containing the
   keyword, confirm only the first alerts.
6. Search the template library for similar keyword monitors; note how this
   one differs (dedup + cooldown + one settings node) if asked.
7. Submit the tested JSON via the Creator Dashboard (one template at a time
   until verified after 3 approvals).
