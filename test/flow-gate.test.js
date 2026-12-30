'use strict';
const test = require('node:test');
const assert = require('node:assert');
const G = require('../src/agent/flow-gate');

test('a bounce buy is vetoed when the funnel reads the stock as bearish, a short when it reads bullish', () => {
  const calls = [{ sym: 'A', side: 'BUY' }, { sym: 'B', side: 'SELL' }, { sym: 'C', side: 'BUY' }, { sym: 'D', side: 'BUY' }, { sym: 'E', side: 'SELL' }];
  const flow = { A: { side: 'BEAR', agree: 4, n: 5 }, B: { side: 'BULL' }, C: { side: 'BULL' }, D: { side: 'FLAT' } };
  const r = G.annotate(calls, flow);
  assert.deepEqual(r.map(x => x.flow.relation), ['against', 'against', 'with', 'neutral', 'unknown']);
  assert.deepEqual(r.map(x => x.vetoed), [true, true, false, false, false]);
});

test('market flow tone needs a lean of 15% and 20 stocks', () => {
  const mk = (b, r, f) => Object.fromEntries([...Array(b).fill('BULL'), ...Array(r).fill('BEAR'), ...Array(f).fill('FLAT')].map((s, i) => [`S${i}`, { side: s }]));
  assert.equal(G.marketFlow(mk(5, 5, 5)).tone, 'unknown');
  assert.equal(G.marketFlow(mk(10, 50, 40)).tone, 'selling');
  assert.equal(G.marketFlow(mk(50, 10, 40)).tone, 'buying');
  assert.equal(G.marketFlow(mk(30, 30, 40)).tone, 'mixed');
});
