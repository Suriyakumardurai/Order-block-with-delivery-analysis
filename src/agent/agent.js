'use strict';

/**
 * One learning trading agent ("a baby trader"). Two brains, both real neural networks trained by
 * gradient descent on what the market actually did:
 *
 *  STOCK BRAIN  (36 features → 4 outputs) for every F&O stock: next-week return relative to the
 *               market, the chance it beats the market, and two RANK scores: where it will finish among
 *               all stocks next week and over the next 4 weeks. Picks use the average of the two rank
 *               scores: ranks cannot be dragged around by a single +40 % week, and the 4-week rank is a
 *               steadier signal (multi-task learning). During training a little noise is added to the
 *               inputs so the brain learns patterns that survive noise instead of memorising history. After each week the market reveals
 *               the truth for every stock; the error is the feedback. A prioritised replay memory
 *               revisits the biggest mistakes most.
 *
 *  MONEY BRAIN  (16-number state → 7 actions): a Deep Q-Network (reinforcement learning). Each week it
 *               chooses: stay in cash, hold what it has (no trades), top 2 / 3 / 5, top 3 with half the
 *               money, or buy a NIFTY 50 ETF. Its state includes how much it is invested and how heavy
 *               the fixed ₹21.83 DP charge is for a wallet of its size. Reward = the wallet's real weekly change after charges, minus a penalty
 *               for deepening drawdowns, minus a large penalty for going bust. Target network, replay,
 *               counterfactual transitions, Double-DQN targets (one network picks the next action, the
 *               other values it, which stops it fooling itself with over-optimistic values), ε-greedy
 *               exploration that decays.
 *
 * Turnover control: a stock already held is kept while it stays in the top (2k + 3) of the ranking
 * instead of being sold the moment it slips out of the top k, because every sale costs STT and a
 * ₹21.83 DP charge.
 *
 * The wallet starts at ₹10,000. At ₹5,000 the agent goes bust: the generation ends, it is punished,
 * the wallet is recharged to ₹10,000 and a new generation begins. At ₹20,000 the profit is taken out
 * (banked) and the wallet goes back to ₹10,000, so it always trades a small wallet, where every
 * ₹21.83 DP charge hurts, instead of a wallet that has grown to lakhs.
 *
 * A "frozen" agent (the Council) has no brains of its own: it trades on the average of the other
 * agents' outputs and only keeps a wallet, a log and generations.
 */

const { MLP, makeRng } = require('./nn');
const { PrioritizedReplay } = require('./replay');
const { buyCharges, sellCharges, etfBuyCharges, etfSellCharges, DEFAULT_COSTS } = require('./costs');

const START_CASH = 10000;
const BUST_LEVEL = 5000;
const SKIM_LEVEL = 20000;
const S_DIM = 16;
const INDEX_SYM = 'NIFTY ETF';
const ACTIONS = [
  { k: 0, exp: 0, label: 'Stay in cash' },
  { k: 0, exp: 0, hold: true, label: 'Hold: no trades this week' },
  { k: 2, exp: 1, label: 'Top 2' },
  { k: 3, exp: 1, label: 'Top 3' },
  { k: 5, exp: 1, label: 'Top 5' },
  { k: 3, exp: 0.5, label: 'Top 3 · half money' },
  { k: 1, exp: 1, index: true, label: 'Buy NIFTY 50 ETF' },
];
const INDEX_ACTION = 6;
const HOLD_ACTION = 1;
const Y_SCALE = 10; // the return head predicts excess return in units of 10 %
const Y_CLIP = 0.25;

const clip = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const sigmoid = z => 1 / (1 + Math.exp(-z));

/** Spearman rank correlation of two equal-length arrays. */
function spearman(a, b) {
  const n = a.length;
  if (n < 5) return null;
  const rank = arr => {
    const idx = Array.from({ length: n }, (_, i) => i).sort((x, y) => arr[x] - arr[y]);
    const r = new Float64Array(n);
    idx.forEach((v, k) => (r[v] = k));
    return r;
  };
  const ra = rank(a);
  const rb = rank(b);
  const m = (n - 1) / 2;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    sab += (ra[i] - m) * (rb[i] - m);
    saa += (ra[i] - m) ** 2;
    sbb += (rb[i] - m) ** 2;
  }
  return saa && sbb ? sab / Math.sqrt(saa * sbb) : null;
}

