'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildIndex,
  findSnap,
  marketMove,
  extractSignals,
  gradeFunnel,
  gradeDeliveryIntraday,
  wilson,
  summarizeHorizon,
  buildFunnelScorecard,
  buildDeliveryScorecard,
} = require('../src/engine/scorecard');
const { ScorecardService } = require('../src/service/scorecard-service');
const { FlowStore } = require('../src/store/db');

const DAY = '2026-12-21'; // a Monday
const at = hhmm => Date.parse(`${DAY}T${hhmm}:00+05:30`);
const MIN = 60000;

/** 40 filler stocks that move by `drift` % per minute from the first snapshot, plus the named stocks. */
function makeSnaps({ from = '09:30', to = '15:30', minutes = null, named = {}, drift = 0, side = {} } = {}) {
  const t0 = at(from);
  const n = minutes ?? Math.round((at(to) - t0) / MIN);
  const snaps = [];
  for (let i = 0; i <= n; i++) {
    const stocks = [];
    for (let k = 0; k < 40; k++) stocks.push({ symbol: `F${k}`, ltp: 100 * (1 + (drift / 100) * i), side: 'FLAT', agree: 0, checks: 5 });
    for (const [sym, fn] of Object.entries(named)) {
      stocks.push({ symbol: sym, ltp: fn(i), side: (side[sym] && side[sym](i)) || 'FLAT', agree: side[sym] && side[sym](i) ? 4 : 0, checks: 5, strength: 70 });
    }
    snaps.push({ ts: t0 + i * MIN, stocks });
  }
  return snaps;
}

test('wilson interval: bounds, symmetry and tiny samples', () => {
  const [lo, hi] = wilson(50, 100);
  assert.ok(lo > 39 && lo < 41 && hi > 59 && hi < 61);
  const [l2, h2] = wilson(8, 10);
  assert.ok(l2 < 50 && h2 > 90);
  assert.equal(wilson(0, 0), null);
});

test('market move is the equal-weight mean and ignores bad ticks and thin snapshots', () => {
  const a = buildIndex([{ ts: 1, stocks: Array.from({ length: 40 }, (_, k) => ({ symbol: `S${k}`, ltp: 100 })) }]).snaps[0];
  const bStocks = Array.from({ length: 40 }, (_, k) => ({ symbol: `S${k}`, ltp: k === 0 ? 900 : 101 }));
  const b = buildIndex([{ ts: 2, stocks: bStocks }]).snaps[0];
  assert.equal(marketMove(a, b), 1); // the +800 % tick is dropped, the other 39 moved +1 %
  const few = buildIndex([{ ts: 3, stocks: [{ symbol: 'S1', ltp: 101 }] }]).snaps[0];
  assert.equal(marketMove(a, few), null);
});

test('findSnap takes the nearest snapshot inside the tolerance only', () => {
  const idx = buildIndex([{ ts: 1000, stocks: [] }, { ts: 61000, stocks: [] }]);
  assert.equal(findSnap(idx, 60000, 5000).ts, 61000);
  assert.equal(findSnap(idx, 30000, 5000), null);
});

test('signals: BULL/BEAR with enough agreement, one per symbol+side per cooldown', () => {
  const snaps = makeSnaps({
    from: '10:00',
    minutes: 60,
    named: { AAA: () => 100, BBB: () => 50, CCC: () => 70 },
    side: { AAA: () => 'BULL', BBB: i => (i < 30 ? 'BEAR' : null), CCC: () => null },
  });
  // CCC never signals; BBB below minAgree after changing nothing
  snaps[5].stocks.find(s => s.symbol === 'BBB').agree = 3; // below minAgree: ignored
  const sigs = extractSignals(snaps, { minAgree: 4, cooldownMin: 20 });
  const aaa = sigs.filter(s => s.symbol === 'AAA');
  assert.equal(aaa.length, 4); // minutes 0, 20, 40, 60
  assert.deepEqual(aaa.map(s => (s.t0 - at('10:00')) / MIN), [0, 20, 40, 60]);
  assert.ok(aaa.every(s => s.dir === 1 && s.entry === 100 && s.session_date === DAY));
  const bbb = sigs.filter(s => s.symbol === 'BBB');
  assert.ok(bbb.length >= 1 && bbb.every(s => s.dir === -1));
  assert.equal(sigs.filter(s => s.symbol === 'CCC').length, 0);
  // deterministic: a second pass yields the same rows
  assert.deepEqual(extractSignals(snaps, { minAgree: 4, cooldownMin: 20 }), sigs);
});

