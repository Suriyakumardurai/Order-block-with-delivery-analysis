'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const J = require('../src/agent/journal');
const { buyCharges, sellCharges } = require('../src/agent/costs');
const { intradayRoundTripCost } = require('../src/agent/tactical-costs');

const rec = (o = {}) => ({ px: 291.2, qty: 12, maxPx: 292.5, stop: 262, holdUntil: '2027-01-07', day: '2026-12-31', predPct: null, ...o });
const buy = (j, o = {}) => J.addPosition(j, { kind: 'delivery', sym: 'niftybees', side: 'BUY', qty: 12, px: 291.5, rec: rec(), ...o }, '2026-12-31', 1000);

test('a purchase is stored cleanly and bad input is refused', () => {
  const j = J.empty();
  const p = buy(j);
  assert.equal(p.sym, 'NIFTYBEES');
  assert.equal(p.entryDay, '2026-12-31');
  assert.equal(p.rec.holdUntil, '2027-01-07');
  assert.equal(p.source, 'recommendation');
  assert.throws(() => J.addPosition(j, { kind: 'delivery', sym: '<b>', side: 'BUY', qty: 1, px: 1 }, '2026-12-31'), /symbol/);
  assert.throws(() => J.addPosition(j, { kind: 'delivery', sym: 'X', side: 'BUY', qty: 1.5, px: 1 }, '2026-12-31'), /whole number/);
  assert.throws(() => J.addPosition(j, { kind: 'delivery', sym: 'X', side: 'BUY', qty: 1, px: -3 }, '2026-12-31'), /price/);
  assert.throws(() => J.addPosition(j, { kind: 'delivery', sym: 'X', side: 'SELL', qty: 1, px: 3 }, '2026-12-31'), /buys/);
  assert.throws(() => J.addPosition(j, { kind: 'nope', sym: 'X', qty: 1, px: 3 }, '2026-12-31'), /kind/);
  assert.equal(J.addPosition(j, { kind: 'delivery', sym: 'X', qty: 1, px: 3, rec: { px: 'abc', holdUntil: 'tomorrow', stop: -1 } }, '2026-12-31').rec.holdUntil, null);
});

test('selling books the real delivery charges, net profit and whether the plan date was respected', () => {
  const j = J.empty();
  const p = buy(j);
  const row = J.closePosition(j, p.id, { px: 296, day: '2027-01-07' }, '2027-01-07', 2000);
  const charges = buyCharges(12 * 291.5) + sellCharges(12 * 296);
  assert.ok(Math.abs(row.charges - charges) < 0.01);
  assert.ok(Math.abs(row.gross - 12 * (296 - 291.5)) < 0.01);
  assert.ok(Math.abs(row.net - (row.gross - charges)) < 0.02);
  assert.equal(row.heldDays, 7);
  assert.equal(row.onPlan, true);
  assert.equal(j.positions.length, 0);
  assert.equal(j.closed.length, 1);
  // sold two weeks after the plan date: off plan
  const q = buy(j);
  assert.equal(J.closePosition(j, q.id, { px: 290, day: '2027-01-21' }, '2027-01-21').onPlan, false);
});

test('partial exits keep the rest open; bad exits are refused', () => {
  const j = J.empty();
  const p = buy(j);
  assert.throws(() => J.closePosition(j, p.id, { px: 290, qty: 99 }, '2027-01-02'), /up to 12/);
  assert.throws(() => J.closePosition(j, 'nope', { px: 290 }, '2027-01-02'), /not found/);
  J.closePosition(j, p.id, { px: 295, qty: 5 }, '2027-01-02');
  assert.equal(j.positions[0].qty, 7);
  assert.equal(j.closed[0].qty, 5);
});

