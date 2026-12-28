'use strict';

/**
 * Stop-loss / take-profit levels for a weekly delivery position, from the stock's own volatility.
 *
 * Tested on 2,316 stock-weeks the Council held (scripts/agent-levels-eval.js, daily highs/lows):
 *   - a tight stop (1σ ≈ −4 %) cut the average weekly return from +0.59 % to +0.17 %: stocks often
 *     dip during the week and recover, so a tight stop sells the bottom (same in 2010-18 and 2019-26);
 *   - a wide stop (3σ ≈ −12 %) costs almost nothing (+0.55 %) and triggers ~2 % of the time;
 *   - a take-profit (+3σ) changed the average by +0.07 %, which is noise.
 * So the levels are WIDE safety levels (an emergency exit and an optional take-profit), not profit tools.
 */

const STOP_SIGMAS = 3;
const TARGET_SIGMAS = 3;

/** NSE equity tick size is ₹0.05 */
const tick = v => Math.round(v / 0.05) * 0.05;

/**
 * @param {number} px      reference price (planned entry, or today's price for a position you hold)
 * @param {number} sigmaW  weekly volatility as a fraction (daily σ × √5)
 */
function levelsFor(px, sigmaW) {
  if (!(px > 0) || !(sigmaW > 0)) return null;
  const s = Math.min(sigmaW, 0.2); // a broken print must not produce a −100 % stop
  const stop = tick(px * (1 - STOP_SIGMAS * s));
  const target = tick(px * (1 + TARGET_SIGMAS * s));
  return {
    stop: +stop.toFixed(2),
    stopPct: +(((stop / px) - 1) * 100).toFixed(1),
    target: +target.toFixed(2),
    targetPct: +(((target / px) - 1) * 100).toFixed(1),
    sigmaPct: +(s * 100).toFixed(1),
  };
}

module.exports = { levelsFor, STOP_SIGMAS, TARGET_SIGMAS };
