'use strict';

/**
 * Honest test of "tactical" trades (same-day and 1-3 day) on 17 years of NSE daily files, net of the
 * charges a small INDmoney wallet really pays. Walk-forward: rules are fixed in advance (no tuning);
 * 2010-2021 is "development", 2022 onward is the untouched "test".
 *
 *   node scripts/tactical-eval.js [dataDir]
 */

const path = require('node:path');
const { loadSessions } = require('../src/agent/dataset');
const { intradayRoundTripPct, deliveryRoundTripCost } = require('../src/agent/tactical-costs');

const dataDir = process.argv[2] || path.join(__dirname, '..', 'data');
const S = loadSessions(dataDir);
const { days, syms, cols } = S;
const D = days.length;
const SPLIT = days.findIndex(d => d >= '2022-01-01');
console.log(`${D} sessions, ${syms.length} symbols, ${days[0]} → ${days[D - 1]}, test from ${days[SPLIT]}`);

const sma = (arr, t, n) => { let s = 0; for (let i = t - n + 1; i <= t; i++) { const v = arr[i]; if (!(v > 0)) return NaN; s += v; } return s / n; };

function rsi(c, t, n) {
  let g = 0, l = 0;
  for (let i = t - n + 1; i <= t; i++) {
    const a = c[i - 1], b = c[i];
    if (!(a > 0 && b > 0)) return NaN;
    const d = b - a;
    if (d > 0) g += d; else l -= d;
  }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}

const rules = [];
const add = (name, kind, fn) => rules.push({ name, kind, fn, trades: [] });

// ---- same-day (open → close), decided at the open from yesterday's data + today's opening gap
const liqOK = (k, t) => {
  let tv = 0;
  for (let i = t - 20; i < t; i++) tv += (cols.c[k][i] || 0) * (cols.vol[k][i] || 0);
  return tv / 20 >= 5e7; // average traded value >= Rs 5 crore a day
};
add('ID gap-down -2% in uptrend → buy open, sell close', 'intraday', (k, t) => {
  const o = cols.o[k][t], pv = cols.prev[k][t], c = cols.c[k][t];
  if (!(o > 0 && pv > 0 && c > 0)) return null;
  const gap = o / pv - 1;
  if (gap > -0.02 || gap < -0.07) return null;
  const s50 = sma(cols.c[k], t - 1, 50);
  if (!(pv > s50)) return null;
  return { side: 1, entry: o, exit: c };
});
add('ID gap-up +2%..6% → buy open, sell close (continuation)', 'intraday', (k, t) => {
  const o = cols.o[k][t], pv = cols.prev[k][t], c = cols.c[k][t];
  if (!(o > 0 && pv > 0 && c > 0)) return null;
  const gap = o / pv - 1;
  if (gap < 0.02 || gap > 0.06) return null;
  return { side: 1, entry: o, exit: c };
});
add('ID gap-up +3% → SHORT open, cover close (fade)', 'intraday', (k, t) => {
  const o = cols.o[k][t], pv = cols.prev[k][t], c = cols.c[k][t];
  if (!(o > 0 && pv > 0 && c > 0)) return null;
  const gap = o / pv - 1;
  if (gap < 0.03 || gap > 0.1) return null;
  return { side: -1, entry: o, exit: c };
});
add('ID gap-down -3% → buy open, sell close (bounce)', 'intraday', (k, t) => {
  const o = cols.o[k][t], pv = cols.prev[k][t], c = cols.c[k][t];
  if (!(o > 0 && pv > 0 && c > 0)) return null;
  const gap = o / pv - 1;
  if (gap > -0.03 || gap < -0.1) return null;
  return { side: 1, entry: o, exit: c };
});
add('ID high delivery% yesterday + gap-up 0.5-2% → buy open, sell close', 'intraday', (k, t) => {
  const o = cols.o[k][t], pv = cols.prev[k][t], c = cols.c[k][t], dp = cols.dp[k][t - 1];
  if (!(o > 0 && pv > 0 && c > 0 && dp >= 70)) return null;
  const gap = o / pv - 1;
  if (gap < 0.005 || gap > 0.02) return null;
  return { side: 1, entry: o, exit: c };
});

