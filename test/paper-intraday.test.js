'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../src/agent/paper-intraday');
const { intradayRoundTripCost } = require('../src/agent/tactical-costs');

const call = (o = {}) => ({ sym: 'GAIL', side: 'BUY', px: 100, predPct: 1.4, gapPct: -3, ...o });

test('a call is recorded once a day and booked at the real open (slightly worse) and close with charges', () => {
  const acc = P.create(3600, '2026-12-30');
  assert.equal(P.recordDecision(acc, '2026-12-30', call()), true);
  assert.equal(P.recordDecision(acc, '2026-12-30', call({ sym: 'LICI' })), false, 'one decision per day');
  assert.equal(acc.pending.sym, 'GAIL');
  // NSE row: open 100, high, low, close 102, prev close
  const t = P.settle(acc, '2026-12-30', [100, 103, 99, 102, 103]);
  assert.equal(t.entry, 100.25); // 0.25% worse than the open
  assert.equal(t.shares, 35); // floor(3600 / 100.25)
  const gross = (102 - 100.25) * 35;
  assert.ok(Math.abs(t.gross - gross) < 0.01);
  assert.ok(Math.abs(t.charges - intradayRoundTripCost(35 * 100.25)) < 0.01);
  assert.ok(Math.abs(acc.cash - (3600 + gross - t.charges)) < 0.02);
  assert.equal(acc.pending, null);
  assert.equal(acc.days[0].status, 'traded');
});

test('a short call makes money when the stock falls and the fill is worse for a sale', () => {
  const acc = P.create(5000, '2026-12-30');
  P.recordDecision(acc, '2026-12-30', call({ side: 'SELL', px: 200 }));
  const t = P.settle(acc, '2026-12-30', [200, 201, 195, 196, 199]);
  assert.equal(t.entry, 199.5); // sold 0.25% lower than the open
  assert.ok(t.gross > 0);
});

test('skips, missing prices, unaffordable stocks and stale calls never crash or trade', () => {
  const acc = P.create(3600, '2026-12-30');
  assert.equal(P.recordDecision(acc, '2026-12-29', call()), false, 'sessions before the account started are ignored');
  P.recordDecision(acc, '2026-12-30', null, 'did not clear its bar');
  assert.equal(acc.days[0].status, 'skipped');
  assert.equal(acc.pending, null);
  const a2 = P.create(3600, '2026-12-30');
  P.recordDecision(a2, '2026-12-30', call({ px: 9000 }));
  assert.equal(P.settle(a2, '2026-12-30', [9000, 9100, 8900, 9050, 9000]), null, 'cannot afford one share');
  assert.equal(a2.days[0].status, 'skipped');
  const a3 = P.create(3600, '2026-12-30');
  P.recordDecision(a3, '2026-12-30', call());
  assert.equal(P.settle(a3, '2026-12-30', undefined), null);
  const a4 = P.create(3600, '2026-12-30');
  P.recordDecision(a4, '2026-12-30', call());
  assert.equal(P.expire(a4, '2026-12-31'), false);
  assert.equal(P.expire(a4, '2027-01-05'), true);
  assert.equal(a4.pending, null);
});

test('summary: curve, win rate, drawdown and the live mark of an open trade', () => {
  const acc = P.create(10000, '2026-12-01');
  const days = ['2026-12-01', '2026-12-02', '2026-12-03'];
  const rows = [[100, 0, 0, 102, 0], [100, 0, 0, 97, 0], [100, 0, 0, 101, 0]];
  days.forEach((d, i) => { P.recordDecision(acc, d, call()); P.settle(acc, d, rows[i]); });
  P.recordDecision(acc, '2026-12-04', call({ px: 100 }));
  const s = P.summarize(acc, 101);
  assert.equal(s.trades, 3);
  assert.equal(s.curve.length, 4);
  assert.equal(s.winPct, 67);
  assert.ok(s.maxDDPct > 0);
  assert.equal(s.pending.markPct, 1);
  assert.ok(s.pending.markRs > 0);
  assert.equal(s.recent[0].day, '2026-12-03', 'newest first');
});

test('replay uses only the last year for the money curve but reports every year', () => {
  const trades = [];
  for (const [d, close] of [['2024-03-04', 101], ['2026-03-02', 99], ['2026-12-01', 102]]) trades.push({ day: d, sym: 'X', side: 'BUY', pred: 1, open: 100, close });
  const r = P.replay({ trades }, 3600);
  assert.equal(r.trades, 2, '2024 trade is outside the replayed year');
  assert.deepEqual(r.years.map(y => y.year), ['2024', '2026']);
  assert.equal(P.replay({ trades: [] }, 3600), null);
});

test('the poll tick books a pending paper trade by itself once that day\'s NSE file is in', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { TredyeFlowService } = require('../src/service/flow-service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idyt-'));
  const s = Object.create(TredyeFlowService.prototype);
  s.livePathsDir = path.join(dir, 'live-candles');
  s.now = () => Date.parse('2026-12-30T14:30:00Z'); // evening IST, market closed
  const acc = P.create(3600, '2026-12-30');
  P.recordDecision(acc, '2026-12-30', call({ px: 100 }));
  s.saveIdyPaper(acc);
  await s.paperIntradayTick();
  assert.equal(s.loadIdyPaper().trades.length, 0, 'no price file yet: stays pending');
  fs.mkdirSync(path.join(dir, 'nse', 'bhav'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'nse', 'bhav', '2026-12-30.json'), JSON.stringify({ day: '2026-12-30', rows: { GAIL: [100, 103, 99, 102, 103, 1000, 500, 50] } }));
  await s.paperIntradayTick();
  const after = s.loadIdyPaper();
  assert.equal(after.trades.length, 1);
  assert.equal(after.pending, null);
  assert.ok(after.cash > 3600);
  fs.rmSync(dir, { recursive: true, force: true });
});
