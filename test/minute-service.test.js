'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { TredyeFlowService } = require('../src/service/flow-service');
const D = require('../src/agent/minute-data');
const { makeDay } = require('./helpers/minute-days');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ms-'));

test('minute recorder stores one line per poll, with the funnel read, only in session', () => {
  const root = tmp();
  const s = Object.create(TredyeFlowService.prototype);
  s.livePathsDir = path.join(root, 'live');
  s.now = () => Date.parse('2027-01-04T04:30:00Z'); // Monday 10:00 IST
  s.isLiveSourceMode = () => true;
  s.state = { pollCount: 1, stocksBySymbol: new Map(Array.from({ length: 30 }, (_, i) => [`S${i}`, { symbol: `S${i}`, ltp: 100 + i, vwap: 100, buy_pct: 55, cvd: 10, imb: 1, prev: 99 }])), flowBySymbol: { S0: { side: 'BULL', strengthScore: 70, agree: 4, n: 5 } } };
  s.minuteRecordTick(); s.minuteRecordTick();
  s.state.pollCount = 2; s.minuteRecordTick();
  const rows = D.loadDay(path.join(root, 'minute'), '2027-01-04');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].r.length, 30);
  assert.equal(rows[0].r[0][6], 'B');
  s.now = () => Date.parse('2027-01-04T11:00:00Z'); // 16:30 IST: closed
  s.state.pollCount = 3; s.minuteRecordTick();
  assert.equal(D.loadDay(path.join(root, 'minute'), '2027-01-04').length, 2);
});

test('evening worker scores yesterday\'s brain, retrains on every recorded day and saves model + evidence', { timeout: 400000 }, async () => {
  const root = tmp();
  const minDir = path.join(root, 'minute');
  for (let d = 1; d <= 18; d++) {
    const day = `2027-02-${String(d).padStart(2, '0')}`;
    for (const snap of makeDay(day, 300 + d, true, 40)) D.append(minDir, day, snap);
  }
  const run = () => new Promise(res => { const w = new Worker(path.join(__dirname, '..', 'src', 'agent', 'minute-worker.js'), { workerData: { dataDir: root, today: '2027-02-18' } }); w.once('message', res); w.once('error', e => res({ ok: false, error: e.message })); });
  assert.deepEqual(await run(), { ok: true });
  const ev = JSON.parse(fs.readFileSync(path.join(root, 'agent', 'minute-evidence.json'), 'utf8'));
  assert.equal(ev.ok, true);
  assert.equal(ev.daysUsable, 18);
  assert.equal(ev.trusted, false, 'under 30 days is never trusted');
  assert.ok(ev.dirAccPct > 52, `dir ${ev.dirAccPct}`);
  assert.ok(fs.existsSync(path.join(root, 'agent', 'minute-model.json')));
  // next evening a model exists: it is scored on the latest day before being replaced
  assert.deepEqual(await run(), { ok: true });
  const live = JSON.parse(fs.readFileSync(path.join(root, 'agent', 'minute-live.json'), 'utf8'));
  assert.equal(live.days.length, 1);
  assert.equal(live.days[0].day, '2027-02-18');
});

test('status is collecting until a brain exists', () => {
  const root = tmp();
  const s = Object.create(TredyeFlowService.prototype);
  s.livePathsDir = path.join(root, 'live');
  s.now = () => Date.parse('2027-01-04T04:30:00Z');
  const m = s.getMinute();
  assert.equal(m.phase, 'collecting');
  assert.equal(m.daysRecorded, 0);
});

