'use strict';

/**
 * The market environment and a population of learning agents that live through history week by
 * week, in order, and then keep going on live data.
 *
 * Order of events at each week i (after that week's last session has closed):
 *   1. EXECUTE decision i−1 at the open of week i: positions bought a week earlier are valued at
 *      that open (decision i−2's result), bust check (≤ ₹5,000 → punish, recharge, new generation),
 *      then rebalance to decision i−1's picks at that open.
 *   2. REVEAL decision i−2's result to the agents (it completed at that same open) and LEARN:
 *      stock brain on every stock's real outcome, money brain on its real reward (+ counterfactuals).
 *   3. DECIDE week i from features that use sessions up to week i's close only.
 * The environment refuses to hand out a week's result before an agent has committed its decision
 * for that week, so a prediction can never see its own answer.
 *
 * Generations: population-based training (Jaderberg et al. 2017). When an agent goes bust, it
 * either keeps its own brain (if it is still the best) or copies the brains of the sibling with the
 * best last-52-week record and mutates its learning settings, then starts a new generation.
 *
 * The Council: a fifth wallet that never explores and has no brain of its own. Each week it asks
 * the four members what they think and trades on the average: the members' rank scores (each
 * standardised first) choose the stocks, and the members' money brains, each shown the Council's
 * own situation, vote on how much to invest. Averaging independently trained networks removes
 * part of each one's noise (an ensemble), and no one has to guess beforehand which member to trust.
 */

const { Agent, ACTIONS, INDEX_ACTION, HOLD_ACTION, INDEX_SYM, START_CASH, BUST_LEVEL, Y_SCALE, Y_CLIP } = require('./agent');
const { PaperAccount } = require('./paper');
const { advise, nextMonday } = require('./advice');
const { buyCharges, sellCharges, etfBuyCharges, etfSellCharges } = require('./costs');
const { PrioritizedReplay } = require('./replay');
const { DATASET_VERSION } = require('./dataset');

const POP_VERSION = 7;
const COUNCIL = { id: 'K', name: 'Council', seed: 99 };

class MarketEnv {
  constructor(ds) {
    this.setDataset(ds);
    this.committed = new Set();
  }
  setDataset(ds) {
    this.ds = ds;
  }
  get length() {
    return this.ds.weeks.length;
  }
  observe(i) {
    const w = this.ds.weeks[i];
    if (!w) return null;
    // a copy without any label
    return {
      i,
      key: w.key,
      decisionDay: w.decisionDay,
      entryDay: w.entryDay,
      exitDay: w.exitDay,
      syms: w.syms,
      sectors: w.sectors,
      close: w.close,
      entryOpen: w.entryOpen,
      X: w.X,
      n: w.n,
      market: w.market,
      hasIndex: Boolean(w.hasIndex),
    };
  }
  commit(agentId, i) {
    this.committed.add(`${agentId}:${i}`);
  }
  hasLabel(i) {
    return Boolean(this.ds.labels[i]);
  }
  /** The market's answer for week i — only after this agent committed its decision for week i. */
  reveal(agentId, i) {
    if (!this.committed.has(`${agentId}:${i}`)) {
      throw new Error(`lookahead blocked: ${agentId} asked for week ${i} before deciding it`);
    }
    return this.ds.labels[i] || null;
  }
}

