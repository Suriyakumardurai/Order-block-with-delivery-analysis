'use strict';

// Evening job (worker thread): 1) scores the CURRENT minute brain on the day that just ended (it had not seen it),
// 2) retrains on every recorded day, including that day's mistakes, 3) saves model + evidence.
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const D = require('./minute-data');
const M = require('./minute-model');

const SLIP = 0.25, COST = 0.271;
try {
  const { dataDir, today } = workerData;
  const minDir = path.join(dataDir, 'minute');
  const agentDir = path.join(dataDir, 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  const list = D.listDays(minDir).slice(-120);
  const built = [], used = [];
  for (const d of list) { const s = M.buildDay(D.loadDay(minDir, d)); if (s) { built.push(s); used.push(d); } }
  const rd = f => { try { return JSON.parse(fs.readFileSync(path.join(agentDir, f), 'utf8')); } catch { return null; } };
  const live = rd('minute-live.json') || { days: [] };
  // 1) honest live score of the brain that was running today
  const old = rd('minute-model.json');
  const last = used[used.length - 1];
  if (old && last && !live.days.some(x => x.day === last)) {
    const samples = built[built.length - 1];
    const model = M.loadModel(old);
    const X = new Float64Array(samples.length * M.NF);
    samples.forEach((s, i) => X.set(s.x, i * M.NF));
    const p = M.predictBatch(model, X, samples.length);
    let right = 0, tot = 0, trade = null;
    samples.forEach((s, i) => {
      if (s.y !== 0) { tot++; if (Math.sign(p[i]) === Math.sign(s.y)) right++; }
      if (!trade && old.theta != null && Math.abs(p[i]) >= old.theta) trade = { sym: s.sym, minute: s.minute, side: p[i] > 0 ? 'BUY' : 'SELL', net: +(Math.sign(p[i]) * s.y - SLIP - COST).toFixed(2) };
    });
    live.days.push({ day: last, n: tot, accPct: tot ? +(100 * right / tot).toFixed(1) : null, trade });
    live.days = live.days.slice(-250);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'minute-live.json'), JSON.stringify(live));
  }
  // 2) experience: outcomes of the brain's own paper trades (written at settlement) and of the user's real same-day trades
  const exp = rd('minute-experience.json') || { items: [], seen: [] };
  const jr = rd('real-journal.json');
  for (const c of (jr && jr.closed) || []) {
    const key = 'real:' + c.id + ':' + c.exitDay;
    if (c.kind !== 'intraday' || !c.entryAt || !Number.isFinite(c.movePct) || exp.seen.includes(key)) continue;
    exp.seen.push(key);
    let best = null;
    const snaps = D.loadDay(minDir, c.entryDay);
    M.walk(snaps, (i, mn, rows) => {
      const dt = Math.abs(snaps[i].t - c.entryAt);
      const row = rows.find(o => o.sym === c.sym);
      if (row && mn >= 570 && mn <= 885 && (!best || dt < best.dt)) best = { dt, x: Array.from(row.x) };
    });
    if (best && best.dt < 20 * 60000) exp.items.push({ id: key, day: c.entryDay, sym: c.sym, x: best.x, y: c.movePct, src: 'real' });
  }
  exp.items = exp.items.slice(-2000);
  exp.seen = exp.seen.slice(-4000);
  fs.writeFileSync(path.join(agentDir, 'minute-experience.json'), JSON.stringify(exp));
  // 3) retrain on everything, the experience counted extra
  const r = M.train(built, { extra: exp.items });
  const meta = { at: Date.now(), trainedOnDay: today, daysRecorded: list.length, daysUsable: built.length };
  if (r.ok) {
    fs.writeFileSync(path.join(agentDir, 'minute-model.json'), JSON.stringify(r.model));
    fs.writeFileSync(path.join(agentDir, 'minute-evidence.json'), JSON.stringify({ ...meta, ok: true, ...r.evidence }));
  } else {
    fs.writeFileSync(path.join(agentDir, 'minute-evidence.json'), JSON.stringify({ ...meta, ok: false, reason: r.reason }));
  }
  parentPort.postMessage({ ok: true });
} catch (e) {
  parentPort.postMessage({ ok: false, error: e.message });
}
