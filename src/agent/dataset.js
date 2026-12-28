'use strict';

/**
 * Builds the agent's world from the NSE end-of-day files the app already keeps
 * (data/nse/bhav/<day>.json, one row per F&O stock per session since 2009).
 *
 *  - Prices are chained from NSE's own adjusted previous close, so splits and bonuses do not look
 *    like crashes, and nothing from the future is used to adjust the past.
 *  - The agent decides once a week, after the LAST session of a week (usually Friday's close).
 *    It buys at the next session's OPEN (Monday) and the result is measured at the open of the
 *    first session of the week after (next Monday): label y = open(exit) / open(entry) − 1.
 *  - Every feature for a decision uses only sessions up to and including the decision day.
 *    Labels are kept apart (`labels[i]`) and are handed out only by the environment, after the
 *    agent has committed its choice.
 */

const fs = require('node:fs');
const path = require('node:path');
const SECTORS = require('../market/fno-sectors.json');

const DATASET_VERSION = 4;

const FEATURES = [
  'ret_1d', 'ret_5d', 'ret_20d', 'ret_60d', 'ret_120d',
  'vol_20d', 'vol_5_vs_20', 'vs_sma20', 'vs_sma50', 'vs_sma200', 'has_sma200',
  'rsi14', 'pos_in_20d_range', 'pos_in_52w_range', 'off_52w_high',
  'gap_1d', 'body_1d', 'range_5d', 'volume_5_vs_50',
  'delivery_pct', 'delivery_pct_change', 'delivery_qty_5_vs_50', 'liquidity',
  'rel_strength_5d', 'rel_strength_20d',
  'mkt_ret_5d', 'mkt_ret_20d', 'mkt_vs_sma50', 'mkt_vol_20d', 'breadth_above_sma50',
  'rank_ret_20d', 'rank_ret_5d', 'rank_delivery_change', 'sector_rel_20d', 'rank_vol_20d', 'new_20d_high',
];
const F = FEATURES.length;
const MIN_HISTORY = 60; // sessions of history a stock needs before the agent may score it

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Monday (yyyy-mm-dd) of the ISO week a day falls in. */
function weekKey(day) {
  const t = Date.parse(`${day}T12:00:00Z`);
  const wd = (new Date(t).getUTCDay() + 6) % 7; // Mon=0
  return new Date(t - wd * 86400000).toISOString().slice(0, 10);
}

/**
 * Loads every cached session. Returns per-symbol Float64Arrays over the session index (NaN when the
 * stock did not trade or was not listed that day).
 */
function loadSessions(dataDir, { until = null } = {}) {
  const dir = path.join(dataDir, 'nse', 'bhav');
  let days = [];
  try {
    days = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map(f => f.slice(0, 10)).sort();
  } catch {
    days = [];
  }
  if (until) days = days.filter(d => d <= until);
  const D = days.length;
  const symIndex = new Map();
  const cols = { o: [], h: [], l: [], c: [], prev: [], vol: [], dq: [], dp: [] };
  const keys = Object.keys(cols);
  const ensure = sym => {
    let k = symIndex.get(sym);
    if (k === undefined) {
      k = symIndex.size;
      symIndex.set(sym, k);
      for (const key of keys) cols[key].push(new Float64Array(D).fill(NaN));
    }
    return k;
  };
  for (let t = 0; t < D; t++) {
    const raw = readJson(path.join(dir, `${days[t]}.json`));
    if (!raw?.rows) continue;
    for (const [sym, row] of Object.entries(raw.rows)) {
      if (!Array.isArray(row)) continue;
      const k = ensure(sym);
      for (let f = 0; f < keys.length; f++) {
        const v = row[f];
        if (typeof v === 'number' && Number.isFinite(v)) cols[keys[f]][k][t] = v;
      }
    }
  }
  const nifty = new Float64Array(D).fill(NaN);
  const niftyO = new Float64Array(D).fill(NaN);
  for (let t = 0; t < D; t++) {
    const ix = readJson(path.join(dataDir, 'nse', 'index', `${days[t]}.json`));
    if (ix?.nifty?.c > 0) nifty[t] = ix.nifty.c;
    if (ix?.nifty?.o > 0) niftyO[t] = ix.nifty.o;
  }
  return { days, syms: [...symIndex.keys()], cols, nifty, niftyO };
}

