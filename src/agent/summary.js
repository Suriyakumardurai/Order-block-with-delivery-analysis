'use strict';

/** Turns the population's state into the JSON the Agent page shows. Read-only. */

const { ACTIONS, START_CASH, INDEX_SYM } = require('./agent');

const TARGET = 0.015; // the user's goal: +1.5 % every week

const r2 = v => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const r3 = v => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const mean = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);

function weeklyStats(rets) {
  const n = rets.length;
  if (!n) return { weeks: 0, avgWeekPct: null, medianWeekPct: null, hitTargetPct: null, upWeeksPct: null, compoundPct: null, maxDdPct: null, cagrPct: null };
  const sorted = rets.slice().sort((a, b) => a - b);
  let v = 1;
  let peak = 1;
  let dd = 0;
  for (const r of rets) {
    v *= 1 + r;
    peak = Math.max(peak, v);
    dd = Math.max(dd, 1 - v / peak);
  }
  const years = n / 52;
  return {
    weeks: n,
    avgWeekPct: r3((100 * rets.reduce((s, x) => s + x, 0)) / n),
    medianWeekPct: r3(100 * sorted[n >> 1]),
    hitTargetPct: r2((100 * rets.filter(x => x >= TARGET).length) / n),
    upWeeksPct: r2((100 * rets.filter(x => x > 0).length) / n),
    compoundPct: r2(100 * (v - 1)),
    maxDdPct: r2(100 * dd),
    cagrPct: years >= 0.5 && v > 0 ? r2(100 * (Math.pow(v, 1 / years) - 1)) : null,
  };
}

function downsample(arr, max = 320) {
  if (arr.length <= max) return arr;
  const step = arr.length / max;
  const out = [];
  for (let k = 0; k < max; k++) out.push(arr[Math.floor(k * step)]);
  out[out.length - 1] = arr[arr.length - 1];
  return out;
}

/**
 * The user's paper account: their money, run by the Council's knowledge on the real market.
 * Values are at the real opening prices from the NSE files; the web layer overlays live prices.
 */
