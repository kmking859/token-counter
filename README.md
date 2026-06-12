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
- **Daily Breakdown** — per-day table of tokens split by type (input, output,
  cache read, cache write), total, cost, and the **blended $/1M** — your
  effective cost per million tokens that day. Cache-heavy days run cheap
  (reads bill at 0.1×); output- and cache-write-heavy days cost more, and the
  $/1M column makes that visible at a glance.
- **Cost by Model** — per-model token and dollar breakdown
- **Live Feed** — every API response as it lands, with cost

### Pro Plan view
- **Session Window gauge** — your **real** 5-hour session usage (%) and reset
  time, read live from Claude's own usage endpoint — the same number shown in
  the app under **Settings → Usage**
- **Weekly Limit gauge** — your real rolling 7-day usage (%) and reset time
- **API Value Today** — what today's usage would cost on pay-as-you-go
- **Plan Savings (MTD)** — month-to-date API-equivalent value minus your plan
  price, e.g. `+$50 saved — 3.2× plan price`

**Where the real percentages come from:** Anthropic doesn't publish plan caps
as token counts, so a local estimate can never match the app. Instead the
server reads your Claude Code OAuth token from `~/.claude/.credentials.json`
and polls `https://api.anthropic.com/api/oauth/usage` every 45 seconds — the
exact endpoint the desktop/web app's usage panel uses. The gauges therefore
match your settings panel and update in near real time as you work (across
Code, desktop, and web, since it's one account-wide meter).

> **Security:** the token is read locally and sent **only** to Anthropic's own
> API. It is never exposed to the browser (only the utilization % and reset
> times are sent to the page), never logged, and never written to the repo.
> `~/.claude/.credentials.json` lives in your home directory, not here.

**Fallback:** if you're signed out or the usage API is unreachable, the gauges
fall back to an estimate from your local token logs, scaled to your biggest
past session / week (you can pin a manual limit in **⚙**). The ⚙ panel also
sets your plan price (Pro / Max 5× / Max 20× / custom) for the savings math.
Settings persist in your browser.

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