const DEFAULT_HYPER = {
  lr: 1e-3, // stock brain learning rate
  mlr: 5e-4, // money brain learning rate
  hidden: [64, 32],
  lambda: 1.0, // drawdown penalty weight
  gamma: 0.8, // money brain discount: how much next weeks matter
  epsDecay: 0.985, // exploration shrinks by this factor every week
  epsMin: 0.05,
  batches: 8, // stock brain mini-batches per revealed week
  batchSize: 256,
  bustPenalty: 25,
  keepBand: 3, // a held stock is kept while ranked within 2k + keepBand …
  keepFrac: 0, // … or within this top fraction of all stocks (tested 0.2: no better once Hold exists)
  allowHold: true, // tested off: charges at a ₹10–20k wallet then ate 2× the wallet over 9 years
  inputNoise: 0.1, // std of the noise added to the (normalised) inputs while training
  rank4: true, // learn and use the 4-week rank too
  doubleDqn: true,
  skimAt: SKIM_LEVEL, // take profit out above this wallet value (Infinity = never)
  startCapital: START_CASH, // the wallet this agent starts with (and is recharged to)
  bustAt: BUST_LEVEL, // generation ends at or below this wallet value (negative = never)
  frozen: false, // the Council: no brains, trades on the members' average
};

class Agent {
  constructor({ id, name, seed = 1, F, hyper = {}, costs = DEFAULT_COSTS } = {}) {
    this.id = id;
    this.name = name || id;
    this.seed = seed;
    this.F = F;
    this.hyper = { ...DEFAULT_HYPER, ...hyper };
    this.costs = costs;
    this.rng = makeRng(seed * 7919 + 13);
    const h = this.hyper.hidden;
    this.stock = new MLP([F, h[0], h[1], 4], { seed: seed * 31 + 1, lr: this.hyper.lr, weightDecay: 1e-4 });
    this.money = new MLP([S_DIM, 32, ACTIONS.length], { seed: seed * 31 + 2, lr: this.hyper.mlr, weightDecay: 1e-4 });
    this.moneyTarget = this.money.clone();
    this.replay = new PrioritizedReplay(this.hyper.frozen ? 16 : 1 << 18);
    this.mReplay = []; // money transitions
    this.mReplayCap = 20000;
    this.eps = this.hyper.frozen ? 0 : 1.0;
    this.moneySteps = 0;
    this.stockSamples = 0;
    const cap = this.hyper.startCapital;
    this.wallet = { cash: cap, pos: new Map() }; // sym → { value, shares, px, since }
    this.vPre = cap; // value at the last execution, before rebalancing
    this.peak = cap;
    this.gen = null;
    this.gens = [];
    this.pending = new Map(); // decision index → decision awaiting its result
    this.log = []; // one entry per decision, filled in as results arrive
    this.recent = { ic: [], hit: [], wr: [] };
    this.follow = 1; // ₹1 compounded on every week's return, recharges ignored (the honest track record)
    this.followPeak = 1;
    this.followMaxDd = 0;
    this.lastExec = null;
    this.prevExec = null;
    this.banked = 0; // profit taken out at ₹20,000
    this.skims = 0;
  }

  /* ---------------------------------------------------------------- generations */

  startGeneration(weekIdx, day, inheritedFrom = null, note = null) {
    this.gen = {
      n: this.gens.length + 1,
      startWeek: weekIdx,
      startDay: day,
      endWeek: null,
      endDay: null,
      weeks: 0,
      peak: this.hyper.startCapital,
      end: null,
      rets: [],
      inheritedFrom,
      note,
      hyper: { lr: this.hyper.lr, lambda: this.hyper.lambda, gamma: this.hyper.gamma },
    };
    this.peak = this.hyper.startCapital;
  }

  endGeneration(weekIdx, day, value, reason) {
    const g = this.gen;
    if (!g) return null;
    g.endWeek = weekIdx;
    g.endDay = day;
    g.end = value;
    g.reason = reason;
    const done = this.summarizeGen(g);
    this.gens.push(done);
    this.gen = null;
    return done;
  }

  summarizeGen(g) {
    const r = g.rets;
    const n = r.length;
    const avg = n ? r.reduce((s, v) => s + v, 0) / n : 0;
    return {
      n: g.n,
      startWeek: g.startWeek,
      startDay: g.startDay,
      endWeek: g.endWeek,
      endDay: g.endDay,
      weeks: n,
      peak: Math.round(g.peak),
      end: g.end == null ? null : Math.round(g.end),
      avgWeekPct: n ? +(avg * 100).toFixed(3) : null,
      hitTargetPct: n ? +((100 * r.filter(v => v >= 0.015).length) / n).toFixed(1) : null,
      reason: g.reason || null,
      inheritedFrom: g.inheritedFrom,
      note: g.note,
      hyper: g.hyper,
    };
  }

  /* ---------------------------------------------------------------- deciding */

