'use strict';

/**
 * The same-day ("intraday") brain.
 *
 * What it can and cannot see: the only history is the NSE daily file (open, high, low, close, volume,
 * delivery) back to 2009. So a decision is made AT THE OPEN, from yesterday's and older numbers plus
 * today's opening gap, and the trade is open -> close. It has no minute data, so it cannot time an
 * entry inside the day.
 *
 * It is a one-step reinforcement problem (a contextual bandit): the state is the stock's features at
 * the open, the action is long / short / skip, and the reward is the realised same-day return after
 * the broker's charges and a worse-than-the-open fill. Because every stock's open->close return is
 * seen afterwards, the net learns from the reward of every alternative too (counterfactuals), then a
 * trade threshold is chosen on a validation year it never trained on.
 */

const { loadSessions, adjustSymbol } = require('./dataset');
const { MLP, makeRng } = require('./nn');

const NAMES = [
  'gap', 'gap_vs_range', 'gap_vs_market', 'gap_rank', 'ret_1d', 'ret_5d', 'ret_20d',
  'body_1d', 'body_5d', 'body_20d', 'range_1d', 'range_20d', 'close_pos_1d',
  'vs_sma20', 'vs_sma50', 'vs_sma200', 'rsi14', 'vol_1_vs_20', 'vol_5_vs_50',
  'delivery_pct', 'delivery_chg', 'gap_5d', 'mkt_gap', 'mkt_ret_1d', 'mkt_ret_5d', 'mkt_body_1d', 'dow',
];
const NF = NAMES.length;
const MIN_TURNOVER = 5e7; // average traded value of at least Rs 5 crore a day
const MAX_GAP = 0.25;

const clip = (v, a, b) => (v < a ? a : v > b ? b : v);

function prefix(arr) {
  const n = arr.length;
  const s = new Float64Array(n + 1);
  const c = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const ok = Number.isFinite(arr[i]);
    s[i + 1] = s[i] + (ok ? arr[i] : 0);
    c[i + 1] = c[i] + (ok ? 1 : 0);
  }
  return { s, c };
}
/** mean of arr[t-n+1..t] (needs at least half the window) */
function pm(p, t, n) {
  const a = Math.max(0, t - n + 1);
  const cnt = p.c[t + 1] - p.c[a];
  return cnt >= Math.max(1, n / 2) ? (p.s[t + 1] - p.s[a]) / cnt : NaN;
}

