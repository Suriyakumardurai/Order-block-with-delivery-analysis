'use strict';

/**
 * The intraday PAPER account: the same-day brain trades the user's chosen practice money by itself,
 * every session, on the real market. It never places a real order.
 *
 * Each session the brain makes at most one call (the stock with the largest predicted open->close move
 * that clears its threshold). The call is recorded when it is made (price then, predicted move). Once
 * that day's NSE file arrives in the evening the trade is booked at the REAL opening price, made a
 * little worse to model a realistic fill, and closed at the REAL closing price, with the broker's
 * same-day charges. Positions are flat every night, so the account value is simply its cash.
 */

const { intradayRoundTripCost } = require('./tactical-costs');

const SLIP = 0.0025; // the fill is modelled 0.25 % worse than the opening print
const MAX_STALE_DAYS = 4;

function create(cash, day, now = Date.now()) {
  return { version: 1, startCash: cash, cash, createdDay: day, createdAt: now, slip: SLIP, trades: [], days: [], pending: null };
}

const dayEntry = (acc, day) => acc.days.find(d => d.day === day);

/**
 * Records today's decision once. call = { sym, side, px, predPct, gapPct } or null with a reason.
 * Returns true when something new was recorded.
 */
function recordDecision(acc, day, call, note = '', now = Date.now()) {
  if (day < acc.createdDay) return false; // never trade a session that started before the account
  if (dayEntry(acc, day)) return false;
  if (call) {
    acc.pending = { day, sym: call.sym, side: call.side, px: call.px, predPct: call.predPct, gapPct: call.gapPct ?? null, at: now, brain: call.brain || 'daily', x: call.x || null, minute: call.minute ?? null };
    acc.days.push({ day, status: 'pending', sym: call.sym, side: call.side, predPct: call.predPct, note: '' });
  } else {
    acc.days.push({ day, status: 'skipped', note });
  }
  acc.days = acc.days.slice(-400);
  return true;
}

/**
 * Books the pending trade against that day's NSE row [open, high, low, close, prevClose, ...].
 * Returns the trade, or null when nothing was pending for that day.
 */
function settle(acc, day, row) {
  const p = acc.pending;
  if (!p || p.day !== day) return null;
  const log = dayEntry(acc, day);
  const fail = note => {
    acc.pending = null;
    if (log) { log.status = 'skipped'; log.note = note; }
    return null;
  };
  // the daily brain trades the real open; the minute brain enters at the price it called at
  const o = p.brain === 'minute' ? Number(p.px) : Number(row?.[0]);
  const c = Number(row?.[3]);
  if (!(o > 0 && c > 0)) return fail('no price for this stock in the day\'s NSE file');
  const buy = p.side === 'BUY';
  const entry = o * (buy ? 1 + acc.slip : 1 - acc.slip);
  const shares = Math.floor(acc.cash / entry);
  if (shares < 1) return fail('not enough cash for one share');
  const gross = (buy ? 1 : -1) * (c - entry) * shares;
  const charges = intradayRoundTripCost(shares * entry);
  const net = gross - charges;
  acc.cash += net;
  const trade = {
    day, sym: p.sym, side: p.side, predPct: p.predPct, brain: p.brain || 'daily', shares,
    open: o, entry: +entry.toFixed(2), exit: c, gross: +gross.toFixed(2), charges: +charges.toFixed(2), net: +net.toFixed(2),
    retPct: +(100 * net / (shares * entry)).toFixed(3), cashAfter: +acc.cash.toFixed(2),
  };
  acc.trades.push(trade);
  acc.pending = null;
  if (log) { log.status = 'traded'; log.net = trade.net; }
  return trade;
}

/** Drops a pending call whose day never got a price file (holiday or a missing file). */
function expire(acc, today) {
  const p = acc.pending;
  if (!p) return false;
  const age = (Date.parse(`${today}T12:00:00Z`) - Date.parse(`${p.day}T12:00:00Z`)) / 86400000;
  if (age < MAX_STALE_DAYS) return false;
  const log = dayEntry(acc, p.day);
  if (log) { log.status = 'skipped'; log.note = 'no price file arrived for that day'; }
  acc.pending = null;
  return true;
}

function maxDrawdownPct(values) {
  let peak = -Infinity;
  let dd = 0;
  for (const v of values) { peak = Math.max(peak, v); if (peak > 0) dd = Math.max(dd, 1 - v / peak); }
  return +(100 * dd).toFixed(1);
}

