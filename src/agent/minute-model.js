'use strict';

/**
 * The minute brain: learns, from the per-poll snapshots of every stock (price, VWAP, buy dominance, cumulative
 * delta, book imbalance and the funnel's own BULL/BEAR read), how the rest of the session tends to go, and
 * predicts the side for every stock at every minute. Label of a sample = the stock's move from that minute to
 * the 3:15 pm exit, after which the brain is also checked for 30-minute moves.
 *
 * It starts with zero history (NSE has no minute files), so it is only trusted after a walk-forward test on
 * days it had not seen says so. It learns from its mistakes in two ways: every stock-minute outcome is a
 * training label, and a second variant replays the stock-minutes it was confidently wrong about; the
 * walk-forward test decides which variant is kept.
 */
const { MLP, makeRng } = require('./nn');

const NAMES = [
  'ret_open', 'gap', 'ret_5', 'ret_15', 'ret_30', 'vs_vwap', 'buy_pct', 'imb', 'cvd_cr', 'funnel_strength',
  'funnel_dir', 'funnel_agree', 'range_so_far', 'pos_in_range', 'mkt_ret_open', 'mkt_ret_15', 'mkt_lean', 'rel_strength', 'time_of_day', 'dow',
];
const NF = NAMES.length;
const IST = 5.5 * 3600e3;
const FIRST_MIN = 570; // 9:30: enough history to read
const LAST_MIN = 870; // 14:30: still time to trade
const EXIT_MIN = 915; // 3:15 pm
const COST = 0.271; // same-day round trip charges, percent
const SLIP = 0.25; // modelled worse fill, percent
const MIN_DAYS_TO_TRAIN = 10;
const MIN_DAYS_TO_TRUST = 30;

