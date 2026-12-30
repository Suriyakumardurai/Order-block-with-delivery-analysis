'use strict';

/**
 * Walk-forward training and test of the same-day brain on every NSE daily file (2009 onward).
 * For each test year Y: the brain trains only on days before Y-1, a trade threshold is chosen on
 * year Y-1 (which that brain never saw), then a brain trained on everything before Y trades year Y
 * with that fixed threshold. One trade a day, whole wallet, open -> close, real charges.
 *
 *   node scripts/intraday-train.js [dataDir] [--wallet 3600] [--first 2014]
 */

const fs = require('node:fs');
const path = require('node:path');
const { buildIntradayData, rangeOf, fit, predict, NAMES, NF } = require('../src/agent/intraday');
const { intradayRoundTripPct } = require('../src/agent/tactical-costs');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? Number(args[i + 1]) : d; };
const outAt = args.indexOf('--out');
const OUT = outAt >= 0 ? args[outAt + 1] : null; // optional: write the results here instead of data/agent (used by the weekly retrain)
const dataDir = args.find((a, i) => !a.startsWith('--') && !/^\d+$/.test(a) && i !== outAt + 1) || path.join(__dirname, '..', 'data');
const WALLET = opt('wallet', 3600);
const FIRST = opt('first', 2014);
const COST = intradayRoundTripPct(WALLET); // fraction
const SLIPS = [0, 0.0025, 0.005];
const THETAS = [0, 0.15, 0.3, 0.5, 0.75, 1, 1.5, 2, 3];