test('a same-day short makes money when the price falls and uses the same-day charges', () => {
  const j = J.empty();
  const p = J.addPosition(j, { kind: 'intraday', sym: 'LICI', side: 'SELL', qty: 5, px: 400, rec: { px: 401, predPct: -1.6, day: '2026-12-31' } }, '2026-12-31');
  const row = J.closePosition(j, p.id, { px: 396 }, '2026-12-31');
  assert.ok(Math.abs(row.gross - 20) < 0.01);
  assert.ok(Math.abs(row.charges - intradayRoundTripCost((5 * 400 + 5 * 396) / 2)) < 0.01);
  assert.ok(row.adverseFillPct > 0 && row.adverseFillPct < 0.3, 'sold at 400 when 401 was shown: a worse fill for a sale');
});

test('fill learning: the suggested limit padding moves from the 0.25% prior toward the user\'s real fills', () => {
  const j = J.empty();
  assert.equal(J.learnedPad(j).pad, 0.0025);
  assert.equal(J.learnedPad(j).n, 0);
  // five fills that were each 0.05% worse than shown
  for (let i = 0; i < 5; i++) { const p = J.addPosition(j, { kind: 'intraday', sym: 'GAIL', side: 'BUY', qty: 1, px: 100.05, rec: { px: 100 } }, '2026-12-31'); J.closePosition(j, p.id, { px: 101 }, '2026-12-31'); }
  const f = J.learnedPad(j);
  assert.equal(f.n, 5);
  assert.ok(Math.abs(f.avgAdversePct - 0.05) < 0.001);
  assert.ok(f.pad < 0.0025 && f.pad >= 0.001, `pad ${f.pad} sits between the fills and the prior`);
  // terrible fills push it up, never beyond 1%
  const k = J.empty();
  for (let i = 0; i < 30; i++) { const p = J.addPosition(k, { kind: 'intraday', sym: 'GAIL', side: 'BUY', qty: 1, px: 105, rec: { px: 100 } }, '2026-12-31'); J.closePosition(k, p.id, { px: 100 }, '2026-12-31'); }
  assert.equal(J.learnedPad(k).pad, 0.01);
});

test('calibration shrinks the predicted move to what happened, and paper and real trades move it', () => {
  const log = [{ pred: 2, open: 100, close: 100.8 }, { pred: -2, open: 100, close: 99.2 }, { pred: 3, open: 100, close: 101.2 }];
  const base = J.calibration({ log });
  assert.ok(Math.abs(base.k - 0.4) < 0.01, `k ${base.k}`);
  assert.equal(base.nLog, 3);
  const withPaper = J.calibration({ log, paper: [{ predPct: 2, open: 100, exit: 98 }, { predPct: 2, open: 100, exit: 98 }] });
  assert.ok(withPaper.k < base.k, 'paper trades that lost pull the factor down');
  assert.equal(withPaper.nPaper, 2);
  assert.equal(J.calibration({}).k, 0.4, 'no data: the neutral default');
  assert.equal(J.calibration({ log: [{ pred: 2, open: 100, close: 90 }] }).k, 0.05, 'never below the floor');
});

test('skipped calls settle against the real prices and the comparison with taken trades is reported', () => {
  const j = J.empty();
  const s = J.addSkip(j, { kind: 'intraday', sym: 'GAIL', side: 'BUY', rec: { px: 175, day: '2026-12-30', predPct: 1.6 } }, '2026-12-30');
  assert.equal(J.addSkip(j, { kind: 'intraday', sym: 'GAIL', side: 'BUY', rec: { day: '2026-12-30' } }, '2026-12-30').id, s.id, 'no duplicate skip');
  const rows = { '2026-12-30': { GAIL: [100, 103, 99, 102, 100] } };
  assert.equal(J.settleSkips(j, (d, sym) => rows[d]?.[sym] || null, '2026-12-30'), 1);
  assert.ok(Math.abs(s.netPct - (2 - 0.521)) < 0.01);
  const p = buy(j);
  J.closePosition(j, p.id, { px: 296, day: '2027-01-07' }, '2027-01-07');
  const st = J.stats(j);
  assert.equal(st.skippedSettled, 1);
  assert.ok(st.skippedAvgNetPct > 1);
  assert.equal(st.closed, 1);
  assert.equal(st.winPct, 100);
  // buying a call cancels an unsettled skip of the same call
  const k = J.empty();
  J.addSkip(k, { kind: 'delivery', sym: 'NIFTYBEES', rec: rec() }, '2026-12-31');
  buy(k);
  assert.equal(k.skips.length, 0);
  // delivery skips settle once both the entry and the exit day exist
  const d = J.empty();
  const ds = J.addSkip(d, { kind: 'delivery', sym: 'BEL', rec: { px: 400, qty: 8, day: '2026-12-31', holdUntil: '2027-01-07' } }, '2026-12-31');
  assert.equal(J.settleSkips(d, (day) => (day === '2026-12-31' ? [400, 0, 0, 0] : null), '2027-01-02'), 0, 'exit day not in yet');
  assert.equal(J.settleSkips(d, (day) => [day === '2026-12-31' ? 400 : 412, 0, 0, 0], '2027-01-08'), 1);
  assert.ok(ds.netPct > 1.5 && ds.netPct < 2.5, `net ${ds.netPct}`);
});

