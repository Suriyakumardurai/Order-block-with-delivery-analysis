'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { MLP, makeRng } = require('../src/agent/nn');
const { PrioritizedReplay } = require('../src/agent/replay');
const { buyCharges, sellCharges } = require('../src/agent/costs');
const { buildDataset, weekKey } = require('../src/agent/dataset');
const { Agent, ACTIONS, INDEX_ACTION, HOLD_ACTION, INDEX_SYM, START_CASH, spearman } = require('../src/agent/agent');
const { Population, MarketEnv, probit } = require('../src/agent/population');
const { buildSummary } = require('../src/agent/summary');
const { AgentService } = require('../src/service/agent-service');

/* ------------------------------------------------------------------ synthetic NSE history */

function weekdays(from, n) {
  const out = [];
  let t = Date.parse(`${from}T12:00:00Z`);
  while (out.length < n) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    t += 86400000;
  }
  return out;
}

/**
 * Writes bhav files for `nSym` stocks over `nDays` sessions. Stock S0 splits 1:2 on session `splitAt`
 * (raw prices halve, NSE's PREVCLOSE is the adjusted previous close).
 */
function makeHistory(dir, { nSym = 24, nDays = 420, seed = 7, splitAt = 300, mutateFrom = null } = {}) {
  const rng = makeRng(seed);
  const days = weekdays('2020-01-01', nDays);
  fs.mkdirSync(path.join(dir, 'nse', 'bhav'), { recursive: true });
  const px = Array.from({ length: nSym }, (_, k) => 100 + k * 13);
  const drift = Array.from({ length: nSym }, (_, k) => (k % 3 === 0 ? 0.002 : k % 3 === 1 ? -0.001 : 0));
  const mrng = makeRng(seed + 99);
  days.forEach((day, t) => {
    const rows = {};
    for (let k = 0; k < nSym; k++) {
      let prev = px[k];
      if (k === 0 && t === splitAt) {
        px[k] /= 2;
        prev = px[k];
      }
      let r = drift[k] + rng.normal() * 0.018;
      if (mutateFrom != null && t >= mutateFrom) r += mrng.normal() * 0.05; // a different future
      const o = prev * (1 + rng.normal() * 0.004);
      const c = prev * (1 + r);
      px[k] = c;
      const h = Math.max(o, c) * 1.005;
      const l = Math.min(o, c) * 0.995;
      const vol = 100000 + Math.floor(rng() * 50000);
      const dp = 30 + rng() * 40;
      rows[`S${k}`] = [+o.toFixed(2), +h.toFixed(2), +l.toFixed(2), +c.toFixed(2), +prev.toFixed(2), vol, Math.floor((vol * dp) / 100), +dp.toFixed(2)];
    }
    fs.writeFileSync(path.join(dir, 'nse', 'bhav', `${day}.json`), JSON.stringify({ day, rows }));
  });
  return days;
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-test-'));
}

const SMALL = [
  { id: 'A', name: 'A', seed: 1, hyper: { hidden: [8, 4], batches: 1, batchSize: 64 } },
  { id: 'B', name: 'B', seed: 2, hyper: { hidden: [8, 4], batches: 1, batchSize: 64, lambda: 2 } },
];

/* ------------------------------------------------------------------ neural network */

test('MLP backprop matches a numerical gradient', () => {
  const net = new MLP([3, 5, 4, 2], { seed: 3, lr: 0, weightDecay: 0, clip: 1e9 });
  const X = Float64Array.from([0.3, -0.7, 1.2, -0.1, 0.4, 0.9]);
  const n = 2;
  const T = [0.5, -0.2, 0.1, 0.3];
  const loss = () => {
    const o = net.predict(X, n);
    let s = 0;
    for (let i = 0; i < o.length; i++) s += 0.5 * (o[i] - T[i]) ** 2;
    return s;
  };
  // analytic gradient of W[0][2] via a zero-lr backward pass (Adam would move it; use lr 0 and read m)
  const { out, acts } = net.forward(X, n);
  const dOut = Float64Array.from(out, (v, i) => v - T[i]);
  const w = net.W[0];
  const idx = 2;
  const orig = w[idx];
  const eps = 1e-6;
  w[idx] = orig + eps;
  const lp = loss();
  w[idx] = orig - eps;
  const lm = loss();
  w[idx] = orig;
  const num = (lp - lm) / (2 * eps);
  net.backward(acts, dOut, n);
  // with beta1 = 0.9 the first moment is 0.1 × gradient
  const analytic = net.mW[0][idx] / 0.1;
  assert.ok(Math.abs(num - analytic) < 1e-5, `numerical ${num} vs analytic ${analytic}`);
});