test('paper account follows the minute brain, books at its call price and feeds the outcome back as experience', { timeout: 400000 }, () => {
  const M = require('../src/agent/minute-model');
  const P = require('../src/agent/paper-intraday');
  const root = tmp();
  const trainDays = Array.from({ length: 20 }, (_, d) => M.buildDay(makeDay(`2027-02-${String(d + 1).padStart(2, '0')}`, 500 + d, true, 40)));
  const r = M.train(trainDays, { epochs: 2 });
  assert.ok(r.ok);
  fs.mkdirSync(path.join(root, 'agent'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agent', 'minute-model.json'), JSON.stringify({ ...r.model, theta: 0.1 }));
  const s = Object.create(TredyeFlowService.prototype);
  s.livePathsDir = path.join(root, 'live');
  for (const k of ['minuteRecordTick', 'minuteTrainTick', 'liveScorecardTick', 'retrainTick']) s[k] = () => {};
  const day = '2027-03-01'; // Monday
  s.saveIdyPaper(P.create(3600, day, 0));
  const snaps = makeDay(day, 777, true, 40);
  s._minDay = day;
  s._minSnaps = snaps.filter(x => x.t <= Date.parse(`${day}T11:00:00+05:30`));
  s.now = () => Date.parse(`${day}T11:00:00+05:30`);
  return s.paperIntradayTick().then(async () => {
    const acc = s.loadIdyPaper();
    assert.ok(acc.pending, 'the minute brain made a call');
    assert.equal(acc.pending.brain, 'minute');
    assert.equal(acc.pending.x.length, M.NF);
    // evening: the NSE file arrives and the trade settles at the call price in, the real close out
    const p = acc.pending;
    fs.mkdirSync(path.join(root, 'nse', 'bhav'), { recursive: true });
    fs.writeFileSync(path.join(root, 'nse', 'bhav', `${day}.json`), JSON.stringify({ rows: { [p.sym]: [p.px * 0.9, 0, 0, p.px * 1.02] } }));
    s.now = () => Date.parse(`${day}T18:30:00+05:30`);
    await s.paperIntradayTick();
    const after = s.loadIdyPaper();
    assert.equal(after.trades.length, 1);
    assert.equal(after.trades[0].brain, 'minute');
    assert.ok(Math.abs(after.trades[0].open - p.px) < 1e-9, 'entered at the call price, not the NSE open');
    const exp = JSON.parse(fs.readFileSync(path.join(root, 'agent', 'minute-experience.json'), 'utf8'));
    assert.equal(exp.items.length, 1);
    assert.equal(exp.items[0].src, 'paper');
    assert.ok(Math.abs(exp.items[0].y - 2) < 1e-6, 'raw stock move from the call to the close');
  });
});

test('evening worker also learns from the user\'s closed real intraday trade', { timeout: 400000 }, async () => {
  const root = tmp();
  const minDir = path.join(root, 'minute');
  for (let d = 1; d <= 16; d++) {
    const day = `2027-02-${String(d).padStart(2, '0')}`;
    for (const snap of makeDay(day, 900 + d, true, 30)) D.append(minDir, day, snap);
  }
  const entryAt = Date.parse('2027-02-10T11:00:00+05:30');
  fs.mkdirSync(path.join(root, 'agent'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agent', 'real-journal.json'), JSON.stringify({ version: 1, positions: [], skips: [], closed: [{ id: 'p1', kind: 'intraday', sym: 'S3', side: 'BUY', entryDay: '2027-02-10', exitDay: '2027-02-10', entryAt, movePct: 1.5 }] }));
  const res = await new Promise(rs => { const w = new Worker(path.join(__dirname, '..', 'src', 'agent', 'minute-worker.js'), { workerData: { dataDir: root, today: '2027-02-16' } }); w.once('message', rs); w.once('error', e => rs({ ok: false, error: e.message })); });
  assert.deepEqual(res, { ok: true });
  const exp = JSON.parse(fs.readFileSync(path.join(root, 'agent', 'minute-experience.json'), 'utf8'));
  assert.equal(exp.items.length, 1);
  assert.equal(exp.items[0].src, 'real');
  assert.equal(exp.items[0].x.length, 20);
  const ev = JSON.parse(fs.readFileSync(path.join(root, 'agent', 'minute-evidence.json'), 'utf8'));
  assert.equal(ev.experience, 1);
});