test('funnel grading: directional, market-adjusted, due horizons only, no look-ahead', () => {
  // AAA rises 0.1 %/min, the market (40 fillers) rises 0.02 %/min
  const snaps = makeSnaps({
    from: '10:00',
    to: '15:30',
    drift: 0.02,
    named: { AAA: i => 100 * (1 + 0.001 * i), BBB: i => 100 * (1 - 0.001 * i) },
    side: { AAA: i => (i === 0 ? 'BULL' : null), BBB: i => (i === 0 ? 'BEAR' : null) },
  });
  const idx = buildIndex(snaps);
  const [sa, sb] = ['AAA', 'BBB'].map(sym => {
    const s = extractSignals(snaps).find(x => x.symbol === sym);
    return { ...s, res: {}, status: 'PENDING' };
  });

  // 20 minutes in: only the 15 minute horizon is due
  let g = gradeFunnel(sa, idx, at('10:20'));
  assert.deepEqual(Object.keys(g.res), ['15']);
  assert.equal(g.res['15'].r, 1.5);
  assert.equal(g.res['15'].m, 0.286); // 40 fillers +0.3 %, AAA +1.5 %, BBB -1.5 %: the mean of 42
  assert.equal(g.status, 'PENDING');

  // a BEAR signal on a falling stock earns a positive directional return, excess = r - dir*m
  g = gradeFunnel(sb, idx, at('11:30'));
  assert.equal(g.res['60'].r, 6);
  assert.equal(g.res['60'].m, 1.143);
  const sum = summarizeHorizon([{ ...sb, res: g.res, session_date: DAY }], '60', { costPct: 0, minN: 1 });
  assert.equal(sum.avgExcess, 7.143); // 6 - (-1 * 1.143)

  // after the close the session result lands and the row is DONE
  g = gradeFunnel({ ...sa, res: gradeFunnel(sa, idx, at('11:30')).res }, idx, at('15:40'));
  assert.equal(g.status, 'DONE');
  assert.ok(g.res.close && g.res.close.r > 0);
});

test('a missing snapshot leaves the field empty instead of guessing', () => {
  const snaps = makeSnaps({ from: '10:00', minutes: 5, named: { AAA: () => 100 }, side: { AAA: i => (i === 0 ? 'BULL' : null) } });
  const idx = buildIndex(snaps);
  const sig = { ...extractSignals(snaps)[0], res: {}, status: 'PENDING' };
  const g = gradeFunnel(sig, idx, at('12:00')); // snapshots stop at 10:05
  assert.deepEqual(g.res, {});
  assert.equal(g.changed, false);
  // after the close an ungradeable row is flagged, not silently dropped
  assert.equal(gradeFunnel(sig, idx, at('16:00')).status, 'INCOMPLETE');
});

test('delivery intraday marks follow the 10:00 lock hour by hour', () => {
  const snaps = makeSnaps({ from: '09:30', to: '15:30', named: { XYZ: i => 200 * (1 + 0.0005 * i) } });
  const idx = buildIndex(snaps);
  const row = { symbol: 'XYZ', dir: 1, t0: at('10:00'), entry: 200 * (1 + 0.0005 * 30), session_date: DAY, res: {} };
  let g = gradeDeliveryIntraday(row, idx, at('11:05'));
  assert.deepEqual(Object.keys(g.res), ['11:00']);
  assert.equal(g.res['11:00'].r, 2.956); // 209 at 11:00 against the 203 entry at the 10:00 lock
  g = gradeDeliveryIntraday({ ...row, res: g.res }, idx, at('15:40'));
  assert.deepEqual(Object.keys(g.res).sort(), ['11:00', '12:00', '13:00', '14:00', '15:00', 'close'].sort());
});

test('verdicts: collecting, no edge after costs, unclear, edge?', () => {
  const mk = (n, r, m, day = d => d) =>
    Array.from({ length: n }, (_, i) => ({ dir: 1, session_date: `2026-12-${String(1 + (i % 8)).padStart(2, '0')}`, res: { '30': { r: typeof r === 'function' ? r(i) : r, m } } }));
  const opt = { costPct: 0.05, minN: 30, minDays: 5 };
  assert.equal(summarizeHorizon(mk(10, 0.5, 0), '30', opt).verdict, 'COLLECTING');
  // 60 trades, wins and losses mixed, average excess below the cost
  const flat = summarizeHorizon(mk(60, i => (i % 2 ? 0.04 : -0.04), 0), '30', opt);
  assert.equal(flat.verdict, 'NO EDGE');
  // consistently beating the market by a lot, over 8 sessions
  const strong = summarizeHorizon(mk(80, i => 0.3 + (i % 3) * 0.1, 0.05), '30', opt);
  assert.equal(strong.verdict, 'EDGE?');
  assert.ok(strong.netExcess > 0.2 && strong.beatCi[0] > 50);
  // same results but all in one session: not enough sessions to say more than unclear
  const oneDay = mk(80, i => 0.3 + (i % 3) * 0.1, 0.05).map(r => ({ ...r, session_date: '2026-12-01' }));
  assert.equal(summarizeHorizon(oneDay, '30', opt).verdict, 'UNCLEAR');
  // a market that rose is not skill: raw gain equal to the market's has zero excess
  const beta = summarizeHorizon(mk(60, 1, 1), '30', opt);
  assert.equal(beta.avgExcess, 0);
  assert.equal(beta.verdict, 'NO EDGE');
});