/** Running mean / variance per feature (Welford), updated only after a week has been decided. */
class Normalizer {
  constructor(F) {
    this.F = F;
    this.n = 0;
    this.mean = new Float64Array(F);
    this.m2 = new Float64Array(F);
  }
  update(X, n) {
    const F = this.F;
    for (let r = 0; r < n; r++) {
      this.n++;
      for (let f = 0; f < F; f++) {
        const v = X[r * F + f];
        const d = v - this.mean[f];
        this.mean[f] += d / this.n;
        this.m2[f] += d * (v - this.mean[f]);
      }
    }
  }
  apply(X, n) {
    const F = this.F;
    const out = new Float32Array(n * F);
    for (let f = 0; f < F; f++) {
      const mu = this.n ? this.mean[f] : 0;
      const sd = this.n > 1 ? Math.sqrt(this.m2[f] / (this.n - 1)) : 1;
      const s = sd > 1e-9 ? sd : 1;
      for (let r = 0; r < n; r++) {
        const v = (X[r * F + f] - mu) / s;
        out[r * F + f] = v > 5 ? 5 : v < -5 ? -5 : v;
      }
    }
    return out;
  }
  toJSON() {
    return { F: this.F, n: this.n, mean: Array.from(this.mean), m2: Array.from(this.m2) };
  }
  static fromJSON(j) {
    const z = new Normalizer(j.F);
    z.n = j.n;
    z.mean = Float64Array.from(j.mean);
    z.m2 = Float64Array.from(j.m2);
    return z;
  }
}

const DEFAULT_MEMBERS = [
  { id: 'A', name: 'Aarav', seed: 1, hyper: { lr: 1e-3, hidden: [64, 32], lambda: 1.0, gamma: 0.8 } },
  { id: 'B', name: 'Bhavya', seed: 2, hyper: { lr: 5e-4, hidden: [96, 48], lambda: 2.0, gamma: 0.85 } },
  { id: 'C', name: 'Chirag', seed: 3, hyper: { lr: 2e-3, hidden: [48, 24], lambda: 0.5, gamma: 0.7 } },
  { id: 'D', name: 'Diya', seed: 4, hyper: { lr: 1e-3, hidden: [64, 32], lambda: 1.5, gamma: 0.9, epsDecay: 0.99 } },
];

const DEFAULT_MEMBER_COUNT = 8; // 8 beat 4 on ranking skill with all three random starts tested
const EXTRA_NAMES = ['Esha', 'Farhan', 'Gauri', 'Hari', 'Ira', 'Jai', 'Kavya', 'Lakshya'];
/** n members: the four defaults, then more with the same four settings and new random starts. */
function membersFor(n) {
  const out = [];
  for (let k = 0; k < n; k++) {
    const base = DEFAULT_MEMBERS[k % DEFAULT_MEMBERS.length];
    if (k < DEFAULT_MEMBERS.length) out.push(base);
    else out.push({ ...base, id: String.fromCharCode(65 + k), name: EXTRA_NAMES[k - DEFAULT_MEMBERS.length] || 'M' + k, seed: 100 + k });
  }
  return out;
}

class Population {
  /**
   * @param {object} ds  dataset from buildDataset()
   * @param {object} o   { members?, hyper? (applied to all, e.g. smaller batches in tests) }
   */
  constructor(ds, o = {}) {
    this.env = new MarketEnv(ds);
    this.F = ds.F;
    this.norm = new Normalizer(ds.F);
    this.xnCache = []; // week → normalised features as they were at decision time
    const members = o.members || membersFor(DEFAULT_MEMBER_COUNT);
    this.agents = members.map(m => new Agent({ ...m, F: ds.F, hyper: { ...(o.hyper || {}), ...m.hyper } }));
    for (const a of this.agents) this.wire(a);
    this.council = new Agent({ ...COUNCIL, F: ds.F, hyper: { ...(o.hyper || {}), hidden: [4, 4], frozen: true } });
    this.rankCache = [];
    this.paper = null; // the user's paper account (own file; never part of the shipped seed brain)
    this.rank4Cache = [];
    this.revealedUpTo = -1; // the latest week whose result the agents have been shown
    this.liveFrom = null; // first decision made after history ran out: the clean, never-seen record
    this.next = 0; // next week index to step
    this.execs = new Map(); // agentId → Map(decision i → exec)
    this.championHist = []; // { i, id }
    this.followChamp = { v: 1, peak: 1, maxDd: 0, rets: [] };
    this.councilRets = []; // the Council's weekly results: the main track record
    this.events = []; // generation changes etc.
    this.totalLearnSteps = 0;
    this.dreamBatches = 0;
    this.signature = Population.signatureOf(ds);
  }

