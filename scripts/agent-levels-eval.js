#!/usr/bin/env node
'use strict';

/**
 * Do stop-loss and target levels help the Council's weekly holdings? Replays every stock-week the
 * Council held (from its saved log) with daily highs/lows, once with the plain "sell at next Monday's
 * open" rule and once with each stop / target setting, and compares. Levels are set from the stock's
 * own 20-day volatility (weekly sigma = daily sigma x sqrt(5)), nothing is fitted to the results.
 *
 *   node scripts/agent-levels-eval.js [--data data]
 */

const fs = require('node:fs');
const path = require('node:path');
const { loadSessions, adjustSymbol } = require('../src/agent/dataset');

const argv = process.argv.slice(2);
const i = argv.indexOf('--data');
const DATA = path.resolve(i >= 0 ? argv[i + 1] : path.join(__dirname, '..', 'data'));
const pop = JSON.parse(fs.readFileSync(path.join(DATA, 'agent', 'population.json'), 'utf8'));
const S = loadSessions(DATA);
const dayIdx = new Map(S.days.map((d, t) => [d, t]));
const symIdx = new Map(S.syms.map((s, k) => [s, k]));
const adjCache = new Map();
const adj = sym => {
  if (!adjCache.has(sym)) adjCache.set(sym, adjustSymbol(S.cols, symIdx.get(sym), S.days.length));
  return adjCache.get(sym);
};

// every stock-week the Council held
const trades = [];
for (const e of pop.council.log) {
  const entryT = dayIdx.get(e.entry);
  const exitT = dayIdx.get(e.exit);
  const td = dayIdx.get(e.day);
  if (entryT === undefined || exitT === undefined || td === undefined) continue;
  for (const p of e.picks) {
    if (!symIdx.has(p.sym)) continue;
    const a = adj(p.sym);
    if (!(a.adjO[entryT] > 0)) continue;
    let ex = a.adjO[exitT];
    if (!(ex > 0)) continue;
    // 20-day daily sigma at the decision day
    const rs = [];
    for (let t = td - 19; t <= td; t++) if (t >= 0 && Number.isFinite(a.r[t]) && !a.bad[t]) rs.push(a.r[t]);
    if (rs.length < 15) continue;
    const m = rs.reduce((s, v) => s + v, 0) / rs.length;
    const sd = Math.sqrt(rs.reduce((s, v) => s + (v - m) ** 2, 0) / (rs.length - 1));
    let anyBad = false;
    for (let t = entryT; t <= exitT; t++) if (a.bad[t]) anyBad = true;
    if (anyBad) continue;
    trades.push({ day: e.day, sym: p.sym, a, entryT, exitT, sigma: sd * Math.sqrt(5), base: ex / a.adjO[entryT] - 1 });
  }
}

/** Return of one stock-week with a stop at -ks sigma and a target at +kt sigma (Infinity = none). */
function run(t, ks, kt) {
  const { a, entryT, exitT, sigma } = t;
  const px0 = a.adjO[entryT];
  const stop = px0 * (1 - ks * sigma);
  const target = px0 * (1 + kt * sigma);
  for (let d = entryT; d < exitT; d++) {
    const o = a.adjO[d];
    const lo = a.adjL[d];
    const hi = a.adjH[d];
    if (d > entryT) {
      if (o <= stop) return { r: o / px0 - 1, why: 'stop' };
      if (o >= target) return { r: o / px0 - 1, why: 'target' };
    }
    if (lo <= stop) return { r: stop / px0 - 1, why: 'stop' }; // a day that touches both counts as the stop
    if (hi >= target) return { r: target / px0 - 1, why: 'target' };
  }
  return { r: a.adjO[exitT] / px0 - 1, why: 'hold' };
}

const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const q = (a, p) => a.slice().sort((x, y) => x - y)[Math.floor(p * (a.length - 1))];
const pct = v => (100 * v).toFixed(3) + '%';

function table(sel, label) {
  const rows = [];
  const base = sel.map(t => t.base);
  rows.push({ rule: 'no levels (sell at next Monday open)', avg: pct(mean(base)), p05: pct(q(base, 0.05)), worst: pct(Math.min(...base)), stopped: '-', target: '-' });
  const grid = [[Infinity, Infinity], [1, Infinity], [1.5, Infinity], [2, Infinity], [3, Infinity], [Infinity, 1], [Infinity, 1.5], [Infinity, 2], [Infinity, 3], [2, 2], [2, 3], [1.5, 3]];
  for (const [ks, kt] of grid) {
    if (ks === Infinity && kt === Infinity) continue;
    const res = sel.map(t => run(t, ks, kt));
    const r = res.map(x => x.r);
    rows.push({
      rule: `stop ${ks === Infinity ? '-' : '-' + ks + 'σ'} · target ${kt === Infinity ? '-' : '+' + kt + 'σ'}`,
      avg: pct(mean(r)),
      p05: pct(q(r, 0.05)),
      worst: pct(Math.min(...r)),
      stopped: ((100 * res.filter(x => x.why === 'stop').length) / res.length).toFixed(1) + '%',
      target: ((100 * res.filter(x => x.why === 'target').length) / res.length).toFixed(1) + '%',
    });
  }
  console.log(`\n${label}: ${sel.length} stock-weeks`);
  console.table(rows);
}

console.log(`Council holdings replayed: ${trades.length} stock-weeks, ${trades[0]?.day} → ${trades[trades.length - 1]?.day}`);
console.log(`median weekly σ of the stocks held: ${pct(q(trades.map(t => t.sigma), 0.5))}`);
table(trades, 'all years');
table(trades.filter(t => t.day < '2019'), '2010–2018');
table(trades.filter(t => t.day >= '2019'), '2019–2026');
