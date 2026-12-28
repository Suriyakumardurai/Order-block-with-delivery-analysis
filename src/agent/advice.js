'use strict';

/**
 * "What would the Council do with MY money?" for the Real tab. Reads the agents' current opinion
 * (nothing is learned, nothing is traded) and turns it into concrete, plain-language orders for the
 * wallet the user typed: what to buy, how many shares, the price to expect, an emergency stop, an
 * optional take-profit, and when to look again. The user places every order themselves.
 */

const { Agent, ACTIONS, INDEX_ACTION, HOLD_ACTION, INDEX_SYM, BUST_LEVEL, SKIM_LEVEL, Y_SCALE } = require('./agent');
const { buyCharges, sellCharges, etfBuyCharges, etfSellCharges } = require('./costs');
const { FEATURES } = require('./dataset');
const { levelsFor } = require('./levels');

const VOL_IDX = FEATURES.indexOf('vol_20d');
const TRAINED_MIN = BUST_LEVEL; // the agents lived on wallets between ₹5,000 and ₹20,000
const TRAINED_MAX = SKIM_LEVEL;
const ETF = 'NIFTYBEES';

const inr = v => '₹' + Math.round(v).toLocaleString('en-IN');
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** The next weekday after `day` (an NSE holiday could shift it by a day; the data says when it does). */
function nextWeekday(day) {
  let d = addDays(day, 1);
  while ([0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay())) d = addDays(d, 1);
  return d;
}

/**
 * @param {Population} pop
 * @param {object} input { cash, holdings: [{ sym, qty, avg? }], prices: { SYM: price }, sources: { SYM: 'live'|'typed' } }
 */