/** Everything the page shows, plus the live mark of today's pending trade when a price is given. */
function summarize(acc, livePx = null) {
  const curve = [{ d: acc.createdDay, v: acc.startCash }, ...acc.trades.map(t => ({ d: t.day, v: Math.round(t.cashAfter * 100) / 100 }))];
  const n = acc.trades.length;
  const wins = acc.trades.filter(t => t.net > 0).length;
  const total = acc.cash - acc.startCash;
  const best = n ? acc.trades.reduce((a, b) => (b.net > a.net ? b : a)) : null;
  const worst = n ? acc.trades.reduce((a, b) => (b.net < a.net ? b : a)) : null;
  let pending = null;
  if (acc.pending) {
    const p = acc.pending;
    const buy = p.side === 'BUY';
    const mark = livePx > 0 ? (buy ? 1 : -1) * (livePx / p.px - 1) * 100 : null;
    const shares = Math.floor(acc.cash / (p.px * (buy ? 1 + acc.slip : 1 - acc.slip)));
    pending = { ...p, shares, livePx: livePx > 0 ? livePx : null, markPct: mark == null ? null : +mark.toFixed(2), markRs: mark == null ? null : +((mark / 100) * shares * p.px).toFixed(2) };
  }
  return {
    startCash: acc.startCash, cash: +acc.cash.toFixed(2), createdDay: acc.createdDay,
    pnl: +total.toFixed(2), pnlPct: +(100 * total / acc.startCash).toFixed(2),
    trades: n, winPct: n ? Math.round(100 * wins / n) : null, avgNet: n ? +(acc.trades.reduce((s, t) => s + t.net, 0) / n).toFixed(2) : null,
    skippedDays: acc.days.filter(d => d.status === 'skipped').length, maxDDPct: maxDrawdownPct(curve.map(c => c.v)),
    best, worst, curve, pending,
    recent: acc.trades.slice(-60).reverse(),
    log: acc.days.slice(-30).reverse(),
  };
}

/**
 * The out-of-sample history the brain produced in training (every trade it would have made in the years
 * it had not yet seen). The money curve replays only the LAST `sinceDays` days on `cash` with the same
 * fill model and charges (a 13-year compounding curve would be a fantasy); the year table covers all
 * years with per-trade results that do not depend on the wallet.
 */
function replay(log, cash, { slip = SLIP, sinceDays = 365 } = {}) {
  if (!log?.trades?.length) return null;
  const lastDay = log.trades[log.trades.length - 1].day;
  const since = new Date(Date.parse(`${lastDay}T12:00:00Z`) - sinceDays * 86400000).toISOString().slice(0, 10);
  let w = cash;
  const curve = [{ d: since, v: cash }];
  const years = {};
  const rows = [];
  let wins = 0;
  for (const t of log.trades) {
    const buy = t.side === 'BUY';
    const entry = t.open * (buy ? 1 + slip : 1 - slip);
    const ret = (buy ? 1 : -1) * (t.close / entry - 1) - intradayRoundTripCost(1000) / 1000;
    const y = t.day.slice(0, 4);
    const Y = (years[y] ||= { year: y, trades: 0, wins: 0, ret: 0 });
    Y.trades++; Y.ret += ret; if (ret > 0) Y.wins++;
    if (t.day < since) continue;
    const shares = Math.floor(w / entry);
    if (shares < 1) continue;
    const net = (buy ? 1 : -1) * (t.close - entry) * shares - intradayRoundTripCost(shares * entry);
    w += net;
    if (net > 0) wins++;
    curve.push({ d: t.day, v: Math.round(w * 100) / 100 });
    rows.push({ day: t.day, sym: t.sym, side: t.side, shares, entry: +entry.toFixed(2), exit: t.close, net: +net.toFixed(2), predPct: t.pred });
  }
  const n = rows.length;
  return {
    from: since, to: lastDay, startCash: cash, end: Math.round(w), trades: n, winPct: n ? Math.round(100 * wins / n) : null,
    maxDDPct: maxDrawdownPct(curve.map(c => c.v)), curve,
    years: Object.values(years).map(y => ({ year: y.year, trades: y.trades, winPct: Math.round(100 * y.wins / y.trades), avgNetPct: +(100 * y.ret / y.trades).toFixed(2) })),
    recent: rows.slice(-15).reverse(),
  };
}

module.exports = { SLIP, create, recordDecision, settle, expire, summarize, replay, dayEntry };