test('MLP learns a simple regression (loss falls)', () => {
  const rng = makeRng(5);
  const net = new MLP([2, 16, 1], { seed: 1, lr: 0.01 });
  const n = 128;
  const X = new Float64Array(n * 2);
  const Y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    X[i * 2] = rng() * 2 - 1;
    X[i * 2 + 1] = rng() * 2 - 1;
    Y[i] = X[i * 2] * X[i * 2 + 1] * 2;
  }
  const mse = () => {
    const o = net.predict(X, n);
    return o.reduce((s, v, i) => s + (v - Y[i]) ** 2, 0) / n;
  };
  const before = mse();
  for (let e = 0; e < 600; e++) {
    const { out, acts } = net.forward(X, n);
    net.backward(acts, Float64Array.from(out, (v, i) => (2 * (v - Y[i])) / n), n);
  }
  const after = mse();
  assert.ok(after < before * 0.3, `mse ${before} → ${after}`);
  const copy = MLP.fromJSON(JSON.parse(JSON.stringify(net.toJSON())));
  assert.ok(Math.abs(copy.predict(X, 1)[0] - net.predict(X, 1)[0]) < 1e-6);
});

/* ------------------------------------------------------------------ replay memory */

test('prioritised replay samples big mistakes more often and survives a save', () => {
  const rp = new PrioritizedReplay(1024, { alpha: 1, eps: 0 });
  for (let i = 0; i < 100; i++) rp.add(1, i, i === 7 ? 10 : 0.1);
  const rng = makeRng(2);
  let hits = 0;
  for (let k = 0; k < 50; k++) {
    const s = rp.sample(32, rng);
    hits += [...s.row].filter(r => r === 7).length;
  }
  // item 7 holds 10 / (10 + 9.9) ≈ 50 % of the priority mass
  assert.ok(hits > 600, `big mistake sampled ${hits} / 1600`);
  const back = PrioritizedReplay.fromJSON(JSON.parse(JSON.stringify(rp.toJSON())));
  assert.equal(back.size, 100);
  assert.ok(Math.abs(back.tree.total() - rp.tree.total()) < 1e-3);
});

/* ------------------------------------------------------------------ charges */

test('delivery charges include STT both ways and the DP charge on sells', () => {
  const b = buyCharges(10000);
  const s = sellCharges(10000);
  assert.ok(b > 11 && b < 12, `buy ${b}`); // 0.1 % STT + 0.015 % stamp + fees
  assert.ok(s > 31 && s < 33, `sell ${s}`); // 0.1 % STT + fees + ₹21.83 DP
  assert.equal(buyCharges(0), 0);
});

test('spearman rank correlation', () => {
  assert.equal(spearman([1, 2, 3, 4, 5], [10, 20, 30, 40, 50]), 1);
  assert.equal(spearman([1, 2, 3, 4, 5], [5, 4, 3, 2, 1]), -1);
});

/* ------------------------------------------------------------------ dataset: no lookahead */

test('weekKey groups sessions by ISO week (Monday)', () => {
  assert.equal(weekKey('2026-12-28'), '2026-12-28'); // Monday
  assert.equal(weekKey('2027-01-01'), '2026-12-28'); // Friday
  assert.equal(weekKey('2026-12-27'), '2026-12-21'); // Sunday
});

