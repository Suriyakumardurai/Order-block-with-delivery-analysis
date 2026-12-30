'use strict';
const test = require('node:test');
const assert = require('node:assert');
const S = require('../src/agent/live-scorecard');

const mk = (n, f) => Array.from({ length: n }, (_, i) => ({ sym: `S${i}`, px: 100, predPct: f(i) }));

test('record keeps one entry per day and ignores tiny lists', () => {
  const s = S.empty();
  assert.equal(S.record(s, '2027-01-04', mk(5, () => 1)), false);
  assert.equal(S.record(s, '2027-01-04', mk(40, i => i - 20 || 0.1)), true);
  assert.equal(S.record(s, '2027-01-04', mk(40, () => 1)), false);
  assert.equal(S.record(s, 'bad', mk(40, () => 1)), false);
});

test('settle scores direction, rank IC and the top pick against the real open and close', () => {
  const s = S.empty();
  S.record(s, '2027-01-04', mk(40, i => (i % 2 ? 1 : -1) * (i + 1) / 10));
  // the market does exactly what the brain says for even/odd stocks: all right
  const rowOf = (day, sym) => { const i = +sym.slice(1); return [100, 0, 0, 100 * (1 + (i % 2 ? 1 : -1) * (i + 1) / 10000)]; };
  assert.equal(S.settle(s, rowOf, '2027-01-04'), 0, 'today is never scored');
  assert.equal(S.settle(s, rowOf, '2027-01-05'), 1);
  const r = S.summarize(s, 56);
  assert.equal(r.days, 1);
  assert.equal(r.accuracyPct, 100);
  assert.ok(r.avgRankIC > 0.99);
  assert.ok(r.topPickAvgPct > 0);
  assert.ok(r.calibrationK > 0.09 && r.calibrationK < 0.11, `k ${r.calibrationK}`); // real moves are one tenth of predicted
  assert.equal(S.settle(s, rowOf, '2027-01-06'), 0, 'already scored');
});

test('a day without enough NSE rows stays pending', () => {
  const s = S.empty();
  S.record(s, '2027-01-04', mk(40, () => 1));
  assert.equal(S.settle(s, () => null, '2027-01-05'), 0);
  assert.equal(S.summarize(s).pendingDays, 1);
  assert.equal(S.summarize(s).accuracyPct, null);
});

test('verdict only claims an edge when the interval clears 50 %', () => {
  const s = S.empty();
  for (let d = 0; d < 25; d++) {
    const day = `2027-02-${String(d + 1).padStart(2, '0')}`;
    S.record(s, day, mk(40, i => (i % 2 ? 1 : -1)));
  }
  // coin flip: right on every second stock
  const rowOf = (day, sym) => { const i = +sym.slice(1); const dir = i % 4 < 2 ? 1 : -1; return [100, 0, 0, 100 + dir]; };
  S.settle(s, rowOf, '2027-03-30');
  const r = S.summarize(s, 56);
  assert.equal(r.days, 25);
  assert.equal(r.verdict, 'not yet distinguishable from a coin flip');
});

test('accuracy is split by whether the live order flow agreed with the call', () => {
  const s = S.empty();
  // 20 stocks the brain says BUY: funnel BULL (with) on the first 10, BEAR (against) on the rest
  S.record(s, '2027-01-04', mk(20, () => 1).map((p, i) => ({ ...p, flow: { read: i < 10 ? 'B' : 'R' } })));
  // stocks with the funnel behind them rise, the ones it opposed fall
  S.settle(s, (d, sym) => [100, 0, 0, +sym.slice(1) < 10 ? 101 : 99], '2027-01-05');
  const f = S.summarize(s).flow;
  assert.deepEqual([f.with.n, f.with.accPct, f.against.n, f.against.accPct], [10, 100, 10, 0]);
});