  stateVector(obs, preds) {
    const m = obs.market;
    const sorted = Array.from(preds).sort((a, b) => b - a);
    const top5 = sorted.slice(0, 5);
    const mean = preds.reduce((s, v) => s + v, 0) / preds.length;
    const sd = Math.sqrt(preds.reduce((s, v) => s + (v - mean) ** 2, 0) / preds.length);
    const avg = (a, d = 0) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : d);
    const V = this.vPre;
    const dd = this.peak > 0 ? 1 - V / this.peak : 0;
    const s = new Float64Array(S_DIM);
    s[0] = m.r5 * 20;
    s[1] = m.r20 * 10;
    s[2] = m.vsSma50 * 10;
    s[3] = (m.vol20 - 0.01) * 100;
    s[4] = m.breadth * 2;
    s[5] = (sorted[0] || 0) * 3;
    s[6] = avg(top5) * 3;
    s[7] = sd * 5;
    s[8] = avg(this.recent.ic.slice(-8)) * 5;
    s[9] = (avg(this.recent.hit.slice(-8), 0.5) - 0.5) * 2;
    s[10] = (avg(this.recent.wr.slice(-4)) * 100) / 3;
    s[11] = dd * 4;
    s[12] = clip(V / this.hyper.startCapital - 1, -0.5, 2); // relative to its own starting wallet
    s[13] = Math.min((this.gen?.rets.length || 0) / 52, 2);
    let inv = 0;
    for (const p of this.wallet.pos.values()) inv += p.value;
    s[14] = V > 0 ? (inv / V) * 2 - 1 : -1; // −1 all cash … +1 fully invested
    s[15] = V > 0 ? ((this.costs.dpPerSell * 3) / V) * 100 : 0; // DP for selling 3 stocks, % of wallet
    for (let i = 0; i < S_DIM; i++) s[i] = clip(Number.isFinite(s[i]) ? s[i] : 0, -5, 5);
    return s;
  }

  /** Stocks ranked by score, best first; a stock is affordable when one share fits in `alloc`. */
  rankAll(obs, score) {
    const out = Array.from({ length: obs.n }, (_, i) => i).filter(i => obs.close[i] > 0);
    out.sort((a, b) => score[b] - score[a]);
    return out;
  }

  /**
   * Picks for action `a`. Stocks already held stay while ranked within max(2k + keepBand, top
   * keepFrac of all stocks) (turnover
   * control); free slots are filled with the best affordable stocks not held.
   */
  choosePicks(obs, score, a, V, explore, held = null) {
    const act = ACTIONS[a];
    if (act.index) return { rows: [], index: true, explored: false };
    if (act.hold) {
      const rows = held ? obs.syms.map((sym, r) => (held.has(sym) ? r : -1)).filter(r => r >= 0) : [];
      return { rows, hold: true, explored: false };
    }
    if (!act.k) return { rows: [], explored: false };
    const alloc = (V * act.exp) / act.k;
    const ranked = this.rankAll(obs, score);
    const rows = [];
    if (held && held.size) {
      const band = Math.max(2 * act.k + this.hyper.keepBand, Math.floor((this.hyper.keepFrac || 0) * ranked.length));
      for (let q = 0; q < Math.min(band, ranked.length) && rows.length < act.k; q++) {
        if (held.has(obs.syms[ranked[q]])) rows.push(ranked[q]);
      }
    }
    const chosen = new Set(rows);
    const free = ranked.filter(r => !chosen.has(r) && obs.close[r] * 1.01 <= alloc);
    let explored = false;
    for (const r of free) {
      if (rows.length >= act.k) break;
      rows.push(r);
    }
    if (explore && rows.length && free.length > act.k) {
      // curiosity: swap the last new pick for a random stock from the top 40 it has not picked
      const pool = free.slice(act.k, Math.min(free.length, 40)).filter(r => !rows.includes(r));
      if (pool.length) {
        rows[rows.length - 1] = pool[this.rng.int(pool.length)];
        explored = true;
      }
    }
    return { rows, explored };
  }

  /** The stock brain's outputs for every stock this week. */
  think(obs, Xn) {
    const out = this.stock.predict(Xn, obs.n);
    const preds = new Float64Array(obs.n);
    const upP = new Float64Array(obs.n);
    const score = new Float64Array(obs.n);
    const use4 = this.hyper.rank4;
    for (let r = 0; r < obs.n; r++) {
      preds[r] = out[r * 4];
      upP[r] = sigmoid(out[r * 4 + 1]);
      score[r] = use4 ? 0.5 * (out[r * 4 + 2] + out[r * 4 + 3]) : out[r * 4 + 2];
    }
    const s = this.stateVector(obs, preds);
    const q = Array.from(this.money.predict(s, 1));
    return { preds, upP, score, s, q };
  }

  /**
   * Makes this week's decision from the observation only (no labels exist here).
   * @param {number} i      week index
   * @param {object} obs    the environment's observation
   * @param {Float64Array|null} Xn  normalised features (obs.n × F); null when `brain` is given
   * @param {object} o      { championAtTime, brain: precomputed {preds, upP, score, q} (the Council) }
   */
  decide(i, obs, Xn, { championAtTime = null, brain = null } = {}) {
    const b = brain || this.think(obs, Xn);
    const s = brain ? this.stateVector(obs, b.preds) : b.s;
    const q = b.q.slice();
    if (!obs.hasIndex) q[INDEX_ACTION] = -Infinity;
    // holding nothing, "Hold" is just cash under another name: it let the agents sit in cash for a
    // whole year without ever choosing to, so it is only a choice when something is held
    const canHold = this.hyper.allowHold && this.wallet.pos.size > 0;
    if (!canHold) q[HOLD_ACTION] = -Infinity;
    let a = 0;
    for (let k = 1; k < ACTIONS.length; k++) if (q[k] > q[a]) a = k;
    let explored = false;
    if (this.rng() < this.eps) {
      const allowed = ACTIONS.map((_, k) => k).filter(k => (obs.hasIndex || k !== INDEX_ACTION) && (canHold || k !== HOLD_ACTION));
      a = allowed[this.rng.int(allowed.length)];
      explored = true;
    }
    const held = new Set(this.wallet.pos.keys());
    const pick = this.choosePicks(obs, b.score, a, this.vPre, this.rng() < this.eps * 0.5, held);
    const decision = {
      i,
      a,
      q: q.map(v => (Number.isFinite(v) ? +v.toFixed(3) : null)),
      s,
      preds: b.preds,
      upP: b.upP,
      score: b.score,
      rows: pick.rows,
      explored: explored || pick.explored,
      eps: this.eps,
    };
    this.pending.set(i, decision);
    this.log.push({
      i,
      day: obs.decisionDay,
      entry: obs.entryDay,
      exit: obs.exitDay,
      gen: this.gen?.n || 1,
      action: a,
      explored: decision.explored,
      eps: +this.eps.toFixed(3),
      champion: championAtTime,
      picks: ACTIONS[a].index || (ACTIONS[a].hold && held.has(INDEX_SYM))
        ? [{ sym: INDEX_SYM, pred: null, up: null, px: null, kept: held.has(INDEX_SYM) }]
        : pick.rows.map(r => ({
            sym: obs.syms[r],
            pred: +((b.preds[r] / Y_SCALE) * 100).toFixed(2),
            up: +(b.upP[r] * 100).toFixed(0),
            px: obs.close[r],
            kept: held.has(obs.syms[r]),
          })),
      vStart: null,
      weekRet: null,
      ic: null,
      hit: null,
      bust: false,
    });
    if (this.log.length > 5000) this.log.splice(0, this.log.length - 5000);
    // exploration shrinks as the agent grows up
    this.eps = Math.max(this.hyper.frozen ? 0 : this.hyper.epsMin, this.eps * this.hyper.epsDecay);
    return decision;
  }

  logEntry(i) {
    for (let k = this.log.length - 1; k >= 0; k--) if (this.log[k].i === i) return this.log[k];
    return null;
  }

  /* ---------------------------------------------------------------- the wallet */

  value() {
    let v = this.wallet.cash;
    for (const p of this.wallet.pos.values()) v += p.value;
    return v;
  }

  sellCost(sym, value) {
    return sym === INDEX_SYM ? etfSellCharges(value, this.costs) : sellCharges(value, this.costs);
  }

  /**
   * Moves `wallet` ({cash, pos: Map sym → {value, shares, px, since}}) to action `a` with stock rows
   * `rows` at the opening prices of `obs`: sells what is not wanted (sell charges), buys whole shares
   * of the new names (buy charges). Used for real trades and for the "what if I had chosen another
   * action" lessons, so both follow exactly the same rules.
   */
  rebalance(wallet, obs, a, rows, i = null) {
    const act = ACTIONS[a];
    let costs = 0;
    const held = [];
    if (act.hold) {
      for (const [sym, p] of wallet.pos) held.push({ sym, value: p.value, shares: p.shares, px: p.px, kept: true });
      return { costs, held };
    }
    const targetSyms = new Set(act.index ? [INDEX_SYM] : rows.map(r => obs.syms[r]));
    for (const [sym, p] of [...wallet.pos]) {
      if (!targetSyms.has(sym)) {
        const c = this.sellCost(sym, p.value);
        wallet.cash += p.value - c;
        costs += c;
        wallet.pos.delete(sym);
      }
    }
    if (act.index) {
      if (wallet.pos.has(INDEX_SYM)) held.push({ sym: INDEX_SYM, value: wallet.pos.get(INDEX_SYM).value, kept: true });
      else if (wallet.cash > 100) {
        const val = wallet.cash / (1 + 0.0002);
        const c = etfBuyCharges(val, this.costs);
        wallet.cash -= val + c;
        costs += c;
        wallet.pos.set(INDEX_SYM, { value: val, shares: null, px: null, since: i });
        held.push({ sym: INDEX_SYM, value: val });
      }
      return { costs, held };
    }
    let V = wallet.cash;
    for (const p of wallet.pos.values()) V += p.value;
    const slot = act.k ? (V * act.exp) / act.k : 0;
    for (const r of rows) {
      const sym = obs.syms[r];
      if (wallet.pos.has(sym)) {
        const p = wallet.pos.get(sym);
        held.push({ sym, value: p.value, shares: p.shares, px: p.px, kept: true });
        continue;
      }
      const px = obs.entryOpen[r];
      if (!(px > 0)) continue; // not trading at the open
      const budget = Math.min(slot, wallet.cash);
      const shares = Math.floor(budget / (px * 1.0013));
      if (shares < 1) continue;
      const val = shares * px;
      const c = buyCharges(val, this.costs);
      if (val + c > wallet.cash) continue;
      wallet.cash -= val + c;
      costs += c;
      wallet.pos.set(sym, { value: val, shares, px, since: i });
      held.push({ sym, value: val, shares, px });
    }
    return { costs, held };
  }

  /**
   * Executes decision i at the next session's open.
   * @param {number} i
   * @param {object} obsI         observation of week i (entry prices)
   * @param {object|null} prev    { obs, label } of week i−1: moves held positions to this open
   */
  execute(i, obsI, prev) {
    // 1. the positions bought last week are worth what the market made of them
    let missing = 0;
    if (prev?.label && this.wallet.pos.size) {
      const rowOf = new Map(prev.obs.syms.map((s, r) => [s, r]));
      for (const [sym, p] of this.wallet.pos) {
        let y = NaN;
        if (sym === INDEX_SYM) y = prev.label.nifty ?? 0;
        else {
          const r = rowOf.get(sym);
          y = r === undefined ? NaN : prev.label.y[r];
        }
        if (Number.isFinite(y)) p.value *= 1 + y;
        else missing++;
      }
    }
    const vPre = this.value();
    const weekRet = this.lastExec ? vPre / this.lastExec.vPre - 1 : null;
    if (weekRet != null && this.gen) this.gen.rets.push(weekRet);
    if (weekRet != null) {
      this.recent.wr.push(weekRet);
      if (this.recent.wr.length > 52) this.recent.wr.shift();
      this.follow *= 1 + weekRet;
      this.followPeak = Math.max(this.followPeak, this.follow);
      this.followMaxDd = Math.max(this.followMaxDd, 1 - this.follow / this.followPeak);
    }
    if (this.lastExec) {
      const le = this.logEntry(this.lastExec.i);
      if (le) le.weekRet = weekRet == null ? null : +(weekRet * 100).toFixed(3);
    }
    if (this.gen) this.gen.peak = Math.max(this.gen.peak, vPre);
    this.peak = Math.max(this.peak, vPre);

    // 2. gone bust? the life ends, it is punished and recharged
    let bust = false;
    let costs = 0;
    let bustInfo = null;
    if (vPre <= this.hyper.bustAt) {
      bust = true;
      for (const [sym, p] of this.wallet.pos) costs += this.sellCost(sym, p.value);
      bustInfo = this.endGeneration(i, obsI.entryDay, vPre - costs, 'bust');
      this.wallet = { cash: this.hyper.startCapital, pos: new Map() };
      this.startGeneration(i, obsI.entryDay);
      costs = 0;
    }

    // 2b. above ₹20,000: take the profit out, back to a ₹10,000 wallet
    let skim = 0;
    let skimCost = 0;
    if (!bust && vPre >= this.hyper.skimAt) {
      let cash = this.wallet.cash;
      for (const [sym, p] of this.wallet.pos) {
        const c = this.sellCost(sym, p.value);
        cash += p.value - c;
        skimCost += c;
      }
      costs += skimCost;
      skim = cash - this.hyper.startCapital;
      this.banked += skim;
      this.skims++;
      this.wallet = { cash: this.hyper.startCapital, pos: new Map() };
      this.peak = this.hyper.startCapital;
      if (this.gen) this.gen.banked = (this.gen.banked || 0) + skim;
    }

    // 3. rebalance to this week's decision at the opening price
    const d = this.pending.get(i);
    const pre = { cash: this.wallet.cash, pos: [...this.wallet.pos].map(([sym, p]) => [sym, p.value]) };
    const rb = this.rebalance(this.wallet, obsI, d ? d.a : 0, d ? d.rows : [], i);
    costs += rb.costs;
    const held = rb.held;
    const le = this.logEntry(i);
    if (le) {
      le.vStart = Math.round(vPre);
      le.held = held.map(h => ({ sym: h.sym, value: Math.round(h.value), shares: h.shares || null, px: h.px || null, kept: !!h.kept }));
      le.costs = +costs.toFixed(2);
      le.bust = bust;
      le.skim = skim ? Math.round(skim) : 0;
      le.gen = this.gen.n;
    }
    // after a skim the next week is measured from ₹10,000 plus the charges paid to cash out, so those
    // charges still count against the record
    const exec = { i, vPre: bust ? this.hyper.startCapital : skim ? this.hyper.startCapital + skimCost : vPre, vPreRaw: vPre, weekRet, bust, skim, costs, missing, bustInfo, pre };
    this.prevExec = this.lastExec;
    this.lastExec = exec;
    this.vPre = this.value();
    return exec;
  }

  /* ---------------------------------------------------------------- learning */

  /** Learning from the revealed week j: metrics, memory, then gradient steps on the stock brain. */
  learnStock(j, obs, label, getXn) {
    const d = this.pending.get(j);
    const frozen = this.hyper.frozen;
    const ys = [];
    const ps = [];
    let dirOk = 0;
    let dirN = 0;
    for (let r = 0; r < obs.n; r++) {
      const y = label.y[r];
      if (!Number.isFinite(y)) continue;
      const ex = y - label.mkt;
      if (!frozen) {
        this.replay.add(j, r, d ? d.preds[r] - clip(ex, -Y_CLIP, Y_CLIP) * Y_SCALE : null);
        this.stockSamples++;
      }
      if (d) {
        ys.push(ex);
        ps.push(d.score[r]);
        if (Math.abs(ex) > 0.002) {
          dirN++;
          if (Math.sign(ex) === Math.sign(d.preds[r])) dirOk++;
        }
      }
    }
    let ic = null;
    let hit = null;
    if (d) {
      ic = spearman(ps, ys);
      const order = Array.from({ length: obs.n }, (_, r) => r)
        .filter(r => Number.isFinite(label.y[r]))
        .sort((a, b) => d.score[b] - d.score[a])
        .slice(0, 5);
      hit = order.length ? order.filter(r => label.y[r] - label.mkt > 0).length / order.length : null;
      if (ic != null) {
        this.recent.ic.push(ic);
        if (this.recent.ic.length > 52) this.recent.ic.shift();
      }
      if (hit != null) {
        this.recent.hit.push(hit);
        if (this.recent.hit.length > 52) this.recent.hit.shift();
      }
      const le = this.logEntry(j);
      if (le) {
        le.ic = ic == null ? null : +ic.toFixed(3);
        le.hit = hit;
        le.dirAcc = dirN ? +(dirOk / dirN).toFixed(3) : null;
        le.mkt = +(label.mkt * 100).toFixed(2);
        le.nifty = label.nifty == null ? null : +(label.nifty * 100).toFixed(2);
        const rowOf = new Map(obs.syms.map((s, r) => [s, r]));
        for (const p of le.picks) {
          if (p.sym === INDEX_SYM) {
            p.ret = label.nifty == null ? null : +(label.nifty * 100).toFixed(2);
            continue;
          }
          const r = rowOf.get(p.sym);
          const y = r === undefined ? NaN : label.y[r];
          p.ret = Number.isFinite(y) ? +(y * 100).toFixed(2) : null;
        }
      }
    }
    if (!frozen) this.trainStock(this.hyper.batches, getXn, (wk, r) => this.labelOf(wk, r));
    return { ic, hit };
  }

  /** gradient steps on the stock brain from the replay memory */
  trainStock(nBatches, getXn, target) {
    if (this.hyper.frozen || this.replay.size < 256) return 0;
    const B = Math.min(this.hyper.batchSize, this.replay.size);
    const F = this.F;
    const beta = Math.min(1, 0.4 + this.stock.updates / 50000);
    let loss = 0;
    for (let b = 0; b < nBatches; b++) {
      const smp = this.replay.sample(B, this.rng, beta);
      const X = new Float64Array(B * F);
      const Y = new Float64Array(B);
      const U = new Float64Array(B);
      const RK = new Float64Array(B);
      const RK4 = new Float64Array(B);
      const HAS4 = new Uint8Array(B);
      let n = 0;
      const keep = [];
      for (let k = 0; k < B; k++) {
        const t = target(smp.week[k], smp.row[k]);
        if (t == null) continue;
        const xs = getXn(smp.week[k]);
        if (!xs) continue;
        X.set(xs.subarray(smp.row[k] * F, smp.row[k] * F + F), n * F);
        Y[n] = t.ys;
        U[n] = t.up;
        RK[n] = t.rk;
        if (t.rk4 != null && Number.isFinite(t.rk4)) {
          RK4[n] = t.rk4;
          HAS4[n] = 1;
        }
        keep.push(k);
        n++;
      }
      if (n < 16) continue;
      const sd = this.hyper.inputNoise;
      if (sd > 0) for (let q = 0; q < n * F; q++) X[q] += sd * this.rng.normal();
      const { out, acts } = this.stock.forward(X, n);
      const dOut = new Float64Array(n * 4);
      for (let k = 0; k < n; k++) {
        const w = smp.isw[keep[k]];
        const e = out[k * 4] - Y[k];
        loss += Math.abs(e) <= 1 ? 0.5 * e * e : Math.abs(e) - 0.5;
        dOut[k * 4] = (0.5 * w * (Math.abs(e) <= 1 ? e : Math.sign(e))) / n; // Huber on the return
        dOut[k * 4 + 1] = (0.3 * w * (sigmoid(out[k * 4 + 1]) - U[k])) / n; // log-loss on "beats market"
        const er = out[k * 4 + 2] - RK[k];
        dOut[k * 4 + 2] = (w * er) / n; // squared error on the 1-week rank
        if (HAS4[k]) dOut[k * 4 + 3] = (w * (out[k * 4 + 3] - RK4[k])) / n; // 4-week rank, once known
        this.replay.update(smp.idx[keep[k]], Math.abs(e) + Math.abs(er));
      }
      this.stock.backward(acts, dOut, n);
    }
    return loss;
  }

  /** set by the population: (week, row) → { ys, up, rk, rk4 } training target, or null */
  labelOf() {
    return null;
  }

  /**
   * Money-brain learning: the transition for decision j, plus counterfactual transitions for the
   * actions it did not take (the market's result is the same; only the wallet differs).
   */
  learnMoney(j, obs, label, exec, nextExec, nextState) {
    if (this.hyper.frozen) return;
    const d = this.pending.get(j);
    if (!d || !exec || !nextExec) return;
    const V0 = exec.vPre;
    const rewardOf = (V1, bust) => {
      const ret = 100 * Math.log(Math.max(V1, 1) / Math.max(V0, 1));
      const ddOld = this.peak > 0 ? Math.max(0, 1 - V0 / this.peak) : 0;
      const ddNew = this.peak > 0 ? Math.max(0, 1 - V1 / Math.max(this.peak, V0)) : 0;
      return ret - this.hyper.lambda * 100 * Math.max(0, ddNew - ddOld) - (bust ? this.hyper.bustPenalty : 0);
    };
    this.pushMoney({ s: d.s, a: d.a, r: rewardOf(nextExec.vPreRaw, nextExec.bust), s2: nextState, done: nextExec.bust, w: 1 });
    // counterfactuals: same week, same market, same starting wallet, a different choice, the same
    // trading rules and charges
    const pre = exec.pre || { cash: V0, pos: [] };
    const rowOf = new Map(obs.syms.map((sym, r) => [sym, r]));
    for (let a = 0; a < ACTIONS.length; a++) {
      if (a === d.a) continue;
      if (a === HOLD_ACTION && !this.hyper.allowHold) continue;
      const act = ACTIONS[a];
      if (act.index && (!obs.hasIndex || label.nifty == null)) continue;
      const w = { cash: pre.cash, pos: new Map(pre.pos.map(([sym, v]) => [sym, { value: v }])) };
      const held = new Set(w.pos.keys());
      const rows = act.k ? this.choosePicks(obs, d.score, a, V0, false, held).rows : [];
      this.rebalance(w, obs, a, rows);
      let V1 = w.cash;
      for (const [sym, p] of w.pos) {
        let y;
        if (sym === INDEX_SYM) y = label.nifty ?? 0;
        else {
          const r = rowOf.get(sym);
          y = r === undefined ? NaN : label.y[r];
        }
        V1 += p.value * (1 + (Number.isFinite(y) ? y : 0));
      }
      this.pushMoney({ s: d.s, a, r: rewardOf(V1, V1 <= BUST_LEVEL), s2: nextState, done: V1 <= BUST_LEVEL, w: 0.5 });
    }
    this.trainMoney(4);
  }

  pushMoney(t) {
    this.mReplay.push(t);
    if (this.mReplay.length > this.mReplayCap) this.mReplay.shift();
  }

  trainMoney(nBatches, B = 64) {
    if (this.hyper.frozen) return;
    const N = this.mReplay.length;
    if (N < 32) return;
    const g = this.hyper.gamma;
    const A = ACTIONS.length;
    for (let b = 0; b < nBatches; b++) {
      const n = Math.min(B, N);
      const S = new Float64Array(n * S_DIM);
      const S2 = new Float64Array(n * S_DIM);
      const batch = [];
      for (let k = 0; k < n; k++) {
        const t = this.mReplay[this.rng.int(N)];
        batch.push(t);
        S.set(t.s, k * S_DIM);
        S2.set(t.s2, k * S_DIM);
      }
      const q2 = this.moneyTarget.predict(S2, n);
      const q2on = this.hyper.doubleDqn ? this.money.predict(S2, n) : null;
      const { out, acts } = this.money.forward(S, n);
      const dOut = new Float64Array(n * A);
      for (let k = 0; k < n; k++) {
        const t = batch[k];
        let mx = -Infinity;
        if (q2on) {
          // Double DQN: the online network chooses the next action, the target network values it
          let best = 0;
          for (let a = 1; a < A; a++) if (q2on[k * A + a] > q2on[k * A + best]) best = a;
          mx = q2[k * A + best];
        } else for (let a = 0; a < A; a++) mx = Math.max(mx, q2[k * A + a]);
        const y = t.r + (t.done ? 0 : g * mx);
        const e = out[k * A + t.a] - y;
        dOut[k * A + t.a] = (t.w * (Math.abs(e) <= 1 ? e : Math.sign(e))) / n;
      }
      this.money.backward(acts, dOut, n);
      this.moneySteps++;
      if (this.moneySteps % 50 === 0) this.moneyTarget.copyFrom(this.money);
    }
  }

  /** Called after the result of decision j is fully used. */
  forget(j) {
    for (const k of this.pending.keys()) if (k < j) this.pending.delete(k);
  }

  /* ---------------------------------------------------------------- stats */

  trailing(nWeeks = 52) {
    const r = this.recent.wr.slice(-nWeeks);
    const n = r.length;
    if (!n) return { n: 0, logSum: 0, avgPct: null, hitPct: null };
    const logSum = r.reduce((s, v) => s + Math.log(Math.max(1e-6, 1 + v)), 0);
    return {
      n,
      logSum,
      avgPct: +((100 * r.reduce((s, v) => s + v, 0)) / n).toFixed(3),
      hitPct: +((100 * r.filter(v => v >= 0.015).length) / n).toFixed(1),
    };
  }

  /* ---------------------------------------------------------------- persistence */

  toJSON() {
    const arr = (a, d) => Array.from(a, v => +v.toFixed(d));
    return {
      id: this.id,
      name: this.name,
      seed: this.seed,
      F: this.F,
      hyper: this.hyper,
      rng: this.rng.state(),
      stock: this.stock.toJSON(),
      money: this.money.toJSON(),
      moneyTarget: this.moneyTarget.toJSON(),
      replay: this.replay.toJSON(),
      mReplay: this.mReplay.map(t => ({ s: arr(t.s, 4), a: t.a, r: +t.r.toFixed(4), s2: arr(t.s2, 4), done: t.done, w: t.w })),
      eps: this.eps,
      moneySteps: this.moneySteps,
      stockSamples: this.stockSamples,
      wallet: { cash: this.wallet.cash, pos: [...this.wallet.pos] },
      vPre: this.vPre,
      peak: this.peak,
      gen: this.gen,
      gens: this.gens,
      pending: [...this.pending].map(([k, d]) => [k, { ...d, s: arr(d.s, 6), preds: arr(d.preds, 5), upP: arr(d.upP, 4), score: arr(d.score, 5) }]),
      log: this.log,
      recent: this.recent,
      follow: this.follow,
      followPeak: this.followPeak,
      followMaxDd: this.followMaxDd,
      lastExec: this.lastExec,
      prevExec: this.prevExec,
      banked: this.banked,
      skims: this.skims,
    };
  }

  static fromJSON(j) {
    const a = new Agent({ id: j.id, name: j.name, seed: j.seed, F: j.F, hyper: j.hyper });
    a.rng.setState(j.rng);
    a.stock = MLP.fromJSON(j.stock);
    a.money = MLP.fromJSON(j.money);
    a.moneyTarget = MLP.fromJSON(j.moneyTarget);
    a.replay = PrioritizedReplay.fromJSON(j.replay);
    a.mReplay = j.mReplay.map(t => ({ ...t, s: Float64Array.from(t.s), s2: Float64Array.from(t.s2) }));
    a.eps = j.eps;
    a.moneySteps = j.moneySteps;
    a.stockSamples = j.stockSamples;
    a.wallet = { cash: j.wallet.cash, pos: new Map(j.wallet.pos) };
    a.vPre = j.vPre;
    a.peak = j.peak;
    a.gen = j.gen;
    a.gens = j.gens;
    a.pending = new Map(
      j.pending.map(([k, d]) => [k, { ...d, s: Float64Array.from(d.s), preds: Float64Array.from(d.preds), upP: Float64Array.from(d.upP), score: Float64Array.from(d.score) }])
    );
    a.log = j.log;
    a.recent = j.recent;
    a.follow = j.follow;
    a.followPeak = j.followPeak;
    a.followMaxDd = j.followMaxDd;
    a.lastExec = j.lastExec;
    a.prevExec = j.prevExec;
    a.banked = j.banked || 0;
    a.skims = j.skims || 0;
    return a;
  }
}

module.exports = { Agent, ACTIONS, INDEX_ACTION, HOLD_ACTION, INDEX_SYM, START_CASH, BUST_LEVEL, SKIM_LEVEL, S_DIM, Y_SCALE, Y_CLIP, spearman, DEFAULT_HYPER };
