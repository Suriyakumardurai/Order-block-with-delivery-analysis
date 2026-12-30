'use strict';

/**
 * The user's own trading journal for the Real tab. Pure functions over one plain object, so every rule
 * here is unit-tested. Nothing in this file places an order: the user trades in their broker and tells
 * the assistant what they did.
 *
 * What the assistant learns from it (honestly small data, so only things that can be learned from a
 * handful of trades):
 *  - FILLS: how far worse than the shown price the user's real fills are -> the limit price it suggests
 *    is padded by that much (a limit that never fills is the most common failure).
 *  - CALIBRATION: how much of the brain's predicted same-day move really happens. It is estimated from
 *    the brain's 13 test years, the paper account's trades and the user's own closed trades, and the
 *    expectation shown on screen is scaled by it.
 *  - DECISIONS: calls the user skipped are settled later against the real NSE prices, so "what would
 *    I have made if I had taken the ones I skipped" is answered with data.
 * It never retrains the neural network on a few trades: that would only teach it noise.
 */

const { buyCharges, sellCharges } = require('./costs');
const { intradayRoundTripCost } = require('./tactical-costs');

const SYM = /^[A-Z0-9&\-]{1,20}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PRIOR_PAD = 0.0025;
const PRIOR_PAD_WEIGHT = 5; // the prior counts as five fills
const PAD_MIN = 0.001;
const PAD_MAX = 0.01;
const MAX_OPEN = 40;

const empty = () => ({ version: 1, seq: 0, positions: [], closed: [], skips: [] });
const finite = v => typeof v === 'number' && Number.isFinite(v);
const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n > lo && n <= hi ? n : null; };
const dayOrNull = v => (typeof v === 'string' && DAY.test(v) ? v : null);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const round = (v, d = 2) => (finite(v) ? +v.toFixed(d) : null);

/** Cleans what the browser says the recommendation was. */
function cleanRec(r) {
  const o = r && typeof r === 'object' ? r : {};
  return {
    px: num(o.px, 0, 1e6), qty: num(o.qty, 0, 1e6) ? Math.floor(o.qty) : null, maxPx: num(o.maxPx, 0, 1e6), stop: num(o.stop, 0, 1e6),
    holdUntil: dayOrNull(o.holdUntil), day: dayOrNull(o.day), predPct: finite(Number(o.predPct)) && Math.abs(Number(o.predPct)) < 50 ? Number(o.predPct) : null,
  };
}

/** Records a purchase (or a short sale for same-day trades) the user says they made. */
function addPosition(j, input, today, now = Date.now()) {
  const kind = input?.kind === 'intraday' ? 'intraday' : input?.kind === 'delivery' ? 'delivery' : null;
  if (!kind) throw new Error('kind must be delivery or intraday');
  const sym = String(input.sym || '').trim().toUpperCase();
  if (!SYM.test(sym)) throw new Error('bad stock symbol');
  const side = input.side === 'SELL' ? 'SELL' : 'BUY';
  if (kind === 'delivery' && side === 'SELL') throw new Error('delivery trades are buys');
  const qty = num(input.qty, 0, 1e6);
  if (!qty || Math.floor(qty) !== qty) throw new Error('quantity must be a whole number of shares');
  const entryPx = num(input.px, 0, 1e6);
  if (!entryPx) throw new Error('price must be a number above 0');
  if (j.positions.length >= MAX_OPEN) throw new Error('too many open positions: close or remove some first');
  const rec = cleanRec(input.rec);
  const pos = {
    id: `p${++j.seq}`, kind, sym, side, qty, entryPx, entryDay: dayOrNull(input.day) || today, at: now,
    rec, source: input.rec ? 'recommendation' : 'manual',
  };
  j.positions.push(pos);
  // a purchase of a call that was earlier logged as skipped cancels that skip
  j.skips = j.skips.filter(s => !(s.kind === kind && s.sym === sym && s.entryDay === (rec.day || pos.entryDay) && !s.settled));
  return pos;
}