const t0 = Date.now();
const data = buildIntradayData(dataDir);
console.log(`${data.M.toLocaleString()} stock-days, ${NF} features, ${data.days[0]} → ${data.days[data.D - 1]} (built in ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
const yearStart = y => data.days.findIndex(d => d >= `${y}-01-01`);
const lastYear = Number(data.days[data.D - 1].slice(0, 4));

/** per day: the single best candidate (largest |predicted|) under the wallet limit */
function dailyPicks(a, b, pred, wallet) {
  const picks = [];
  let i = a;
  while (i < b) {
    const t = data.t[i];
    let j = i;
    while (j < b && data.t[j] === t) j++;
    let best = -1;
    let bestAbs = 0;
    for (let q = i; q < j; q++) {
      if (data.open[q] > wallet) continue;
      const p = Math.abs(pred[q - a]);
      if (p > bestAbs) { bestAbs = p; best = q; }
    }
    if (best >= 0) picks.push({ q: best, t, p: pred[best - a], side: pred[best - a] >= 0 ? 1 : -1, y: data.y[best] / 100 });
    i = j;
  }
  return picks;
}

/** mean net return (fraction) per trading day across all days in the range for a threshold */
function score(picks, theta, slip) {
  let sum = 0, n = 0;
  for (const p of picks) if (Math.abs(p.p) >= theta) { sum += p.side * p.y - slip - COST; n++; }
  return { n, sum };
}

function spearman(a, b) {
  const n = a.length;
  if (n < 5) return NaN;
  const rk = v => { const o = v.map((x, i) => [x, i]).sort((p, q) => p[0] - q[0]); const r = new Array(n); o.forEach(([, i], pos) => (r[i] = pos)); return r; };
  const ra = rk(a), rb = rk(b);
  const m = (n - 1) / 2;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) { sab += (ra[i] - m) * (rb[i] - m); saa += (ra[i] - m) ** 2; sbb += (rb[i] - m) ** 2; }
  return sab / Math.sqrt(saa * sbb || 1);
}

const results = [];
const allTrades = SLIPS.map(() => []);
const tradeLog = []; // every out-of-sample trade, for the Paper tab's "past" view
for (let Y = FIRST; Y <= lastYear; Y++) {
  const tY = yearStart(Y), tV = yearStart(Y - 1), tEnd = Y === lastYear ? data.D : yearStart(Y + 1);
  // 1) choose the threshold with a brain that has never seen year Y-1
  const [a0, b0] = rangeOf(data, 0, tV);
  const mA = fit(data, a0, b0, { seed: 11 });
  const [va, vb] = rangeOf(data, tV, tY);
  const vPicks = dailyPicks(va, vb, predict(mA, data, va, vb), WALLET);
  let theta = Infinity, bestMean = 0;
  for (const th of THETAS) {
    const s = score(vPicks, th, 0.0025); // pick under a realistic fill
    const mean = s.n >= 15 ? s.sum / s.n : -1;
    if (mean > bestMean && mean > 0.0005) { bestMean = mean; theta = th; }
  }
  // 2) trade year Y with a brain trained on everything before Y
  const [a1, b1] = rangeOf(data, 0, tY);
  const mB = fit(data, a1, b1, { seed: 12 });
  const [ta, tb] = rangeOf(data, tY, tEnd);
  const pred = predict(mB, data, ta, tb);
  // plain accuracy over EVERY eligible stock-day
  let right = 0, tot = 0, big = 0, bigRight = 0;
  const ics = [];
  let i = ta;
  while (i < tb) {
    const t = data.t[i];
    let j = i;
    while (j < tb && data.t[j] === t) j++;
    const P = [], Yv = [];
    for (let q = i; q < j; q++) {
      P.push(pred[q - ta]); Yv.push(data.y[q]);
      if (data.y[q] !== 0) { tot++; if (Math.sign(pred[q - ta]) === Math.sign(data.y[q])) right++; }
      if (Math.abs(pred[q - ta]) >= 0.3 && data.y[q] !== 0) { big++; if (Math.sign(pred[q - ta]) === Math.sign(data.y[q])) bigRight++; }
    }
    const ic = spearman(P, Yv);
    if (Number.isFinite(ic)) ics.push(ic);
    i = j;
  }
  const picks = dailyPicks(ta, tb, pred, WALLET);
  const traded = picks.filter(p => Math.abs(p.p) >= theta);
  for (const p of traded) tradeLog.push({ day: data.days[p.t], sym: data.syms[data.k[p.q]], side: p.side > 0 ? 'BUY' : 'SELL', pred: +p.p.toFixed(2), open: data.open[p.q], close: data.close[p.q] });
  const row = { year: Y, theta: Number.isFinite(theta) ? theta : null, days: picks.length, trades: traded.length, dirAcc: +(100 * right / tot).toFixed(2), bigAcc: big ? +(100 * bigRight / big).toFixed(2) : null, ic: +(ics.reduce((s, v) => s + v, 0) / ics.length).toFixed(4), win: {}, net: {} };
  SLIPS.forEach((sl, si) => {
    const nets = traded.map(p => p.side * p.y - sl - COST);
    row.net[sl] = nets.length ? +(100 * nets.reduce((s, v) => s + v, 0) / nets.length).toFixed(3) : 0;
    row.win[sl] = nets.length ? Math.round(100 * nets.filter(v => v > 0).length / nets.length) : 0;
    allTrades[si].push(...nets);
  });
  results.push(row);
  console.log(`${Y}: theta ${row.theta ?? 'no-trade'} · trades ${row.trades}/${row.days} days · all stock-days direction ${row.dirAcc}% (|pred|>=0.3%: ${row.bigAcc}%) · rank IC ${row.ic} · net/trade perfect ${row.net[0]}%  0.25%-worse ${row.net[0.0025]}%  0.5%-worse ${row.net[0.005]}% · win ${row.win[0.0025]}%`);
}

// compounding the whole walk-forward with the wallet, per slippage
const summary = SLIPS.map((sl, si) => {
  const r = allTrades[si];
  let w = WALLET, peak = WALLET, dd = 0;
  for (const x of r) { w *= 1 + x; peak = Math.max(peak, w); dd = Math.max(dd, 1 - w / peak); }
  return { slip: sl, trades: r.length, avgNetPct: r.length ? +(100 * r.reduce((s, v) => s + v, 0) / r.length).toFixed(3) : 0, winPct: r.length ? Math.round(100 * r.filter(v => v > 0).length / r.length) : 0, end: Math.round(w), maxDDPct: Math.round(100 * dd) };
});
console.log('\nALL YEARS, one trade a day, whole wallet Rs ' + WALLET + ':');
for (const s of summary) console.log(`  fill ${(s.slip * 100).toFixed(2)}% worse: ${s.trades} trades, win ${s.winPct}%, avg net ${s.avgNetPct}%/trade, Rs ${WALLET} → Rs ${s.end.toLocaleString('en-IN')}, max drawdown ${s.maxDDPct}%`);
const acc = results.reduce((s, r) => s + r.dirAcc, 0) / results.length;
const ic = results.reduce((s, r) => s + r.ic, 0) / results.length;
console.log(`  direction accuracy over every stock-day: ${acc.toFixed(2)}% (50% = coin flip), mean daily rank IC ${ic.toFixed(4)}`);

// 3) the brain that would trade today: trained on everything, threshold from the last full year
const tLast = yearStart(lastYear);
const [aF, bF] = rangeOf(data, 0, data.D);
const final = fit(data, aF, bF, { seed: 13 });
const [vA, vB] = rangeOf(data, yearStart(lastYear - 1), tLast);
const mV = fit(data, ...rangeOf(data, 0, yearStart(lastYear - 1)), { seed: 14 });
const vP = dailyPicks(vA, vB, predict(mV, data, vA, vB), WALLET);
let thetaNow = Infinity, bm = 0.0005;
for (const th of THETAS) { const s = score(vP, th, 0.0025); const m = s.n >= 15 ? s.sum / s.n : -1; if (m > bm) { bm = m; thetaNow = th; } }
const out = {
  generatedFrom: data.days[data.D - 1], wallet: WALLET, costPct: +(100 * COST).toFixed(3), firstTestYear: FIRST, years: results, summary,
  accuracy: { directionPct: +acc.toFixed(2), rankIC: +ic.toFixed(4) },
  live: { theta: Number.isFinite(thetaNow) ? thetaNow : null },
};
const dir = OUT || path.join(dataDir, 'agent');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'intraday-evidence.json'), JSON.stringify(out, null, 2));
fs.writeFileSync(path.join(dir, 'intraday-trades.json'), JSON.stringify({ wallet: WALLET, costPct: out.costPct, trades: tradeLog }));
fs.writeFileSync(path.join(dir, 'intraday-model.json'), JSON.stringify({ names: NAMES, mean: Array.from(final.mean), std: Array.from(final.std), net: final.net.toJSON(), theta: out.live.theta, trainedTo: data.days[data.D - 1] }));
console.log(`\nlive threshold for today's brain: ${out.live.theta ?? 'none (no threshold made money on last year)'}\nsaved intraday-evidence.json and intraday-model.json (${((Date.now() - t0) / 60000).toFixed(1)} min)`);