test('features never use the future: changing later sessions leaves earlier weeks identical', () => {
  const a = tmpDir();
  const b = tmpDir();
  makeHistory(a, { nDays: 400 });
  makeHistory(b, { nDays: 400, mutateFrom: 320 });
  const da = buildDataset(a);
  const db = buildDataset(b);
  assert.equal(da.weeks.length, db.weeks.length);
  let compared = 0;
  for (let i = 0; i < da.weeks.length; i++) {
    const wa = da.weeks[i];
    // the decision session index: weeks whose decision is before the mutation must be identical
    if (wa.decisionDay >= weekdays('2020-01-01', 400)[320]) break;
    assert.deepEqual(Array.from(wa.X), Array.from(db.weeks[i].X), `week ${wa.key} features changed`);
    compared++;
  }
  assert.ok(compared > 40, `compared ${compared} weeks`);
});

test('labels are next-Monday-open → following-Monday-open and splits do not look like crashes', () => {
  const dir = tmpDir();
  makeHistory(dir, { nDays: 420, splitAt: 300 });
  const ds = buildDataset(dir);
  for (let i = 0; i < ds.weeks.length; i++) {
    const w = ds.weeks[i];
    if (!ds.labels[i]) continue;
    assert.ok(w.entryDay > w.decisionDay);
    assert.ok(w.exitDay > w.entryDay);
    assert.equal(new Date(`${w.entryDay}T12:00:00Z`).getUTCDay(), 1);
    const y = ds.labels[i].y[w.syms.indexOf('S0')];
    if (Number.isFinite(y)) assert.ok(Math.abs(y) < 0.35, `S0 week ${w.key} label ${y} (split leaked?)`);
  }
  // the last weeks have no answer yet
  assert.equal(ds.labels[ds.labels.length - 1], null);
});

/* ------------------------------------------------------------------ environment + agent */

test('the environment refuses to reveal a week before the agent decided it', () => {
  const dir = tmpDir();
  makeHistory(dir, { nDays: 200 });
  const env = new MarketEnv(buildDataset(dir));
  assert.throws(() => env.reveal('A', 3), /lookahead blocked/);
  env.commit('A', 3);
  assert.doesNotThrow(() => env.reveal('A', 3));
  assert.throws(() => env.reveal('B', 3), /lookahead blocked/);
});

test('going bust ends the generation, recharges ₹10,000 and buys whole shares at the open', () => {
  const a = new Agent({ id: 'X', seed: 1, F: 4 });
  a.startGeneration(0, '2020-01-06');
  const obs0 = { syms: ['AAA', 'BBB'], entryOpen: Float64Array.from([100, 50]), entryDay: '2020-01-06' };
  a.pending.set(0, { a: 2, rows: [0, 1], s: new Float64Array(16), preds: Float64Array.from([1, 0.5]), upP: Float64Array.from([0.6, 0.5]) });
  a.log.push({ i: 0, picks: [] });
  const e0 = a.execute(0, obs0, null);
  assert.equal(e0.bust, false);
  assert.equal(a.wallet.pos.get('AAA').shares, 49); // ₹5,000 slot / (₹100 × 1.0013)
  assert.ok(a.wallet.cash >= 0);
  // a week later both stocks fell 60 %
  const obs1 = { syms: ['AAA', 'BBB'], entryOpen: Float64Array.from([40, 20]), entryDay: '2020-01-13' };
  a.pending.set(1, { a: 0, rows: [], s: new Float64Array(16), preds: new Float64Array(2), upP: new Float64Array(2) });
  a.log.push({ i: 1, picks: [] });
  const e1 = a.execute(1, obs1, { obs: obs0, label: { y: Float32Array.from([-0.6, -0.6]), mkt: -0.6 } });
  assert.equal(e1.bust, true);
  assert.equal(a.gens.length, 1);
  assert.equal(a.gens[0].reason, 'bust');
  assert.equal(a.gen.n, 2);
  assert.equal(Math.round(a.value()), START_CASH);
  assert.ok(e1.weekRet < -0.5);
});