test('guidance tells the user what to do with each open position, by date and time', () => {
  const j = J.empty();
  const p = buy(j);
  const g = (o) => J.guidance(p, { today: '2027-01-02', minutes: 700, ltp: 295, ...o });
  assert.equal(g().action, 'HOLD');
  assert.equal(g().daysLeft, 5);
  assert.ok(g().markPct > 1 && g().markRs > 0);
  assert.equal(g({ today: '2027-01-07', minutes: 500 }).action, 'SELL_OPEN');
  assert.equal(g({ today: '2027-01-07', minutes: 600 }).action, 'SELL_NOW');
  assert.equal(g({ today: '2027-01-10' }).action, 'SELL_NOW');
  assert.equal(g({ ltp: 260 }).action, 'STOP');
  const i = J.addPosition(j, { kind: 'intraday', sym: 'GAIL', side: 'BUY', qty: 3, px: 175, rec: { px: 175, predPct: 1.6 } }, '2026-12-31');
  const gi = o => J.guidance(i, { today: '2026-12-31', minutes: 600, ltp: 176, ...o });
  assert.equal(gi().action, 'HOLD');
  assert.equal(gi({ minutes: 14 * 60 + 50 }).action, 'CLOSE_SOON');
  assert.equal(gi({ minutes: 15 * 60 + 20 }).action, 'CLOSE_NOW');
  assert.equal(gi({ today: '2027-01-01' }).action, 'OVERNIGHT');
});

test('the service keeps the journal on disk and answers with live guidance and what it learned', async () => {
  const { TredyeFlowService } = require('../src/service/flow-service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jr-'));
  const s = Object.create(TredyeFlowService.prototype);
  s.livePathsDir = path.join(dir, 'live-candles');
  s.now = () => Date.parse('2026-12-31T05:00:00Z'); // 10:30 IST
  s.getQuotes = async () => ({ NIFTYBEES: { ltp: 295 } });
  const bought = s.journalBuy({ kind: 'delivery', sym: 'NIFTYBEES', side: 'BUY', qty: 12, px: 291.5, rec: rec() });
  assert.equal(bought.ok, true);
  assert.equal(s.journalBuy({ kind: 'delivery', sym: '', qty: 1, px: 1 }).ok, false);
  const v = await s.getJournal();
  assert.equal(v.positions.length, 1);
  assert.equal(v.positions[0].guide.action, 'HOLD');
  assert.ok(v.positions[0].guide.markRs > 0);
  assert.equal(v.fills.n, 1);
  const sold = s.journalClose({ id: bought.result.id, px: 296 });
  assert.equal(sold.ok, true);
  const v2 = await s.getJournal();
  assert.equal(v2.positions.length, 0);
  assert.equal(v2.stats.closed, 1);
  assert.equal(s.journalRemove('p99').result.removed, false);
  fs.rmSync(dir, { recursive: true, force: true });
});