  /**
   * Fingerprint of the weeks already lived (week keys, stock lists, raw closes). A checkpoint is
   * only valid on exactly the same history: its memory points at (week, row) pairs.
   */
  static historyHash(ds, upTo) {
    let h = 0x811c9dc5;
    const mix = str => {
      for (let k = 0; k < str.length; k++) {
        h ^= str.charCodeAt(k);
        h = Math.imul(h, 0x01000193) >>> 0;
      }
    };
    for (let w = 0; w < Math.min(upTo, ds.weeks.length); w++) {
      const wk = ds.weeks[w];
      mix(wk.key);
      mix(wk.syms.join(','));
      let c = 0;
      for (let r = 0; r < wk.n; r++) c += Math.round((wk.close[r] || 0) * 100);
      mix(String(c));
    }
    return h.toString(16);
  }

  static signatureOf(ds) {
    return {
      datasetVersion: DATASET_VERSION,
      popVersion: POP_VERSION,
      F: ds.F,
      firstWeek: ds.weeks[0]?.key || null,
    };
  }

  wire(agent) {
    agent.labelOf = (wk, r) => {
      const lab = this.env.ds.labels[wk];
      if (!lab) return null;
      const y = lab.y[r];
      if (!Number.isFinite(y)) return null;
      const ex = y - lab.mkt;
      const c = ex < -Y_CLIP ? -Y_CLIP : ex > Y_CLIP ? Y_CLIP : ex;
      // the 4-week rank needs the results of weeks wk … wk+3, so it is used only once all four
      // have been revealed: never earlier
      const rk4 = wk + 3 <= this.revealedUpTo ? this.rank4Target(wk)[r] : null;
      return { ys: c * Y_SCALE, up: ex > 0 ? 1 : 0, rk: this.rankTarget(wk)[r], rk4 };
    };
  }

  /**
   * Where each stock finished that week among all stocks, as a normal score: the best stock ≈ +2.5,
   * the median 0, the worst ≈ −2.5 (probit of its percentile). Only weeks whose result has been
   * revealed are ever asked for.
   */
  rankTarget(wk) {
    let t = this.rankCache[wk];
    if (t) return t;
    const lab = this.env.ds.labels[wk];
    const n = lab.y.length;
    t = new Float32Array(n);
    const rows = [];
    for (let r = 0; r < n; r++) if (Number.isFinite(lab.y[r])) rows.push(r);
    rows.sort((a, b) => lab.y[a] - lab.y[b]);
    rows.forEach((r, k) => (t[r] = probit((k + 0.5) / rows.length)));
    this.rankCache[wk] = t;
    return t;
  }

  /** Like rankTarget, but for the compounded return over 4 weeks (weeks wk … wk+3). */
  rank4Target(wk) {
    if (wk + 3 > this.revealedUpTo) throw new Error(`lookahead blocked: 4-week result of week ${wk} is not known yet`);
    let t = this.rank4Cache[wk];
    if (t) return t;
    const ds = this.env.ds;
    const syms = ds.weeks[wk].syms;
    const n = syms.length;
    const g = new Float64Array(n).fill(1);
    for (let h = 0; h < 4; h++) {
      const w = ds.weeks[wk + h];
      const lab = ds.labels[wk + h];
      const rowOf = h ? new Map(w.syms.map((sym, r) => [sym, r])) : null;
      for (let r = 0; r < n; r++) {
        const rr = h ? rowOf.get(syms[r]) : r;
        const y = rr === undefined ? NaN : lab.y[rr];
        g[r] = Number.isFinite(y) && Number.isFinite(g[r]) ? g[r] * (1 + y) : NaN;
      }
    }
    t = new Float32Array(n).fill(NaN);
    const rows = [];
    for (let r = 0; r < n; r++) if (Number.isFinite(g[r])) rows.push(r);
    rows.sort((a, b) => g[a] - g[b]);
    rows.forEach((r, k) => (t[r] = probit((k + 0.5) / rows.length)));
    this.rank4Cache[wk] = t;
    return t;
  }