function buildPaper(pop) {
  const p = pop.paper;
  if (!p) return null;
  const ds = pop.env.ds;
  const ag = p.agent;
  const week = i => ds.weeks[i] || {};
  const executed = p.nextExec - 1; // the last decision whose entry open has been traded
  const lastLog = executed >= p.startDecision ? ag.logEntry(executed) : null;
  const holdings = [...ag.wallet.pos].map(([sym, h]) => ({
    sym: sym === INDEX_SYM ? 'NIFTYBEES' : sym,
    index: sym === INDEX_SYM,
    shares: h.shares || null,
    buyPx: h.px || null,
    valueAtOpen: Math.round(h.value),
    since: week(h.since).entryDay || null,
  }));
  const valueAtOpen = Math.round(ag.value());

  // equity curve at each Monday open the account traded
  const curve = [{ d: p.createdDay, v: Math.round(p.cash0) }];
  const weeks = [];
  for (const e of ag.log) {
    if (e.vStart == null) continue;
    curve.push({ d: e.entry, v: e.vStart });
    if (e.weekRet != null) {
      weeks.push({
        decided: e.day,
        entry: e.entry,
        exit: e.exit,
        action: ACTIONS[e.action].label,
        ret: e.weekRet,
        mkt: e.mkt ?? null,
        nifty: e.nifty ?? null,
        picks: (e.held || []).map(h => h.sym).concat([]),
        results: e.picks.filter(x => x.ret != null).map(x => ({ sym: x.sym === INDEX_SYM ? 'NIFTYBEES' : x.sym, ret: x.ret })),
        costs: e.costs ?? null,
      });
    }
  }
  const lastD = curve[curve.length - 1].d;
  if (weeks.length) curve.push({ d: ds.lastDay > lastD ? ds.lastDay : lastD, v: valueAtOpen, now: true });

  // this week's plan: decided, not yet bought (or bought at the next open)
  let plan = null;
  const di = p.lastDecided;
  if (p.status === 'running' && di >= p.startDecision && p.nextExec <= di) {
    const e = ag.logEntry(di);
    const w = week(di);
    if (e) {
      const act = ACTIONS[e.action];
      const slot = act.k ? ((ag.value() * act.exp) / act.k) : 0;
      plan = {
        decided: e.day,
        entry: e.entry || null,
        exit: e.exit || null,
        action: act.label,
        index: !!act.index,
        hold: !!act.hold,
        picks: e.picks.map(x => ({
          sym: x.sym === INDEX_SYM ? 'NIFTYBEES' : x.sym,
          index: x.sym === INDEX_SYM,
          pred: x.pred,
          up: x.up,
          close: x.px,
          kept: !!x.kept,
          sharesApprox: x.px > 0 && act.k && !act.index && !x.kept ? Math.floor(slot / (x.px * 1.0013)) : null,
        })),
        slot: Math.round(slot),
        entryKnown: !!w.entryDay,
      };
    }
  }

  const rets = weeks.map(w => w.ret / 100);
  const mk = weeks.map(w => (w.mkt ?? 0) / 100);
  return {
    status: p.status,
    startCash: Math.round(p.cash0),
    createdDay: p.createdDay,
    startDecision: week(p.startDecision).decisionDay || null,
    cash: Math.round(ag.wallet.cash),
    valueAtOpen,
    valueDay: lastLog?.entry || null,
    pnl: Math.round(valueAtOpen - p.cash0),
    pnlPct: r2((100 * (valueAtOpen / p.cash0 - 1))),
    weeksTraded: rets.length,
    holdings,
    plan,
    curve: downsample(curve, 160),
    weeks: weeks.slice(-30).reverse(),
    stats: rets.length ? { ...weeklyStats(rets), market: weeklyStats(mk) } : null,
    note: p.status === 'waiting' ? `The Monday open for this week's decision has already passed, so the account starts with the decision made after the next Friday close (no fill at a price you could not have had).` : null,
    wallet: { warnLow: p.cash0 < 5000, warnHigh: p.cash0 > 20000 },
  };
}

/**
 * @param {Population} pop
 * @param {object} o { phase, progress, startedAt, lastError, deliveryRows }
 */