/** Charges for a finished trade, in rupees. */
function tradeCharges(kind, side, qty, entryPx, exitPx) {
  if (kind === 'delivery') return buyCharges(qty * entryPx) + sellCharges(qty * exitPx);
  return intradayRoundTripCost((qty * entryPx + qty * exitPx) / 2);
}

/** Books an exit (all or part of a position). Returns the journal row. */
function closePosition(j, id, input, today, now = Date.now()) {
  const i = j.positions.findIndex(p => p.id === id);
  if (i < 0) throw new Error('position not found');
  const pos = j.positions[i];
  const exitPx = num(input?.px, 0, 1e6);
  if (!exitPx) throw new Error('price must be a number above 0');
  const qty = input?.qty == null || input.qty === '' ? pos.qty : num(input.qty, 0, 1e6);
  if (!qty || Math.floor(qty) !== qty || qty > pos.qty) throw new Error(`quantity must be a whole number up to ${pos.qty}`);
  const exitDay = dayOrNull(input?.day) || today;
  const dir = pos.side === 'BUY' ? 1 : -1;
  const gross = dir * (exitPx - pos.entryPx) * qty;
  const charges = tradeCharges(pos.kind, pos.side, qty, pos.entryPx, exitPx);
  const net = gross - charges;
  const base = pos.entryPx * qty;
  const adverse = pos.rec?.px > 0 ? dir * (pos.entryPx / pos.rec.px - 1) * 100 : null; // > 0 = worse than shown
  const row = {
    id: pos.id, kind: pos.kind, sym: pos.sym, side: pos.side, qty, entryPx: pos.entryPx, exitPx, entryDay: pos.entryDay, exitDay,
    heldDays: Math.max(0, daysBetween(pos.entryDay, exitDay)), gross: round(gross), charges: round(charges), net: round(net), retPct: round(100 * net / base, 3),
    movePct: round((exitPx / pos.entryPx - 1) * 100, 3), recPx: pos.rec?.px ?? null, adverseFillPct: round(adverse, 3), predPct: pos.rec?.predPct ?? null,
    exitCharges: round(pos.kind === 'delivery' ? sellCharges(qty * exitPx) : charges / 2),
    planHoldUntil: pos.rec?.holdUntil ?? null, stop: pos.rec?.stop ?? null, source: pos.source,
    // delivery: did the exit respect the plan date? (sold on or before it, not weeks later)
    onPlan: pos.kind === 'delivery' && pos.rec?.holdUntil ? exitDay <= pos.rec.holdUntil || daysBetween(pos.rec.holdUntil, exitDay) <= 1 : null,
    at: now, entryAt: pos.at,
  };
  j.closed.push(row);
  j.closed = j.closed.slice(-500);
  if (qty === pos.qty) j.positions.splice(i, 1); else pos.qty -= qty;
  return row;
}

function removePosition(j, id) {
  const n = j.positions.length;
  j.positions = j.positions.filter(p => p.id !== id);
  return j.positions.length < n;
}

/** The user saw a recommendation and chose not to take it. Settled later against real prices. */
function addSkip(j, input, today, now = Date.now()) {
  const kind = input?.kind === 'intraday' ? 'intraday' : 'delivery';
  const sym = String(input?.sym || '').trim().toUpperCase();
  if (!SYM.test(sym)) throw new Error('bad stock symbol');
  const side = input.side === 'SELL' ? 'SELL' : 'BUY';
  const rec = cleanRec(input.rec);
  const entryDay = rec.day || today;
  if (j.positions.some(p => p.kind === kind && p.sym === sym && (p.rec?.day || p.entryDay) === entryDay)) return null; // they took it
  if (j.closed.some(c => c.kind === kind && c.sym === sym && c.entryDay === entryDay)) return null;
  const dup = j.skips.find(s => s.kind === kind && s.sym === sym && s.entryDay === entryDay);
  if (dup) return dup;
  const skip = { id: `s${++j.seq}`, kind, sym, side, entryDay, holdUntil: rec.holdUntil, recPx: rec.px, recQty: rec.qty, predPct: rec.predPct, at: now, settled: false };
  j.skips.push(skip);
  j.skips = j.skips.slice(-200);
  return skip;
}