  setDataset(ds) {
    this.env.setDataset(ds);
  }

  /** Marks the start of the live record (called once, when history has been fully lived). */
  markLive() {
    if (this.liveFrom == null && this.next > 0) this.liveFrom = this.next - 1;
  }

  getXn(i) {
    return this.xnCache[i] || null;
  }

  champion() {
    let best = null;
    let bestScore = -Infinity;
    for (const a of this.agents) {
      const t = a.trailing(52);
      if (t.n < 8) continue;
      if (t.logSum > bestScore) {
        bestScore = t.logSum;
        best = a;
      }
    }
    return best || this.agents[0];
  }

  /** Weeks that can be stepped now: their last session is final (a later week exists or it is over). */
  steppable(nowDay = null) {
    const W = this.env.length;
    if (!W) return 0;
    const last = this.env.ds.weeks[W - 1];
    let final = W - 1;
    const lastDow = new Date(`${last.decisionDay}T12:00:00Z`).getUTCDay();
    const weekOver = nowDay ? nowDay >= addDays(last.key, 5) : true; // Saturday of that week or later
    if (lastDow === 5 || weekOver) final = W;
    return final;
  }

  /** Runs one week. Returns a short progress record. */
  step() {
    const i = this.next;
    const env = this.env;
    const obs = env.observe(i);
    if (!obs) return null;
    if (i === 0) for (const a of [...this.agents, this.council]) if (!a.gen) a.startGeneration(0, obs.decisionDay);

    const prevObs = i >= 1 ? env.observe(i - 1) : null;

    // 1. execute decision i−1 at the open of week i (needs decision i−2's result)
    if (i >= 1) {
      const obsPrev2 = i >= 2 ? env.observe(i - 2) : null;
      for (const a of this.agents) {
        const lab2 = i >= 2 ? env.reveal(a.id, i - 2) : null;
        const exec = a.execute(i - 1, prevObs, lab2 && obsPrev2 ? { obs: obsPrev2, label: lab2 } : null);
        if (!this.execs.has(a.id)) this.execs.set(a.id, new Map());
        this.execs.get(a.id).set(i - 1, exec);
        if (exec.bust) this.onBust(a, i - 1, prevObs, exec);
      }
      {
        const k = this.council;
        const lab2 = i >= 2 ? env.reveal(k.id, i - 2) : null;
        const exec = k.execute(i - 1, prevObs, lab2 && obsPrev2 ? { obs: obsPrev2, label: lab2 } : null);
        if (i >= 2 && exec.weekRet != null) this.councilRets.push({ i: i - 2, day: prevObs.entryDay, r: exec.weekRet, id: k.id });
        if (exec.bust) {
          k.gen.note = 'Council recharged';
          this.events.push({ i: i - 1, day: prevObs.entryDay, agent: k.id, gen: k.gen.n, from: null, lastGen: exec.bustInfo });
          if (this.events.length > 500) this.events.shift();
        }
      }
      // the honest "follow the champion" record: the week that just ended was traded by whoever
      // was champion when that decision was made
      if (i >= 2) {
        const ch = this.championHist.find(c => c.i === i - 2);
        const champ = ch ? this.agents.find(a => a.id === ch.id) : null;
        const e = champ ? this.execs.get(champ.id)?.get(i - 1) : null;
        if (e && e.weekRet != null) {
          const f = this.followChamp;
          f.v *= 1 + e.weekRet;
          f.peak = Math.max(f.peak, f.v);
          f.maxDd = Math.max(f.maxDd, 1 - f.v / f.peak);
          f.rets.push({ i: i - 2, day: prevObs.entryDay, r: e.weekRet, id: champ.id });
        }
      }
    }

    // 2. reveal decision i−2's result and learn from it
    if (i >= 2) {
      const j = i - 2;
      const obsJ = env.observe(j);
      this.revealedUpTo = j;
      for (const a of this.agents) {
        const lab = env.reveal(a.id, j);
        if (!lab) continue;
        a.learnStock(j, obsJ, lab, w => this.getXn(w));
        const ex = this.execs.get(a.id);
        const pd = a.pending.get(i - 1);
        a.learnMoney(j, obsJ, lab, ex?.get(j), ex?.get(j + 1), pd ? pd.s : a.pending.get(j).s);
        a.forget(j);
        ex?.delete(j - 1);
        this.totalLearnSteps++;
      }
      const labK = env.reveal(this.council.id, j);
      if (labK) {
        this.council.learnStock(j, obsJ, labK, w => this.getXn(w));
        this.council.forget(j);
      }
    }

    // 3. decide week i
    const Xn = this.norm.apply(obs.X, obs.n);
    this.xnCache[i] = Xn;
    const champ = this.champion();
    this.championHist.push({ i, id: champ.id });
    if (this.championHist.length > 4000) this.championHist.shift();
    const ds = [];
    for (const a of this.agents) {
      ds.push(a.decide(i, obs, Xn, { championAtTime: champ.id }));
      env.commit(a.id, i);
    }
    this.council.decide(i, obs, null, { championAtTime: champ.id, brain: this.councilBrain(obs, ds) });
    env.commit(this.council.id, i);
    this.paperDecide(i, obs);
    this.norm.update(obs.X, obs.n);
    this.next = i + 1;
    this.paperAdvance();
    return { i, day: obs.decisionDay, champion: champ.id };
  }