/** Split-safe adjusted OHLC chains and clean daily returns for one symbol. */
function adjustSymbol(cols, k, D) {
  const o = cols.o[k];
  const h = cols.h[k];
  const l = cols.l[k];
  const c = cols.c[k];
  const prev = cols.prev[k];
  const adjO = new Float64Array(D).fill(NaN);
  const adjH = new Float64Array(D).fill(NaN);
  const adjL = new Float64Array(D).fill(NaN);
  const adjC = new Float64Array(D).fill(NaN);
  const r = new Float64Array(D).fill(NaN);
  const bad = new Uint8Array(D);
  let base = NaN;
  let lastRaw = NaN;
  for (let t = 0; t < D; t++) {
    if (!(c[t] > 0)) continue;
    const p = prev[t] > 0 ? prev[t] : lastRaw;
    if (!(base > 0)) {
      // first session of this stock: start the chain at its own price
      base = p > 0 ? p : c[t];
    }
    let ret = p > 0 ? c[t] / p - 1 : 0;
    if (!(ret > -0.6 && ret < 1.0)) {
      // a bad print or an unmarked corporate action: do not learn from it
      bad[t] = 1;
      ret = 0;
    }
    const pp = p > 0 ? p : c[t];
    r[t] = ret;
    adjC[t] = base * (1 + ret);
    adjO[t] = o[t] > 0 && !bad[t] ? base * (o[t] / pp) : adjC[t];
    adjH[t] = h[t] > 0 && !bad[t] ? base * (h[t] / pp) : Math.max(adjO[t], adjC[t]);
    adjL[t] = l[t] > 0 && !bad[t] ? base * (l[t] / pp) : Math.min(adjO[t], adjC[t]);
    base = adjC[t];
    lastRaw = c[t];
  }
  return { adjO, adjH, adjL, adjC, r, bad };
}

function rankInto(values, out) {
  const n = values.length;
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => values[a] - values[b]);
  for (let k = 0; k < n; k++) out[idx[k]] = n > 1 ? k / (n - 1) - 0.5 : 0;
}

const clip = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const fin = (v, d = 0) => (Number.isFinite(v) ? v : d);

/**
 * Builds weekly observations + (separately) labels.
 * @returns {{ version, featureNames, F, days, weeks, labels, meta }}
 */
