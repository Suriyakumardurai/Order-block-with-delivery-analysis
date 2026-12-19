'use strict';

/**
 * Model scorecard: grades what the Funnel (intraday) and the Delivery Scanner predicted
 * against the prices that followed, and says in plain words whether it is beating the market
 * after costs. Measurement only: nothing here changes a weight or places an order.
 *
 * Predictions
 *   FUNNEL_SIGNAL  a stock whose live flow read BULL/BEAR with `agree >= minAgree`, one per
 *                  symbol+side per cooldown (so a 60-poll streak counts once)
 *   DELIVERY       a pick locked at 10:00 (long only)
 *
 * Grading uses the stored `flow_snapshots` (every in-session poll: ltp per stock), so the same
 * price series grades the signal and measures the market. A price is only used when a snapshot
 * exists within `tolMs` of the target time; otherwise the field stays null (never guessed).
 *
 * Every result is { r, m }:  r = directional % return of the prediction, m = equal-weight mean
 * % move of all stocks over the same window. Excess = r - dir * m, i.e. what the stock did
 * beyond the market. Costs are subtracted from the excess before a verdict is given.
 */

const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const FUNNEL_HORIZONS = ['15', '30', '60', 'close'];
const DELIVERY_INTRADAY = ['11:00', '12:00', '13:00', '14:00', '15:00', 'close'];
const DELIVERY_DAILY = ['1d', '3d', '5d', '10d'];
const DEFAULT_TOL_MS = 150000;
const MIN_MARKET_STOCKS = 30;

