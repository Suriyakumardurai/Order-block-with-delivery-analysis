'use strict';

/**
 * The same-day brain's LIVE report card. The paper account trades only one stock a day, which is far too
 * few trades to say anything about accuracy. But the brain predicts the open->close move of EVERY stock
 * every morning, so each morning we store all of those predictions, and each evening, when the real NSE
 * file arrives, we score every one of them against what really happened. About 150 stocks a day means
 * a statistically meaningful accuracy after a few weeks, measured on days the brain had never seen.
 *
 * Pure functions over one plain object so they are unit-tested.
 */

const MAX_DAYS = 400;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const { relation } = require('./flow-gate');

const empty = () => ({ version: 1, days: [] });

/** Stores the morning's predictions once per day. preds: [{ sym, px, predPct }] */
function record(store, day, preds, now = Date.now()) {
  if (!DAY.test(day) || !Array.isArray(preds) || preds.length < 10) return false;
  if (store.days.some(d => d.day === day)) return false;
  store.days.push({ day, at: now, preds: preds.map(p => [p.sym, +Number(p.px).toFixed(2), +Number(p.predPct).toFixed(3), p.flow?.read ?? null]), settled: false });
  store.days = store.days.slice(-MAX_DAYS);
  return true;
}

function rankIC(pairs) {
  const n = pairs.length;
  if (n < 10) return null;
  const rk = v => { const o = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]); const r = new Array(n); o.forEach(([, i], pos) => (r[i] = pos)); return r; };
  const ra = rk(pairs.map(p => p[0])), rb = rk(pairs.map(p => p[1]));
  const m = (n - 1) / 2;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) { sab += (ra[i] - m) * (rb[i] - m); saa += (ra[i] - m) ** 2; sbb += (rb[i] - m) ** 2; }
  const d = Math.sqrt(saa * sbb);
  return d > 0 ? sab / d : null;
}

/**
 * Scores every unsettled day whose real NSE row is available. rowOf(day, sym) -> [open, high, low, close, ...] | null.
 * A day needs rows for at least 10 of its stocks, otherwise the file is not there yet (try again later).
 */
function settle(store, rowOf, today) {
  let changed = 0;
  for (const d of store.days) {
    if (d.settled || d.day >= today) continue; // today's file does not exist until tonight
    const pairs = [];
    const top = [];
    const cf = { with: [0, 0], against: [0, 0], neutral: [0, 0], unknown: [0, 0] };
    for (const [sym, , pred, fl] of d.preds) {
      const r = rowOf(d.day, sym);
      if (!r || !(r[0] > 0) || !(r[3] > 0)) continue;
      const real = (r[3] / r[0] - 1) * 100;
      pairs.push([pred, real]);
      if (real !== 0 && pred !== 0) { const c = cf[relation(pred > 0 ? 'BUY' : 'SELL', fl)]; c[0]++; if (Math.sign(pred) === Math.sign(real)) c[1]++; }
      top.push({ sym, pred, real });
    }
    if (pairs.length < 10) continue;
    let right = 0, counted = 0;
    for (const [p, r] of pairs) if (r !== 0 && p !== 0) { counted++; if (Math.sign(p) === Math.sign(r)) right++; }
    top.sort((a, b) => Math.abs(b.pred) - Math.abs(a.pred));
    const best = top[0];
    d.n = pairs.length;
    d.counted = counted;
    d.right = right;
    d.ic = +(rankIC(pairs) ?? 0).toFixed(4);
    // what the brain's single favourite did that day, in the direction it called
    d.top = best ? { sym: best.sym, pred: best.pred, real: +best.real.toFixed(2), signed: +(Math.sign(best.pred) * best.real).toFixed(2) } : null;
    // product for calibration: sum(pred*real) and sum(pred^2) over every stock
    d.xy = +pairs.reduce((s, [p, r]) => s + p * r, 0).toFixed(3);
    d.xx = +pairs.reduce((s, [p]) => s + p * p, 0).toFixed(3);
    d.cf = cf;
    d.settled = true;
    d.preds = d.preds.slice(0, 12); // keep only the strongest calls once scored (file stays small)
    changed++;
  }
  return changed;
}

/** What the page shows. testPct is the brain's walk-forward direction accuracy to compare against. */
function summarize(store, testPct = null) {
  const done = store.days.filter(d => d.settled);
  const n = done.reduce((s, d) => s + d.counted, 0);
  const right = done.reduce((s, d) => s + d.right, 0);
  const acc = n ? 100 * right / n : null;
  // 95 % margin from the spread of the DAILY accuracies: stocks on one day move together (the whole market
  // swings), so 150 stocks are not 150 independent trials and a plain proportion interval would be far too tight
  let moe = null;
  if (done.length >= 5) {
    const da = done.map(d => 100 * d.right / d.counted);
    const m = da.reduce((s, v) => s + v, 0) / da.length;
    const sd = Math.sqrt(da.reduce((s, v) => s + (v - m) ** 2, 0) / (da.length - 1));
    moe = 1.96 * sd / Math.sqrt(da.length);
  }
  const ic = done.length ? done.reduce((s, d) => s + d.ic, 0) / done.length : null;
  const tops = done.filter(d => d.top);
  const xx = done.reduce((s, d) => s + d.xx, 0);
  const k = xx > 0 ? done.reduce((s, d) => s + d.xy, 0) / xx : null;
  let verdict = 'collecting';
  if (done.length >= 20 && acc != null && moe != null) {
    verdict = acc - moe > 50 ? 'better than a coin flip' : acc + moe < 50 ? 'worse than a coin flip' : 'not yet distinguishable from a coin flip';
  }
  return {
    days: done.length, pendingDays: store.days.length - done.length, predictions: n,
    accuracyPct: acc == null ? null : +acc.toFixed(2), marginPct: moe == null ? null : +moe.toFixed(2),
    testPct, avgRankIC: ic == null ? null : +ic.toFixed(4),
    topPickAvgPct: tops.length ? +(tops.reduce((s, d) => s + d.top.signed, 0) / tops.length).toFixed(2) : null,
    topPickWinPct: tops.length ? Math.round(100 * tops.filter(d => d.top.signed > 0).length / tops.length) : null,
    flow: Object.fromEntries(['with', 'against', 'neutral', 'unknown'].map(k => { const n = done.reduce((a, d) => a + (d.cf?.[k]?.[0] || 0), 0); const r = done.reduce((a, d) => a + (d.cf?.[k]?.[1] || 0), 0); return [k, { n, accPct: n ? +(100 * r / n).toFixed(1) : null }]; })),
    calibrationK: k == null ? null : +k.toFixed(3),
    verdict, firstDay: done[0]?.day || null, lastDay: done.length ? done[done.length - 1].day : null,
    recent: done.slice(-10).reverse().map(d => ({ day: d.day, n: d.counted, accPct: +(100 * d.right / d.counted).toFixed(1), ic: d.ic, top: d.top })),
  };
}

module.exports = { empty, record, settle, summarize, rankIC };
