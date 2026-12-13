// Pay-per-event pricing. These constants must stay in sync with
// .actor/pay_per_event.json (the file Apify Console reads when monetization
// is configured). Prices are per single event; the Store displays them
// scaled per 1,000 events.
//
// Economics (verified 2026-12-13, see apify-topic-scan note):
// developer profit = 0.8 * revenue - platform costs; compute $0.20/CU;
// HTTP-only checks cost ~$0.007/1k pages, so margin is dominated by
// avoiding residential proxies and browser use except as a paid extra.
export const PRICING = {
    // $1.00 per 1,000 successful page checks (launch pricing).
    pageCheck: { eventName: 'page-check', priceUsd: 0.001 },
    // $3.00 per 1,000 screenshots actually captured and stored.
    pageScreenshot: { eventName: 'page-screenshot', priceUsd: 0.003 },
    // Phase 2, not built yet: $5.00 per 1,000 AI change summaries.
    // Designed for here so the event name/price are reserved in one place.
    aiChangeSummary: { eventName: 'ai-change-summary', priceUsd: 0.005 },
};
