'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promote } = require('../src/agent/retrain');
const { TredyeFlowService } = require('../src/service/flow-service');

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rt-'));
const put = (dir, name, obj) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), JSON.stringify(obj)); };
const brain = (dir, { to, acc, trades = 100 }) => {
  put(dir, 'intraday-model.json', { trainedTo: to, theta: 1 });
  put(dir, 'intraday-evidence.json', { accuracy: { directionPct: acc }, summary: [{ slip: 0.0025, trades }] });
  put(dir, 'intraday-trades.json', { trades: [] });
};
const read = (dir, f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));

test('promote swaps in a newer, healthy brain and keeps the old one as .prev', () => {
  const root = tmpdir(), cur = path.join(root, 'agent'), nw = path.join(root, 'new');
  brain(cur, { to: '2026-12-29', acc: 56 });
  brain(nw, { to: '2027-01-08', acc: 55.5 });
  const r = promote(nw, cur);
  assert.equal(r.status, 'promoted');
  assert.equal(read(cur, 'intraday-model.json').trainedTo, '2027-01-08');
  assert.equal(read(cur, 'intraday-model.prev.json').trainedTo, '2026-12-29');
  assert.equal(read(cur, 'intraday-evidence.prev.json').accuracy.directionPct, 56);
});

test('promote refuses stale, weak, much worse or trade-less brains and leaves the live one untouched', () => {
  const cases = [
    [{ to: '2026-12-29', acc: 56 }, /not trained on newer/],
    [{ to: '2027-01-08', acc: 51 }, /below the 52% floor/],
    [{ to: '2027-01-08', acc: 54 }, /more than 1.5 points below/],
    [{ to: '2027-01-08', acc: 56, trades: 0 }, /no test trades/],
  ];
  for (const [nb, re] of cases) {
    const root = tmpdir(), cur = path.join(root, 'agent'), nw = path.join(root, 'new');
    brain(cur, { to: '2026-12-29', acc: 56 });
    brain(nw, nb);
    const r = promote(nw, cur);
    assert.equal(r.status, 'rejected');
    assert.match(r.reason, re);
    assert.equal(read(cur, 'intraday-model.json').trainedTo, '2026-12-29');
    assert.ok(!fs.existsSync(path.join(cur, 'intraday-model.prev.json')));
  }
});

test('promote reports unreadable output as failed', () => {
  const root = tmpdir();
  fs.mkdirSync(path.join(root, 'new'));
  assert.equal(promote(path.join(root, 'new'), path.join(root, 'agent')).status, 'failed');
});

function fake(root, atIso) {
  const s = Object.create(TredyeFlowService.prototype);
  s.livePathsDir = path.join(root, 'live');
  s.now = () => Date.parse(atIso);
  return s;
}

test('live scorecard tick records every stock in the morning window, then scores it next day from the NSE file', async () => {
  const root = tmpdir();
  const s = fake(root, '2027-01-04T04:10:00Z'); // Monday 09:40 IST
  const calls = Array.from({ length: 40 }, (_, i) => ({ sym: `S${i}`, px: 100, predPct: i % 2 ? 1 : -1 }));
  let asked = 0;
  s.getIntradayCalls = async w => { asked++; assert.ok(w >= 1e8, 'no wallet limit'); s._idAllCalls = { day: '2027-01-04', calls }; return {}; };
  s.bhavRow = () => null;
  await s.liveScorecardTick();
  const st = read(path.join(root, 'agent'), 'intraday-live.json');
  assert.equal(st.days.length, 1);
  assert.equal(st.days[0].preds.length, 40);
  await s.liveScorecardTick();
  assert.equal(asked, 1, 'records once a day');
  // next morning the real NSE file for Monday is in: every call was right
  const t = fake(root, '2027-01-05T03:00:00Z'); // Tuesday 08:30 IST, market not open yet
  t.bhavRow = (d, sym) => (d === '2027-01-04' ? [100, 0, 0, 100 + (+sym.slice(1) % 2 ? 1 : -1)] : null);
  t.getIntradayCalls = async () => assert.fail('not in the window');
  await t.liveScorecardTick();
  const sc = t.getLiveScorecard();
  assert.equal(sc.days, 1);
  assert.equal(sc.accuracyPct, 100);
});

test('weekly retrain does nothing without 3 new trading days, on weekdays, or when run recently', async () => {
  const root = tmpdir();
  const agent = path.join(root, 'agent');
  put(agent, 'intraday-model.json', { trainedTo: '2026-12-29' });
  fs.mkdirSync(path.join(root, 'nse', 'bhav'), { recursive: true });
  for (const d of ['2026-12-30', '2026-12-31']) fs.writeFileSync(path.join(root, 'nse', 'bhav', `${d}.json`), '{}');
  const sat = fake(root, '2027-01-02T10:00:00Z'); // Saturday
  await sat.retrainTick();
  assert.ok(!sat._retraining && !fs.existsSync(path.join(agent, 'retrain.json')), 'only 2 new days');
  fs.writeFileSync(path.join(root, 'nse', 'bhav', '2027-01-01.json'), '{}');
  const wk = fake(root, '2027-01-05T10:00:00Z'); // Tuesday
  await wk.retrainTick();
  assert.ok(!wk._retraining, 'weekday');
  put(agent, 'retrain.json', { at: Date.parse('2027-01-01T00:00:00Z'), status: 'promoted' });
  await sat.retrainTick();
  assert.ok(!sat._retraining, 'ran 1 day ago');
});