/* ------------------------------------------------------------------ population */

test('a population lives through history, learns, and resumes exactly from a checkpoint', () => {
  const dir = tmpDir();
  makeHistory(dir, { nDays: 420 });
  const ds = buildDataset(dir);
  const pop = new Population(ds, { members: SMALL });
  const half = Math.floor(ds.weeks.length / 2);
  for (let k = 0; k < half; k++) pop.step();
  assert.ok(pop.agents.every(a => a.stock.updates > 0), 'stock brains were trained');
  assert.ok(pop.agents.every(a => a.money.updates > 0), 'money brains were trained');
  assert.ok(pop.followChamp.rets.length > 10);

  const saved = JSON.parse(JSON.stringify(pop.toJSON()));
  const resumed = Population.fromJSON(saved, ds);
  assert.ok(resumed, 'checkpoint accepted');
  pop.step();
  resumed.step();
  const last = p => p.agents.map(a => a.log[a.log.length - 1]);
  assert.deepEqual(last(resumed).map(e => [e.action, e.picks.map(p => p.sym)]), last(pop).map(e => [e.action, e.picks.map(p => p.sym)]));

  while (pop.next < pop.steppable()) pop.step();
  const s = buildSummary(pop, { phase: 'live' });
  assert.equal(s.ok, true);
  assert.ok(s.follow.weeks > 20);
  assert.ok(s.curve.length > 10);
  assert.equal(s.live.length, SMALL.length + 1); // the Council + every member
  assert.equal(s.live[0].main, true);
  // the Council trades every week on the members' average and never trains a brain of its own
  assert.ok(pop.councilRets.length > 20);
  assert.equal(pop.council.stock.updates, 0);
  assert.equal(pop.council.eps, 0);
  assert.ok(pop.council.log.some(e => e.ic != null));
  assert.equal(s.follow.weeks, pop.councilRets.length);
  assert.ok(ACTIONS.map(a => a.label).includes(s.live[0].action));
  // every logged result belongs to a decision made earlier
  for (const a of pop.agents) for (const e of a.log) if (e.weekRet != null) assert.ok(e.vStart != null);
});

test('an unfinished week is not decided until it is over', () => {
  const dir = tmpDir();
  const days = makeHistory(dir, { nDays: 201 }); // ends on a Wednesday
  const ds = buildDataset(dir);
  const pop = new Population(ds, { members: SMALL });
  const lastDay = days[days.length - 1];
  assert.equal(new Date(`${lastDay}T12:00:00Z`).getUTCDay(), 3);
  assert.equal(pop.steppable(lastDay), ds.weeks.length - 1);
  // by Saturday that week is final
  const sat = new Date(Date.parse(`${lastDay}T12:00:00Z`) + 3 * 86400000).toISOString().slice(0, 10);
  assert.equal(pop.steppable(sat), ds.weeks.length);
});

test('agent service reports disabled when switched off', () => {
  const svc = new AgentService({ dataDir: tmpDir(), enabled: false });
  assert.equal(svc.getSnapshot().enabled, false);
});

/* ------------------------------------------------------------------ v2: rank head, ETF, turnover */

test('rank target: probit of the finishing percentile, best stock highest', () => {
  assert.ok(Math.abs(probit(0.5)) < 1e-9);
  assert.ok(Math.abs(probit(0.975) - 1.959964) < 1e-5);
  assert.ok(Math.abs(probit(0.01) + probit(0.99)) < 1e-9);
  const dir = tmpDir();
  makeHistory(dir, { nDays: 200 });
  const ds = buildDataset(dir);
  const pop = new Population(ds, { members: SMALL });
  const wk = ds.labels.findIndex(Boolean);
  const t = pop.rankTarget(wk);
  const y = ds.labels[wk].y;
  const rows = Array.from(y.keys()).filter(r => Number.isFinite(y[r])).sort((a, b) => y[a] - y[b]);
  for (let k = 1; k < rows.length; k++) assert.ok(t[rows[k]] > t[rows[k - 1]]);
  assert.ok(Math.abs(t[rows[0]] + t[rows[rows.length - 1]]) < 1e-5);
});

