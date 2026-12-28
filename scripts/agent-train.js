#!/usr/bin/env node
'use strict';

/**
 * Runs the learning agents through history in the foreground and saves the same checkpoint the
 * server's worker uses (data/agent/population.json), so the Agent page starts already caught up.
 *
 *   node scripts/agent-train.js [--data data] [--fresh] [--until 2020-12-31] [--weeks 200] [--out dir] [--seed-offset N] [--v3] [--no-skim] [--members 8] [--allow-hold] [--keep-frac 0.2]
 */

const fs = require('node:fs');
const path = require('node:path');
const { buildDataset } = require('../src/agent/dataset');
const { Population, DEFAULT_MEMBER_COUNT, membersFor } = require('../src/agent/population');
const { buildSummary } = require('../src/agent/summary');

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const DATA = path.resolve(String(arg('data', path.join(__dirname, '..', 'data'))));
const FRESH = Boolean(arg('fresh', false));
const UNTIL = arg('until', null);
const MAXW = Number(arg('weeks', 0)) || Infinity;
const dir = path.resolve(String(arg('out', path.join(DATA, 'agent')))); // --out elsewhere for experiments
const ckpt = path.join(dir, 'population.json');
const istDay = ms => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

const t0 = Date.now();
const ds = buildDataset(DATA, { until: UNTIL });
console.log(`dataset: ${ds.weeks.length} weeks, ${ds.symbols} stocks, ${ds.firstDay} → ${ds.lastDay} (${Date.now() - t0} ms)`);
let pop = null;
if (!FRESH && fs.existsSync(ckpt)) pop = Population.fromJSON(JSON.parse(fs.readFileSync(ckpt, 'utf8')), ds);
if (pop) console.log(`resuming at week ${pop.next}`);
else {
  // --seed-offset N gives every agent a different random start (to check a result is not luck);
  // --v3 switches off the v4 learning upgrades (to measure what they add)
  const off = Number(arg('seed-offset', 0)) || 0;
  const nMembers = Number(arg('members', 0)) || DEFAULT_MEMBER_COUNT;
  const members = membersFor(nMembers).map(m => ({ ...m, seed: m.seed + off * 10 }));
  const hyper = arg('v3', false) ? { inputNoise: 0, rank4: false, doubleDqn: false, skimAt: Infinity } : {};
  if (arg('no-skim', false)) hyper.skimAt = Infinity;
  if (arg('allow-hold', false) || arg('v3', false)) hyper.allowHold = true;
  if (arg('v3', false)) hyper.keepFrac = 0;
  if (arg('keep-frac', null) != null) hyper.keepFrac = Number(arg('keep-frac', 0));
  pop = new Population(ds, { members, hyper });
  console.log(`fresh population · seed offset ${off}${arg('v3', false) ? ' · v3 settings' : ''}`);
}

const save = () => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${ckpt}.tmp`, JSON.stringify(pop.toJSON()));
  fs.renameSync(`${ckpt}.tmp`, ckpt);
  const s = buildSummary(pop, { phase: 'live', progress: { week: pop.next, total: pop.steppable(istDay(Date.now())), pct: 100 } });
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(s));
  return s;
};

const target = Math.min(pop.steppable(istDay(Date.now())), pop.next + MAXW);
let lastYear = null;
const t1 = Date.now();
while (pop.next < target) {
  const r = pop.step();
  const y = r.day.slice(0, 4);
  if (y !== lastYear) {
    lastYear = y;
    const cv = pop.councilRets.reduce((v, x) => v * (1 + x.r), 1);
    const line = pop.agents
      .map(a => `${a.id}:g${a.gen?.n} ₹${Math.round(a.value())} ic${(a.recent.ic.slice(-26).reduce((s, v) => s + v, 0) / Math.max(1, Math.min(26, a.recent.ic.length))).toFixed(3)}`)
      .join('  ');
    console.log(`${r.day}  council ₹${Math.round(10000 * cv)}  champ-switch ₹${Math.round(10000 * pop.followChamp.v)}  ${line}  (${Math.round((Date.now() - t1) / 1000)}s)`);
  }
  if (pop.next % 100 === 0) save();
}
const s = save();
const f = s.follow;
console.log('\n=== walk-forward result (every prediction made before its answer) ===');
console.log(`weeks ${f.weeks} · ₹10,000 → ₹${f.valuePer10k} · avg week ${f.avgWeekPct}% · median ${f.medianWeekPct}% · weeks ≥ +1.5% ${f.hitTargetPct}% · up weeks ${f.upWeeksPct}% · CAGR ${f.cagrPct}% · max DD ${f.maxDdPct}%`);
console.log(`market (equal-weight F&O, same weeks): avg week ${s.market.avgWeekPct}% · CAGR ${s.market.cagrPct}% · NIFTY avg week ${s.nifty.avgWeekPct}%`);
console.log(`(secondary) follow-the-champion: ₹${s.followChampion.valuePer10k} · avg week ${s.followChampion.avgWeekPct}% · CAGR ${s.followChampion.cagrPct}% · max DD ${s.followChampion.maxDdPct}%`);
console.log(`last 52 weeks: avg ${f.last52.avgWeekPct}% · ≥1.5% ${f.last52.hitTargetPct}%`);
console.log(`generations ${s.totalGenerations} · brain updates ${s.stats.stockUpdates} · graded ${s.stats.graded}`);
console.table(s.yearly);
console.table(s.agents.map(a => ({ id: a.id, gen: a.generation, busts: a.busts, wallet: a.wallet, last52avg: a.last52.avgWeekPct, ic26: a.ic26, champion: a.champion, council: a.council })));
console.log('live call:', JSON.stringify(s.live.find(l => l.main), null, 1));
console.log(`done in ${Math.round((Date.now() - t0) / 1000)} s`);
