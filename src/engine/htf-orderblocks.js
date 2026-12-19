'use strict';

/**
 * Higher-timeframe (daily / 1-hour) order blocks for the delivery scanner. The detector itself is
 * the intraday one (src/engine/orderblocks.js — purely bar-index based, so any timeframe works);
 * only the selection rules differ: a swing entry tolerates a block further away (3%) and older.
 */

const { detectOrderBlocks, computeOBDistance, scoreOBQuality } = require('./orderblocks');

const HTF_RULES = {
  maxSupportDistPct: 3, // a bullish block this far below price still counts as support
  maxResistanceDistPct: 1.5, // a bearish block this close above price caps the upside
  atrLookback: 14,
};

/** Daily bhavcopy rows ({d,o,h,l,c,vol}) → detector candles (ts at the IST open). */
function dailyBarsToCandles(rows) {
  return (rows || [])
    .filter(r => r && r.o > 0 && r.h > 0 && r.l > 0 && r.c > 0)
    .map(r => ({ ts: Date.parse(`${r.d}T09:15:00+05:30`), o: r.o, h: r.h, l: r.l, c: r.c, v: r.vol || 0 }));
}

/** Average true range over the last `n` bars (true range, not high-low, so gaps count). */
function trueRangeAtr(candles, n = HTF_RULES.atrLookback) {
  const bars = (candles || []).map(c => (Array.isArray(c) ? { h: c[2], l: c[3], c: c[4] } : { h: c.h, l: c.l, c: c.c }));
  if (bars.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const pc = bars[i - 1].c;
    trs.push(Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - pc), Math.abs(bars[i].l - pc)));
  }
  const tail = trs.slice(-n);
  return tail.reduce((a, b) => a + b, 0) / tail.length;
}

/**
 * All blocks on one timeframe, each with status vs `ltp`, distance, age and quality.
 * @param {Array} candles oldest first (Upstox objects or [tSec,o,h,l,c,v] tuples)
 * @param {number} ltp current / reference price
 * @param {string} tf 'D' | '1H'
 */
function htfBlocks(candles, ltp, tf = 'D') {
  if (!Array.isArray(candles) || candles.length < 8 || !(ltp > 0)) return { blocks: [], atr: 0 };
  const blocks = detectOrderBlocks(candles, { maxBlocks: 8 });
  const atr = trueRangeAtr(candles);
  return {
    atr,
    blocks: blocks.map(ob => {
      const inZone = ltp >= ob.bot && ltp <= ob.top;
      const ageBars = Number.isFinite(ob.breakIdx) ? candles.length - 1 - ob.breakIdx : 0;
      // no VWAP / time-of-day penalties on a higher timeframe
      const { quality, notes, zoneAtr } = scoreOBQuality(ob, { atr, ageBars, ltp: 0, vwap: 0, nowMs: 0 });
      return {
        tf,
        bull: ob.bull,
        top: ob.top,
        bot: ob.bot,
        str: ob.str,
        mit: ob.mit,
        invalidated: ob.invalidated,
        ageBars,
        inZone,
        distPct: computeOBDistance(ltp, ob),
        quality,
        qualityNotes: notes,
        zoneAtr,
      };
    }),
  };
}

/** The best bullish block acting as support: not broken, price inside it or at most 3% above it. */
function pickSupport(blocks, ltp, maxDistPct = HTF_RULES.maxSupportDistPct) {
  const c = (blocks || []).filter(
    b => b.bull && !b.invalidated && ltp >= b.bot && (b.inZone || ((ltp - b.top) / ltp) * 100 <= maxDistPct)
  );
  c.sort((a, b) => Number(b.inZone) - Number(a.inZone) || b.quality - a.quality || a.distPct - b.distPct);
  return c[0] || null;
}

/** A bearish (supply) block just above price — caps the upside of a long. */
function pickResistance(blocks, ltp, maxDistPct = HTF_RULES.maxResistanceDistPct) {
  const c = (blocks || []).filter(
    b => !b.bull && !b.invalidated && b.bot >= ltp && ((b.bot - ltp) / ltp) * 100 <= maxDistPct
  );
  c.sort((a, b) => a.distPct - b.distPct);
  return c[0] || null;
}

/**
 * A bullish block that price has just closed below: the zone failed, which is a reason to avoid.
 * Only counts blocks that were close (within 3%) so a long-gone level does not flag.
 */
function brokenSupport(blocks, ltp) {
  return (
    (blocks || []).find(b => b.bull && ltp < b.bot && ((b.bot - ltp) / ltp) * 100 <= HTF_RULES.maxSupportDistPct && b.mit) ||
    null
  );
}

module.exports = { HTF_RULES, dailyBarsToCandles, trueRangeAtr, htfBlocks, pickSupport, pickResistance, brokenSupport };
