'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { intradayRoundTripCost, intradayRoundTripPct, deliveryRoundTripCost } = require('../src/agent/tactical-costs');
const { TredyeFlowService: FlowService } = require('../src/service/flow-service');

function service(dir) {
  // only the data directory matters for these two stores
  const s = Object.create(FlowService.prototype);
  s.livePathsDir = path.join(dir, 'live-candles');
  return s;
}

test('same-day round trip is about 0.27% of a small trade and delivery pays the depository fee', () => {
  const pct = intradayRoundTripPct(3600);
  assert.ok(pct > 0.0025 && pct < 0.003, `got ${pct}`);
  assert.ok(Math.abs(intradayRoundTripCost(13000) - 35) < 3, 'matches the ~Rs 35 on Rs 13,000 worked out earlier');
  assert.ok(deliveryRoundTripCost(3600) > 21.83, 'DP charge alone is Rs 21.83');
  assert.equal(intradayRoundTripCost(0), 0);
});

test('your cash and holdings are remembered on the server and survive a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-'));
  const a = service(dir);
  assert.equal(a.getAgentAccount().account, null);
  a.saveAgentAccount({ cash: '3599', holdings: [{ sym: 'niftybees', qty: 12, avg: 288.94 }, { sym: '<b>', qty: 1 }], prices: { NIFTYBEES: { px: 290, at: 5 }, bad: { px: 1 } }, savedAt: 1234 });
  const b = service(dir); // a "restart": a fresh object reading the same disk
  const acc = b.getAgentAccount().account;
  assert.equal(acc.cash, '3599');
  assert.equal(acc.savedAt, 1234);
  assert.equal(acc.holdings[0].sym, 'NIFTYBEES');
  assert.equal(acc.holdings[0].qty, '12');
  assert.deepEqual(Object.keys(acc.prices), ['NIFTYBEES']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a same-day trade is only allowed when the realistic test is positive', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tac-'));
  const s = service(dir);
  assert.equal(s.getTactical().allowed, false, 'no evidence file: not allowed');
  fs.mkdirSync(path.join(dir, 'agent'));
  const put = sim => fs.writeFileSync(path.join(dir, 'agent', 'tactical-evidence.json'), JSON.stringify({ sim: [sim] }));
  const base = { stopPct: 0, slip: 0.0025, wallet: 3600, n: 400 };
  put({ ...base, avgNet: -4.1, end: 1512, maxDD: 66 });
  assert.equal(s.getTactical().allowed, false);
  put({ ...base, avgNet: 6, end: 5200, maxDD: 60 });
  assert.equal(s.getTactical().allowed, false, 'a 60% drawdown is not allowed even when profitable');
  put({ ...base, avgNet: 6, end: 5200, maxDD: 25 });
  assert.equal(s.getTactical().allowed, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the same-day brain is called "marginal" when it earns but fails the risk bars, and needs an open market for calls', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idy-'));
  const s = service(dir);
  s.now = () => Date.parse('2026-12-27T06:00:00Z'); // a Sunday
  assert.equal((await s.getIntradayCalls()).evidence, null, 'not trained yet');
  fs.mkdirSync(path.join(dir, 'agent'));
  const sm = (slip, avgNetPct, maxDDPct) => ({ slip, trades: 1000, avgNetPct, winPct: 53, end: 9000, maxDDPct });
  const put = summary => {
    fs.writeFileSync(path.join(dir, 'agent', 'intraday-evidence.json'), JSON.stringify({ summary, years: [], accuracy: {} }));
    fs.writeFileSync(path.join(dir, 'agent', 'intraday-model.json'), JSON.stringify({ theta: 2, trainedTo: '2026-12-24' }));
  };
  put([sm(0, 0.6, 40), sm(0.0025, 0.37, 60), sm(0.005, 0.12, 88)]);
  let r = await s.getIntradayCalls();
  assert.equal(r.status, 'marginal');
  assert.equal(r.tradeAllowed, false);
  assert.deepEqual(r.calls, []);
  assert.match(r.note, /market is open/);
  put([sm(0, 1, 20), sm(0.0025, 0.6, 30), sm(0.005, 0.3, 35)]);
  r = await s.getIntradayCalls();
  assert.equal(r.status, 'ok');
  assert.equal(r.tradeAllowed, true);
  put([sm(0, 0.1, 20), sm(0.0025, -0.2, 30), sm(0.005, -0.4, 35)]);
  assert.equal((await s.getIntradayCalls()).status, 'no-edge');
  fs.rmSync(dir, { recursive: true, force: true });
});
