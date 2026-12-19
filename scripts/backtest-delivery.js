#!/usr/bin/env node
'use strict';

/**
 * Delivery-scanner backtest: replays the evening shortlist + 10:00 confirmation over past sessions
 * and measures what the picks did over the next 1–10 trading days.
 *
 *   evening of day D   score every F&O stock on D's bhavcopy (delivery %, daily order blocks,
 *                      participant-OI regime) → top-N non-AVOID shortlist
 *   next session D+1   09:15–10:00 3-minute bars (data/backtest-cache/3m, filled by backtest-ob.js)
 *                      → tape CVD, VWAP, open/prev-close checks → 10:00 core score; entry = 10:00 price
 *   outcome            closes 0/1/3/5/10 trading days later, MFE/MAE, stop vs target first
 *
 * Only the CORE components can be replayed (delivery, daily blocks, the opening tape, regime).
 * Deals, 1-hour blocks, aggressor buy %, the flow engine and the option chain have no free history:
 * they are proven by live tracking only. Weights are fixed by hand, not fitted to this data, so
 * there is no in-sample tuning; the "recent" table (last third of the days) shows stability.
 *
 * With --from 2010-01-01 it replays every session since then. Before late 2019 the bhavcopy comes from
 * NSE's older MTO (delivery) + zipped cm bhavcopy (OHLC) files, prices are put on today's basis for every
 * split / bonus, and the 3-minute tape does not exist, so entries are the next session's open. The
 * score weights were chosen on Dec 2025 → Dec 2026 data, so everything before that is genuinely
 * out of sample. Caveat: the universe is TODAY'S F&O list (survivorship bias; the baseline has the same bias).
 *
 * Usage: node scripts/backtest-delivery.js [--days 250 | --from 2010-01-01] [--shortlist 25] [--data data] [--out file] [--offline] [--quiet]
 */

const fs = require('node:fs');
const path = require('node:path');
const { NseArchiveClient } = require('../src/nse/archive-client');
const { EodCache, weekdaysBack, istDayOf, writeJsonAtomic } = require('../src/nse/eod-cache');
const { htfBlocks, dailyBarsToCandles } = require('../src/engine/htf-orderblocks');
const { scoreStock, regimeOf, bandOf, SCORE_BANDS } = require('../src/engine/delivery-score');
const { advancePick, summarizePicks } = require('../src/engine/delivery-outcomes');
const { tapeFlowStats } = require('../src/engine/tape-flow');
const FNO = require('../src/market/fno-sectors.json');

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const FROM = arg('from', null);
const DAYS = FROM ? 100000 : Math.max(20, Number(arg('days', 250)) || 250);
const SHORTLIST = Math.max(5, Number(arg('shortlist', 25)) || 25);
const DATA = path.resolve(String(arg('data', path.join(__dirname, '..', 'data'))));
const OUT = path.resolve(String(arg('out', path.join(DATA, 'delivery-backtest.json'))));
const OFFLINE = Boolean(arg('offline', false));
// end the window early (a holdout period): only sessions on or before this day are used
const UNTIL = arg('until', null);
// the weights were picked on data from this evening on: earlier sessions are out of sample
const FIT_START = '2025-12-11';
const QUIET = Boolean(arg('quiet', false));
const log = (...a) => {
  if (!QUIET) console.log(...a);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 3-minute bars for one symbol grouped by IST day: Map day → [[tSec,o,h,l,c,v]] */
function loadTape(sym) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(DATA, 'backtest-cache', '3m', `${sym}.json`), 'utf8'));
    const byDay = new Map();
    for (const c of raw.candles || []) {
      const d = istDayOf(c[0] * 1000);
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(c);
    }
    return byDay;
  } catch {
    return null;
  }
}

/** The 09:15→lock window and the bars after it, for one session. */
function splitAtLock(bars, day, lockMin = 600) {
  const lockSec = Date.parse(`${day}T00:00:00+05:30`) / 1000 + lockMin * 60;
  const before = bars.filter(c => c[0] + 180 <= lockSec); // bars that CLOSED by the lock
  const after = bars.filter(c => c[0] >= lockSec).map(c => ({ h: c[2], l: c[3] }));
  return { before, after };
}

