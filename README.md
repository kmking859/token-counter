# ⚡ Claude Token Counter

A local, real-time dashboard that tracks your Claude Code token usage and spend.
Dark, neon, zero dependencies.

![dashboard](https://img.shields.io/badge/runtime-Node%2018%2B-00e5ff)

## How it works

Claude Code writes a JSONL transcript for every session under
`~/.claude/projects/`. Each assistant message in those logs carries the exact
`usage` block returned by the API (input, output, cache-read, and cache-write
tokens, per model). This app:

1. Indexes all existing logs on startup (deduplicated by message + request id)
2. Watches the directory and tails new log lines **as they are written** —
   so the counters tick up live while Claude is responding
3. Streams aggregated stats to the browser over Server-Sent Events

## Run it

```sh
node server.js
```

Then open **http://localhost:3333**

Options (environment variables):

| Var | Default | Purpose |
|---|---|---|
| `PORT` | `3333` | HTTP port |
| `CLAUDE_DIR` | `~/.claude/projects` | Log directory to watch |

## Two views — toggle in the header

### API Billing view
- **Tokens Today / Spend Today** — animated live counters
- **Burn Rate** — tokens consumed per minute, right now
- **Live Activity** — 60-minute sparkline of token flow
- **Daily Usage** — 14-day history
- **Cost by Model** — per-model token and dollar breakdown
- **Live Feed** — every API response as it lands, with cost

### Pro Plan view
- **Session Window gauge** — Claude plans meter usage in rolling 5-hour
  sessions; this shows how much of the current window you've used and when
  it resets
- **Weekly Cap gauge** — rolling 7-day usage
- **API Value Today** — what today's usage would cost on pay-as-you-go
- **Plan Savings (MTD)** — month-to-date API-equivalent value minus your plan
  price, e.g. `+$25 saved — 2.2× plan price`

**How the gauges scale:** Anthropic doesn't publish exact plan caps (they
vary by model mix and load), so by default the gauges **auto-calibrate** —
100% is the biggest 5-hour session / 7-day week ever seen in your logs.
That means the gauge can't read "over"; a record-setting session simply
becomes the new 100% (flagged 🔥). If you know roughly where you actually
hit Claude's limit (e.g. the session where you got rate-limited), open **⚙**
and enter that as an API-equivalent dollar amount to pin the scale. The ⚙
panel also sets your plan (Pro / Max 5× / Max 20× / custom) for the savings
math. Settings persist in your browser.

## Pricing

Costs are computed from the official Anthropic rate card (per 1M tokens):

| Model | Input | Output |
|---|---|---|
| Fable 5 | $10.00 | $50.00 |
| Opus 4.5–4.8 | $5.00 | $25.00 |
| Sonnet 4.x | $3.00 | $15.00 |
| Haiku 4.5 | $1.00 | $5.00 |

Cache writes are billed at 1.25× input (5-minute TTL) or 2× input (1-hour TTL);
cache reads at 0.1× input. The app reads the 5m/1h split from the logs for
accurate cache-write costing. Edit the `PRICING` table at the top of
`server.js` if rates change.

> Note: if you're on a Claude subscription (Pro/Max) rather than pay-as-you-go
> API billing, the dollar figures represent the *equivalent API value* of your
> usage, not an actual charge.