function tinyObs(hasIndex) {
  return {
    n: 6,
    syms: ['A0', 'A1', 'A2', 'A3', 'A4', 'A5'],
    close: Float64Array.from([100, 100, 100, 100, 100, 100]),
    entryOpen: Float64Array.from([100, 100, 100, 100, 100, 100]),
    market: { r5: 0, r20: 0, vsSma50: 0, vol20: 0.01, breadth: 0.5 },
    hasIndex,
    decisionDay: '2020-01-03',
    entryDay: '2020-01-06',
    exitDay: '2020-01-13',
  };
}

test('the NIFTY ETF action is never taken when there is no index price', () => {
  const a = new Agent({ id: 'X', seed: 3, F: 4 });
  a.startGeneration(0, '2020-01-03');
  const Xn = new Float32Array(6 * 4).map((_, k) => Math.sin(k));
  const seen = new Set();
  for (let i = 0; i < 300; i++) {
    a.eps = 1;
    seen.add(a.decide(i, tinyObs(false), Xn).a);
  }
  assert.ok(!seen.has(INDEX_ACTION));
  assert.ok(seen.size >= 5);
  let took = false;
  for (let i = 300; i < 600 && !took; i++) {
    a.eps = 1;
    took = a.decide(i, tinyObs(true), Xn).a === INDEX_ACTION;
  }
  assert.ok(took, 'it can explore the ETF when the index exists');
});

test('the NIFTY ETF position moves with the index and pays ETF charges', () => {
  const a = new Agent({ id: 'X', seed: 1, F: 4 });
  a.startGeneration(0, '2020-01-06');
  const obs0 = tinyObs(true);
  a.pending.set(0, { a: INDEX_ACTION, rows: [], s: new Float64Array(16), preds: new Float64Array(6), upP: new Float64Array(6), score: new Float64Array(6) });
  a.log.push({ i: 0, picks: [] });
  a.execute(0, obs0, null);
  assert.ok(a.wallet.pos.has(INDEX_SYM));
  assert.ok(START_CASH - a.value() < 5, 'buying the ETF costs a couple of rupees, not ₹12');
  a.pending.set(1, { a: INDEX_ACTION, rows: [], s: new Float64Array(16), preds: new Float64Array(6), upP: new Float64Array(6), score: new Float64Array(6) });
  a.log.push({ i: 1, picks: [] });
  const e1 = a.execute(1, obs0, { obs: obs0, label: { y: new Float32Array(6), mkt: 0, nifty: 0.02 } });
  assert.ok(Math.abs(e1.weekRet - 0.02) < 0.001);
  assert.equal(e1.costs, 0, 'held ETF is not sold and rebought');
});

test('turnover control: a held stock is kept while it stays near the top', () => {
  const a = new Agent({ id: 'X', seed: 1, F: 4 });
  const syms = Array.from({ length: 10 }, (_, k) => 'A' + k);
  const obs = { ...tinyObs(false), n: 10, syms, close: new Float64Array(10).fill(100), entryOpen: new Float64Array(10).fill(100) };
  const score = Float64Array.from(syms.map((_, k) => 10 - k)); // A0 best … A9 worst
  // Top 2 (k = 2): band = 2·2 + 3 = 7 → a held stock ranked 1..7 stays
  assert.deepEqual(a.choosePicks(obs, score, 2, 10000, false, new Set(['A6'])).rows, [6, 0]);
  assert.deepEqual(a.choosePicks(obs, score, 2, 10000, false, new Set(['A7'])).rows, [0, 1]);
});