function buildDataset(dataDir, opts = {}) {
  const S = loadSessions(dataDir, opts);
  const { days, syms, cols } = S;
  const D = days.length;
  const N = syms.length;
  const adj = syms.map((_, k) => adjustSymbol(cols, k, D));

  // equal-weight market of the F&O universe (the same stocks the agent can pick)
  const mret = new Float64Array(D);
  const mIdx = new Float64Array(D);
  for (let t = 0; t < D; t++) {
    let s = 0;
    let n = 0;
    for (let k = 0; k < N; k++) {
      const v = adj[k].r[t];
      if (Number.isFinite(v) && !adj[k].bad[t]) {
        s += clip(v, -0.2, 0.2);
        n++;
      }
    }
    mret[t] = n ? s / n : 0;
    mIdx[t] = (t ? mIdx[t - 1] : 100) * (1 + mret[t]);
  }

  // per-symbol compact series (only sessions it traded) with prefix sums for fast windows
  const comp = adj.map((a, k) => {
    const idx = [];
    for (let t = 0; t < D; t++) if (Number.isFinite(a.adjC[t])) idx.push(t);
    const n = idx.length;
    const pos = new Int32Array(D).fill(-1);
    idx.forEach((t, p) => (pos[t] = p));
    const C = new Float64Array(n);
    const R = new Float64Array(n);
    const pC = new Float64Array(n + 1);
    const pR = new Float64Array(n + 1);
    const pR2 = new Float64Array(n + 1);
    const pV = new Float64Array(n + 1);
    const pDQ = new Float64Array(n + 1);
    const pDP = new Float64Array(n + 1);
    const cDP = new Int32Array(n + 1);
    const pTO = new Float64Array(n + 1);
    const pRng = new Float64Array(n + 1);
    const rsi = new Float64Array(n).fill(50);
    let ag = 0;
    let al = 0;
    for (let p = 0; p < n; p++) {
      const t = idx[p];
      C[p] = a.adjC[t];
      R[p] = a.r[t];
      const vol = fin(cols.vol[k][t]);
      const dq = fin(cols.dq[k][t]);
      const dp = cols.dp[k][t];
      pC[p + 1] = pC[p] + C[p];
      pR[p + 1] = pR[p] + R[p];
      pR2[p + 1] = pR2[p] + R[p] * R[p];
      pV[p + 1] = pV[p] + vol;
      pDQ[p + 1] = pDQ[p] + dq;
      pDP[p + 1] = pDP[p] + (Number.isFinite(dp) ? dp : 0);
      cDP[p + 1] = cDP[p] + (Number.isFinite(dp) ? 1 : 0);
      pTO[p + 1] = pTO[p] + vol * fin(cols.c[k][t]);
      pRng[p + 1] = pRng[p] + (a.adjC[t] > 0 ? (a.adjH[t] - a.adjL[t]) / a.adjC[t] : 0);
      // Wilder RSI, causal
      const g = Math.max(R[p], 0);
      const ls = Math.max(-R[p], 0);
      if (p < 14) {
        ag += g / 14;
        al += ls / 14;
      } else {
        ag = (ag * 13 + g) / 14;
        al = (al * 13 + ls) / 14;
      }
      rsi[p] = p >= 14 ? (al > 0 ? 100 - 100 / (1 + ag / al) : 100) : 50;
    }
    return { idx, pos, C, R, pC, pR, pR2, pV, pDQ, pDP, cDP, pTO, pRng, rsi, n };
  });

  // group sessions into ISO weeks
  const weekDays = [];
  for (let t = 0; t < D; t++) {
    const wk = weekKey(days[t]);
    if (!weekDays.length || weekDays[weekDays.length - 1].key !== wk) weekDays.push({ key: wk, ts: [] });
    weekDays[weekDays.length - 1].ts.push(t);
  }

  const mean = (pre, a, b) => (pre[b] - pre[a]) / (b - a);
  const weeks = [];
  const labels = [];
  for (let w = 0; w < weekDays.length; w++) {
    const td = weekDays[w].ts[weekDays[w].ts.length - 1]; // decision session
    if (td < MIN_HISTORY) continue;
    const entryT = w + 1 < weekDays.length ? weekDays[w + 1].ts[0] : -1;
    const exitT = w + 2 < weekDays.length ? weekDays[w + 2].ts[0] : -1;

    // market-wide context at the decision session
    const m5 = td >= 5 ? mIdx[td] / mIdx[td - 5] - 1 : 0;
    const m20 = td >= 20 ? mIdx[td] / mIdx[td - 20] - 1 : 0;
    let s50 = 0;
    for (let t = td - 49; t <= td; t++) s50 += mIdx[Math.max(0, t)];
    const mVs50 = mIdx[td] / (s50 / 50) - 1;
    let mv = 0;
    for (let t = td - 19; t <= td; t++) mv += mret[Math.max(0, t)] ** 2;
    const mVol = Math.sqrt(mv / 20);

    const rows = [];
    for (let k = 0; k < N; k++) {
      const cp = comp[k];
      const p = cp.pos[td];
      if (p < MIN_HISTORY - 1) continue; // not trading today or too little history
      const a = adj[k];
      const C = cp.C;
      const at = (lag) => C[Math.max(0, p - lag)];
      const x = new Float64Array(F);
      x[0] = cp.R[p];
      x[1] = C[p] / at(5) - 1;
      x[2] = C[p] / at(20) - 1;
      x[3] = C[p] / at(60) - 1;
      x[4] = p >= 120 ? C[p] / at(120) - 1 : x[3] * 2;
      const n20 = Math.min(20, p + 1);
      const mu20 = mean(cp.pR, p + 1 - n20, p + 1);
      const var20 = mean(cp.pR2, p + 1 - n20, p + 1) - mu20 * mu20;
      const vol20 = Math.sqrt(Math.max(var20, 1e-10));
      const mu5 = mean(cp.pR, p - 4, p + 1);
      const vol5 = Math.sqrt(Math.max(mean(cp.pR2, p - 4, p + 1) - mu5 * mu5, 1e-10));
      x[5] = vol20;
      x[6] = vol5 / vol20 - 1;
      x[7] = C[p] / mean(cp.pC, p - 19, p + 1) - 1;
      x[8] = C[p] / mean(cp.pC, p - 49 < 0 ? 0 : p - 49, p + 1) - 1;
      const has200 = p >= 199;
      x[9] = has200 ? C[p] / mean(cp.pC, p - 199, p + 1) - 1 : 0;
      x[10] = has200 ? 1 : 0;
      x[11] = (cp.rsi[p] - 50) / 50;
      let hi20 = -Infinity;
      let lo20 = Infinity;
      for (let q = p - 19; q <= p; q++) {
        const t = cp.idx[q];
        if (a.adjH[t] > hi20) hi20 = a.adjH[t];
        if (a.adjL[t] < lo20) lo20 = a.adjL[t];
      }
      x[12] = hi20 > lo20 ? (C[p] - lo20) / (hi20 - lo20) - 0.5 : 0;
      let hi252 = -Infinity;
      let lo252 = Infinity;
      for (let q = Math.max(0, p - 251); q <= p; q++) {
        if (C[q] > hi252) hi252 = C[q];
        if (C[q] < lo252) lo252 = C[q];
      }
      x[13] = hi252 > lo252 ? (C[p] - lo252) / (hi252 - lo252) - 0.5 : 0;
      x[14] = C[p] / hi252 - 1;
      const prevRaw = cols.prev[k][td] > 0 ? cols.prev[k][td] : cols.c[k][td];
      x[15] = cols.o[k][td] > 0 && !a.bad[td] ? cols.o[k][td] / prevRaw - 1 : 0;
      x[16] = cols.o[k][td] > 0 && !a.bad[td] ? cols.c[k][td] / cols.o[k][td] - 1 : 0;
      x[17] = mean(cp.pRng, p - 4, p + 1);
      const v5 = mean(cp.pV, p - 4, p + 1);
      const v50 = mean(cp.pV, Math.max(0, p - 49), p + 1);
      x[18] = v5 > 0 && v50 > 0 ? Math.log(v5 / v50) : 0;
      const dpNow = cols.dp[k][td];
      x[19] = Number.isFinite(dpNow) ? dpNow / 100 - 0.5 : 0;
      const nDp5 = cp.cDP[p + 1] - cp.cDP[p - 4];
      const nDp50 = cp.cDP[p + 1] - cp.cDP[Math.max(0, p - 49)];
      x[20] =
        nDp5 > 0 && nDp50 > 0
          ? ((cp.pDP[p + 1] - cp.pDP[p - 4]) / nDp5 - (cp.pDP[p + 1] - cp.pDP[Math.max(0, p - 49)]) / nDp50) / 100
          : 0;
      const dq5 = mean(cp.pDQ, p - 4, p + 1);
      const dq50 = mean(cp.pDQ, Math.max(0, p - 49), p + 1);
      x[21] = dq5 > 0 && dq50 > 0 ? Math.log(dq5 / dq50) : 0;
      const to20 = mean(cp.pTO, p - 19, p + 1);
      x[22] = to20 > 0 ? (Math.log10(to20) - 8) / 2 : 0;
      x[23] = x[1] - m5;
      x[24] = x[2] - m20;
      x[25] = m5;
      x[26] = m20;
      x[27] = mVs50;
      x[28] = mVol;
      // 29 breadth, 30–34 cross-sectional: filled below
      let prevHiClose = -Infinity;
      for (let q = p - 20; q < p; q++) if (C[q] > prevHiClose) prevHiClose = C[q];
      x[35] = C[p] > prevHiClose ? 1 : 0; // closed at a new 20-session closing high
      for (let f = 0; f < F; f++) x[f] = Number.isFinite(x[f]) ? clip(x[f], -5, 5) : 0;

      // label: next-Monday-open → following-Monday-open (only the environment hands this out)
      let y = NaN;
      if (entryT >= 0 && exitT >= 0 && cols.o[k][entryT] > 0 && !a.bad[entryT]) {
        let exitPx = Number.isFinite(a.adjO[exitT]) && !a.bad[exitT] ? a.adjO[exitT] : NaN;
        if (!Number.isFinite(exitPx)) {
          // not trading on the exit day (suspended / holiday mismatch): last close before it
          for (let t = exitT - 1; t >= entryT; t--) {
            if (Number.isFinite(a.adjC[t])) {
              exitPx = a.adjC[t];
              break;
            }
          }
        }
        let anyBad = false;
        for (let t = entryT; t <= exitT; t++) if (a.bad[t]) anyBad = true;
        if (Number.isFinite(exitPx) && !anyBad) y = clip(exitPx / a.adjO[entryT] - 1, -0.6, 1.5);
      }
      rows.push({
        k,
        x,
        y,
        close: cols.c[k][td],
        entryOpen: entryT >= 0 && cols.o[k][entryT] > 0 && !a.bad[entryT] ? cols.o[k][entryT] : NaN,
        sector: SECTORS[syms[k]]?.sector || 'Other',
      });
    }
    if (rows.length < 10) continue;

    // cross-sectional features (same-session information only)
    const n = rows.length;
    let above = 0;
    for (const r of rows) if (r.x[8] > 0) above++;
    const breadth = above / n - 0.5;
    const tmp = new Float64Array(n);
    const rk = (fIdx, outIdx) => {
      rankInto(rows.map(r => r.x[fIdx]), tmp);
      rows.forEach((r, i) => (r.x[outIdx] = tmp[i]));
    };
    rk(2, 30);
    rk(1, 31);
    rk(20, 32);
    rk(5, 34);
    const secSum = new Map();
    for (const r of rows) {
      const s = secSum.get(r.sector) || [0, 0];
      s[0] += r.x[2];
      s[1] += 1;
      secSum.set(r.sector, s);
    }
    for (const r of rows) {
      const s = secSum.get(r.sector);
      r.x[29] = breadth;
      r.x[33] = clip((s[0] - r.x[2]) / Math.max(1, s[1] - 1) - m20, -5, 5);
    }

    const X = new Float32Array(n * F);
    rows.forEach((r, i) => X.set(r.x, i * F));
    const yArr = new Float32Array(n).fill(NaN);
    let ys = 0;
    let yn = 0;
    rows.forEach((r, i) => {
      yArr[i] = r.y;
      if (Number.isFinite(r.y)) {
        ys += clip(r.y, -0.3, 0.3);
        yn++;
      }
    });
    const hasLabel = entryT >= 0 && exitT >= 0 && yn >= 5;
    const niftyWeek =
      entryT >= 0 && exitT >= 0 && S.niftyO[entryT] > 0 && S.niftyO[exitT] > 0 ? S.niftyO[exitT] / S.niftyO[entryT] - 1 : null;
    weeks.push({
      key: weekDays[w].key,
      decisionDay: days[td],
      entryDay: entryT >= 0 ? days[entryT] : null,
      exitDay: exitT >= 0 ? days[exitT] : null,
      syms: rows.map(r => syms[r.k]),
      sectors: rows.map(r => r.sector),
      close: Float64Array.from(rows, r => r.close),
      entryOpen: Float64Array.from(rows, r => r.entryOpen),
      X,
      n,
      market: { r5: m5, r20: m20, vsSma50: mVs50, vol20: mVol, breadth },
      // a NIFTY 50 ETF can be traded when the index has a price history up to the decision day
      hasIndex: S.nifty[td] > 0,
    });
    labels.push(hasLabel ? { y: yArr, mkt: ys / yn, nifty: niftyWeek } : null);
  }

  return {
    version: DATASET_VERSION,
    featureNames: FEATURES,
    F,
    firstDay: days[0] || null,
    lastDay: days[D - 1] || null,
    sessions: D,
    symbols: N,
    weeks,
    labels,
  };
}

module.exports = { buildDataset, loadSessions, adjustSymbol, weekKey, FEATURES, F, DATASET_VERSION, MIN_HISTORY };
