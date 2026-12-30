'use strict';

/**
 * Live order-flow confirmation for the same-day brain. The brain reads only daily history plus the opening
 * gap; it cannot see who is buying or selling RIGHT NOW. The terminal's funnel can: for every stock it
 * reads buy/sell dominance, rupee flow, depth and the position against VWAP and calls the stock BULL, BEAR
 * or FLAT. A gap-down "bounce" buy while sellers still dominate is a falling knife, so a call is VETOED
 * when the funnel reads the opposite way. There is no minute history to backtest this rule, so it is
 * judged forward: every morning's calls are stored with the funnel read and the live report card shows
 * whether calls the funnel agreed with really were more accurate.
 */

/** funnel = state.flowBySymbol[sym] ({ side: 'BULL'|'BEAR'|'FLAT', agree, n, strengthScore }) or undefined */
function read(funnel) {
  const side = funnel?.side;
  const f = side === 'BULL' ? 'B' : side === 'BEAR' ? 'R' : side === 'FLAT' ? 'F' : null;
  return { f, agree: funnel?.agree ?? null, n: funnel?.n ?? null, strength: funnel?.strengthScore ?? null };
}

/** how the funnel's read relates to the call: with / against / neutral / unknown */
function relation(callSide, f) {
  if (!f) return 'unknown';
  if (f === 'F') return 'neutral';
  return (callSide === 'BUY') === (f === 'B') ? 'with' : 'against';
}

/** Market-wide order flow: how many stocks the funnel calls BULL / BEAR / FLAT. */
function marketFlow(flowBySymbol = {}) {
  let bull = 0, bear = 0, flat = 0;
  for (const v of Object.values(flowBySymbol)) {
    if (v?.side === 'BULL') bull++;
    else if (v?.side === 'BEAR') bear++;
    else flat++;
  }
  const n = bull + bear + flat;
  const lean = n ? (bull - bear) / n : 0;
  return { bull, bear, flat, n, lean: +lean.toFixed(3), tone: n < 20 ? 'unknown' : lean > 0.15 ? 'buying' : lean < -0.15 ? 'selling' : 'mixed' };
}

/** adds the funnel read and the verdict to each call; vetoed calls can never be the pick */
function annotate(calls, flowBySymbol) {
  return calls.map(c => {
    const r = read(flowBySymbol?.[c.sym]);
    const rel = relation(c.side, r.f);
    return { ...c, flow: { read: r.f, relation: rel, agree: r.agree, n: r.n, strength: r.strength }, vetoed: rel === 'against' };
  });
}

module.exports = { read, relation, marketFlow, annotate };