  /** The members' combined opinion, as the Council's brain for this week. */
  councilBrain(obs, decisions, agent = this.council) {
    const n = obs.n;
    const m = decisions.length;
    const preds = new Float64Array(n);
    const upP = new Float64Array(n);
    const score = new Float64Array(n);
    for (const d of decisions) {
      let mu = 0;
      for (let r = 0; r < n; r++) mu += d.score[r];
      mu /= n;
      let sd = 0;
      for (let r = 0; r < n; r++) sd += (d.score[r] - mu) ** 2;
      sd = Math.sqrt(sd / n) || 1;
      for (let r = 0; r < n; r++) {
        preds[r] += d.preds[r] / m;
        upP[r] += d.upP[r] / m;
        score[r] += (d.score[r] - mu) / sd / m;
      }
    }
    // each member's money brain votes on how much to invest, shown the situation of THE WALLET
    // being decided for (the Council's own, or the user's paper account)
    const s = agent.stateVector(obs, preds);
    const q = new Array(ACTIONS.length).fill(0);
    for (const a of this.agents) {
      const qa = a.money.predict(s, 1);
      for (let k = 0; k < q.length; k++) q[k] += qa[k] / this.agents.length;
    }
    return { preds, upP, score, q };
  }

  /** What each member thinks about week i (its own decision, or a fresh read if it was forgotten). */
  memberViews(i, obs) {
    return this.agents.map(a => a.pending.get(i) || a.think(obs, this.getXn(i)));
  }

  /* ---------------------------------------------------------------- the user's paper account */