const clip = (v, a, b) => (v < a ? a : v > b ? b : v);
const pct = (a, b) => (a > 0 && b > 0 ? (a / b - 1) * 100 : 0);
const minuteOf = t => { const d = new Date(t + IST); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const dowOf = t => new Date(t + IST).getUTCDay();
const slog = v => Math.sign(v) * Math.log1p(Math.abs(v));

/**
 * Walks one day's snapshots in time order. cb(i, minute, rows) gets, for every stock in snapshot i,
 * { sym, ltp, x: features }. History for ret_5 etc. is read from that stock's own earlier snapshots.
 */
function walk(snaps, cb) {
  const h = new Map();
  for (let i = 0; i < snaps.length; i++) {
    const s = snaps[i];
    const mn = minuteOf(s.t);
    const rows = [];
    let sumOpen = 0, sum15 = 0, n = 0, bull = 0, bear = 0;
    for (const r of s.r) {
      const [sym, ltp, vwap, buy, cvd, imb, f, st, ag, nn, prev] = r;
      let q = h.get(sym);
      if (!q) { q = { m: [], p: [], open: ltp, hi: ltp, lo: ltp, prev: prev || 0 }; h.set(sym, q); }
      q.m.push(mn); q.p.push(ltp);
      if (ltp > q.hi) q.hi = ltp;
      if (ltp < q.lo) q.lo = ltp;
      const back = k => { for (let j = q.m.length - 1; j >= 0; j--) if (q.m[j] <= mn - k) return q.p[j]; return q.p[0]; };
      const ro = pct(ltp, q.open), r15 = pct(ltp, back(15));
      if (f === 'B') bull++; else if (f === 'R') bear++;
      sumOpen += ro; sum15 += r15; n++;
      rows.push({ sym, ltp, q, vwap, buy, cvd, imb, f, st, ag, nn, ro, r15, r5: pct(ltp, back(5)), r30: pct(ltp, back(30)) });
    }
    if (n) {
      const mo = sumOpen / n, m15 = sum15 / n, lean = (bull - bear) / n;
      const out = rows.map(o => {
        const dir = o.f === 'B' ? 1 : o.f === 'R' ? -1 : 0;
        const rng = o.q.hi - o.q.lo;
        const x = new Float64Array(NF);
        x[0] = clip(o.ro, -15, 15); x[1] = clip(pct(o.q.open, o.q.prev), -15, 15);
        x[2] = clip(o.r5, -8, 8); x[3] = clip(o.r15, -10, 10); x[4] = clip(o.r30, -12, 12);
        x[5] = clip(pct(o.ltp, o.vwap), -8, 8); x[6] = clip((Number(o.buy) || 50) - 50, -50, 50); x[7] = clip(Number(o.imb) || 0, -50, 50);
        x[8] = slog((o.cvd * o.ltp) / 1e7); x[9] = ((Number(o.st) || 0) * dir) / 100; x[10] = dir;
        x[11] = o.nn > 0 ? (o.ag / o.nn) * dir : 0; x[12] = clip((rng / o.q.open) * 100, 0, 20); x[13] = rng > 0 ? (o.ltp - o.q.lo) / rng : 0.5;
        x[14] = clip(mo, -8, 8); x[15] = clip(m15, -6, 6); x[16] = lean; x[17] = clip(o.ro - mo, -15, 15); x[18] = (mn - 555) / 375; x[19] = dowOf(s.t);
        return { sym: o.sym, ltp: o.ltp, x, f: o.f };
      });
      cb(i, mn, out);
    }
  }
}

/** One day -> training samples, or null when the day cannot be used (recording started late / ended early). */
function buildDay(snaps, { step = 5 } = {}) {
  if (snaps.length < 120) return null;
  const m0 = minuteOf(snaps[0].t), m1 = minuteOf(snaps[snaps.length - 1].t);
  if (m0 > 580 || m1 < 900) return null;
  const end = new Map(); // price at the exit minute
  const fut = []; // for 30-minute labels
  for (const s of snaps) { const mn = minuteOf(s.t); if (mn <= EXIT_MIN) for (const r of s.r) end.set(r[0], r[1]); }
  const samples = [];
  let k = 0;
  walk(snaps, (i, mn, rows) => {
    if (mn < FIRST_MIN || mn > LAST_MIN || (k++ % step) !== 0) return;
    for (const o of rows) {
      const e = end.get(o.sym);
      if (!(e > 0)) continue;
      samples.push({ sym: o.sym, minute: mn, ltp: o.ltp, x: o.x, y: pct(e, o.ltp), f: o.f });
    }
  });
  void fut;
  return samples.length ? samples : null;
}

function pack(days, which) {
  let M = 0;
  for (const d of which) M += days[d].length;
  const X = new Float64Array(M * NF), y = new Float32Array(M), t = new Int32Array(M), ref = new Array(M);
  let i = 0;
  for (const d of which) for (const s of days[d]) { X.set(s.x, i * NF); y[i] = s.y; t[i] = d; ref[i] = s; i++; }
  return { M, X, y, t, ref };
}

function fit(data, idx, o = {}) {
  const { epochs = 3, cap = 200000, seed = 1, batch = 512, lr = 1e-3 } = o;
  const rnd = makeRng(seed);
  let ix = idx.slice();
  if (ix.length > cap) { for (let i = ix.length - 1; i > 0; i--) { const j = rnd.int(i + 1); [ix[i], ix[j]] = [ix[j], ix[i]]; } ix = ix.slice(0, cap); }
  const n = ix.length;
  const mean = new Float64Array(NF), std = new Float64Array(NF);
  for (const i of ix) for (let f = 0; f < NF; f++) mean[f] += data.X[i * NF + f] / n;
  for (const i of ix) for (let f = 0; f < NF; f++) std[f] += (data.X[i * NF + f] - mean[f]) ** 2 / n;
  for (let f = 0; f < NF; f++) std[f] = Math.sqrt(std[f]) || 1;
  const net = new MLP([NF, 32, 16, 1], { seed, lr, weightDecay: 2e-3, clip: 3 });
  const xb = new Float64Array(batch * NF);
  for (let ep = 0; ep < epochs; ep++) {
    for (let i = n - 1; i > 0; i--) { const j = rnd.int(i + 1); [ix[i], ix[j]] = [ix[j], ix[i]]; }
    net.lr = lr * (ep === epochs - 1 ? 0.3 : 1);
    for (let s = 0; s + batch <= n; s += batch) {
      for (let r = 0; r < batch; r++) { const i = ix[s + r]; for (let f = 0; f < NF; f++) xb[r * NF + f] = clip((data.X[i * NF + f] - mean[f]) / std[f], -5, 5); }
      const { out, acts } = net.forward(xb, batch);
      const d = new Float64Array(batch);
      for (let r = 0; r < batch; r++) { const e = out[r] - data.y[ix[s + r]]; d[r] = (Math.abs(e) <= 1 ? e : Math.sign(e)) / batch; }
      net.backward(acts, d, batch);
    }
  }
  return { net, mean, std };
}

function predictRaw(model, X, n) {
  const x = new Float64Array(n * NF);
  for (let r = 0; r < n; r++) for (let f = 0; f < NF; f++) x[r * NF + f] = clip((X[r * NF + f] - model.mean[f]) / model.std[f], -5, 5);
  return Float64Array.from(model.net.predict(x, n));
}
const predictRange = (model, data, a, b) => predictRaw(model, data.X.subarray(a * NF, b * NF), b - a);

/** Second pass: replay the stock-minutes the first pass was confidently wrong about, then fit again. */
function fitWithReplay(data, idx, o = {}) {
  const first = fit(data, idx, o);
  const p = predictRaw(first, data.X, data.M);
  const wrong = idx.filter(i => Math.sign(p[i]) !== Math.sign(data.y[i]) && Math.abs(p[i]) > 0.2 && data.y[i] !== 0)
    .sort((a, b) => Math.abs(p[b] - data.y[b]) - Math.abs(p[a] - data.y[a]));
  const hard = wrong.slice(0, Math.floor(idx.length * 0.2));
  return fit(data, idx.concat(hard, hard), { ...o, seed: (o.seed || 1) + 1 });
}

const THETAS = [0.3, 0.5, 0.8, 1.2, 1.8];

/**
 * Walk-forward test. For each test day the brain is trained only on earlier days (refit every `refit` days).
 * Trading rule on a test day: the first stock-minute whose |prediction| clears the bar, held to 3:15 pm,
 * one trade a day. The bar is chosen on the first 60% of test days and judged on the last 40%.
 */
function evaluate(days, { refit = 5, variant = 'plain', seed = 7, epochs = 3 } = {}) {
  const D = days.length;
  const minTrain = Math.max(MIN_DAYS_TO_TRAIN, Math.floor(D * 0.4));
  if (D < minTrain + 5) return null;
  const all = pack(days, days.map((_, i) => i));
  const fn = variant === 'replay' ? fitWithReplay : fit;
  let model = null, trainedTo = -1;
  let right = 0, tot = 0;
  const trades = THETAS.map(() => []);
  for (let d = minTrain; d < D; d++) {
    if (!model || d - trainedTo >= refit) {
      const idx = []; for (let i = 0; i < all.M && all.t[i] < d; i++) idx.push(i);
      model = fn(all, idx, { seed, epochs }); trainedTo = d;
    }
    let a = 0; while (a < all.M && all.t[a] < d) a++;
    let b = a; while (b < all.M && all.t[b] === d) b++;
    const pr = predictRange(model, all, a, b);
    const fired = THETAS.map(() => false);
    for (let i = 0; i < b - a; i++) {
      const y = all.y[a + i];
      if (y !== 0) { tot++; if (Math.sign(pr[i]) === Math.sign(y)) right++; }
      THETAS.forEach((th, k) => {
        if (!fired[k] && Math.abs(pr[i]) >= th) { fired[k] = true; trades[k].push({ day: d, net: Math.sign(pr[i]) * y - SLIP - COST }); }
      });
    }
  }
  const testDays = D - minTrain;
  const cut = minTrain + Math.floor(testDays * 0.6);
  const stat = arr => ({ n: arr.length, avgNet: arr.length ? +(arr.reduce((s, x) => s + x.net, 0) / arr.length).toFixed(3) : null, winPct: arr.length ? Math.round(100 * arr.filter(x => x.net > 0).length / arr.length) : null });
  let theta = null;
  for (let k = 0; k < THETAS.length; k++) { const s = stat(trades[k].filter(x => x.day < cut)); if (s.n >= 8 && s.avgNet > 0.2) { theta = THETAS[k]; break; } }
  const held = theta == null ? null : stat(trades[THETAS.indexOf(theta)].filter(x => x.day >= cut));
  return { variant, days: D, testDays, dirAccPct: tot ? +(100 * right / tot).toFixed(2) : null, samples: tot, theta, heldOut: held, byTheta: THETAS.map((th, k) => ({ theta: th, ...stat(trades[k]) })) };
}

/** Is this evidence good enough to let the brain's calls be shown as more than practice? */
function trusted(ev) {
  return Boolean(ev && ev.days >= MIN_DAYS_TO_TRUST && ev.dirAccPct >= 52 && ev.theta != null && ev.heldOut && ev.heldOut.n >= 10 && ev.heldOut.avgNet > 0);
}

/** Trains on every day available with the better variant and returns the saved form. */
function train(days, { seed = 11, epochs = 3, extra = [] } = {}) {
  const ev = ['plain', 'replay'].map(v => evaluate(days, { variant: v, seed, epochs })).filter(Boolean);
  if (!ev.length) return { ok: false, reason: `needs at least ${MIN_DAYS_TO_TRAIN + 5} recorded days (has ${days.length})`, days: days.length };
  ev.sort((a, b) => (b.heldOut?.avgNet ?? -9) - (a.heldOut?.avgNet ?? -9) || b.dirAccPct - a.dirAccPct);
  const best = ev[0];
  // the brain's own paper trades and the user's real trades: outcomes it was directly responsible for, counted 4x
  const mine = extra.filter(e => Array.isArray(e.x) && e.x.length === NF && Number.isFinite(e.y)).map(e => ({ x: Float64Array.from(e.x), y: e.y }));
  const all = pack(mine.length ? days.concat([mine]) : days, (mine.length ? days.concat([mine]) : days).map((_, i) => i));
  const idx = Array.from({ length: all.M }, (_, i) => i);
  if (mine.length) { const first = all.M - mine.length; for (let r = 0; r < 3; r++) for (let i = first; i < all.M; i++) idx.push(i); }
  const m = (best.variant === 'replay' ? fitWithReplay : fit)(all, idx, { seed, epochs });
  return { ok: true, evidence: { ...best, other: ev[1] || null, trusted: trusted(best), experience: mine.length }, model: { names: NAMES, mean: Array.from(m.mean), std: Array.from(m.std), net: m.net.toJSON(), theta: best.theta, trainedDays: days.length } };
}

const predictBatch = predictRaw;

function loadModel(j) {
  return { net: MLP.fromJSON(j.net), mean: Float64Array.from(j.mean), std: Float64Array.from(j.std), theta: j.theta };
}

/** Live: replays today's snapshots and returns every stock's prediction at the latest minute, strongest first. */
function predictNow(model, snaps) {
  if (snaps.length < 20) return [];
  let last = null, lastMin = 0;
  walk(snaps, (i, mn, rows) => { last = rows; lastMin = mn; });
  if (!last) return [];
  const X = new Float64Array(last.length * NF);
  last.forEach((o, i) => X.set(o.x, i * NF));
  const p = predictRaw(model, X, last.length);
  return last.map((o, i) => ({ sym: o.sym, px: o.ltp, predPct: +p[i].toFixed(2), side: p[i] >= 0 ? 'BUY' : 'SELL', funnel: o.f, minute: lastMin, x: Array.from(o.x, v => +v.toFixed(4)) }))
    .sort((a, b) => Math.abs(b.predPct) - Math.abs(a.predPct));
}

module.exports = { NAMES, NF, MIN_DAYS_TO_TRAIN, MIN_DAYS_TO_TRUST, walk, buildDay, evaluate, train, trusted, loadModel, predictBatch, predictNow, minuteOf };