test('scorecard reports group by hour and by day and keep funnel and delivery apart', () => {
  const rows = [
    { model: 'FUNNEL_SIGNAL', dir: 1, side: 'BULL', session_date: DAY, t0: at('10:05'), status: 'DONE', features: { agree: 4, checks: 5, strength: 72 }, res: { '30': { r: 0.2, m: 0.1 }, close: { r: 0.4, m: 0.1 } } },
    { model: 'FUNNEL_SIGNAL', dir: -1, side: 'BEAR', session_date: DAY, t0: at('13:40'), status: 'DONE', features: { agree: 5, checks: 5, strength: 55 }, res: { '30': { r: -0.1, m: 0.2 } } },
    { model: 'DELIVERY', dir: 1, side: 'BULL', session_date: DAY, t0: at('10:00'), status: 'PENDING', features: { verdict: 'WATCH' }, res: { '11:00': { r: 0.3, m: 0.1 } } },
  ];
  const f = buildFunnelScorecard(rows);
  assert.equal(f.counts.total, 2);
  assert.deepEqual(f.byHour.map(h => h.key), ['10:00–11:00', '13:00–14:00']);
  assert.equal(f.byDay[0].key, DAY);
  assert.equal(f.overall['30'].n, 2);
  assert.equal(f.overall['30'].verdict, 'COLLECTING');
  const d = buildDeliveryScorecard(rows);
  assert.equal(d.counts.total, 1);
  assert.equal(d.overall['11:00'].n, 1);
  assert.equal(d.byVerdict[0].key, 'WATCH');
});

test('service end to end: snapshots in, signals extracted, graded, delivery pick marked, API shape', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-'));
  const store = new FlowStore(path.join(dir, 'flow.db'));
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const snaps = makeSnaps({
    from: '09:30',
    to: '15:30',
    drift: 0.01,
    named: { AAA: i => 100 * (1 + 0.0006 * i), XYZ: i => 200 * (1 + 0.0004 * i) },
    side: { AAA: i => (i >= 30 && i < 60 ? 'BULL' : null) },
  });
  for (const s of snaps) {
    store.insertFlowSnapshot(
      s.ts,
      DAY,
      s.stocks.map(x => [x.symbol, x.ltp, 0, x.ltp, 50, x.side, x.agree, x.checks, x.strength ?? 50, 0, 0])
    );
  }
  store.insertDeliveryPick({
    pick_date: DAY, symbol: 'XYZ', sector: 'X', locked_at: at('10:00'), score: 71, core_score: 80, verdict: 'WATCH',
    components: [], regime: null, entry: 200 * (1 + 0.0004 * 30), stop: 190, target: 230,
  });

  let now = at('11:20');
  const svc = new ScorecardService({ store, now: () => now, getConfig: () => ({ minAgree: 4 }) });
  const out = svc.run(now);
  assert.ok(out.funnelNew >= 1, 'AAA signal extracted');
  assert.equal(out.deliveryNew, 1);
  let rows = store.listScorecardRows('0000-00-00');
  const sig = rows.find(r => r.model === 'FUNNEL_SIGNAL' && r.symbol === 'AAA');
  assert.ok(sig && sig.res['15'] && sig.res['30'], 'due horizons graded, 60 not yet');
  assert.ok(sig.res['15'].r > 0);
  const dp = rows.find(r => r.model === 'DELIVERY');
  assert.ok(dp.res['11:00'], 'delivery marked at 11:00');

  // run again with nothing new due: idempotent (no duplicate rows)
  const n0 = rows.length;
  svc.run(now);
  assert.equal(store.listScorecardRows('0000-00-00').length, n0);

  // after the close everything intraday is final
  now = at('15:45');
  svc.run(now);
  rows = store.listScorecardRows('0000-00-00');
  assert.equal(rows.find(r => r.model === 'FUNNEL_SIGNAL').status, 'DONE');
  assert.ok(rows.find(r => r.model === 'DELIVERY').res.close);

  const api = svc.getScorecard({ days: 30 });
  assert.equal(api.funnel.counts.total, rows.filter(r => r.model === 'FUNNEL_SIGNAL').length);
  assert.equal(api.delivery.counts.total, 1);
  assert.ok(api.status.snapshotsToday.count > 0); // "today" follows the service clock
  assert.ok(Array.isArray(api.recentFunnel) && api.recentDelivery.length === 1);
});

test('service tick: runs once at start, every 10 min in session, hourly after the close only while pending', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-'));
  const store = new FlowStore(path.join(dir, 'flow.db'));
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let now = at('10:00');
  const svc = new ScorecardService({ store, now: () => now });
  assert.equal(svc.tick(now), true); // start-up catch-up
  assert.equal(svc.tick(now + 3 * MIN), false);
  assert.equal(svc.tick(now + 11 * MIN), true);
  now = at('16:30');
  svc.lastRunAt = at('15:00');
  assert.equal(svc.tick(now), false); // nothing pending: stay quiet
  store.insertScorecardRow({ model: 'FUNNEL_SIGNAL', symbol: 'AAA', side: 'BULL', dir: 1, session_date: DAY, t0: at('10:00'), entry: 100, features: {} });
  assert.equal(svc.tick(now), true);
  const off = new ScorecardService({ store, enabled: false });
  assert.equal(off.tick(now), false);
});