  /**
   * Starts (or restarts) the paper account with the user's money. The agents' knowledge is not
   * touched. If the entry open of the latest decision has not passed yet (or is today), the account
   * trades that decision at the real open; otherwise it waits for the next Friday's decision, so no
   * fill is ever taken at a price the user could no longer have got.
   */
  startPaper(cash, todayIST, timeIST = '00:00') {
    const i = this.next - 1;
    if (i < 0) throw new Error('the agents have not decided anything yet');
    const w = this.env.ds.weeks[i];
    // the entry open is still ahead: a later day, or today before the 9:15 opening
    const entry = w.entryDay || nextMonday(w.decisionDay);
    const open = todayIST < entry || (todayIST === entry && timeIST < '09:15');
    this.paper = new PaperAccount({
      cash,
      F: this.F,
      createdDay: todayIST,
      startDecision: open ? i : i + 1,
      status: open ? 'running' : 'waiting',
    });
    if (open) this.paperDecide(i, this.env.observe(i));
    return this.paper;
  }

  clearPaper() {
    this.paper = null;
  }

  /** Called right after the members decided week i (and also when the account starts). */
  paperDecide(i, obs) {
    const p = this.paper;
    if (!p || i < p.startDecision || i !== p.lastDecided + 1) return false;
    p.status = 'running';
    const brain = this.councilBrain(obs, this.memberViews(i, obs), p.agent);
    p.agent.decide(i, obs, null, { brain });
    this.env.commit(p.agent.id, i);
    p.lastDecided = i;
    return true;
  }

  /**
   * Trades the decisions whose entry session is now in the data: buys at the real open, values last
   * week's holdings at that same open. Safe to call as often as you like; returns true if it moved.
   */
  paperAdvance() {
    const p = this.paper;
    if (!p || p.status !== 'running') return false;
    const ds = this.env.ds;
    let moved = false;
    for (;;) {
      const j = p.nextExec;
      if (j > p.lastDecided) break; // nothing decided and not yet executed
      const w = ds.weeks[j];
      if (!w || !w.entryDay || ds.lastDay < w.entryDay) break; // the entry open is not in the data yet
      let prev = null;
      if (j > p.startDecision) {
        const lab = this.env.reveal(p.agent.id, j - 1);
        if (!lab) break;
        prev = { obs: this.env.observe(j - 1), label: lab };
      }
      p.agent.execute(j, this.env.observe(j), prev);
      if (prev) {
        p.agent.learnStock(j - 1, prev.obs, prev.label, () => null); // fills in what each pick really did
        p.agent.forget(j - 1);
      }
      p.nextExec = j + 1;
      moved = true;
    }
    return moved;
  }

  onBust(agent, i, obs, exec) {
    const me = agent.trailing(52);
    let donor = null;
    let best = me.logSum;
    for (const a of this.agents) {
      if (a === agent) continue;
      const t = a.trailing(52);
      if (t.n >= 8 && t.logSum > best + 0.02) {
        best = t.logSum;
        donor = a;
      }
    }
    // study the crash: the weeks that led to the bust get extra replay priority
    agent.replay.boostWeeks(Math.max(0, i - 8), i, 2);
    if (donor) {
      agent.stock = donor.stock.clone();
      agent.money = donor.money.clone();
      agent.moneyTarget = donor.moneyTarget.clone();
      agent.replay = PrioritizedReplay.fromJSON(donor.replay.toJSON());
      agent.mReplay = donor.mReplay.slice();
      agent.recent = { ic: donor.recent.ic.slice(), hit: donor.recent.hit.slice(), wr: [] };
      const m = () => (agent.rng() < 0.5 ? 0.8 : 1.25);
      agent.hyper = {
        ...agent.hyper,
        hidden: donor.hyper.hidden,
        lr: clamp(donor.hyper.lr * m(), 1e-4, 5e-3),
        lambda: clamp(donor.hyper.lambda * m(), 0.1, 5),
        gamma: clamp(donor.hyper.gamma + (agent.rng() - 0.5) * 0.1, 0.5, 0.97),
      };
      agent.stock.lr = agent.hyper.lr;
      agent.eps = Math.max(agent.eps, 0.2);
      agent.gen.inheritedFrom = donor.id;
      agent.gen.note = `copied ${donor.name}'s brain, mutated`;
    } else {
      agent.eps = Math.max(agent.eps, 0.25);
      agent.gen.note = 'kept its own brain, learned from the crash';
    }
    agent.gen.hyper = { lr: agent.hyper.lr, lambda: agent.hyper.lambda, gamma: agent.hyper.gamma };
    this.events.push({
      i,
      day: obs.entryDay,
      agent: agent.id,
      gen: agent.gen.n,
      from: donor ? donor.id : null,
      lastGen: exec.bustInfo,
    });
    if (this.events.length > 500) this.events.shift();
  }