// ---- short delivery (decided at the 3:15 pm of day t on that day's numbers, bought near the close)
for (const hold of [1, 2, 3]) {
  add(`SW RSI(2)<10 above 200-DMA → buy close, sell close +${hold}d`, 'delivery', (k, t) => {
    if (t + hold >= D) return null;
    const c = cols.c[k];
    if (!(c[t] > 0 && c[t + hold] > 0)) return null;
    const s200 = sma(c, t, 200);
    if (!(c[t] > s200)) return null;
    const r2 = rsi(c, t, 2);
    if (!(r2 < 10)) return null;
    return { side: 1, entry: c[t], exit: c[t + hold] };
  });
}
add('SW 3 down closes in uptrend → buy close, sell next close', 'delivery', (k, t) => {
  if (t + 1 >= D) return null;
  const c = cols.c[k];
  if (!(c[t] > 0 && c[t - 1] > 0 && c[t - 2] > 0 && c[t - 3] > 0 && c[t + 1] > 0)) return null;
  if (!(c[t] < c[t - 1] && c[t - 1] < c[t - 2] && c[t - 2] < c[t - 3])) return null;
  if (!(c[t] > sma(c, t, 50))) return null;
  return { side: 1, entry: c[t], exit: c[t + 1] };
});

for (let t = 210; t < D; t++) {
  for (let k = 0; k < syms.length; k++) {
    const c = cols.c[k][t];
    if (!(c > 0) || c > 5000) continue;
    if (!liqOK(k, t)) continue;
    for (const r of rules) {
      const x = r.fn(k, t);
      if (x) r.trades.push({ t, k, ret: x.side * (x.exit / x.entry - 1) });
    }
  }
}

const stats = (arr, costPct) => {
  if (!arr.length) return { n: 0 };
  const net = arr.map(a => a.ret - costPct);
  const m = net.reduce((s, v) => s + v, 0) / net.length;
  const sd = Math.sqrt(net.reduce((s, v) => s + (v - m) ** 2, 0) / Math.max(1, net.length - 1));
  const gross = arr.reduce((s, a) => s + a.ret, 0) / arr.length;
  return { n: arr.length, gross: 100 * gross, net: 100 * m, win: 100 * net.filter(v => v > 0).length / net.length, t: m / (sd / Math.sqrt(net.length) || 1) };
};

for (const wallet of [3600, 10000]) {
  console.log(`\n===== wallet Rs ${wallet} (whole position) =====`);
  for (const r of rules) {
    const cost = r.kind === 'intraday' ? intradayRoundTripPct(wallet) : deliveryRoundTripCost(wallet) / wallet;
    const dev = stats(r.trades.filter(x => x.t < SPLIT), cost);
    const test = stats(r.trades.filter(x => x.t >= SPLIT), cost);
    const f = s => (s.n ? `n=${String(s.n).padStart(6)} gross ${s.gross.toFixed(3)}% net ${s.net.toFixed(3)}% win ${s.win.toFixed(0)}% t=${s.t.toFixed(1)}` : 'n=0');
    console.log(`${r.name}\n   cost ${(100 * cost).toFixed(3)}%  DEV  ${f(dev)}\n               TEST ${f(test)}`);
  }
}

// ---- robustness for the same-day rules: by year, and what late / worse fills do to the edge
console.log('\n===== robustness (same-day rules, cost 0.271%) =====');
const lows = cols.l, highs = cols.h;
for (const r of rules.filter(x => x.kind === 'intraday' && /gap-down|SHORT/.test(x.name))) {
  console.log(r.name);
  const byYear = {};
  for (const x of r.trades) { const y = days[x.t].slice(0, 4); (byYear[y] ||= []).push(x.ret); }
  console.log('  by year (n, mean net %):', Object.entries(byYear).map(([y, a]) => `${y}:${a.length}/${(100 * (a.reduce((s, v) => s + v, 0) / a.length - 0.00271)).toFixed(2)}`).join('  '));
  // slippage: you rarely get the opening print. Assume you pay (or receive) s worse than the open.
  for (const s of [0.0025, 0.005, 0.0075, 0.01]) {
    const tr = r.trades.filter(x => x.t >= SPLIT);
    const m = tr.reduce((a, x) => a + x.ret - s, 0) / tr.length - 0.00271;
    console.log(`  test-period net with ${(s * 100).toFixed(2)}% worse fill: ${(100 * m).toFixed(3)}%`);
  }
  const rets = r.trades.filter(x => x.t >= SPLIT).map(x => x.ret).sort((a, b) => a - b);
  const q = p => (100 * rets[Math.floor(p * rets.length)]).toFixed(2);
  console.log(`  test return quantiles gross: 5%=${q(0.05)}  25%=${q(0.25)}  50%=${q(0.5)}  75%=${q(0.75)}  95%=${q(0.95)}`);
}