test('hold: no trades, no charges, the same positions', () => {
  const a = new Agent({ id: 'X', seed: 1, F: 4 });
  const obs = tinyObs(false);
  const w = { cash: 500, pos: new Map([['A3', { value: 4000 }], ['A5', { value: 5000 }]]) };
  const pick = a.choosePicks(obs, new Float64Array(6), HOLD_ACTION, 9500, false, new Set(w.pos.keys()));
  assert.deepEqual(pick.rows, [3, 5]);
  const rb = a.rebalance(w, obs, HOLD_ACTION, pick.rows);
  assert.equal(rb.costs, 0);
  assert.equal(w.cash, 500);
  assert.equal(w.pos.size, 2);
  // switching to Top 2 from the same wallet sells one or both and pays for it
  const w2 = { cash: 500, pos: new Map([['A3', { value: 4000 }], ['A5', { value: 5000 }]]) };
  const rb2 = a.rebalance(w2, obs, 2, [0, 1]);
  assert.ok(rb2.costs > 2 * 21.83);
  assert.deepEqual([...w2.pos.keys()].sort(), ['A0', 'A1']);
});

/* ------------------------------------------------------------------ v4: 4-week rank, profit-taking */

test('the 4-week rank is never used before all four weeks are revealed', () => {
  const dir = tmpDir();
  makeHistory(dir, { nDays: 260 });
  const ds = buildDataset(dir);
  const pop = new Population(ds, { members: SMALL });
  for (let k = 0; k < 30; k++) pop.step();
  const j = pop.revealedUpTo;
  assert.equal(j, 27);
  assert.throws(() => pop.rank4Target(j - 2), /lookahead blocked/);
  assert.doesNotThrow(() => pop.rank4Target(j - 3));
  const a = pop.agents[0];
  assert.equal(a.labelOf(j - 2, 0).rk4, null);
  assert.ok(Number.isFinite(a.labelOf(j - 3, 0).rk4));
  // the 4-week rank orders stocks by their compounded 4-week return
  const t = pop.rank4Target(5);
  const g = ds.weeks[5].syms.map((sym, r) => {
    let v = 1;
    for (let h = 0; h < 4; h++) v *= 1 + ds.labels[5 + h].y[ds.weeks[5 + h].syms.indexOf(sym)];
    return [v, t[r]];
  }).filter(x => Number.isFinite(x[0])).sort((x, y) => x[0] - y[0]);
  for (let k = 1; k < g.length; k++) assert.ok(g[k][1] > g[k - 1][1]);
});

test('profit above ₹20,000 is banked and the wallet goes back to ₹10,000', () => {
  const a = new Agent({ id: 'X', seed: 1, F: 4 });
  a.startGeneration(0, '2020-01-06');
  const obs = tinyObs(false);
  const P = () => ({ a: 2, rows: [0, 1], s: new Float64Array(16), preds: new Float64Array(6), upP: new Float64Array(6), score: new Float64Array(6) });
  a.pending.set(0, P());
  a.log.push({ i: 0, picks: [] });
  a.execute(0, obs, null);
  a.pending.set(1, P());
  a.log.push({ i: 1, picks: [] });
  // both stocks gained 120 %
  const e1 = a.execute(1, obs, { obs, label: { y: Float32Array.from([1.2, 1.2, 0, 0, 0, 0]), mkt: 0.4 } });
  assert.ok(e1.weekRet > 1.1);
  assert.ok(e1.skim > 9000 && a.banked === e1.skim);
  assert.ok(a.value() <= START_CASH + 1);
  assert.ok(e1.vPre > START_CASH, 'the next week is measured from ₹10,000 plus the cash-out charges');
  assert.equal(a.gens.length, 0, 'a skim is not a new generation');
});

test('a checkpoint is refused on a different price history', () => {
  const dir = tmpDir();
  makeHistory(dir, { nDays: 260 });
  const ds = buildDataset(dir);
  const pop = new Population(ds, { members: SMALL });
  for (let k = 0; k < 20; k++) pop.step();
  const saved = JSON.parse(JSON.stringify(pop.toJSON()));
  assert.ok(Population.fromJSON(saved, ds));
  const dir2 = tmpDir();
  makeHistory(dir2, { nDays: 260, seed: 8 }); // same dates and stocks, different prices
  assert.equal(Population.fromJSON(saved, buildDataset(dir2)), null);
});

