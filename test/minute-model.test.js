'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const D = require('../src/agent/minute-data');
const M = require('../src/agent/minute-model');

const { makeDay } = require('./helpers/minute-days');
const days = (n, planted) => Array.from({ length: n }, (_, d) => M.buildDay(makeDay(`2027-02-${String(d + 1).padStart(2, '0')}`, 100 + d, planted)));

test('recorder writes lines, packs old days and reads them back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'min-'));
  const snap = D.snapshot([{ symbol: 'A', ltp: 10.123, vwap: 10, buy_pct: 55, cvd: 100.4, imb: 2, prev: 9.9 }, { symbol: 'B', ltp: 0 }], { A: { side: 'BULL', strengthScore: 70, agree: 4, n: 5 } }, 1);
  assert.equal(snap.r.length, 1, 'stocks without a price are skipped');
  D.append(dir, '2027-01-04', snap); D.append(dir, '2027-01-04', { ...snap, t: 2 }); D.append(dir, '2027-01-05', snap);
  fs.appendFileSync(path.join(dir, '2027-01-05.jsonl'), '{"t":3,"r":[');
  assert.equal(D.compact(dir, '2027-01-05'), 1);
  assert.deepEqual(D.listDays(dir), ['2027-01-04', '2027-01-05']);
  assert.equal(D.loadDay(dir, '2027-01-04').length, 2);
  assert.equal(D.loadDay(dir, '2027-01-05').length, 1, 'a half-written last line is ignored');
  assert.equal(D.loadDay(dir, '2027-01-04')[0].r[0][6], 'B');
});

test('days that started recording late are not used for training', () => {
  const late = makeDay('2027-02-01', 1, false).filter(s => s.t >= Date.parse('2027-02-01T11:00:00+05:30'));
  assert.equal(M.buildDay(late), null);
  const ok = M.buildDay(makeDay('2027-02-02', 2, false, 5));
  assert.ok(ok.length > 100 && ok[0].x.length === M.NF);
});

test('walk-forward finds a planted funnel edge and refuses noise', { timeout: 300000 }, () => {
  const planted = M.evaluate(days(22, true), { epochs: 2 });
  assert.ok(planted.dirAccPct > 55, `planted ${planted.dirAccPct}`);
  const noise = M.evaluate(days(22, false), { epochs: 2 });
  assert.ok(noise.dirAccPct < 54, `noise ${noise.dirAccPct}`);
  assert.equal(M.trusted(noise), false);
  assert.equal(M.trusted({ ...planted, days: 12 }), false, 'never trusted on fewer than 30 days');
});

test('train needs enough days, then predictNow ranks every stock', { timeout: 300000 }, () => {
  assert.equal(M.train(days(8, true)).ok, false);
  const r = M.train(days(20, true), { epochs: 2 });
  assert.ok(r.ok && r.model.net);
  const snaps = makeDay('2027-03-01', 999, true);
  const calls = M.predictNow(M.loadModel(r.model), snaps.slice(0, 120));
  assert.equal(calls.length, 60);
  assert.ok(Math.abs(calls[0].predPct) >= Math.abs(calls[59].predPct));
});