function advise(pop, { cash = 0, holdings = [], prices = {}, sources = {} } = {}) {
  const i = pop.next - 1;
  const obs = i >= 0 ? pop.env.observe(i) : null;
  if (!obs) return { ok: false, error: 'the agents have not made a call yet' };
  const council = pop.council;
  const rowOf = new Map(obs.syms.map((sym, r) => [sym, r]));
  const sectorOf = sym => (rowOf.has(sym) ? obs.sectors?.[rowOf.get(sym)] || null : null);

  const closeOf = sym => {
    const r = rowOf.get(sym);
    return r === undefined ? null : obs.close[r];
  };
  const priceOf = sym => {
    const o = Number(prices[sym]);
    if (o > 0) return { px: o, source: sources[sym] || 'typed' };
    const c = closeOf(sym);
    return c > 0 ? { px: c, source: 'close' } : { px: null, source: null };
  };

  // positions the user holds
  const pos = new Map();
  const avgOf = new Map();
  const outside = [];
  let held = 0;
  for (const h of holdings) {
    if (h.sym === INDEX_SYM || h.sym === ETF) {
      const p = Number(prices[ETF]) > 0 ? Number(prices[ETF]) : null;
      const v = p ? h.qty * p : Number(h.value) || 0;
      if (v > 0) {
        pos.set(INDEX_SYM, { value: v, shares: h.qty, px: p });
        avgOf.set(INDEX_SYM, h.avg > 0 ? h.avg : null);
        held += v;
      } else outside.push(`${ETF} (type its price so it can be valued)`);
      continue;
    }
    const { px } = priceOf(h.sym);
    if (!rowOf.has(h.sym) || !(px > 0)) {
      outside.push(h.sym);
      continue;
    }
    pos.set(h.sym, { value: h.qty * px, shares: h.qty, px });
    avgOf.set(h.sym, h.avg > 0 ? h.avg : null);
    held += h.qty * px;
  }
  const V = cash + held;
  if (!(V > 0)) return { ok: false, error: 'enter your cash or holdings' };

  // the Council's opinion, applied to this wallet
  const views = pop.memberViews(i, obs);
  const me = {
    wallet: { cash, pos },
    vPre: V,
    peak: V,
    recent: council.recent,
    gen: council.gen,
    costs: council.costs,
    hyper: { ...council.hyper, startCapital: V },
    rng: () => 1, // never explores
    rankAll: Agent.prototype.rankAll,
    stateVector: Agent.prototype.stateVector,
  };
  const brain = pop.councilBrain(obs, views, me);
  const q = brain.q.slice();
  if (!obs.hasIndex) q[INDEX_ACTION] = -Infinity;
  if (!council.hyper.allowHold || pos.size === 0) q[HOLD_ACTION] = -Infinity; // nothing held: Hold = cash
  let a = 0;
  for (let k = 1; k < q.length; k++) if (q[k] > q[a]) a = k;
  const act = ACTIONS[a];
  const heldSet = new Set(pos.keys());
  const rows = Agent.prototype.choosePicks.call(me, obs, brain.score, a, V, false, heldSet).rows;
  const want = new Set(act.index ? [INDEX_SYM] : act.hold ? [...heldSet] : rows.map(r => obs.syms[r]));

  // where each stock stands in the Council's ranking
  const ranked = Agent.prototype.rankAll.call(me, obs, brain.score);
  const rankPos = new Map(ranked.map((r, k) => [r, k + 1]));
  const sigmaOf = r => {
    const d = obs.X[r * pop.F + VOL_IDX];
    return Number.isFinite(d) && d > 0 ? d * Math.sqrt(5) : null;
  };
  const marketSigma = (obs.market?.vol20 || 0.012) * Math.sqrt(5);

  const entryDay = obs.entryDay || nextMonday(obs.decisionDay);
  const holdUntil = obs.exitDay || addDays(entryDay, 7);
  const view = r => ({ pred: +((brain.preds[r] / Y_SCALE) * 100).toFixed(2), up: Math.round(brain.upP[r] * 100), rank: rankPos.get(r) || null, of: ranked.length });

  const orders = [];
  let cashAfter = cash;
  let charges = 0;
  const priceBits = (sym, px, source) => {
    const close = closeOf(sym);
    return { px, pxSource: source, close, movedPct: close > 0 && px > 0 && source !== 'close' ? +(((px / close) - 1) * 100).toFixed(1) : null };
  };

  // 1. sells
  for (const [sym, p] of pos) {
    if (want.has(sym)) continue;
    const c = sym === INDEX_SYM ? etfSellCharges(p.value) : sellCharges(p.value);
    const r = rowOf.get(sym);
    const v = r === undefined ? {} : view(r);
    orders.push({
      side: 'SELL',
      sym: sym === INDEX_SYM ? ETF : sym,
      sector: sectorOf(sym),
      shares: p.shares,
      ...priceBits(sym, p.px, priceOf(sym).source),
      value: Math.round(p.value),
      charges: +c.toFixed(2),
      avg: avgOf.get(sym) || null,
      plan: avgOf.get(sym) > 0 && p.px > 0 ? `${(((p.px / avgOf.get(sym)) - 1) * 100).toFixed(1)}% vs what you paid` : null,
      why: act.index
        ? 'The Council prefers the index fund this week.'
        : v.rank
          ? `It slipped to #${v.rank} of ${v.of} in the Council's ranking, so the money moves to better-ranked stocks.`
          : 'The Council no longer holds it.',
      ...v,
    });
    cashAfter += p.value - c;
    charges += c;
  }

  // 2. buys and keeps
  const withLevels = (px, sigma) => (px > 0 && sigma > 0 ? levelsFor(px, sigma) : null);
  if (act.index) {
    if (pos.has(INDEX_SYM)) {
      const p = pos.get(INDEX_SYM);
      orders.push({ side: 'KEEP', sym: ETF, shares: p.shares, ...priceBits(INDEX_SYM, p.px, sources[ETF] || 'typed'), value: Math.round(p.value), plan: avgOf.get(INDEX_SYM) > 0 && p.px > 0 ? `${(((p.px / avgOf.get(INDEX_SYM)) - 1) * 100).toFixed(1)}% vs what you paid` : null, why: 'The Council still prefers the index fund.', ...(withLevels(p.px, marketSigma) || {}), holdUntil });
    } else if (cashAfter > 0) {
      const t = Number(prices[ETF]) > 0 ? Number(prices[ETF]) : null;
      const shares = t ? Math.floor(cashAfter / (t * 1.0003)) : null;
      const value = t ? shares * t : cashAfter;
      const c = etfBuyCharges(value);
      orders.push({
        side: 'BUY',
        sym: ETF,
        shares,
        ...priceBits(INDEX_SYM, t, sources[ETF] || 'typed'),
        value: Math.round(value),
        charges: +c.toFixed(2),
        needPrice: !t,
        maxPx: t ? +(t * 1.01).toFixed(2) : null,
        why: 'The Council spreads nothing on single stocks this week: it prefers the whole NIFTY 50 market through an index fund (low charges, no single-company risk).',
        ...(withLevels(t, marketSigma) || {}),
        holdUntil,
      });
      charges += c;
      cashAfter -= value + c;
    }
  } else {
    const slot = act.k ? (V * act.exp) / act.k : 0;
    for (const sym of want) {
      if (sym === INDEX_SYM && pos.has(INDEX_SYM)) {
        const p = pos.get(INDEX_SYM);
        const pl = avgOf.get(INDEX_SYM) > 0 && p.px > 0 ? `${(((p.px / avgOf.get(INDEX_SYM)) - 1) * 100).toFixed(1)}% vs what you paid` : null;
        orders.push({ side: 'KEEP', sym: ETF, shares: p.shares, ...priceBits(INDEX_SYM, p.px, sources[ETF] || 'typed'), value: Math.round(p.value), plan: pl, why: 'No trade this week: the index fund stays, and selling would only cost charges.', ...(withLevels(p.px, marketSigma) || {}), holdUntil });
        continue;
      }
      const r = rowOf.get(sym);
      if (r === undefined) continue;
      const v = view(r);
      const sig = sigmaOf(r);
      if (pos.has(sym)) {
        const p = pos.get(sym);
        const pl = avgOf.get(sym) > 0 && p.px > 0 ? `${(((p.px / avgOf.get(sym)) - 1) * 100).toFixed(1)}% vs what you paid` : null;
        orders.push({
          side: 'KEEP',
          sym,
          sector: sectorOf(sym),
          shares: p.shares,
          ...priceBits(sym, p.px, priceOf(sym).source),
          value: Math.round(p.value),
          avg: avgOf.get(sym) || null,
          plan: pl,
          why: act.hold ? `No trade this week. It is still #${v.rank} of ${v.of} in the Council's ranking, and every sale costs ₹21.83 plus tax.` : `Still among the Council's favourites (#${v.rank} of ${v.of}), so it stays.`,
          ...(withLevels(p.px, sig) || {}),
          holdUntil,
          ...v,
        });
        continue;
      }
      const { px, source } = priceOf(sym);
      const shares = px > 0 ? Math.floor(Math.min(slot, cashAfter) / (px * 1.0013)) : 0;
      if (shares < 1) {
        orders.push({
          side: 'SKIP',
          sym,
          sector: sectorOf(sym),
          shares: 0,
          ...priceBits(sym, px, source),
          value: 0,
          why: `One share costs ${inr(px)}, more than the ${inr(slot)} slot this week. Not affordable at your size.`,
          ...v,
        });
        continue;
      }
      const value = shares * px;
      const c = buyCharges(value);
      orders.push({
        side: 'BUY',
        sym,
        sector: sectorOf(sym),
        shares,
        ...priceBits(sym, px, source),
        value: Math.round(value),
        charges: +c.toFixed(2),
        maxPx: +(px * 1.01).toFixed(2),
        why: `Ranked #${v.rank} of ${v.of} by the Council. Expected to beat the market by about ${v.pred}% next week (${v.up}% chance). The ranking is the useful part; the percentage is small and uncertain.`,
        ...(withLevels(px, sig) || {}),
        holdUntil,
        ...v,
      });
      charges += c;
      cashAfter -= value + c;
    }
  }

  // checks the user should see
  const warnings = [];
  const bought = orders.filter(o => o.side === 'BUY' && o.pred != null);
  const expGain = bought.reduce((t, o) => t + (o.value * o.pred) / 100, 0);
  const roundTrip = bought.reduce((t, o) => t + buyCharges(o.value) + sellCharges(o.value), 0);
  if (V < TRAINED_MIN) warnings.push(`The agents trained on wallets of ${inr(TRAINED_MIN)} to ${inr(TRAINED_MAX)}. Yours is ${inr(V)}: which stocks rank best still applies fully, but how much to trade versus hold was learned at larger sizes, and the fixed ₹21.83 sell charge weighs more on you.`);
  else if (V > TRAINED_MAX) warnings.push(`The agents trained on wallets of ${inr(TRAINED_MIN)} to ${inr(TRAINED_MAX)}. Yours is ${inr(V)}: the stock ranking applies fully, but its trade-or-hold judgement was learned at smaller sizes, where charges mattered more. Larger orders may also move prices for thinner stocks.`);
  if (bought.length && roundTrip > expGain) warnings.push(`Buying and later selling these costs about ${inr(roundTrip)} in charges, more than the ${inr(expGain)} the brains expect to gain over the market in one week. Only worth it if you hold for several weeks.`);
  for (const o of orders) {
    if (o.side === 'BUY' && o.movedPct != null && o.sigmaPct && o.movedPct > o.sigmaPct / 2) {
      warnings.push(`${o.sym} is already ${o.movedPct > 0 ? 'up' : 'down'} ${Math.abs(o.movedPct)}% since the signal price (${inr(o.close)}). Do not chase it above ${inr(o.maxPx)}.`);
    }
    if (o.needPrice) warnings.push(`Type the current ${ETF} price in the Price box to get the number of units.`);
  }
  if (outside.length) warnings.push(`Not covered by the agents (not in the F&O list): ${outside.join(', ')}. They are left out of the calculation.`);

  const buys = orders.filter(o => o.side === 'BUY');
  const sells = orders.filter(o => o.side === 'SELL');
  const keeps = orders.filter(o => o.side === 'KEEP');
  let headline;
  if (!buys.length && !sells.length) headline = keeps.length ? 'Do nothing this week: keep what you hold.' : 'Stay in cash this week.';
  else headline = [sells.length ? `Sell ${sells.map(o => o.sym).join(', ')}` : '', buys.length ? `Buy ${buys.map(o => (o.shares != null ? `${o.shares} × ${o.sym}` : o.sym)).join(', ')}` : ''].filter(Boolean).join(' · ');

  return {
    ok: true,
    decisionDay: obs.decisionDay,
    entryDay,
    entryKnown: Boolean(obs.entryDay),
    holdUntil,
    wallet: Math.round(V),
    action: act.label,
    actionIndex: a,
    headline,
    liked: ACTIONS.map((x, k) => ({ action: x.label, q: Number.isFinite(q[k]) ? +q[k].toFixed(3) : null })).filter(x => x.q != null).sort((x, y) => y.q - x.q),
    orders,
    charges: +charges.toFixed(2),
    cashAfter: Math.round(cashAfter),
    expectedWeekVsMarket: Math.round(expGain),
    roundTripCharges: Math.round(roundTrip),
    warnings,
  };
}

/**
 * The Monday after a decision day. Weekly decisions are made after the week's last session (a
 * Thursday when Friday is a holiday), and the buy happens at the next week's first session.
 */
function nextMonday(day) {
  let d = addDays(day, 1);
  while (new Date(`${d}T12:00:00Z`).getUTCDay() !== 1) d = addDays(d, 1);
  return d;
}

module.exports = { advise, nextWeekday, nextMonday };