  /** "What would the Council do with MY money?" (see advice.js). Read-only. */
  advise(input) {
    return advise(this, input);
  }

  restorePaper(json) {
    this.paper = PaperAccount.fromJSON(json);
    return this.paper;
  }

  /** Extra learning from memory between live weeks ("dreaming"): past experiences only. */
  dream(batches = 4) {
    for (const a of this.agents) {
      a.trainStock(batches, w => this.getXn(w), (wk, r) => a.labelOf(wk, r));
      a.trainMoney(Math.max(1, batches >> 1));
    }
    this.dreamBatches += batches * this.agents.length;
  }

  totalGenerations() {
    return this.agents.reduce((s, a) => s + a.gens.length + (a.gen ? 1 : 0), 0);
  }

  /* ---------------------------------------------------------------- persistence */

  toJSON() {
    return {
      signature: this.signature,
      next: this.next,
      history: Population.historyHash(this.env.ds, this.next),
      agents: this.agents.map(a => a.toJSON()),
      council: this.council.toJSON(),
      execs: [...this.execs].map(([id, m]) => [id, [...m]]),
      committed: [...this.env.committed],
      championHist: this.championHist,
      followChamp: this.followChamp,
      councilRets: this.councilRets,
      revealedUpTo: this.revealedUpTo,
      liveFrom: this.liveFrom,
      events: this.events,
      totalLearnSteps: this.totalLearnSteps,
      dreamBatches: this.dreamBatches,
    };
  }

  static fromJSON(j, ds) {
    const sig = Population.signatureOf(ds);
    if (!j || JSON.stringify(j.signature) !== JSON.stringify(sig)) return null;
    if (j.next > ds.weeks.length) return null;
    if (j.history && j.history !== Population.historyHash(ds, j.next)) return null;
    const p = new Population(ds, { members: [] });
    p.next = j.next;
    // the normalised features each past decision saw are rebuilt exactly: week w is scaled with the
    // statistics of weeks before w only, the same way they were produced live
    for (let w = 0; w < p.next; w++) {
      const wk = ds.weeks[w];
      p.xnCache[w] = p.norm.apply(wk.X, wk.n);
      p.norm.update(wk.X, wk.n);
    }
    p.agents = j.agents.map(a => Agent.fromJSON(a));
    for (const a of p.agents) p.wire(a);
    p.council = Agent.fromJSON(j.council);
    p.execs = new Map(j.execs.map(([id, arr]) => [id, new Map(arr)]));
    p.env.committed = new Set(j.committed);
    p.championHist = j.championHist;
    p.followChamp = j.followChamp;
    p.councilRets = j.councilRets || [];
    p.revealedUpTo = j.revealedUpTo ?? p.next - 3;
    p.liveFrom = j.liveFrom ?? null;
    p.events = j.events;
    p.totalLearnSteps = j.totalLearnSteps;
    p.dreamBatches = j.dreamBatches;
    return p;
  }
}

/** Inverse of the standard normal distribution (Acklam's approximation, |error| < 1.2e-9). */
function probit(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - pl) return -probit(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
function addDays(day, n) {
  return new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
}

module.exports = { Population, MarketEnv, Normalizer, DEFAULT_MEMBERS, DEFAULT_MEMBER_COUNT, membersFor, ACTIONS, START_CASH, BUST_LEVEL, POP_VERSION, probit };