/** Builds every (stock, day) sample: features at the open, the open->close return as the label. */
function buildIntradayData(dataDir, opts = {}) {
  const S = loadSessions(dataDir, opts);
  if (opts.extend) {
    // a pseudo-session for today: the price now stands in for the open, the close is unknown (label 0)
    const D0 = S.days.length;
    S.days.push(opts.extend.day);
    for (const key of Object.keys(S.cols)) S.cols[key] = S.cols[key].map(a => { const b = new Float64Array(D0 + 1).fill(NaN); b.set(a); return b; });
    S.syms.forEach((sym, k) => {
      const px = opts.extend.opens[sym];
      if (!(px > 0) || !(S.cols.c[k][D0 - 1] > 0)) return;
      S.cols.o[k][D0] = px; S.cols.h[k][D0] = px; S.cols.l[k][D0] = px; S.cols.c[k][D0] = px;
      S.cols.prev[k][D0] = S.cols.c[k][D0 - 1];
      S.cols.vol[k][D0] = S.cols.vol[k][D0 - 1];
    });
  }
  const { days, syms, cols } = S;
  const D = days.length;
  const N = syms.length;
  const adj = syms.map((_, k) => adjustSymbol(cols, k, D));

  const gap = [], body = [], rng = [], tv = [], pBody = [], pRng = [], pGap = [], pVol = [], pDp = [], pTv = [], pC = [], rsi = [];
  for (let k = 0; k < N; k++) {
    const g = new Float64Array(D).fill(NaN), b = new Float64Array(D).fill(NaN), r = new Float64Array(D).fill(NaN), v = new Float64Array(D).fill(NaN);
    const o = cols.o[k], h = cols.h[k], l = cols.l[k], c = cols.c[k], pv = cols.prev[k], vol = cols.vol[k];
    for (let t = 0; t < D; t++) {
      if (!(o[t] > 0 && c[t] > 0 && pv[t] > 0)) continue;
      g[t] = o[t] / pv[t] - 1;
      b[t] = c[t] / o[t] - 1;
      r[t] = h[t] > 0 && l[t] > 0 ? (h[t] - l[t]) / c[t] : NaN;
      v[t] = c[t] * (vol[t] || 0);
    }
    gap.push(g); body.push(b); rng.push(r); tv.push(v);
    pGap.push(prefix(g)); pBody.push(prefix(b)); pRng.push(prefix(r)); pTv.push(prefix(v));
    pVol.push(prefix(Float64Array.from(vol, x => (x > 0 ? x : NaN))));
    pDp.push(prefix(cols.dp[k]));
    pC.push(prefix(adj[k].adjC));
    // Wilder RSI(14) on adjusted returns, causal
    const rs = new Float64Array(D).fill(50);
    let ag = 0, al = 0, seen = 0;
    for (let t = 0; t < D; t++) {
      const x = adj[k].r[t];
      if (!Number.isFinite(x)) { rs[t] = t ? rs[t - 1] : 50; continue; }
      seen++;
      const gg = Math.max(x, 0), ll = Math.max(-x, 0);
      if (seen <= 14) { ag += gg / 14; al += ll / 14; } else { ag = (ag * 13 + gg) / 14; al = (al * 13 + ll) / 14; }
      rs[t] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
    }
    rsi.push(rs);
  }

  // today's market gap (known at the open) and the market's recent behaviour, over the liquid stocks
  const mGap = new Float64Array(D), mRet = new Float64Array(D), mBody = new Float64Array(D);
  const liquid = (k, t) => {
    if (t < 25) return false;
    const m = pm(pTv[k], t - 1, 20);
    return m >= MIN_TURNOVER && cols.c[k][t - 1] >= 20 && cols.c[k][t - 1] <= 5000;
  };
  for (let t = 1; t < D; t++) {
    let sg = 0, sr = 0, sb = 0, n = 0;
    for (let k = 0; k < N; k++) {
      if (!Number.isFinite(gap[k][t]) || Math.abs(gap[k][t]) > MAX_GAP || !liquid(k, t)) continue;
      sg += gap[k][t];
      const r = adj[k].r[t - 1];
      sr += Number.isFinite(r) ? clip(r, -0.2, 0.2) : 0;
      const bb = body[k][t - 1];
      sb += Number.isFinite(bb) ? clip(bb, -0.2, 0.2) : 0;
      n++;
    }
    mGap[t] = n ? sg / n : 0; mRet[t] = n ? sr / n : 0; mBody[t] = n ? sb / n : 0;
  }
  const mRetP = prefix(mRet);

  const rows = []; // [t, k]
  const Xs = [], ys = [], ts = [], ks = [], os = [], gaps = [], cs = [];
  const dayStart = new Int32Array(D + 1);
  for (let t = 210; t < D; t++) {
    dayStart[t] = ts.length;
    const L = t - 1;
    const cand = [];
    for (let k = 0; k < N; k++) {
      const g0 = gap[k][t];
      if (!Number.isFinite(g0) || Math.abs(g0) > MAX_GAP || !liquid(k, t)) continue;
      const y = body[k][t];
      if (!Number.isFinite(y) || adj[k].bad[t]) continue;
      cand.push(k);
    }
    // cross-sectional rank of today's gap
    const order = cand.slice().sort((a, b) => gap[a][t] - gap[b][t]);
    const rank = new Map(order.map((k, i) => [k, order.length > 1 ? i / (order.length - 1) : 0.5]));
    const dow = (new Date(days[t] + 'T12:00:00Z').getUTCDay() - 3) / 2;
    for (const k of cand) {
      const c = adj[k].adjC;
      const g0 = gap[k][t];
      const atr = pm(pRng[k], L, 20);
      const s20 = pm(pC[k], L, 20), s50 = pm(pC[k], L, 50), s200 = pm(pC[k], L, 200);
      const cL = c[L];
      const hh = cols.h[k][L], ll = cols.l[k][L], cc = cols.c[k][L];
      const volL = cols.vol[k][L];
      const v20 = pm(pVol[k], L, 20), v5 = pm(pVol[k], L, 5), v50 = pm(pVol[k], L, 50);
      const dpL = cols.dp[k][L];
      const f = [
        clip(g0, -0.15, 0.15) * 20,
        clip(g0 / (atr > 0 ? atr : 0.02), -6, 6),
        clip(g0 - mGap[t], -0.15, 0.15) * 20,
        (rank.get(k) - 0.5) * 2,
        clip(adj[k].r[L] || 0, -0.2, 0.2) * 10,
        clip(cL / c[Math.max(0, L - 5)] - 1, -0.5, 0.5) * 5,
        clip(cL / c[Math.max(0, L - 20)] - 1, -0.8, 0.8) * 3,
        clip(body[k][L] || 0, -0.15, 0.15) * 15,
        clip(pm(pBody[k], L, 5) || 0, -0.1, 0.1) * 25,
        clip(pm(pBody[k], L, 20) || 0, -0.05, 0.05) * 40,
        clip(rng[k][L] || 0, 0, 0.3) * 15,
        clip(atr || 0, 0, 0.2) * 20,
        hh > ll ? (cc - ll) / (hh - ll) - 0.5 : 0,
        clip(cL / s20 - 1, -0.5, 0.5) * 5,
        clip(cL / s50 - 1, -0.6, 0.6) * 4,
        clip(cL / s200 - 1, -0.8, 0.8) * 3,
        (rsi[k][L] - 50) / 25,
        clip(Math.log((volL > 0 && v20 > 0 ? volL / v20 : 1)), -2, 2),
        clip(Math.log(v5 > 0 && v50 > 0 ? v5 / v50 : 1), -2, 2),
        Number.isFinite(dpL) ? (dpL - 45) / 25 : 0,
        Number.isFinite(dpL) && Number.isFinite(pm(pDp[k], L, 20)) ? (dpL - pm(pDp[k], L, 20)) / 15 : 0,
        clip(pm(pGap[k], L, 5) || 0, -0.05, 0.05) * 30,
        clip(mGap[t], -0.05, 0.05) * 40,
        clip(mRet[L], -0.08, 0.08) * 25,
        clip(((mRetP.s[L + 1] - mRetP.s[Math.max(0, L - 4)]) || 0), -0.15, 0.15) * 10,
        clip(mBody[L], -0.05, 0.05) * 40,
        dow,
      ];
      for (let i = 0; i < NF; i++) if (!Number.isFinite(f[i])) f[i] = 0;
      Xs.push(f);
      ys.push(clip(body[k][t], -0.12, 0.12) * 100); // percent
      ts.push(t); ks.push(k); os.push(cols.o[k][t]); gaps.push(g0); cs.push(cols.c[k][t]);
    }
    rows.push(t);
  }
  dayStart[D] = ts.length;
  for (let t = D - 1; t >= 0; t--) if (!dayStart[t] && t < D) dayStart[t] = dayStart[t + 1];
  const M = ts.length;
  const X = new Float32Array(M * NF);
  for (let i = 0; i < M; i++) X.set(Xs[i], i * NF);
  return { days, syms, M, X, y: Float32Array.from(ys), t: Int32Array.from(ts), k: Int32Array.from(ks), open: Float64Array.from(os), gap: Float64Array.from(gaps), close: Float64Array.from(cs), dayStart, D };
}