// ---- the one rule that is allowed to speak: one trade a day, the deepest gap-down in an uptrend, with a stop
const fs = require('node:fs');
function simulate({ gapMin, gapMax, stopPct, slip, from, to, wallet }) {
  let w = wallet, peak = wallet, maxDD = 0, n = 0, wins = 0, sumNet = 0;
  const hist = [];
  for (let t = Math.max(210, from); t < Math.min(D, to); t++) {
    let best = null;
    for (let k = 0; k < syms.length; k++) {
      const o = cols.o[k][t], pv = cols.prev[k][t], c = cols.c[k][t], l = lows[k][t];
      if (!(o > 0 && pv > 0 && c > 0 && l > 0) || o > w) continue;
      const gap = o / pv - 1;
      if (gap > gapMin || gap < gapMax) continue;
      if (!liqOK(k, t) || !(pv > sma(cols.c[k], t - 1, 50))) continue;
      if (!best || gap < best.gap) best = { k, gap, o, c, l };
    }
    if (!best) continue;
    const entry = best.o * (1 + slip);
    const shares = Math.floor(w / entry);
    if (shares < 1) continue;
    const stopPx = entry * (1 - stopPct);
    const exit = stopPct && best.l <= stopPx ? stopPx * (1 - slip) : best.c;
    const value = shares * entry;
    const net = shares * (exit - entry) - intradayRoundTripCost(value);
    w += net; n++; if (net > 0) wins++; sumNet += net;
    peak = Math.max(peak, w); maxDD = Math.max(maxDD, 1 - w / peak);
    hist.push(net);
  }
  return { n, wins: n ? Math.round(100 * wins / n) : 0, avgNet: n ? sumNet / n : 0, end: w, maxDD: Math.round(100 * maxDD) };
}
const { intradayRoundTripCost } = require('../src/agent/tactical-costs');
const evidence = { generatedFrom: days[D - 1], testFrom: days[SPLIT], rules: {}, sim: [] };
console.log('\n===== one trade a day, deepest gap-down -2%..-7% above 50-DMA, whole wallet Rs 3,600, TEST period =====');
for (const stopPct of [0, 0.025]) {
  for (const slip of [0, 0.0025, 0.005]) {
    const r = simulate({ gapMin: -0.02, gapMax: -0.07, stopPct, slip, from: SPLIT, to: D, wallet: 3600 });
    console.log(`stop ${stopPct ? stopPct * 100 + '%' : 'none'} · fill ${slip * 100}% worse: ${r.n} trades, win ${r.wins}%, avg net Rs ${r.avgNet.toFixed(1)}/trade, Rs3,600 → Rs ${Math.round(r.end)}, max drawdown ${r.maxDD}%`);
    evidence.sim.push({ stopPct, slip, ...r, wallet: 3600 });
  }
}
for (const r of rules.filter(x => x.kind === 'intraday' && /gap-down -2%/.test(x.name))) {
  const test = r.trades.filter(x => x.t >= SPLIT);
  const cost = intradayRoundTripPct(3600);
  const m = test.reduce((a, x) => a + x.ret, 0) / test.length;
  evidence.rules.gapDown = { name: r.name, testTrades: test.length, grossPct: +(100 * m).toFixed(3), costPct: +(100 * cost).toFixed(3), netPct: +(100 * (m - cost)).toFixed(3), breakEvenWorseFillPct: +(100 * (m - cost)).toFixed(3) };
}
evidence.delivery = { verdict: 'none of the 1-3 day delivery rules beat charges', note: 'RSI(2)<10 and 3-down-closes: net -0.1% to -0.8% per trade at Rs 3.6k-10k (depository fee Rs 21.83 per sell)' };
fs.mkdirSync(path.join(dataDir, 'agent'), { recursive: true });
fs.writeFileSync(path.join(dataDir, 'agent', 'tactical-evidence.json'), JSON.stringify(evidence, null, 2));
console.log('\nevidence written to', path.join(dataDir, 'agent', 'tactical-evidence.json'));
