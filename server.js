#!/usr/bin/env node
/**
 * Claude Token Counter — local real-time usage dashboard.
 *
 * Watches Claude Code's JSONL transcript logs (~/.claude/projects/** /*.jsonl),
 * aggregates token usage + cost per model, and streams live updates to the
 * browser over Server-Sent Events. Zero dependencies — run with `node server.js`.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = process.env.PORT || 3333;
const CLAUDE_DIR = process.env.CLAUDE_DIR || path.join(os.homedir(), '.claude', 'projects');
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------------------------------------------------------------------------
// Pricing — USD per 1M tokens. Matched by substring against the model id.
// cacheWrite5m = 1.25x input, cacheWrite1h = 2x input, cacheRead = 0.1x input.
// ---------------------------------------------------------------------------
const PRICING = [
  { match: 'fable-5',    label: 'Fable 5',    input: 10.0, output: 50.0 },
  { match: 'opus-4-8',   label: 'Opus 4.8',   input: 5.0,  output: 25.0 },
  { match: 'opus-4-7',   label: 'Opus 4.7',   input: 5.0,  output: 25.0 },
  { match: 'opus-4-6',   label: 'Opus 4.6',   input: 5.0,  output: 25.0 },
  { match: 'opus-4-5',   label: 'Opus 4.5',   input: 5.0,  output: 25.0 },
  { match: 'opus-4',     label: 'Opus 4.x',   input: 15.0, output: 75.0 },
  { match: 'opus-3',     label: 'Opus 3',     input: 15.0, output: 75.0 },
  { match: 'sonnet-4-6', label: 'Sonnet 4.6', input: 3.0,  output: 15.0 },
  { match: 'sonnet-4-5', label: 'Sonnet 4.5', input: 3.0,  output: 15.0 },
  { match: 'sonnet',     label: 'Sonnet',     input: 3.0,  output: 15.0 },
  { match: 'haiku-4-5',  label: 'Haiku 4.5',  input: 1.0,  output: 5.0 },
  { match: 'haiku-3-5',  label: 'Haiku 3.5',  input: 0.8,  output: 4.0 },
  { match: 'haiku',      label: 'Haiku',      input: 0.25, output: 1.25 },
];
const FALLBACK_PRICE = { label: 'Unknown', input: 5.0, output: 25.0 };

function priceFor(model) {
  const m = (model || '').toLowerCase();
  for (const p of PRICING) if (m.includes(p.match)) return p;
  return { ...FALLBACK_PRICE, label: model || 'unknown' };
}

function entryCost(model, u) {
  const p = priceFor(model);
  const per = 1 / 1_000_000;
  const cc = u.cache_creation || {};
  const w5 = cc.ephemeral_5m_input_tokens ?? (u.cache_creation_input_tokens || 0);
  const w1 = cc.ephemeral_1h_input_tokens ?? 0;
  return (
    (u.input_tokens || 0) * p.input * per +
    (u.output_tokens || 0) * p.output * per +
    w5 * p.input * 1.25 * per +
    w1 * p.input * 2.0 * per +
    (u.cache_read_input_tokens || 0) * p.input * 0.1 * per
  );
}

// ---------------------------------------------------------------------------
// Aggregation state
// ---------------------------------------------------------------------------
const seen = new Set();           // dedupe key: messageId:requestId
const fileOffsets = new Map();    // file path -> bytes consumed
const fileRemainder = new Map();  // file path -> trailing partial line

const totals = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0, requests: 0 };
const perModel = new Map();       // model id -> {label, input, output, cacheWrite, cacheRead, cost, requests}
const perDay = new Map();         // 'YYYY-MM-DD' (local) -> {tokens, output, cost}
const minuteBuckets = new Map();  // epochMinute -> {tokens, output, cost}
const hourBuckets = new Map();    // epochHour -> {tokens, cost} — for 5h plan session windows
const recent = [];                // last N events for the activity feed
const RECENT_MAX = 30;

function localDay(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function record(model, u, ts, project) {
  const cost = entryCost(model, u);
  const inT = u.input_tokens || 0;
  const outT = u.output_tokens || 0;
  const cw = u.cache_creation_input_tokens || 0;
  const cr = u.cache_read_input_tokens || 0;
  const all = inT + outT + cw + cr;

  totals.input += inT; totals.output += outT;
  totals.cacheWrite += cw; totals.cacheRead += cr;
  totals.cost += cost; totals.requests += 1;

  let m = perModel.get(model);
  if (!m) { m = { label: priceFor(model).label, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0, requests: 0 }; perModel.set(model, m); }
  m.input += inT; m.output += outT; m.cacheWrite += cw; m.cacheRead += cr; m.cost += cost; m.requests += 1;

  const d = new Date(ts);
  if (!isNaN(d)) {
    const day = localDay(d);
    let dd = perDay.get(day);
    if (!dd) { dd = { tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }; perDay.set(day, dd); }
    dd.tokens += all; dd.input += inT; dd.output += outT; dd.cacheRead += cr; dd.cacheWrite += cw; dd.cost += cost;

    const min = Math.floor(d.getTime() / 60000);
    let mb = minuteBuckets.get(min);
    if (!mb) { mb = { tokens: 0, output: 0, cost: 0 }; minuteBuckets.set(min, mb); }
    mb.tokens += all; mb.output += outT; mb.cost += cost;

    const hr = Math.floor(d.getTime() / 3600000);
    let hb = hourBuckets.get(hr);
    if (!hb) { hb = { tokens: 0, cost: 0 }; hourBuckets.set(hr, hb); }
    hb.tokens += all; hb.cost += cost;
  }

  recent.unshift({ ts, model, project, input: inT, output: outT, cacheRead: cr, cacheWrite: cw, cost });
  if (recent.length > RECENT_MAX) recent.pop();
}

function processLine(line, project) {
  let obj;
  try { obj = JSON.parse(line); } catch { return false; }
  if (obj.type !== 'assistant' || !obj.message || !obj.message.usage) return false;
  const msg = obj.message;
  if (!msg.model || msg.model === '<synthetic>') return false;
  const key = `${msg.id || ''}:${obj.requestId || ''}`;
  if (key !== ':' && seen.has(key)) return false;
  if (key !== ':') seen.add(key);
  record(msg.model, msg.usage, obj.timestamp || new Date().toISOString(), project);
  return true;
}

function projectNameFor(filePath) {
  const rel = path.relative(CLAUDE_DIR, filePath);
  const dir = rel.split(path.sep)[0] || '';
  // Folder names look like D--GitHub-Token-Counter — keep the tail for readability
  const parts = dir.split('-').filter(Boolean);
  return parts.length > 1 ? parts.slice(1).join('-') : dir;
}

function consumeFile(filePath) {
  let stat;
  try { stat = fs.statSync(filePath); } catch { return 0; }
  let offset = fileOffsets.get(filePath) || 0;
  if (stat.size < offset) { // file truncated/rotated — re-read
    offset = 0;
    fileRemainder.set(filePath, '');
  }
  if (stat.size === offset) return 0;

  let fd;
  try { fd = fs.openSync(filePath, 'r'); } catch { return 0; }
  let added = 0;
  try {
    const len = stat.size - offset;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, offset);
    fileOffsets.set(filePath, stat.size);
    const text = (fileRemainder.get(filePath) || '') + buf.toString('utf8');
    const lines = text.split('\n');
    fileRemainder.set(filePath, lines.pop() || '');
    const project = projectNameFor(filePath);
    for (const line of lines) {
      if (line.trim() && processLine(line, project)) added++;
    }
  } finally {
    fs.closeSync(fd);
  }
  return added;
}

function listJsonl(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listJsonl(full, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

function fullScan() {
  let added = 0;
  for (const f of listJsonl(CLAUDE_DIR)) added += consumeFile(f);
  return added;
}

// ---------------------------------------------------------------------------
// Plan-style usage windows (Claude Pro/Max meters usage in 5-hour sessions
// plus a weekly cap). Sessions start at the first activity after the previous
// window expires, aligned to the hour — same approach ccusage uses.
// ---------------------------------------------------------------------------
const SESSION_HOURS = 5;

function planWindows(now) {
  // Group all history into sequential 5h blocks so we know both the current
  // window and the biggest window ever observed (used to auto-calibrate the
  // gauges — Anthropic doesn't publish exact plan caps).
  const hours = [...hourBuckets.keys()].sort((a, b) => a - b);
  const blocks = [];
  let cur = null;
  for (const h of hours) {
    if (!cur || h >= cur.startHour + SESSION_HOURS) {
      cur = { startHour: h, cost: 0, tokens: 0 };
      blocks.push(cur);
    }
    const b = hourBuckets.get(h);
    cur.cost += b.cost; cur.tokens += b.tokens;
  }

  let session = { active: false, start: null, end: null, cost: 0, tokens: 0 };
  const nowHour = Math.floor(now.getTime() / 3600000);
  const last = blocks[blocks.length - 1];
  if (last && nowHour < last.startHour + SESSION_HOURS) {
    session = {
      active: true,
      start: last.startHour * 3600000,
      end: (last.startHour + SESSION_HOURS) * 3600000,
      cost: last.cost,
      tokens: last.tokens,
    };
  }

  // biggest COMPLETED session — exclude the currently-active window so a fresh
  // session's gauge starts low and climbs toward your historical peak, instead
  // of the in-progress session always being its own 100%.
  let maxSession = { cost: 0, tokens: 0 };
  const activeStart = session.active ? last.startHour : null;
  for (const b of blocks) {
    if (b.startHour === activeStart) continue;
    if (b.cost > maxSession.cost) maxSession = { cost: b.cost, tokens: b.tokens };
  }

  const weekly = { cost: 0, tokens: 0 };
  for (let i = 0; i < 7; i++) {
    const d = new Date(now); d.setDate(d.getDate() - i);
    const v = perDay.get(localDay(d));
    if (v) { weekly.cost += v.cost; weekly.tokens += v.tokens; }
  }

  // biggest fully-COMPLETED 7-day window (exclude any window overlapping today,
  // so the rolling current week climbs toward the baseline rather than being it)
  const dayCost = new Map();
  for (const [day, v] of perDay) {
    dayCost.set(Math.floor(Date.parse(day + 'T00:00:00') / 86400000), v.cost);
  }
  const todayIdx = Math.floor(Date.parse(localDay(now) + 'T00:00:00') / 86400000);
  let maxWeekly = 0;
  for (const start of dayCost.keys()) {
    if (start + 6 >= todayIdx) continue; // window includes today — it's the "current" one
    let sum = 0;
    for (let i = 0; i < 7; i++) sum += dayCost.get(start + i) || 0;
    if (sum > maxWeekly) maxWeekly = sum;
  }

  const month = { cost: 0, tokens: 0 };
  const monthKey = localDay(now).slice(0, 7);
  for (const [day, v] of perDay) {
    if (day.startsWith(monthKey)) { month.cost += v.cost; month.tokens += v.tokens; }
  }

  return { session, weekly, month, maxSession, maxWeekly };
}

// ---------------------------------------------------------------------------
// Real plan usage — the same figures the Claude app's Settings → Usage panel
// shows. Read the local OAuth token and poll Anthropic's usage endpoint.
// The token is read from disk and sent ONLY to api.anthropic.com; it is never
// exposed to the browser (only the utilization %/reset times are) or logged.
// ---------------------------------------------------------------------------
const CRED_PATH = path.join(os.homedir(), '.claude', '.credentials.json');
const planUsage = {
  available: false, error: null, fetchedAt: null, plan: null,
  session: null, weekly: null, weeklyOpus: null, extra: null,
};

function readOAuthToken() {
  try {
    const o = JSON.parse(fs.readFileSync(CRED_PATH, 'utf8')).claudeAiOauth;
    if (o && o.accessToken) return { token: o.accessToken, sub: o.subscriptionType };
  } catch {}
  return null;
}

async function fetchPlanUsage() {
  const cred = readOAuthToken();
  if (!cred) { planUsage.available = false; planUsage.error = 'no_credentials'; broadcast(); return; }
  try {
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        Authorization: `Bearer ${cred.token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'anthropic-version': '2023-06-01',
      },
    });
    if (res.status === 401) { planUsage.available = false; planUsage.error = 'token_expired'; broadcast(); return; }
    if (!res.ok) { planUsage.error = 'http_' + res.status; broadcast(); return; }
    const u = await res.json();
    const win = w => (w && typeof w.utilization === 'number')
      ? { utilization: w.utilization, resetsAt: w.resets_at } : null;
    planUsage.available = true;
    planUsage.error = null;
    planUsage.fetchedAt = new Date().toISOString();
    planUsage.plan = cred.sub || null;
    planUsage.session = win(u.five_hour);
    planUsage.weekly = win(u.seven_day);
    planUsage.weeklyOpus = win(u.seven_day_opus);
    planUsage.extra = (u.extra_usage && u.extra_usage.is_enabled) ? {
      utilization: u.extra_usage.utilization,
      used: u.extra_usage.used_credits,
      limit: u.extra_usage.monthly_limit,
      currency: u.extra_usage.currency,
    } : null;
  } catch {
    planUsage.error = 'fetch_failed';
  }
  broadcast();
}

// ---------------------------------------------------------------------------
// Snapshot for clients
// ---------------------------------------------------------------------------
function snapshot() {
  const now = new Date();
  const today = perDay.get(localDay(now)) || { tokens: 0, output: 0, cost: 0 };

  // tokens in the trailing 60 seconds-ish: current + previous minute, weighted
  const nowMin = Math.floor(now.getTime() / 60000);
  const cur = minuteBuckets.get(nowMin) || { tokens: 0, output: 0, cost: 0 };
  const prev = minuteBuckets.get(nowMin - 1) || { tokens: 0, output: 0, cost: 0 };
  const frac = (now.getTime() % 60000) / 60000;
  const rate = Math.round(cur.tokens + prev.tokens * (1 - frac));

  // last 60 minutes series
  const series = [];
  for (let i = 59; i >= 0; i--) {
    const b = minuteBuckets.get(nowMin - i);
    series.push(b ? b.tokens : 0);
  }

  // last 14 days — full per-type breakdown
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now); d.setDate(d.getDate() - i);
    const key = localDay(d);
    const v = perDay.get(key) || { tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    days.push({
      day: key.slice(5), fullDay: key,
      tokens: v.tokens, input: v.input, output: v.output,
      cacheRead: v.cacheRead, cacheWrite: v.cacheWrite, cost: v.cost,
    });
  }

  const models = [...perModel.entries()]
    .map(([id, m]) => ({ id, ...m }))
    .sort((a, b) => b.cost - a.cost);

  return {
    now: now.toISOString(),
    totals,
    today,
    rate,
    series,
    days,
    models,
    recent,
    requests: totals.requests,
    plan: planWindows(now),
    planUsage,
  };
}

// ---------------------------------------------------------------------------
// SSE plumbing
// ---------------------------------------------------------------------------
const clients = new Set();
let broadcastQueued = false;

function broadcast() {
  if (broadcastQueued) return;
  broadcastQueued = true;
  setTimeout(() => {
    broadcastQueued = false;
    const payload = `data: ${JSON.stringify(snapshot())}\n\n`;
    for (const res of clients) res.write(payload);
  }, 250);
}

// ---------------------------------------------------------------------------
// File watching
// ---------------------------------------------------------------------------
function startWatcher() {
  try {
    fs.watch(CLAUDE_DIR, { recursive: true }, (_event, filename) => {
      if (!filename || !filename.endsWith('.jsonl')) return;
      const full = path.join(CLAUDE_DIR, filename);
      if (consumeFile(full) > 0) broadcast();
    });
    console.log(`Watching ${CLAUDE_DIR} for live usage...`);
  } catch (err) {
    console.warn(`fs.watch failed (${err.message}); falling back to polling.`);
  }
  // Safety-net poll: catches anything fs.watch misses, and keeps the
  // per-minute rate ticking down for connected clients.
  setInterval(() => {
    if (fullScan() > 0) broadcast();
  }, 5000);
  setInterval(() => { if (clients.size) broadcast(); }, 2000);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];

  if (url === '/api/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(snapshot()));
    return;
  }

  if (url === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  // static
  const file = url === '/' ? '/index.html' : url;
  const safe = path.normalize(file).replace(/^([.][.][/\\])+/, '');
  const full = path.join(PUBLIC_DIR, safe);
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
});

console.log('Scanning existing usage logs...');
const t0 = Date.now();
fullScan();
console.log(`Indexed ${totals.requests} API responses in ${Date.now() - t0}ms`);
console.log(`Lifetime: ${(totals.input + totals.output + totals.cacheRead + totals.cacheWrite).toLocaleString()} tokens | $${totals.cost.toFixed(2)}`);

startWatcher();

// Real plan usage (OAuth) — poll every 45s; the settings panel updates about
// once a minute, so this stays in step without hammering the endpoint.
fetchPlanUsage();
setInterval(fetchPlanUsage, 45000);

server.listen(PORT, () => {
  console.log(`\n  ⚡ Token Counter running at http://localhost:${PORT}\n`);
});