/**
 * Settles skipped calls with the real NSE prices: same-day = open to close, delivery = open on the entry
 * day to open on the planned exit day. rowOf(day, sym) -> [open, high, low, close, ...] | null.
 */
function settleSkips(j, rowOf, today) {
  let changed = 0;
  for (const s of j.skips) {
    if (s.settled) continue;
    const dir = s.side === 'BUY' ? 1 : -1;
    let move = null;
    let cost = null;
    if (s.kind === 'intraday') {
      const r = rowOf(s.entryDay, s.sym);
      if (r && r[0] > 0 && r[3] > 0) { move = dir * (r[3] / r[0] - 1) * 100; cost = 0.25 + 0.271; }
    } else if (s.holdUntil) {
      const a = rowOf(s.entryDay, s.sym);
      const b = rowOf(s.holdUntil, s.sym);
      if (a && b && a[0] > 0 && b[0] > 0) {
        move = (b[0] / a[0] - 1) * 100;
        const v = (s.recQty || 1) * (s.recPx || a[0]);
        cost = (100 * (buyCharges(v) + sellCharges(v))) / v + 0.1;
      }
    }
    if (move != null) { s.settled = true; s.movePct = round(move, 3); s.netPct = round(move - cost, 3); changed++; }
    else if (daysBetween(s.entryDay, today) > 25) { s.settled = true; s.expired = true; changed++; }
  }
  return changed;
}

/**
 * How far worse than the shown price the user's real fills are. The suggested limit is padded by the
 * result: a prior of 0.25% counts as five fills and the user's own fills take over as they accumulate.
 */
function learnedPad(j) {
  const rows = [];
  for (const c of j.closed) if (c.adverseFillPct != null) rows.push(c.adverseFillPct / 100);
  for (const p of j.positions) if (p.rec?.px > 0) rows.push((p.side === 'BUY' ? 1 : -1) * (p.entryPx / p.rec.px - 1));
  const n = rows.length;
  const sum = rows.reduce((s, v) => s + v, 0);
  const pad = Math.min(PAD_MAX, Math.max(PAD_MIN, (PRIOR_PAD * PRIOR_PAD_WEIGHT + sum) / (PRIOR_PAD_WEIGHT + n)));
  return { pad: +pad.toFixed(5), n, avgAdversePct: n ? round((100 * sum) / n, 3) : null };
}

/**
 * Shrinks the brain's predicted same-day move to what has really happened after such predictions.
 * Regression through the origin over (predicted, realised) stock moves in percent. Sources: the brain's
 * test trades, the paper account's trades and the user's closed same-day trades.
 */
function calibration({ log = [], paper = [], real = [] } = {}) {
  let xy = 0;
  let xx = 0;
  const add = (p, r) => { if (finite(p) && finite(r) && p !== 0) { xy += p * r; xx += p * p; return 1; } return 0; };
  let nLog = 0, nPaper = 0, nReal = 0;
  for (const t of log) nLog += add(t.pred, t.open > 0 ? (t.close / t.open - 1) * 100 : NaN);
  for (const t of paper) nPaper += add(t.predPct, t.open > 0 ? (t.exit / t.open - 1) * 100 : NaN);
  for (const t of real) nReal += add(t.predPct, t.movePct);
  const k = xx > 0 ? Math.min(1.2, Math.max(0.05, xy / xx)) : 0.4;
  return { k: +k.toFixed(3), nLog, nPaper, nReal };
}