const isNum = v => typeof v === 'number' && Number.isFinite(v);
const round = (v, d = 2) => (isNum(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

function istDay(ms) {
  return new Date(Number(ms) + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function istMinutes(ms) {
  const d = new Date(Number(ms) + IST_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function dayStartMs(day) {
  return Date.parse(`${day}T00:00:00+05:30`);
}

function closeMsOf(day) {
  return Date.parse(`${day}T15:30:00+05:30`);
}

function clockMs(day, hhmm) {
  return Date.parse(`${day}T${hhmm}:00+05:30`);
}

// ---------- snapshot index ----------

/**
 * @param {Array} snaps [{ ts, stocks: [{ symbol, ltp, ... }] }] oldest first
 * @returns {{ snaps: Array<{ts:number, px: Map<string,number>}>, times: number[] }}
 */
function buildIndex(snaps = []) {
  const out = [];
  for (const s of snaps) {
    const px = new Map();
    for (const st of s.stocks || []) {
      const p = Number(st.ltp);
      if (st.symbol && isNum(p) && p > 0) px.set(st.symbol, p);
    }
    out.push({ ts: Number(s.ts), px });
  }
  out.sort((a, b) => a.ts - b.ts);
  return { snaps: out, times: out.map(s => s.ts) };
}

/** The snapshot closest to `target` within `tolMs`, or null. */
function findSnap(index, target, tolMs = DEFAULT_TOL_MS) {
  const { times, snaps } = index;
  if (!times.length) return null;
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  let best = lo;
  if (lo > 0 && Math.abs(times[lo - 1] - target) <= Math.abs(times[lo] - target)) best = lo - 1;
  return Math.abs(times[best] - target) <= tolMs ? snaps[best] : null;
}

/** Equal-weight mean % move of every stock priced in both snapshots (null if too few). */
function marketMove(a, b) {
  if (!a || !b) return null;
  let sum = 0;
  let n = 0;
  for (const [sym, p0] of a.px) {
    const p1 = b.px.get(sym);
    if (!p1) continue;
    const r = (p1 / p0 - 1) * 100;
    if (Math.abs(r) > 25) continue; // a bad tick, not a market move
    sum += r;
    n++;
  }
  return n >= MIN_MARKET_STOCKS ? round(sum / n, 3) : null;
}

// ---------- predictions ----------

/**
 * One prediction per symbol+side per cooldown, from the flow snapshots of ONE session.
 * Deterministic, so running it again over the same snapshots yields the same rows.
 */
function extractSignals(snaps = [], { minAgree = 4, cooldownMin = 20 } = {}) {
  const last = new Map();
  const out = [];
  for (const s of [...snaps].sort((a, b) => a.ts - b.ts)) {
    for (const st of s.stocks || []) {
      if (st.side !== 'BULL' && st.side !== 'BEAR') continue;
      if (!(Number(st.agree) >= minAgree)) continue;
      const ltp = Number(st.ltp);
      if (!isNum(ltp) || ltp <= 0) continue;
      const key = `${st.symbol}|${st.side}`;
      const prev = last.get(key);
      if (prev !== undefined && s.ts - prev < cooldownMin * 60000) continue;
      last.set(key, s.ts);
      out.push({
        model: 'FUNNEL_SIGNAL',
        symbol: st.symbol,
        side: st.side,
        dir: st.side === 'BULL' ? 1 : -1,
        session_date: istDay(s.ts),
        t0: s.ts,
        entry: ltp,
        features: {
          agree: st.agree ?? null,
          checks: st.checks ?? null,
          strength: st.strength ?? null,
          buyPct: st.buyPct ?? null,
        },
      });
    }
  }
  return out;
}

function pointResult(dir, entry, snap0, snapT, sym) {
  const p = snapT?.px.get(sym);
  if (!p || !(entry > 0)) return null;
  return { r: round(((p - entry) / entry) * 100 * dir, 3), m: marketMove(snap0, snapT) };
}

/**
 * Fills the funnel horizons that are due. Pure: returns { res, status, changed }.
 * @param {object} row { symbol, dir, t0, entry, session_date, res }
 */
function gradeFunnel(row, index, nowMs, tolMs = DEFAULT_TOL_MS) {
  const res = { ...(row.res || {}) };
  let changed = false;
  const closeMs = closeMsOf(row.session_date);
  const snap0 = findSnap(index, row.t0, 1000) || findSnap(index, row.t0, tolMs);
  for (const h of ['15', '30', '60']) {
    if (res[h]) continue;
    const target = row.t0 + Number(h) * 60000;
    if (target > closeMs || nowMs < target + tolMs) continue;
    const pt = pointResult(row.dir, row.entry, snap0, findSnap(index, target, tolMs), row.symbol);
    if (pt) {
      res[h] = pt;
      changed = true;
    }
  }
  let status = row.status || 'PENDING';
  if (nowMs >= closeMs + tolMs && !res.close) {
    // the last snapshot inside the final 10 minutes of the session
    const tail = index.snaps.filter(s => s.ts >= closeMs - 10 * 60000 && s.ts <= closeMs + tolMs).pop();
    const pt = pointResult(row.dir, row.entry, snap0, tail, row.symbol);
    if (pt) {
      res.close = pt;
      changed = true;
    }
    status = res.close ? 'DONE' : 'INCOMPLETE';
  }
  return { res, status, changed: changed || status !== row.status };
}

/**
 * Delivery pick, intraday part: marks every hour from the 10:00 lock to the close.
 * Daily horizons (1/3/5/10d) come from the pick's own outcome row and the universe move.
 */
function gradeDeliveryIntraday(row, index, nowMs, tolMs = DEFAULT_TOL_MS) {
  const res = { ...(row.res || {}) };
  let changed = false;
  const closeMs = closeMsOf(row.session_date);
  const snap0 = findSnap(index, row.t0, tolMs);
  for (const hhmm of DELIVERY_INTRADAY.filter(k => k !== 'close')) {
    if (res[hhmm]) continue;
    const target = clockMs(row.session_date, hhmm);
    if (target <= row.t0 || nowMs < target + tolMs) continue;
    const pt = pointResult(1, row.entry, snap0, findSnap(index, target, tolMs), row.symbol);
    if (pt) {
      res[hhmm] = pt;
      changed = true;
    }
  }
  if (!res.close && nowMs >= closeMs + tolMs) {
    const tail = index.snaps.filter(s => s.ts >= closeMs - 10 * 60000 && s.ts <= closeMs + tolMs).pop();
    const pt = pointResult(1, row.entry, snap0, tail, row.symbol);
    if (pt) {
      res.close = pt;
      changed = true;
    }
  }
  return { res, changed };
}

// ---------- statistics ----------

/** Wilson 95% interval for k successes in n trials, in percent. */
function wilson(k, n, z = 1.96) {
  if (!(n > 0)) return null;
  const p = k / n;
  const den = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den;
  return [round((centre - half) * 100, 1), round((centre + half) * 100, 1)];
}

/**
 * Summary of one horizon over a set of rows.
 *  hitPct       % of predictions that moved the predicted way (flat ones left out)
 *  beatMktPct   % that did better than the market over the same window
 *  netExcess    average excess return minus the round-trip cost: the number that matters
 * Verdict (never stronger than the evidence):
 *  COLLECTING   fewer than minN results
 *  NO EDGE      net of cost the average is zero or negative
 *  UNCLEAR      positive net, but not clearly beating the market (or too few sessions)
 *  EDGE?        positive net AND the beat-the-market rate's 95% interval is above 50%, over enough sessions
 */
function summarizeHorizon(rows, key, { costPct = 0, minN = 30, minDays = 5 } = {}) {
  const pts = [];
  const days = new Set();
  for (const row of rows) {
    const x = row.res?.[key];
    if (!x || !isNum(x.r)) continue;
    pts.push({ r: x.r, ex: isNum(x.m) ? round(x.r - row.dir * x.m, 3) : null });
    days.add(row.session_date);
  }
  const n = pts.length;
  if (!n) return { n: 0, nDays: 0, verdict: 'COLLECTING' };
  const up = pts.filter(p => p.r > 0).length;
  const down = pts.filter(p => p.r < 0).length;
  const withEx = pts.filter(p => p.ex !== null);
  const beat = withEx.filter(p => p.ex > 0).length;
  const lose = withEx.filter(p => p.ex < 0).length;
  const avg = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const avgRet = avg(pts.map(p => p.r));
  const avgExcess = avg(withEx.map(p => p.ex));
  const net = (avgExcess ?? avgRet) - costPct;
  const beatCi = wilson(beat, beat + lose);
  let verdict;
  if (n < minN) verdict = 'COLLECTING';
  else if (net <= 0) verdict = 'NO EDGE';
  else if (beatCi && beatCi[0] > 50 && days.size >= minDays) verdict = 'EDGE?';
  else verdict = 'UNCLEAR';
  return {
    n,
    nDays: days.size,
    hitPct: up + down ? round((up / (up + down)) * 100, 1) : null,
    hitCi: wilson(up, up + down),
    avgRet: round(avgRet, 3),
    avgExcess: round(avgExcess, 3),
    netExcess: round(net, 3),
    beatMktPct: beat + lose ? round((beat / (beat + lose)) * 100, 1) : null,
    beatCi,
    verdict,
  };
}

function groupRows(rows, keyFn) {
  const map = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    if (k === null || k === undefined) continue;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}

function table(rows, keyFn, horizons, opts, { desc = false } = {}) {
  const out = [...groupRows(rows, keyFn).entries()].map(([key, rs]) => {
    const o = { key: String(key), n: rs.length };
    for (const h of horizons) o[h] = summarizeHorizon(rs, h, opts);
    return o;
  });
  out.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
  return desc ? out.reverse() : out;
}

function hourBucket(ms) {
  const m = istMinutes(ms);
  const h = Math.floor(m / 60);
  return `${String(h).padStart(2, '0')}:00–${String(h + 1).padStart(2, '0')}:00`;
}

function strengthBucket(v) {
  if (!isNum(v)) return 'n/a';
  if (v < 50) return '1 · under 50';
  if (v < 65) return '2 · 50–65';
  if (v < 80) return '3 · 65–80';
  return '4 · 80+';
}

function counts(rows) {
  return {
    total: rows.length,
    pending: rows.filter(r => r.status === 'PENDING').length,
    done: rows.filter(r => r.status === 'DONE').length,
    incomplete: rows.filter(r => r.status === 'INCOMPLETE').length,
  };
}

/** Intraday funnel report: overall, by hour of the day, by session day, by signal quality. */
function buildFunnelScorecard(rows = [], { costPct = 0.05, minN = 30, minDays = 5 } = {}) {
  const f = rows.filter(r => r.model === 'FUNNEL_SIGNAL');
  const opts = { costPct, minN, minDays };
  const overall = {};
  for (const h of FUNNEL_HORIZONS) overall[h] = summarizeHorizon(f, h, opts);
  return {
    horizons: FUNNEL_HORIZONS,
    costPct,
    minN,
    counts: counts(f),
    overall,
    byHour: table(f, r => hourBucket(r.t0), FUNNEL_HORIZONS, opts),
    byDay: table(f, r => r.session_date, FUNNEL_HORIZONS, opts, { desc: true }),
    byAgree: table(f, r => (isNum(r.features?.agree) ? `${r.features.agree}/${r.features.checks ?? '?'}` : 'n/a'), FUNNEL_HORIZONS, opts),
    byStrength: table(f, r => strengthBucket(r.features?.strength), FUNNEL_HORIZONS, opts),
    bySide: table(f, r => r.side, FUNNEL_HORIZONS, opts),
  };
}

/** Delivery report: the hourly path after the 10:00 lock, then 1/3/5/10 day results. */
function buildDeliveryScorecard(rows = [], { costPct = 0.25, minN = 30, minDays = 10 } = {}) {
  const d = rows.filter(r => r.model === 'DELIVERY');
  const opts = { costPct, minN, minDays };
  const all = [...DELIVERY_INTRADAY, ...DELIVERY_DAILY];
  const overall = {};
  for (const h of all) overall[h] = summarizeHorizon(d, h, opts);
  return {
    intraday: DELIVERY_INTRADAY,
    daily: DELIVERY_DAILY,
    costPct,
    minN,
    counts: counts(d),
    overall,
    byDay: table(d, r => r.session_date, all, opts, { desc: true }),
    byVerdict: table(d, r => r.features?.verdict || 'n/a', all, opts),
  };
}

module.exports = {
  FUNNEL_HORIZONS,
  DELIVERY_INTRADAY,
  DELIVERY_DAILY,
  DEFAULT_TOL_MS,
  istDay,
  dayStartMs,
  closeMsOf,
  buildIndex,
  findSnap,
  marketMove,
  extractSignals,
  gradeFunnel,
  gradeDeliveryIntraday,
  wilson,
  summarizeHorizon,
  buildFunnelScorecard,
  buildDeliveryScorecard,
};