test('advice for my own wallet: whole shares within my cash, nothing learned, small-wallet warning', () => {
  const dir = tmpDir();
  makeHistory(dir, { nDays: 300 });
  const ds = buildDataset(dir);
  const pop = new Population(ds, { members: SMALL });
  while (pop.next < pop.steppable()) pop.step();
  const before = JSON.stringify(pop.toJSON());
  const sym = ds.weeks[pop.next - 1].syms[0];
  const adv = pop.advise({ cash: 8000, holdings: [{ sym, qty: 10 }, { sym: 'NOTINLIST', qty: 5 }] });
  assert.equal(adv.ok, true);
  assert.equal(JSON.stringify(pop.toJSON()), before, 'asking for advice changes nothing');
  assert.ok(ACTIONS.map(a => a.label).includes(adv.action));
  const spent = adv.orders.filter(o => o.side === 'BUY').reduce((s, o) => s + o.value + o.charges, 0);
  const freed = adv.orders.filter(o => o.side === 'SELL').reduce((s, o) => s + o.value - o.charges, 0);
  assert.ok(spent <= 8000 + freed + 1, `spent ${spent} with ₹8,000 + ${freed}`);
  for (const o of adv.orders) if (o.side === 'BUY' && o.sym !== 'NIFTYBEES') assert.ok(Number.isInteger(o.shares) && o.shares >= 1);
  assert.ok(adv.warnings.some(w => w.includes('NOTINLIST')));
  // a typed price is used for the share count
  const px = 123.45;
  const adv2 = pop.advise({ cash: 3000, prices: Object.fromEntries(ds.weeks[pop.next - 1].syms.map(x => [x, px])) });
  for (const o of adv2.orders) if (o.side === 'BUY' && o.sym !== 'NIFTYBEES') assert.equal(o.px, px);
  assert.ok(adv2.warnings.some(w => w.includes('trained on wallets')));
  // every BUY / KEEP comes with an emergency stop below and a take-profit above the price, and a hold-until date
  for (const o of adv.orders.concat(adv2.orders)) {
    if (o.side === 'BUY' || o.side === 'KEEP') {
      assert.ok(o.stop < o.px && o.target > o.px, `${o.sym} levels`);
      assert.ok(o.holdUntil > adv.decisionDay);
      assert.ok(typeof o.why === 'string' && o.why.length > 10);
    }
  }
  assert.ok(typeof adv.headline === 'string' && adv.headline.length > 5);
});

test('with nothing held, "Hold" is never chosen (it would only be cash under another name)', () => {
  const a = new Agent({ id: 'X', seed: 5, F: 4 });
  a.startGeneration(0, '2020-01-03');
  const Xn = new Float32Array(6 * 4).map((_, k) => Math.cos(k));
  for (let i = 0; i < 300; i++) {
    a.eps = i % 2 ? 1 : 0;
    assert.notEqual(a.decide(i, tinyObs(true), Xn).a, HOLD_ACTION);
  }
  a.wallet.pos.set('A1', { value: 5000 });
  let held = false;
  for (let i = 300; i < 600 && !held; i++) {
    a.eps = 1;
    held = a.decide(i, tinyObs(true), Xn).a === HOLD_ACTION;
  }
  assert.ok(held, 'with a position, Hold is possible');
});


/* ------------------------------------------------------------------ paper account */

