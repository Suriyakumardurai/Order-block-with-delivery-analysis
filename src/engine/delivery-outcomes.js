'use strict';

/**
 * Multi-day outcomes for delivery-scanner picks (the intraday alert version is outcomes.js).
 * A pick is entered at its 10:00 lock price; it is followed for 10 trading days on daily bars.
 *   ret_0d  pick day's close vs entry
 *   ret_Nd  close N trading days later (N = 1, 3, 5, 10)
 *   mfe/mae best / worst excursion over the whole window
 *   first_hit STOP or TARGET — whichever traded first; if one daily bar touches both, STOP
 *             (conservative: a daily bar cannot say which came first).
 */

const HORIZONS_D = [1, 3, 5, 10];
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const pct = (a, b) => (b > 0 && isNum(a) ? Math.round(((a - b) / b) * 10000) / 100 : null);

/**
 * @param {object} pick { pick_date, entry, stop, target }
 * @param {object} data {
 *   bars:          daily bars [{d,o,h,l,c}] (any order; only those on/after pick_date are used)
 *   entryDayBars?: intraday bars on the pick day AFTER entry ({h,l} each) — lets day 0 count hits
 * }
 */
function advancePick(pick, { bars = [], entryDayBars = null } = {}) {
  const entry = Number(pick.entry);
  const out = { status: 'TRACKING', days_tracked: 0 };
  if (!(entry > 0)) return { ...out, status: 'INVALID' };
  const sorted = bars.filter(b => b && b.d >= pick.pick_date && b.c > 0).sort((a, b) => (a.d < b.d ? -1 : 1));
  const day0 = sorted[0]?.d === pick.pick_date ? sorted[0] : null;
  const after = sorted.filter(b => b.d > pick.pick_date);
  const stop = isNum(pick.stop) && pick.stop > 0 ? pick.stop : null;
  const target = isNum(pick.target) && pick.target > 0 ? pick.target : null;

  let hi = entry;
  let lo = entry;
  let firstHit = null;
  let firstHitDay = null;
  const visit = (h, l, o, day) => {
    if (isNum(h)) hi = Math.max(hi, h);
    if (isNum(l)) lo = Math.min(lo, l);
    if (firstHit) return;
    const gapStop = stop && isNum(o) && o <= stop;
    const sHit = stop && isNum(l) && l <= stop;
    const tHit = target && isNum(h) && h >= target;
    if (gapStop || sHit) {
      firstHit = 'STOP';
      firstHitDay = day;
    } else if (tHit) {
      firstHit = 'TARGET';
      firstHitDay = day;
    }
  };

  if (Array.isArray(entryDayBars)) for (const b of entryDayBars) visit(b.h, b.l, null, pick.pick_date);
  if (day0) out.ret_0d = pct(day0.c, entry);
  const window = after.slice(0, Math.max(...HORIZONS_D));
  for (const b of window) visit(b.h, b.l, b.o, b.d);
  for (const n of HORIZONS_D) out[`ret_${n}d`] = window.length >= n ? pct(window[n - 1].c, entry) : null;

  out.days_tracked = window.length;
  out.mfe_pct = pct(hi, entry);
  out.mae_pct = pct(lo, entry);
  out.first_hit = firstHit;
  out.first_hit_day = firstHitDay;
  if (window.length >= Math.max(...HORIZONS_D)) out.status = 'DONE';
  return out;
}

/** Win rate etc. for a set of picks (rows with ret_* columns). */
function summarizePicks(rows) {
  const share = (xs, f) => {
    const v = xs.filter(r => isNum(r[f]));
    if (!v.length) return { n: 0, upPct: null, avg: null };
    const up = v.filter(r => r[f] > 0).length;
    const avg = v.reduce((s, r) => s + r[f], 0) / v.length;
    return { n: v.length, upPct: Math.round((up / v.length) * 1000) / 10, avg: Math.round(avg * 100) / 100 };
  };
  const levels = rows.filter(r => r.first_hit || r.status === 'DONE');
  const byHit = h => (levels.length ? Math.round((levels.filter(r => r.first_hit === h).length / levels.length) * 1000) / 10 : null);
  const avgOf = f => {
    const v = rows.map(r => r[f]).filter(isNum);
    return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100 : null;
  };
  return {
    n: rows.length,
    d1: share(rows, 'ret_1d'),
    d3: share(rows, 'ret_3d'),
    d5: share(rows, 'ret_5d'),
    d10: share(rows, 'ret_10d'),
    targetFirstPct: byHit('TARGET'),
    stopFirstPct: byHit('STOP'),
    nWithLevels: levels.length,
    avgMfe: avgOf('mfe_pct'),
    avgMae: avgOf('mae_pct'),
  };
}

module.exports = { HORIZONS_D, advancePick, summarizePicks };
