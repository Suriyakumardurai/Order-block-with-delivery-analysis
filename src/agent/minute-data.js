'use strict';

/**
 * Minute-by-minute recorder for the same-day brain. History only exists from the day recording starts
 * (NSE publishes daily files only), so every poll during the session is stored for EVERY stock with the
 * funnel's read: price, VWAP, buy dominance, cumulative delta, book imbalance, funnel side / strength.
 * One JSON line per poll in data/minute/<day>.jsonl; days before today are gzipped (~1 MB a day).
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const r2 = v => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const FLOW = { BULL: 'B', BEAR: 'R', FLAT: 'F' };

/** One poll -> compact line: { t, r: [[sym, ltp, vwap, buyPct, cvd, imb, funnel B/R/F, strength, agree, n], ...] } */
function snapshot(stocks, flowBySymbol, ts) {
  const r = [];
  for (const s of stocks) {
    if (!(s?.ltp > 0)) continue;
    const f = flowBySymbol?.[s.symbol];
    r.push([s.symbol, r2(s.ltp), r2(s.vwap), r2(s.buy_pct), Math.round(Number(s.cvd) || 0), r2(s.imb), FLOW[f?.side] || null, r2(f?.strengthScore), f?.agree ?? null, f?.n ?? null, r2(s.prev)]);
  }
  return { t: ts, r };
}

const fileOf = (dir, day, gz = false) => path.join(dir, `${day}.jsonl${gz ? '.gz' : ''}`);

function append(dir, day, snap) {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(fileOf(dir, day), JSON.stringify(snap) + '\n');
}

/** gzips every plain day file older than today; returns how many were packed */
function compact(dir, today) {
  let n = 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const f of names) {
    const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
    if (!m || m[1] >= today) continue;
    const src = path.join(dir, f);
    fs.writeFileSync(`${src}.gz.tmp`, zlib.gzipSync(fs.readFileSync(src)));
    fs.renameSync(`${src}.gz.tmp`, `${src}.gz`);
    fs.unlinkSync(src);
    n++;
  }
  return n;
}

function listDays(dir) {
  try {
    const set = new Set();
    for (const f of fs.readdirSync(dir)) { const m = /^(\d{4}-\d{2}-\d{2})\.jsonl(\.gz)?$/.exec(f); if (m) set.add(m[1]); }
    return [...set].sort();
  } catch { return []; }
}

function loadDay(dir, day) {
  let txt;
  try {
    const gz = fileOf(dir, day, true);
    txt = fs.existsSync(gz) ? zlib.gunzipSync(fs.readFileSync(gz)).toString('utf8') : fs.readFileSync(fileOf(dir, day), 'utf8');
  } catch { return []; }
  const out = [];
  for (const line of txt.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* half-written last line */ }
  }
  return out;
}

module.exports = { snapshot, append, compact, listDays, loadDay };