/** What the assistant tells the user to do with one open position right now. */
function guidance(pos, { today, minutes, ltp }) {
  const dir = pos.side === 'BUY' ? 1 : -1;
  const markPct = ltp > 0 ? dir * (ltp / pos.entryPx - 1) * 100 : null;
  const markRs = markPct == null ? null : (markPct / 100) * pos.entryPx * pos.qty;
  const out = { markPct: round(markPct, 2), markRs: round(markRs, 0), ltp: ltp > 0 ? ltp : null };
  if (pos.kind === 'delivery') {
    const hu = pos.rec?.holdUntil;
    out.daysLeft = hu ? daysBetween(today, hu) : null;
    if (pos.rec?.stop && ltp > 0 && ltp <= pos.rec.stop) return { ...out, action: 'STOP', headline: 'Emergency exit level reached: sell', detail: `The price is at or below your emergency level ₹${pos.rec.stop}. This is the "crash" safety net: sell at market.` };
    if (!hu) return { ...out, action: 'HOLD', headline: 'Holding', detail: 'No exit date was saved with this purchase. The weekly plan tells you when to sell.' };
    if (today < hu) return { ...out, action: 'HOLD', headline: `Hold until ${hu}`, detail: `Then sell at the market open. ${out.daysLeft} day${out.daysLeft === 1 ? '' : 's'} to go.` };
    if (today === hu) return minutes < 9 * 60 + 15
      ? { ...out, action: 'SELL_OPEN', headline: 'Sell at the open today (9:15 am)', detail: 'Today is the planned exit day.' }
      : { ...out, action: 'SELL_NOW', headline: 'Planned exit day: sell now', detail: 'Today is the planned exit day. Sell with a limit order near the price.' };
    return { ...out, action: 'SELL_NOW', headline: 'Plan date passed: sell at the next open', detail: `The planned exit was ${hu}. Keep it only if the new weekly plan says KEEP for this stock.` };
  }
  if (pos.entryDay < today) return { ...out, action: 'OVERNIGHT', headline: 'Still open from an earlier day: close it', detail: 'A same-day trade must not be carried. Close it at the next open.' };
  if (minutes >= 15 * 60 + 15) return { ...out, action: 'CLOSE_NOW', headline: 'Close it now (past 3:15 pm)', detail: 'Brokers square off intraday positions soon after this, usually at a worse price.' };
  if (minutes >= 14 * 60 + 45) return { ...out, action: 'CLOSE_SOON', headline: 'Close within the next 30 minutes', detail: 'Plan to exit before 3:15 pm.' };
  return { ...out, action: 'HOLD', headline: 'Close it by 3:15 pm', detail: pos.rec?.predPct != null ? 'No tested stop-loss helps this trade (tight stops cut the average result in testing), so do not average down; just close by the deadline.' : 'Close it yourself before 3:15 pm.' };
}

/** Totals and the "followed vs skipped" comparison. */
function stats(j) {
  const c = j.closed;
  const n = c.length;
  const net = c.reduce((s, x) => s + (x.net || 0), 0);
  const won = c.filter(x => x.net > 0).length;
  const by = kind => {
    const r = c.filter(x => x.kind === kind);
    return { trades: r.length, net: round(r.reduce((s, x) => s + x.net, 0), 0), avgRetPct: r.length ? round(r.reduce((s, x) => s + x.retPct, 0) / r.length, 2) : null };
  };
  const settled = j.skips.filter(s => s.settled && s.netPct != null);
  const taken = c.filter(x => x.retPct != null);
  const planRows = c.filter(x => x.onPlan != null);
  return {
    closed: n, net: round(net, 0), winPct: n ? Math.round((100 * won) / n) : null, delivery: by('delivery'), intraday: by('intraday'),
    skipped: j.skips.length, skippedSettled: settled.length, skippedAvgNetPct: settled.length ? round(settled.reduce((s, x) => s + x.netPct, 0) / settled.length, 2) : null,
    takenAvgNetPct: taken.length ? round(taken.reduce((s, x) => s + x.retPct, 0) / taken.length, 2) : null,
    onPlanPct: planRows.length ? Math.round((100 * planRows.filter(x => x.onPlan).length) / planRows.length) : null, planRows: planRows.length,
  };
}

module.exports = { empty, addPosition, closePosition, removePosition, addSkip, settleSkips, learnedPad, calibration, guidance, stats, tradeCharges, daysBetween, PRIOR_PAD };