/** Weekdays from `a` to `b` inclusive, oldest first. */
function weekdaysBetween(a, b) {
  const out = [];
  for (let t = Date.parse(`${a}T12:00:00Z`); t <= Date.parse(`${b}T12:00:00Z`); t += 86400000) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/** Keeps only what summaries need (the whole-universe table has ~1M rows over 16 years). */
const slim = (o, extra) => ({
  ret_1d: o.ret_1d,
  ret_3d: o.ret_3d,
  ret_5d: o.ret_5d,
  ret_10d: o.ret_10d,
  mfe_pct: o.mfe_pct,
  mae_pct: o.mae_pct,
  first_hit: o.first_hit,
  status: o.status,
  ...extra,
});

function bandTable(rows, scoreKey) {
  return {
    bands: SCORE_BANDS.map(([lo, hi]) => {
      const band = `${lo}–${hi > 100 ? 100 : hi}`;
      return { band, ...summarizePicks(rows.filter(r => bandOf(r[scoreKey]) === band)) };
    }),
  };
}

// Node's HTTP client can throw an uncaught assertion when NSE drops a keep-alive socket mid-response;
// the affected request then times out and is retried, so a long download must not die on it.
process.on('uncaughtException', err => {
  if (/undici|assert\(!this\.paused\)/.test(String(err.stack || err.message))) {
    console.error('(ignored a dropped connection)');
    return;
  }
  console.error(err.stack || err.message);
  process.exit(1);
});

async function main() {
  const universe = Object.keys(FNO);
  const nse = new NseArchiveClient();
  const cache = new EodCache({ dir: path.join(DATA, 'nse'), nse, symbols: universe, adjustDays: Infinity });
  const today = UNTIL ? String(UNTIL) : istDayOf(Date.now());
  // history before the first test day (60 sessions ≈ 90 calendar days) + the window + 10 days of outcomes
  const want = FROM
    ? weekdaysBetween(new Date(Date.parse(`${FROM}T12:00:00Z`) - 100 * 86400000).toISOString().slice(0, 10), today)
    : weekdaysBack(today, DAYS + 75).reverse();
  if (!OFFLINE) {
    let fetched = 0;
    let failed = 0;
    const todo = want.filter(d => !cache.bhavDays().includes(d) || !fs.existsSync(cache.file('poi', d)));
    const fetchOne = async d => {
      // participant OI starts in 2012 and index closes in 2013; before that the regime stays neutral
      const kinds = ['bhav'];
      if (d >= '2012-01-01') kinds.push('poi');
      if (d >= '2013-01-01') kinds.push('index');
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const got = await cache.ensureDay(d, kinds);
          if (got.bhav) fetched++;
          return;
        } catch (err) {
          await sleep(4000 * attempt);
        }
      }
      failed++;
    };
    const CONC = 3;
    for (let i = 0; i < todo.length; i += CONC) {
      await Promise.all(todo.slice(i, i + CONC).map(fetchOne));
      await sleep(150);
      if ((i / CONC) % 50 === 0) {
        log(`  downloading… ${Math.min(i + CONC, todo.length)}/${todo.length}`);
        try {
          writeJsonAtomic(path.join(cache.dir, 'missing.json'), cache.missing);
        } catch {
          // in memory only
        }
      }
    }
    try {
      writeJsonAtomic(path.join(cache.dir, 'missing.json'), cache.missing);
    } catch {
      // in memory only
    }
    log(`NSE files: ${fetched} sessions downloaded, ${failed} failed, ${cache.bhavDays().length} sessions cached`);
  }
  const sessions = cache.bhavDays().filter(d => d <= today);
  if (sessions.length < 70) throw new Error(`only ${sessions.length} sessions of bhavcopy cached; need 70+`);

  log('loading 3-minute tape cache…');
  const tapeBySym = new Map();
  for (const s of universe) tapeBySym.set(s, loadTape(s));

  // the test window: evenings that have 60 sessions before them and a next session after
  const fromIdx = FROM ? sessions.findIndex(d => d >= FROM) : -1;
  const firstIdx = Math.max(60, FROM ? Math.max(0, fromIdx) : sessions.length - 1 - DAYS);
  const evenings = sessions.slice(firstIdx, sessions.length - 1);
  const picks = [];
  const baseline = [];
  const universeRows = [];
  let withTape = 0;
  let withoutTape = 0;

  for (const day of evenings) {
    const next = sessions[sessions.indexOf(day) + 1];
    const regime = regimeOf({ poi: cache.poi(day)?.byType, poiHistory: cache.poiHistory(day), niftyCloses: cache.niftyCloses(day) });
    const scored = [];
    for (const sym of universe) {
      const hist = cache.history(sym, day, 60);
      const last = hist[hist.length - 1];
      if (!last || last.d !== day || !(last.c > 0)) continue;
      const daily = htfBlocks(dailyBarsToCandles(hist), last.c, 'D');
      const ev = scoreStock({ hist, deals: null, daily, regime, refPrice: last.c });
      const nb = cache.after(sym, next, 11);
      scored.push({ sym, hist, last, ev, nb });
      // baseline (and the universe-wide score check): every stock, entered at the next session's open
      if (nb[0]?.d === next && nb[0].o > 0) {
        const o = advancePick({ pick_date: next, entry: nb[0].o }, { bars: nb });
        baseline.push(slim(o, { day: next }));
        const atOpen = scoreStock({ hist, deals: null, daily: htfBlocks(dailyBarsToCandles(hist), nb[0].o, 'D'), session: { open: nb[0].o, prev: last.c }, regime, refPrice: nb[0].o });
        universeRows.push(slim(o, { day: next, core: atOpen.coreScore, eveningCore: ev.coreScore }));
      }
    }
    scored.sort((a, b) => b.ev.score - a.ev.score || b.ev.coreScore - a.ev.coreScore);
    const shortlist = scored.slice(0, SHORTLIST);

    for (const r of shortlist) {
      const tapeDays = tapeBySym.get(r.sym);
      const bars = tapeDays?.get(next) || null;
      let entry = null;
      let live = null;
      let entryDayBars = null;
      if (bars && bars.length > 20) {
        const { before, after } = splitAtLock(bars, next);
        if (before.length >= 5) {
          entry = before[before.length - 1][4];
          const tape = tapeFlowStats(before, { minBars: 3 });
          live = { ltp: entry, vwap: tape?.vwap || null, open: before[0][1], prev: r.last.c, tape };
          entryDayBars = after;
        }
      }
      const nb = r.nb;
      if (nb[0]?.d !== next || !(nb[0].o > 0)) continue;
      if (!entry) {
        // no tape for that session: enter at its open
        entry = nb[0].o;
        withoutTape++;
      } else withTape++;
      const daily = htfBlocks(dailyBarsToCandles(r.hist), entry, 'D');
      const session = { open: nb[0].o, prev: r.last.c };
      const res = scoreStock({ hist: r.hist, deals: null, daily, live, session, regime, refPrice: entry });
      const o = advancePick(
        { pick_date: next, entry, stop: res.levels.stop, target: res.levels.target },
        { bars: nb, entryDayBars }
      );
      const comp = Object.fromEntries(res.components.map(c => [c.key, c.pts]));
      picks.push({
        evening: day,
        day: next,
        symbol: r.sym,
        sector: FNO[r.sym]?.sector || 'Other',
        hasTape: Boolean(live),
        eveningCore: r.ev.coreScore,
        core: res.coreScore,
        verdict: res.verdict,
        regime: regime.label,
        entry,
        stop: res.levels.stop,
        target: res.levels.target,
        delivery: comp.delivery,
        reversal: comp.reversal,
        htf: comp.htf,
        gap: comp.gap,
        confirm: live ? comp.confirm : null,
        ...o,
      });
    }
  }

  const tapePicks = picks.filter(p => p.hasTape);
  // "recent" = the last ~year, or the last third of a short window
  const recentFrom = evenings[Math.max(0, Math.min(evenings.length - 250, Math.floor((evenings.length * 2) / 3)))] || evenings[0];
  const median = xs => {
    const v = xs.slice().sort((a, b) => a - b);
    return v.length ? v[Math.floor(v.length / 2)] : 0;
  };
  const lift = key => {
    const rows = picks.filter(p => typeof p[key] === 'number');
    const m = median(rows.map(p => p[key]));
    return { key, split: m, hi: summarizePicks(rows.filter(p => p[key] > m)), lo: summarizePicks(rows.filter(p => p[key] <= m)) };
  };
  const by = (rows, fn) => {
    const m = new Map();
    for (const r of rows) {
      const k = fn(r);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return [...m.entries()].map(([key, rs]) => ({ key, ...summarizePicks(rs) })).sort((a, b) => b.n - a.n);
  };

  // Market-adjusted view: each row's return minus that day's average over every F&O stock entered the same
  // open. Separates stock selection from "the whole market bounced after a crash day".
  const dayAvg = new Map();
  for (const r of universeRows) {
    for (const h of ['ret_1d', 'ret_5d']) {
      if (typeof r[h] !== 'number') continue;
      const k = `${r.day}|${h}`;
      const a = dayAvg.get(k) || [0, 0];
      a[0] += r[h];
      a[1]++;
      dayAvg.set(k, a);
    }
  }
  const excessOf = (r, h) => {
    const a = dayAvg.get(`${r.day}|${h}`);
    return typeof r[h] === 'number' && a ? r[h] - a[0] / a[1] : null;
  };
  const excessTable = rows => ({
    bands: SCORE_BANDS.map(([lo, hi]) => {
      const band = `${lo}–${hi > 100 ? 100 : hi}`;
      const rs = rows.filter(r => bandOf(r.core) === band);
      const ex5 = rs.map(r => excessOf(r, 'ret_5d')).filter(x => x != null);
      const ex1 = rs.map(r => excessOf(r, 'ret_1d')).filter(x => x != null);
      const perDay = new Map();
      for (const r of rs) perDay.set(r.day, (perDay.get(r.day) || 0) + 1);
      const counts = [...perDay.values()].sort((a, b) => b - a);
      const avg = xs => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : null);
      return {
        band,
        n: rs.length,
        days: perDay.size,
        top10DaysSharePct: rs.length ? Math.round((counts.slice(0, 10).reduce((a, b) => a + b, 0) / rs.length) * 1000) / 10 : null,
        excess5: { upPct: ex5.length ? Math.round((ex5.filter(x => x > 0).length / ex5.length) * 1000) / 10 : null, avg: avg(ex5) },
        excess1: { upPct: ex1.length ? Math.round((ex1.filter(x => x > 0).length / ex1.length) * 1000) / 10 : null, avg: avg(ex1) },
      };
    }),
  });
  const yearOf = r => String(r.day).slice(0, 4);
  const years = [...new Set(picks.map(yearOf))].sort();
  const byYear = years.map(y => {
    const pk = picks.filter(p => yearOf(p) === y);
    const bs = baseline.filter(p => yearOf(p) === y);
    const top = universeRows.filter(p => yearOf(p) === y && p.core >= 70);
    const ex = top.map(r => excessOf(r, 'ret_5d')).filter(x => x != null);
    const exAvg = ex.length ? Math.round((ex.reduce((a, b) => a + b, 0) / ex.length) * 100) / 100 : null;
    return { year: y, picks: summarizePicks(pk), baseline: summarizePicks(bs), universeTop: summarizePicks(top), universeTopExcess5: { n: ex.length, avg: exAvg, upPct: ex.length ? Math.round((ex.filter(x => x > 0).length / ex.length) * 1000) / 10 : null } };
  });
  const oos = r => String(r.day) < FIT_START;
  const slice = fn => ({
    nPicks: picks.filter(fn).length,
    picks: summarizePicks(picks.filter(fn)),
    baseline: summarizePicks(baseline.filter(fn)),
    universe: bandTable(universeRows.filter(fn), 'core'),
    universeExcess: excessTable(universeRows.filter(fn)),
    shortlistBands: bandTable(picks.filter(fn), 'core'),
  });

  const result = {
    generatedAt: Date.now(),
    from: evenings[0],
    to: sessions[sessions.length - 1],
    nDays: evenings.length,
    nPicks: picks.length,
    shortlist: SHORTLIST,
    coverage: { withTape, withoutTape, tapeFrom: tapePicks[0]?.day || null },
    method:
      'Evening shortlist (top N by evening score) traded next session. 10:00 entry where 3-minute tape exists (2026 only), else the next open. Stop under the daily demand zone or 1.5 ATR, target 2R; a daily bar touching both counts as STOP. Score v2 weights chosen from a feature study (sign consistent across both halves of Jun–Dec 2026), fixed by hand, not optimised.',
    scoreVersion: 2,
    survivorship: 'Universe is today\'s F&O list, so delisted / dropped stocks are missing; the all-stock baseline shares the bias.',
    prices: 'Put on today\'s basis for every split / bonus (NSE PREVCLOSE ≠ last close by >12%); dividends are not adjusted.',
    byYear,
    outOfSample: { before: FIT_START, note: 'weights were chosen on data from this day on, so these rows are out of sample', ...slice(oos) },
    inSample: { from: FIT_START, ...slice(r => !oos(r)) },
    overall: summarizePicks(picks),
    withTape: summarizePicks(tapePicks),
    baseline: summarizePicks(baseline),
    calibration: bandTable(picks, 'core'),
    eveningCalibration: bandTable(picks, 'eveningCore'),
    universe: { calibration: bandTable(universeRows, 'core'), excess: excessTable(universeRows), note: 'every F&O stock each day, entered at the next open — does the score sort the whole market, not just the shortlist?' },
    recent: { from: recentFrom, calibration: bandTable(picks.filter(p => p.evening >= recentFrom), 'core'), overall: summarizePicks(picks.filter(p => p.evening >= recentFrom)) },
    byVerdict: by(picks, p => p.verdict),
    byRegime: by(picks, p => p.regime),
    bySector: by(picks, p => p.sector).slice(0, 12),
    lift: [lift('delivery'), lift('reversal'), lift('gap'), lift('htf'), lift('confirm')],
    recentPicks: picks.slice(-150).reverse(),
  };
  writeJsonAtomic(OUT, result);
  const fmt = s => `n=${s.n} up5d=${s.d5.upPct}% avg5d=${s.d5.avg}% up10d=${s.d10.upPct}% target-first=${s.targetFirstPct}% stop-first=${s.stopFirstPct}%`;
  log(`\nDelivery backtest ${result.from} → ${result.to}: ${result.nDays} evenings, ${result.nPicks} picks (${withTape} with 10:00 tape)`);
  log(`  picks    ${fmt(result.overall)}`);
  log(`  baseline ${fmt(result.baseline)}  (every F&O stock, next-day open)`);
  log('  shortlist core-score bands:');
  for (const b of result.calibration.bands) log(`    ${b.band.padEnd(7)} ${fmt(b)}`);
  log('  whole-universe core-score bands (next-open entry):');
  for (const b of result.universe.calibration.bands) log(`    ${b.band.padEnd(7)} ${fmt(b)}`);
  log('  by year (shortlist vs all-stock baseline, 5-day up% / avg%; universe core 70+):');
  for (const y of byYear) log(`    ${y.year}  n=${String(y.picks.n).padStart(5)}  picks ${y.picks.d5.upPct}% ${y.picks.d5.avg}%   base ${y.baseline.d5.upPct}% ${y.baseline.d5.avg}%   top70 n=${y.universeTop.n} ${y.universeTop.d5.upPct}% ${y.universeTop.d5.avg}%`);
  log('  market-adjusted (return minus the same-day all-stock average), whole period:');
  for (const b of result.universe.excess.bands) log(`    ${b.band.padEnd(7)} n=${b.n} on ${b.days} days (10 busiest days = ${b.top10DaysSharePct}%)  5d vs market: ${b.excess5.avg}% avg, ${b.excess5.upPct}% beat it;  1d: ${b.excess1.avg}%`);
  log(`  out of sample (< ${FIT_START}): picks ${fmt(result.outOfSample.picks)}`);
  log(`                          baseline ${fmt(result.outOfSample.baseline)}`);
  for (const b of result.outOfSample.universe.bands) log(`    OOS universe ${b.band.padEnd(7)} ${fmt(b)}`);
  for (const l of result.lift) log(`  lift ${l.key.padEnd(9)} hi: up5d=${l.hi.d5.upPct}% avg5d=${l.hi.d5.avg}%  lo: up5d=${l.lo.d5.upPct}% avg5d=${l.lo.d5.avg}%`);
  console.error(`delivery backtest: ${result.nPicks} picks through ${result.to}`);
}

main().catch(err => {
  console.error(err.stack || err.message);
  process.exit(1);
});
