'use strict';

/**
 * Background thread that keeps the agents alive: first it lives through every week of history in
 * order (prediction → market reveals → learning), then it waits for each new NSE session, steps
 * the new weeks, and in between keeps "dreaming" (extra learning from past experiences only).
 * Checkpoints to data/agent/population.json so a restart resumes where it stopped. On a new machine
 * with no checkpoint it starts from the shipped seed brain (data/agent-seed/population.json.gz,
 * trained on the same history) and only steps the weeks after it, instead of re-living 2009 → now.
 *
 * Small machines: on ≤ 2 CPU cores the agent uses about half of one core while it catches up
 * (AGENT_CPU_SHARE, 0.1–1), so the web server, scanner and backtests stay responsive.
 *
 * Messages in:  { type: 'refresh', nowDay }  new data may exist · { type: 'stop' }
 * Messages out: { type: 'snapshot', snapshot } · { type: 'log', msg } · { type: 'error', error }
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { parentPort, workerData } = require('node:worker_threads');
const { buildDataset } = require('./dataset');
const { Population } = require('./population');
const { buildSummary } = require('./summary');

const dataDir = workerData.dataDir;
const agentDir = path.join(dataDir, 'agent');
const ckptFile = path.join(agentDir, 'population.json');
const summaryFile = path.join(agentDir, 'summary.json');
const paperFile = path.join(agentDir, 'paper.json'); // the user's paper account: separate from the brains
const seedFile = path.join(dataDir, 'agent-seed', 'population.json.gz');
const SAVE_EVERY_STEPS = 100;
const CPU_SHARE = (() => {
  const v = Number(process.env.AGENT_CPU_SHARE);
  if (Number.isFinite(v) && v > 0) return Math.min(1, Math.max(0.1, v));
  return os.cpus().length <= 2 ? 0.5 : 1;
})();
const DREAM_EVERY_MS = 60000;
const DREAM_BUDGET_PER_WEEK = 600; // extra mini-batches per agent between two live weeks

let pop = null;
let ds = null;
let phase = 'building';
let startedAt = Date.now();
let lastError = null;
let nowDay = workerData.nowDay || null;
let deliveryRows = [];
let refreshWanted = false;
let stopping = false;
let dreamUsed = 0;
let lastSnapshotAt = 0;

const log = msg => parentPort.postMessage({ type: 'log', msg });

function save() {
  if (!pop) return;
  fs.mkdirSync(agentDir, { recursive: true });
  const tmp = `${ckptFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(pop.toJSON()));
  fs.renameSync(tmp, ckptFile);
}

function savePaper() {
  if (!pop) return;
  fs.mkdirSync(agentDir, { recursive: true });
  if (!pop.paper) {
    fs.rmSync(paperFile, { force: true });
    return;
  }
  const tmp = `${paperFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(pop.paper.toJSON()));
  fs.renameSync(tmp, paperFile);
}

function snapshot(force = false) {
  if (!pop) {
    parentPort.postMessage({ type: 'snapshot', snapshot: { ok: true, phase, progress: null, startedAt, lastError } });
    return;
  }
  const now = Date.now();
  if (!force && now - lastSnapshotAt < 1500) return;
  lastSnapshotAt = now;
  const total = pop.steppable(nowDay);
  const cur = ds.weeks[Math.max(0, pop.next - 1)];
  const s = buildSummary(pop, {
    phase,
    progress: { week: pop.next, total, day: cur?.decisionDay || null, pct: total ? Math.round((100 * pop.next) / total) : 0 },
    startedAt,
    lastError,
    deliveryRows,
  });
  parentPort.postMessage({ type: 'snapshot', snapshot: s });
  if (force) {
    try {
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(summaryFile, JSON.stringify(s));
    } catch {
      // the in-memory snapshot is enough
    }
  }
}

function loadOrCreate() {
  ds = buildDataset(dataDir);
  if (!ds.weeks.length) throw new Error('no NSE history in data/nse/bhav yet');
  let restored = null;
  try {
    if (fs.existsSync(ckptFile)) restored = Population.fromJSON(JSON.parse(fs.readFileSync(ckptFile, 'utf8')), ds);
  } catch (err) {
    log(`agent checkpoint unreadable, starting fresh: ${err.message}`);
  }
  const loadPaper = () => {
    try {
      if (fs.existsSync(paperFile)) pop.restorePaper(JSON.parse(fs.readFileSync(paperFile, 'utf8')));
    } catch (err) {
      log(`paper account unreadable, ignoring it: ${err.message}`);
    }
  };
  if (!restored && fs.existsSync(seedFile)) {
    try {
      restored = Population.fromJSON(JSON.parse(zlib.gunzipSync(fs.readFileSync(seedFile)).toString('utf8')), ds);
      if (restored) log(`agent: starting from the shipped seed brain (week ${restored.next})`);
      else log('agent: the shipped seed brain does not match this history; starting fresh');
    } catch (err) {
      log(`agent seed unreadable, starting fresh: ${err.message}`);
    }
  }
  if (restored) {
    pop = restored;
    loadPaper();
    log(`agent resumed at week ${pop.next} of ${ds.weeks.length}${pop.paper ? ` · paper account ₹${Math.round(pop.paper.cash0)}` : ''}`);
  } else {
    pop = new Population(ds);
    log(`agent starting from the first week (${ds.weeks[0].decisionDay}), ${ds.weeks.length} weeks of history`);
  }
}

function refreshData() {
  const fresh = buildDataset(dataDir);
  // the past must be identical: same weeks in the same order up to where the agents are
  const k = pop.next - 1;
  if (k >= 0 && (!fresh.weeks[k] || fresh.weeks[k].key !== ds.weeks[k].key || fresh.weeks[k].n !== ds.weeks[k].n)) {
    log('agent: history changed under the agents; keeping the old dataset');
    return false;
  }
  const grew = fresh.weeks.length !== ds.weeks.length || fresh.lastDay !== ds.lastDay;
  ds = fresh;
  pop.setDataset(ds);
  return grew;
}

async function run() {
  loadOrCreate();
  phase = pop.next < pop.steppable(nowDay) ? 'history' : 'live';
  if (phase === 'live') pop.markLive(); // e.g. started from the seed brain with no weeks to catch up
  snapshot(true);
  // live through history, then keep going
  for (;;) {
    if (stopping) break;
    if (refreshWanted) {
      refreshWanted = false;
      try {
        if (refreshData()) dreamUsed = 0;
        // Monday's file may have just arrived: the paper account trades at the real open
        if (pop.paperAdvance()) {
          savePaper();
          snapshot(true);
        }
      } catch (err) {
        lastError = err.message;
      }
    }
    const target = pop.steppable(nowDay);
    if (pop.next < target) {
      if (target - pop.next > 3) phase = 'history';
      const t0 = Date.now();
      pop.step();
      if (pop.paper) savePaper();
      if (pop.next % SAVE_EVERY_STEPS === 0) save();
      snapshot();
      // on a small machine leave CPU for the web server: rest in proportion to the work just done
      const rest = CPU_SHARE < 1 ? Math.round((Date.now() - t0) * (1 / CPU_SHARE - 1)) : 0;
      await new Promise(r => (rest > 0 ? setTimeout(r, rest) : setImmediate(r)));
      continue;
    }
    if (phase !== 'live') {
      phase = 'live';
      pop.markLive();
      save();
      snapshot(true);
      log(`agent is live: ${pop.next} weeks lived, ${pop.totalGenerations()} generations`);
    }
    // waiting for the next session: keep learning from memory (past weeks only)
    await new Promise(r => setTimeout(r, DREAM_EVERY_MS));
    if (dreamUsed < DREAM_BUDGET_PER_WEEK && !refreshWanted) {
      pop.dream(4); // a few hundred ms per minute: light even on one core
      dreamUsed += 4;
      if (dreamUsed % 100 === 0) save();
      snapshot(true);
    }
  }
}

/** Requests from the web server (advice for the user's wallet, the paper account). */
function rpc(method, input) {
  if (!pop) return { ok: false, error: 'the agents are still starting' };
  if (method === 'advise') return pop.advise(input);
  if (method === 'paper-start') {
    const cash = Number(input.cash);
    if (!(cash >= 1000 && cash <= 1e8)) return { ok: false, error: 'paper money must be between ₹1,000 and ₹10,00,00,000' };
    pop.startPaper(Math.floor(cash), input.todayIST, input.timeIST);
    pop.paperAdvance();
    savePaper();
    snapshot(true);
    return { ok: true };
  }
  if (method === 'paper-stop') {
    pop.clearPaper();
    savePaper();
    snapshot(true);
    return { ok: true };
  }
  return { ok: false, error: `unknown request ${method}` };
}

parentPort.on('message', m => {
  if (m?.type === 'refresh') {
    if (m.nowDay) nowDay = m.nowDay;
    if (Array.isArray(m.deliveryRows)) deliveryRows = m.deliveryRows;
    refreshWanted = true;
  } else if (m?.type === 'rpc') {
    let result;
    try {
      result = rpc(m.method, m.input || {});
    } catch (err) {
      result = { ok: false, error: err.message };
    }
    parentPort.postMessage({ type: 'rpc-result', id: m.id, result });
  } else if (m?.type === 'stop') {
    stopping = true;
    try {
      save();
    } catch {
      // best effort
    }
    process.exit(0);
  }
});

run().catch(err => {
  lastError = err.message;
  parentPort.postMessage({ type: 'error', error: err.stack || err.message });
  snapshot(true);
});