function paperWorld() {
  const dir = tmpDir();
  const days = makeHistory(dir, { nDays: 330 });
  const dow = d => new Date(`${d}T12:00:00Z`).getUTCDay();
  let cut = 200;
  while (dow(days[cut]) !== 5) cut++;
  const until = days[cut];
  const sat = new Date(Date.parse(`${until}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
  const ds1 = buildDataset(dir, { until });
  const pop = new Population(ds1, { members: SMALL });
  while (pop.next < pop.steppable(sat)) pop.step();
  return { dir, days, until, sat, ds1, pop };
}

test('paper account: the user\'s money, the real next open, whole shares, no recharge', () => {
  const { dir, sat, pop } = paperWorld();
  const councilBefore = JSON.stringify(pop.council.toJSON());
  const p = pop.startPaper(8000, sat);
  assert.equal(p.status, 'running');
  assert.equal(p.agent.hyper.startCapital, 8000);
  assert.equal(Math.round(p.agent.value()), 8000);
  assert.equal(JSON.stringify(pop.council.toJSON()), councilBefore, 'starting a paper account never touches the Council');
  assert.equal(pop.paperAdvance(), false, 'the entry open is not in the data yet');
  // Monday's file arrives
  pop.setDataset(buildDataset(dir));
  assert.equal(pop.paperAdvance(), true);
  const a = p.agent;
  assert.ok(a.value() < 8000 + 1 && a.value() > 7000, `value ${a.value()}`);
  for (const h of a.wallet.pos.values()) assert.ok(h.shares == null || Number.isInteger(h.shares));
  assert.ok(a.wallet.cash >= 0);
  // it keeps living week by week with the real market: never recharged, never skimmed
  while (pop.next < pop.steppable('2099-01-01')) pop.step();
  assert.ok(pop.paper.agent.log.filter(e => e.vStart).length > 10);
  assert.equal(a.gens.length, 0);
  assert.equal(a.banked, 0);
  assert.ok(a.value() > 0);
});

test('paper account: waits for the next decision when the entry open already passed, and survives a restart', () => {
  const { dir, days, ds1, pop } = paperWorld();
  pop.setDataset(buildDataset(dir)); // Monday and later are in the data now
  const late = days[days.length - 1];
  const p = pop.startPaper(5000, late);
  assert.equal(p.status, 'waiting');
  assert.equal(pop.paperAdvance(), false);
  while (pop.next < pop.steppable('2099-01-01')) pop.step();
  assert.equal(pop.paper.status, 'running');
  assert.ok(pop.paper.agent.log.some(e => e.vStart));
  // restart: the account is restored exactly from its own file
  const saved = JSON.parse(JSON.stringify(pop.paper.toJSON()));
  const pop2 = Population.fromJSON(JSON.parse(JSON.stringify(pop.toJSON())), buildDataset(dir));
  assert.equal(pop2.paper, null, 'the shipped brain never contains a paper account');
  pop2.restorePaper(saved);
  assert.equal(Math.round(pop2.paper.agent.value()), Math.round(pop.paper.agent.value()));
  assert.equal(pop2.paper.nextExec, pop.paper.nextExec);
});

test('paper summary: plan before the open, holdings and weekly results after, no paper in the seed', () => {
  const { dir, sat, pop } = paperWorld();
  assert.equal(buildSummary(pop, { phase: 'live' }).paper, null);
  pop.startPaper(12000, sat);
  const before = buildSummary(pop, { phase: 'live' }).paper;
  assert.equal(before.status, 'running');
  assert.equal(before.startCash, 12000);
  assert.ok(before.plan && before.plan.picks.length >= 0 && before.plan.action);
  assert.equal(before.holdings.length, 0);
  pop.setDataset(buildDataset(dir));
  pop.paperAdvance();
  while (pop.next < pop.steppable('2099-01-01')) pop.step();
  const after = buildSummary(pop, { phase: 'live' }).paper;
  assert.ok(after.weeksTraded > 5);
  assert.ok(after.weeks[0].entry && after.weeks[0].exit && Number.isFinite(after.weeks[0].ret));
  assert.ok(after.curve.length > 5 && after.curve.every(c => c.v > 0));
  assert.ok(after.valueAtOpen > 0 && Number.isFinite(after.pnlPct));
  assert.equal(JSON.parse(JSON.stringify(pop.toJSON())).paper, undefined, 'paper account is never serialised with the brains');
});