function buildSummary(pop, o = {}) {
  const ds = pop.env.ds;
  const champ = pop.champion();
  const council = pop.council;
  const fc = pop.followChamp;
  // the main record: the Council (the members' average opinion), every week, no switching
  const follow = pop.councilRets;
  const followR = follow.map(f => f.r);
  const champR = fc.rets.map(f => f.r);

  // benchmarks over exactly the same weeks
  const mktR = [];
  const niftyR = [];
  for (const f of follow) {
    const lab = ds.labels[f.i];
    if (lab) {
      mktR.push(lab.mkt);
      if (lab.nifty != null) niftyR.push(lab.nifty);
    }
  }

  // curve: follow-the-champion vs equal-weight market vs Nifty, with the brains' rolling skill
  const icByI = new Map();
  const hitByI = new Map();
  for (const a of [council]) {
    for (const e of a.log) {
      if (e.ic != null) {
        if (!icByI.has(e.i)) icByI.set(e.i, []);
        icByI.get(e.i).push(e.ic);
      }
      if (e.hit != null) {
        if (!hitByI.has(e.i)) hitByI.set(e.i, []);
        hitByI.get(e.i).push(e.hit);
      }
    }
  }
  const curve = [];
  let vF = START_CASH;
  let vM = START_CASH;
  let vN = null;
  const icWin = [];
  const hitWin = [];
  for (const f of follow) {
    const lab = ds.labels[f.i];
    vF *= 1 + f.r;
    if (lab) vM *= 1 + lab.mkt;
    if (lab?.nifty != null) vN = (vN ?? START_CASH) * (1 + lab.nifty);
    const ic = mean(icByI.get(f.i) || []);
    const hit = mean(hitByI.get(f.i) || []);
    if (ic != null) icWin.push(ic);
    if (hit != null) hitWin.push(hit);
    if (icWin.length > 26) icWin.shift();
    if (hitWin.length > 26) hitWin.shift();
    curve.push({
      d: f.day,
      follow: Math.round(vF),
      mkt: Math.round(vM),
      nifty: vN == null ? null : Math.round(vN),
      ic26: r3(mean(icWin)),
      hit26: hitWin.length ? r2(100 * mean(hitWin)) : null,
      r: r3(100 * f.r),
      champ: f.id,
    });
  }

  // year by year: did it reach +1.5 % a week?
  const byYear = new Map();
  for (const f of follow) {
    const y = String(f.day || '').slice(0, 4);
    if (!byYear.has(y)) byYear.set(y, { f: [], m: [] });
    byYear.get(y).f.push(f.r);
    const lab = ds.labels[f.i];
    if (lab) byYear.get(y).m.push(lab.mkt);
  }
  const yearly = [...byYear].map(([year, v]) => {
    const s = weeklyStats(v.f);
    const m = weeklyStats(v.m);
    const ic = [];
    const hit = [];
    for (const f of follow) if (String(f.day).startsWith(year)) {
      const a = mean(icByI.get(f.i) || []);
      if (a != null) ic.push(a);
      const h = mean(hitByI.get(f.i) || []);
      if (h != null) hit.push(h);
    }
    return {
      year,
      weeks: s.weeks,
      avgWeekPct: s.avgWeekPct,
      hitTargetPct: s.hitTargetPct,
      yearPct: s.compoundPct,
      marketPct: m.compoundPct,
      ic: r3(mean(ic)),
      top5HitPct: hit.length ? r2(100 * mean(hit)) : null,
    };
  });

  // agents and their generations
  const agents = [council, ...pop.agents].map(a => {
    const t52 = weeklyStats(a.recent.wr.slice(-52));
    return {
      id: a.id,
      name: a.name,
      champion: a === champ,
      council: a === council,
      generation: a.gen?.n || a.gens.length,
      busts: a.gens.filter(g => g.reason === 'bust').length,
      wallet: Math.round(a.value()),
      peak: Math.round(a.peak),
      cash: Math.round(a.wallet.cash),
      holdings: [...a.wallet.pos].map(([sym, p]) => ({ sym, value: Math.round(p.value), shares: p.shares })),
      weeksThisLife: a.gen?.rets.length || 0,
      eps: r3(a.eps),
      hyper: { lr: a.hyper.lr, lambda: r2(a.hyper.lambda), gamma: r2(a.hyper.gamma), hidden: a.hyper.hidden },
      last52: t52,
      ic26: r3(mean(a.recent.ic.slice(-26))),
      top5Hit26: a.recent.hit.length ? r2(100 * mean(a.recent.hit.slice(-26))) : null,
      banked: Math.round(a.banked || 0),
      skims: a.skims || 0,
      followAll: { valuePer10k: Math.round(START_CASH * a.follow), maxDdPct: r2(100 * a.followMaxDd) },
      stockUpdates: a.stock.updates,
      moneyUpdates: a.money.updates,
      memory: a.replay.size,
      params: a.stock.paramCount() + a.money.paramCount(),
      inheritedFrom: a.gen?.inheritedFrom || null,
      note: a.gen?.note || null,
    };
  });
  const generations = [];
  for (const a of [council, ...pop.agents]) {
    for (const g of a.gens) generations.push({ agent: a.id, name: a.name, ...g, current: false });
    if (a.gen) generations.push({ agent: a.id, name: a.name, ...a.summarizeGen({ ...a.gen, end: a.value() }), endDay: null, current: true });
  }
  generations.sort((x, y) => String(y.startDay).localeCompare(String(x.startDay)) || y.n - x.n);

  // the champion's latest call (the decision that has not been executed yet)
  const lastI = pop.next - 1;
  const live = [];
  const delivery = new Map((o.deliveryRows || []).map(r => [r.symbol, r]));
  for (const a of [council, ...pop.agents]) {
    const e = a.logEntry(lastI);
    if (!e) continue;
    const act = ACTIONS[e.action];
    live.push({
      agent: a.id,
      name: a.name,
      champion: a === champ,
      main: a === council,
      decisionDay: e.day,
      buyOn: e.entry || 'next session open',
      action: act.label,
      exposurePct: act.exp * 100,
      explored: e.explored,
      wallet: Math.round(a.vPre),
      picks: e.picks.map(p => {
        const slot = act.k ? (a.vPre * act.exp) / act.k : 0;
        const dv = delivery.get(p.sym);
        return {
          ...p,
          sharesFor10k: p.px > 0 && act.k && !act.index ? Math.floor((START_CASH * act.exp) / act.k / (p.px * 1.0013)) : 0,
          sharesForWallet: p.px > 0 && !act.index ? Math.floor(slot / (p.px * 1.0013)) : 0,
          deliveryScore: dv ? dv.score ?? null : null,
          deliveryVerdict: dv ? dv.verdict || dv.band || null : null,
        };
      }),
    });
  }

  // the Council's recent completed weeks with predicted vs actual
  const recent = council.log
    .filter(e => e.weekRet != null || e.i >= lastI - 1)
    .slice(-26)
    .reverse()
    .map(e => ({ ...e, actionLabel: ACTIONS[e.action].label }));

  let graded = 0;
  for (const a of pop.agents) graded += a.stockSamples;

  return {
    ok: true,
    phase: o.phase || 'idle',
    progress: o.progress || null,
    startedAt: o.startedAt || null,
    updatedAt: Date.now(),
    lastError: o.lastError || null,
    target: { weeklyPct: TARGET * 100 },
    data: {
      firstDay: ds.firstDay,
      lastDay: ds.lastDay,
      sessions: ds.sessions,
      symbols: ds.symbols,
      weeks: ds.weeks.length,
      stepped: pop.next,
      features: ds.featureNames,
    },
    champion: champ.id,
    main: council.id,
    follow: {
      ...weeklyStats(followR),
      valuePer10k: Math.round(START_CASH * followR.reduce((v, r) => v * (1 + r), 1)),
      last52: weeklyStats(followR.slice(-52)),
      last26: weeklyStats(followR.slice(-26)),
    },
    followChampion: { ...weeklyStats(champR), valuePer10k: Math.round(START_CASH * fc.v) },
    // the clean record: decisions made after history ran out, whose answers nobody had seen
    liveRecord: (() => {
      if (pop.liveFrom == null) return null;
      const lr = follow.filter(f => f.i >= pop.liveFrom);
      const firstDay = ds.weeks[pop.liveFrom]?.decisionDay || null;
      const m = lr.map(f => ds.labels[f.i]?.mkt).filter(v => v != null);
      const nf = lr.map(f => ds.labels[f.i]?.nifty).filter(v => v != null);
      return { since: firstDay, ...weeklyStats(lr.map(f => f.r)), market: weeklyStats(m), nifty: weeklyStats(nf), weeksList: lr.slice(-52).map(f => ({ d: f.day, r: r3(100 * f.r) })) };
    })(),
    market: weeklyStats(mktR),
    nifty: weeklyStats(niftyR),
    agents,
    generations: generations.slice(0, 80),
    totalGenerations: pop.totalGenerations(),
    events: pop.events.slice(-30).reverse(),
    curve: downsample(curve),
    yearly,
    live,
    recent,
    stats: {
      learnSteps: pop.totalLearnSteps,
      dreamBatches: pop.dreamBatches,
      stockUpdates: pop.agents.reduce((s, a) => s + a.stock.updates, 0),
      moneyUpdates: pop.agents.reduce((s, a) => s + a.money.updates, 0),
      graded,
    },
    actions: ACTIONS.map(a => a.label),
    paper: buildPaper(pop),
  };
}

module.exports = { buildSummary, weeklyStats, TARGET };