/** index range [a, b) of the samples whose day is in [fromDay, toDay) (day indexes) */
function rangeOf(data, t0, t1) {
  let a = 0, b = data.M;
  const T = data.t;
  let lo = 0, hi = data.M;
  while (lo < hi) { const m = (lo + hi) >> 1; if (T[m] < t0) lo = m + 1; else hi = m; }
  a = lo;
  lo = a; hi = data.M;
  while (lo < hi) { const m = (lo + hi) >> 1; if (T[m] < t1) lo = m + 1; else hi = m; }
  b = lo;
  return [a, b];
}

/** Trains a fresh brain on samples [a, b). Returns { net, mean, std }. */
function fit(data, a, b, o = {}) {
  const nf = data.NF || NF;
  const { epochs = 3, cap = 250000, seed = 1, batch = 512, lr = 1e-3 } = o;
  const rnd = makeRng(seed);
  let idx = Array.from({ length: b - a }, (_, i) => a + i);
  if (idx.length > cap) {
    for (let i = idx.length - 1; i > 0; i--) { const j = rnd.int(i + 1); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    idx = idx.slice(0, cap);
  }
  const n = idx.length;
  const mean = new Float64Array(nf), std = new Float64Array(nf);
  for (const i of idx) for (let f = 0; f < nf; f++) mean[f] += data.X[i * nf + f] / n;
  for (const i of idx) for (let f = 0; f < nf; f++) std[f] += (data.X[i * nf + f] - mean[f]) ** 2 / n;
  for (let f = 0; f < nf; f++) std[f] = Math.sqrt(std[f]) || 1;
  const net = new MLP([nf, 48, 24, 1], { seed, lr, weightDecay: 1e-3, clip: 3 });
  const xb = new Float64Array(batch * nf);
  const delta = 1.5; // Huber knee in percent: one wild +/-10% day cannot dominate
  for (let ep = 0; ep < epochs; ep++) {
    for (let i = n - 1; i > 0; i--) { const j = rnd.int(i + 1); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    net.lr = lr * (ep === epochs - 1 ? 0.3 : 1);
    for (let s = 0; s + batch <= n; s += batch) {
      for (let r = 0; r < batch; r++) {
        const i = idx[s + r];
        for (let f = 0; f < nf; f++) xb[r * nf + f] = clip((data.X[i * nf + f] - mean[f]) / std[f], -5, 5);
      }
      const { out, acts } = net.forward(xb, batch);
      const d = new Float64Array(batch);
      for (let r = 0; r < batch; r++) {
        const e = out[r] - data.y[idx[s + r]];
        d[r] = (Math.abs(e) <= delta ? e : delta * Math.sign(e)) / batch;
      }
      net.backward(acts, d, batch);
    }
  }
  return { net, mean, std };
}

/** Predicted open->close return (percent) for samples [a, b). */
function predict(model, data, a, b) {
  const nf = data.NF || NF;
  const n = b - a;
  const x = new Float64Array(n * nf);
  for (let r = 0; r < n; r++) for (let f = 0; f < nf; f++) x[r * nf + f] = clip((data.X[(a + r) * nf + f] - model.mean[f]) / model.std[f], -5, 5);
  return Float64Array.from(model.net.predict(x, n));
}

/** Loads a saved brain (intraday-model.json). */
function loadModel(j) {
  return { net: MLP.fromJSON(j.net), mean: Float64Array.from(j.mean), std: Float64Array.from(j.std), theta: j.theta, trainedTo: j.trainedTo };
}

/**
 * Today's calls. `opens` is symbol -> price now (stands in for the opening price). Returns the stocks
 * ranked by the size of the predicted open->close move, with the side the brain would take.
 */
function predictToday(dataDir, model, day, opens, wallet = Infinity) {
  const data = buildIntradayData(dataDir, { extend: { day, opens } });
  const t = data.D - 1;
  const [a, b] = rangeOf(data, t, t + 1);
  if (b <= a) return [];
  const pred = predict(model, data, a, b);
  const out = [];
  for (let q = a; q < b; q++) {
    if (data.open[q] > wallet) continue;
    out.push({ sym: data.syms[data.k[q]], px: data.open[q], gapPct: +(100 * data.gap[q]).toFixed(2), predPct: +pred[q - a].toFixed(2), side: pred[q - a] >= 0 ? 'BUY' : 'SELL' });
  }
  return out.sort((x, y) => Math.abs(y.predPct) - Math.abs(x.predPct));
}

module.exports = { loadModel, predictToday, NAMES, NF, MIN_TURNOVER, buildIntradayData, rangeOf, fit, predict };
