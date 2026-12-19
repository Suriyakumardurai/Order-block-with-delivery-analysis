'use strict';

/**
 * Delivery scanner: a once-a-day pipeline that turns NSE's end-of-day delivery data, the free
 * participant-OI and deals files, daily + 1-hour order blocks, the 09:15–10:00 live tape and the
 * option chain into one score per F&O stock — then records the 10:00 shortlist and follows it for
 * 10 trading days so the score's real track record can be shown beside it.
 *
 * Timeline (IST, driven by the service poll tick — no cron):
 *   ≥ 18:30           EOD files for the day → evening score for every stock → top-N shortlist
 *   after EOD         1-hour candles for the shortlist → 1-hour order blocks (Upstox)
 *   09:15 → 10:15     live confirmation every poll; option chain from 09:45 every 5 min
 *   first poll ≥ lock the shortlist is written to delivery_picks (entry = LTP) and tracked
 *   after EOD         tracked picks advance; the backtest (scripts/backtest-delivery.js) refreshes
 *
 * Research only. Nothing here places, or suggests the size of, an order.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { getISTParts, getMarketStatus } = require('../market/hours');
const { NseArchiveClient } = require('../nse/archive-client');
const { EodCache, weekdaysBack, writeJsonAtomic, readJson } = require('../nse/eod-cache');
const { htfBlocks, dailyBarsToCandles } = require('../engine/htf-orderblocks');
const { scoreStock, regimeOf, calibrate, bandOf } = require('../engine/delivery-score');
const { advancePick, summarizePicks } = require('../engine/delivery-outcomes');
const { tapeFlowStats } = require('../engine/tape-flow');

const HISTORY_DAYS = 70; // weekdays of bhavcopy kept warm (≥ 60 trading days for the daily blocks)
const EOD_READY_MIN = 18 * 60 + 30;
const SESSION_OPEN_MIN = 9 * 60 + 15;
const SESSION_CLOSE_MIN = 15 * 60 + 30;
const CHAIN_START_MIN = 9 * 60 + 45;

function parseHm(s, dflt) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return dflt;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= SESSION_OPEN_MIN && v < SESSION_CLOSE_MIN ? v : dflt;
}

function addDays(day, n) {
  return new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

class DeliveryService {
  /**
   * @param {object} o {
   *   dataDir, store,
   *   getBroker: () => broker client (Upstox / Zerodha),
   *   getUniverse: () => [{ symbol, name, sector }],
   *   getLive: sym => { stock, card, candles1m } | null,
   *   isLiveData: () => bool, isBrokerBusy: () => bool,
   *   getConfig: () => config, now?: () => ms, nse?: NseArchiveClient, enabled?: bool
   * }
   */
  constructor(o) {
    this.o = o;
    this.now = o.now || (() => Date.now());
    this.enabled = o.enabled !== false;
    this.dir = path.join(o.dataDir, 'delivery');
    this.nseDir = path.join(o.dataDir, 'nse');
    this.backtestFile = path.join(o.dataDir, 'delivery-backtest.json');
    this.nse = o.nse || new NseArchiveClient();
    this.cache = new EodCache({ dir: this.nseDir, nse: this.nse, symbols: this.universeSymbols(), now: this.now });
    this.eod = null; // evening build for the latest EOD day
    this.hourly = { day: null, at: 0, bySymbol: {} };
    this.chain = { at: 0, bySymbol: {}, errors: 0 };
    this.liveRows = null;
    this.liveAt = 0;
    this.lock = { day: null, at: 0, n: 0 };
    this.status = { running: null, lastError: null, historyReady: false, historyProgress: null };
    this.tries = { eod: 0, deals: 0, hourly: 0, backtest: 0, history: 0 };
    this.backtestRunning = false;
    this.loadLatestEod();
  }

  /** Pause between remote calls (NSE / Upstox); `pauseMs` overrides it (0 in tests). */
  pace(ms) {
    return this.o.pauseMs ?? ms;
  }

  cfg() {
    const c = this.o.getConfig?.() || {};
    return {
      shortlist: Math.max(10, Math.min(50, Number(c.deliveryShortlist) || 25)),
      lockMin: parseHm(c.deliveryLockTime, 10 * 60),
      minScore: Math.max(0, Math.min(100, Number(c.deliveryMinScore) || 50)),
    };
  }

  universe() {
    return (this.o.getUniverse?.() || []).filter(u => u && u.symbol);
  }

  universeSymbols() {
    return this.universe().map(u => u.symbol.toUpperCase());
  }

  shortlistSymbols() {
    return (this.eod?.shortlist || []).map(r => r.symbol);
  }

  // ------------------------------------------------------------------ persistence

  eodFile(day) {
    return path.join(this.dir, `eod-${day}.json`);
  }

  loadLatestEod() {
    try {
      const files = fs.existsSync(this.dir) ? fs.readdirSync(this.dir).filter(f => /^eod-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort() : [];
      if (files.length) this.eod = readJson(path.join(this.dir, files[files.length - 1]));
      if (this.eod && this.eod.version !== 2) this.forceEod = true; // built by an older score
      const hf = readJson(path.join(this.dir, 'hourly.json'));
      if (hf && hf.day) this.hourly = hf;
      const lk = readJson(path.join(this.dir, 'lock.json'));
      if (lk && lk.day) this.lock = lk;
    } catch {
      // rebuilt on the next tick
    }
  }

  getBacktest() {
    return readJson(this.backtestFile);
  }

  // ------------------------------------------------------------------ the clock

  /** The calendar day whose EOD files should exist now: today after 18:30 on a weekday, else the previous weekday. */
  eodTargetDay(nowMs = this.now()) {
    const ist = getISTParts(new Date(nowMs));
    const weekday = ist.weekday !== 'Sat' && ist.weekday !== 'Sun';
    if (weekday && ist.minutesOfDay >= EOD_READY_MIN) return ist.dateStr;
    return weekdaysBack(addDays(ist.dateStr, -1), 1)[0];
  }

  phase(nowMs = this.now()) {
    const mkt = getMarketStatus(new Date(nowMs));
    const ist = mkt.ist;
    const today = ist.dateStr;
    const eodDay = this.eod?.day || null;
    if (!eodDay) return 'NO_DATA';
    if (eodDay >= today) return 'EVENING';
    if (!mkt.isTradingDay) return 'PRE_MARKET';
    const m = ist.minutesOfDay;
    if (m < SESSION_OPEN_MIN) return 'PRE_MARKET';
    if (m >= SESSION_CLOSE_MIN) return this.lock.day === today ? 'LOCKED_CLOSED' : 'CLOSED';
    if (this.lock.day === today) return 'LOCKED';
    return 'LIVE_CONFIRM';
  }

  // ------------------------------------------------------------------ jobs

  /** Called every service poll tick (market open or not). Never throws; one job at a time. */
  tick(nowMs = this.now()) {
    if (!this.enabled || this.status.running) return null;
    const job = this.nextJob(nowMs);
    if (!job) return null;
    this.status.running = job.name;
    Promise.resolve()
      .then(job.run)
      .then(() => {
        this.status.lastError = null;
      })
      .catch(err => {
        this.status.lastError = `${job.name}: ${err.message}`;
        console.warn(`[delivery] ${job.name} failed: ${err.message}`);
      })
      .finally(() => {
        this.status.running = null;
      });
    return job.name;
  }

  nextJob(nowMs) {
    const mkt = getMarketStatus(new Date(nowMs));
    const ist = mkt.ist;
    const target = this.eodTargetDay(nowMs);
    const broker = this.o.getBroker?.();
    const brokerOk = Boolean(broker?.isConnected?.());

    // 1. history backfill (first run: ~70 files, a few minutes; never during market hours)
    if (!this.status.historyReady && !mkt.open && nowMs - this.tries.history > 30 * 60000) {
      return { name: 'history', run: () => this.backfillHistory(target) };
    }
    // 2. tonight's (or the latest) EOD
    if ((this.forceEod || !this.eod || this.eod.day < target) && (this.forceEod || nowMs - this.tries.eod > (this.eod ? 30 : 5) * 60000)) {
      return { name: 'eod', run: () => this.runEod(target) };
    }
    // 3. 1-hour order blocks for the shortlist (outside market hours, broker idle)
    if (
      this.eod?.shortlist?.length &&
      this.hourly.day !== this.eod.day &&
      brokerOk &&
      typeof broker.fetchCandlesRange === 'function' &&
      !mkt.open &&
      !this.o.isBrokerBusy?.() &&
      nowMs - this.tries.hourly > 20 * 60000
    ) {
      return { name: 'hourly', run: () => this.buildHourly() };
    }
    // 4. option chain during the session
    if (mkt.open && brokerOk && typeof broker.fetchOptionChain === 'function' && this.eod?.shortlist?.length) {
      const m = ist.minutesOfDay;
      const every = m < 10 * 60 + 15 ? 5 : 15;
      if (m >= CHAIN_START_MIN && nowMs - this.chain.at >= every * 60000 - 5000) {
        return { name: 'chain', run: () => this.refreshChain() };
      }
    }
    // 5. backtest refresh (child process, outside market hours): the full 2010 → today replay takes ~25 min
    //    of CPU, so it re-runs weekly, and the first time there is none
    if (!mkt.open && this.eod && !this.backtestRunning && nowMs - this.tries.backtest > 6 * 3600000) {
      const bt = this.getBacktest();
      if (!bt || bt.scoreVersion !== 2 || nowMs - (bt.generatedAt || 0) > 7 * 86400000) return { name: 'backtest', run: () => this.runBacktest() };
    }
    return null;
  }

  async backfillHistory(target) {
    this.tries.history = this.now();
    const days = weekdaysBack(target, HISTORY_DAYS).reverse();
    let done = 0;
    for (const d of days) {
      const had = this.cache.bhavDays().includes(d);
      await this.cache.ensureDay(d);
      done++;
      this.status.historyProgress = `${done}/${days.length}`;
      if (!had) await sleep(this.pace(400)); // polite: ~2.5 files a second at most
    }
    this.status.historyReady = true;
    this.status.historyProgress = null;
    // an evening built on a partial history is rebuilt on the full one
    this.forceEod = true;
  }

  async runEod(target) {
    this.tries.eod = this.now();
    // the target day, and any weekday before it we have not seen (a missed evening)
    for (const d of weekdaysBack(target, 5).reverse()) await this.cache.ensureDay(d);
    try {
      await this.cache.refreshDeals();
    } catch {
      // deals are optional
    }
    const days = this.cache.bhavDays().filter(d => d <= target);
    const latest = days[days.length - 1];
    if (!latest) throw new Error('no NSE bhavcopy available yet');
    if (this.forceEod || !this.eod || this.eod.day !== latest) this.buildEvening(latest);
    this.forceEod = false;
    this.advanceOutcomes();
  }

  /** Scores every stock on `day`'s EOD data and keeps the top-N (non-AVOID) as the next session's shortlist. */
  buildEvening(day) {
    const { shortlist, minScore } = this.cfg();
    const regime = regimeOf({ poi: this.cache.poi(day)?.byType, poiHistory: this.cache.poiHistory(day), niftyCloses: this.cache.niftyCloses(day) });
    const dealsBySym = new Map();
    for (const d of this.cache.deals(day)) {
      if (!dealsBySym.has(d.symbol)) dealsBySym.set(d.symbol, []);
      dealsBySym.get(d.symbol).push(d);
    }
    const meta = new Map(this.universe().map(u => [u.symbol.toUpperCase(), u]));
    const scored = [];
    for (const sym of meta.keys()) {
      const hist = this.cache.history(sym, day, 60);
      const last = hist[hist.length - 1];
      if (!last || last.d !== day || !(last.c > 0)) continue;
      const daily = htfBlocks(dailyBarsToCandles(hist), last.c, 'D');
      const res = scoreStock({ hist, deals: dealsBySym.get(sym), daily, hourly: null, live: null, deriv: null, regime, refPrice: last.c, minScore });
      scored.push({ symbol: sym, name: meta.get(sym)?.name || sym, sector: meta.get(sym)?.sector || 'Other', close: last.c, ...res });
    }
    scored.sort((a, b) => b.score - a.score || b.coreScore - a.coreScore);
    const picks = scored.slice(0, shortlist);
    this.eod = {
      day,
      builtAt: this.now(),
      version: 2,
      regime,
      dealsCount: [...dealsBySym.values()].reduce((s, l) => s + l.length, 0),
      scoredCount: scored.length,
      shortlist: picks,
      cautions: scored.filter(r => r.why.length).slice(0, 15).map(r => ({ symbol: r.symbol, sector: r.sector, close: r.close, why: r.why, score: r.score })),
      all: scored.map(r => ({ symbol: r.symbol, score: r.score, coreScore: r.coreScore, verdict: r.verdict })),
    };
    this.liveRows = null;
    try {
      writeJsonAtomic(this.eodFile(day), this.eod);
    } catch {
      // memory only
    }
    console.log(`[delivery] EOD ${day}: scored ${scored.length}, shortlist ${picks.length}, regime ${regime.label}`);
    return this.eod;
  }

  async buildHourly() {
    this.tries.hourly = this.now();
    const broker = this.o.getBroker();
    const day = this.eod.day;
    const from = addDays(day, -45);
    const bySymbol = {};
    let n = 0;
    for (const sym of this.shortlistSymbols()) {
      try {
        const candles = await broker.fetchCandlesRange(sym, 'hours', 1, from, day);
        if (candles?.length) {
          bySymbol[sym] = candles.map(c => [Math.floor(c.ts / 1000), c.o, c.h, c.l, c.c, c.v]);
          n++;
        }
      } catch (err) {
        if (err.status === 429 || err.status === 401) throw err;
      }
      await sleep(this.pace(300));
    }
    this.hourly = { day, at: this.now(), bySymbol, n };
    try {
      writeJsonAtomic(path.join(this.dir, 'hourly.json'), this.hourly);
    } catch {
      // memory only
    }
  }

  async refreshChain() {
    const broker = this.o.getBroker();
    const bySymbol = { ...this.chain.bySymbol };
    let errors = 0;
    for (const sym of this.shortlistSymbols()) {
      try {
        const ch = await broker.fetchOptionChain(sym);
        if (ch) bySymbol[sym] = { ...ch, at: this.now() };
      } catch (err) {
        errors++;
        if (err.status === 429 || err.status === 401) break;
      }
      await sleep(this.pace(250));
    }
    this.chain = { at: this.now(), bySymbol, errors };
  }

  runBacktest() {
    this.tries.backtest = this.now();
    this.backtestRunning = true;
    const root = path.join(__dirname, '..', '..');
    const args = ['--max-old-space-size=6144', '--env-file-if-exists=.env', 'scripts/backtest-delivery.js', '--from', '2010-01-01', '--out', this.backtestFile, '--data', this.o.dataDir, '--quiet'];
    return new Promise(resolve => {
      execFile(process.execPath, args, { cwd: root, timeout: 90 * 60000, maxBuffer: 16 << 20 }, (err, _o, stderr) => {
        this.backtestRunning = false;
        if (err) console.warn(`[delivery] backtest failed: ${String(stderr || err.message).trim().split('\n').pop()}`);
        else console.log(`[delivery] backtest refreshed through ${this.getBacktest()?.to || '?'}`);
        resolve();
      });
    });
  }

  // ------------------------------------------------------------------ live

  /** Live inputs for one shortlisted stock from the main service's state. */
  liveInputs(sym, nowMs) {
    const x = this.o.getLive?.(sym);
    const s = x?.stock;
    if (!s || !(s.ltp > 0)) return null;
    const today = getISTParts(new Date(nowMs)).dateStr;
    const base = Date.parse(`${today}T09:15:00+05:30`) / 1000;
    const bars = (x.candles1m || []).filter(c => Array.isArray(c) && c[0] >= base);
    const tape = tapeFlowStats(bars, { minBars: 3 });
    const aggr = String(s.buy_pct_src || '').includes('AGGRESSOR');
    return {
      live: {
        ltp: s.ltp,
        vwap: s.vwap || tape?.vwap || null,
        open: bars[0]?.[1] || null,
        prev: s.prev || null,
        tape,
        aggressorBuyPct: aggr ? s.buy_pct : null,
        aggressorReliable: aggr,
        flowSide: x.card?.side || null,
        strengthScore: x.card?.strengthScore ?? null,
      },
      deriv: {
        buildup: x.card?.oiSrc ? x.card.buildup : null,
        doi: x.card?.oiSrc ? x.card.doi : null,
        chain: this.chain.bySymbol[sym] || null,
      },
      card: x.card || null,
    };
  }

  /** Re-scores the shortlist; called after every main poll. Locks the picks at the lock time. */
  onPoll(nowMs = this.now()) {
    if (!this.enabled || !this.eod?.shortlist?.length) return;
    const mkt = getMarketStatus(new Date(nowMs));
    const today = mkt.ist.dateStr;
    if (!mkt.open || this.eod.day >= today || !this.o.isLiveData?.()) return;
    this.liveRows = this.scoreRows(nowMs, true);
    this.liveAt = nowMs;
    const { lockMin } = this.cfg();
    if (mkt.ist.minutesOfDay >= lockMin && this.lock.day !== today) this.lockPicks(today, nowMs);
  }

  scoreRows(nowMs, withLive) {
    const { minScore } = this.cfg();
    const bt = this.getBacktest();
    const day = this.eod.day;
    const regime = this.eod.regime;
    const dealsBySym = new Map();
    for (const d of this.cache.deals(day)) {
      if (!dealsBySym.has(d.symbol)) dealsBySym.set(d.symbol, []);
      dealsBySym.get(d.symbol).push(d);
    }
    return this.eod.shortlist
      .map(ev => {
        const sym = ev.symbol;
        const li = withLive ? this.liveInputs(sym, nowMs) : null;
        const hist = this.cache.history(sym, day, 60);
        const ref = li?.live?.ltp || ev.close;
        const daily = htfBlocks(dailyBarsToCandles(hist), ref, 'D');
        const hc = this.hourly.day === day ? this.hourly.bySymbol[sym] : null;
        const hourly = hc ? htfBlocks(hc, ref, '1H') : null;
        const res = scoreStock({
          hist,
          deals: dealsBySym.get(sym),
          daily,
          hourly,
          live: li?.live || null,
          deriv: li?.deriv || null,
          regime,
          refPrice: ref,
          minScore,
        });
        return {
          symbol: sym,
          name: ev.name,
          sector: ev.sector,
          close: ev.close,
          ltp: li?.live?.ltp ?? null,
          chgPct: li?.live?.prev > 0 ? Math.round(((li.live.ltp - li.live.prev) / li.live.prev) * 10000) / 100 : null,
          eveningScore: ev.score,
          ...res,
          // before the open the core score has no gap part, so it is on the evening scale
          calibration: calibrate(
            res.coreScore,
            res.components.find(c => c.key === 'gap')?.pending ? bt?.eveningCalibration : bt?.calibration
          ),
          calibrationScale: res.components.find(c => c.key === 'gap')?.pending ? 'evening' : 'session',
          band: bandOf(res.coreScore),
          flow: li?.card
            ? { side: li.card.side, agree: li.card.agree, totalChecks: li.card.totalChecks, strengthScore: li.card.strengthScore, buildup: li.card.buildup, doi: li.card.doi }
            : null,
        };
      })
      .sort((a, b) => b.score - a.score);
  }

  lockPicks(today, nowMs) {
    const rows = this.liveRows || [];
    let n = 0;
    for (const r of rows) {
      if (!(r.ltp > 0)) continue;
      const ok = this.o.store.insertDeliveryPick({
        pick_date: today,
        symbol: r.symbol,
        sector: r.sector,
        locked_at: nowMs,
        score: r.score,
        core_score: r.coreScore,
        verdict: r.verdict,
        components: r.components.map(c => ({ key: c.key, pts: c.pts, max: c.max, core: c.core })),
        regime: this.eod.regime,
        entry: r.ltp,
        stop: r.levels.stop,
        target: r.levels.target,
      });
      if (ok) n++;
    }
    this.lock = { day: today, at: nowMs, n };
    try {
      writeJsonAtomic(path.join(this.dir, 'lock.json'), this.lock);
    } catch {
      // memory only
    }
    console.log(`[delivery] locked ${n} picks for ${today}`);
  }

  /** Moves every tracked pick forward on the cached daily bars (the pick day itself counts from close only). */
  advanceOutcomes() {
    const rows = this.o.store.listTrackingDeliveryPicks();
    for (const p of rows) {
      const bars = this.cache.after(p.symbol, p.pick_date, 12);
      const o = advancePick(p, { bars });
      this.o.store.updateDeliveryPickOutcome(p.id, o);
    }
    return rows.length;
  }

  // ------------------------------------------------------------------ API

  getSnapshot(nowMs = this.now()) {
    const phase = this.phase(nowMs);
    const bt = this.getBacktest();
    let rows = [];
    if (this.eod?.shortlist?.length) {
      const liveFresh = this.liveRows && nowMs - this.liveAt < 10 * 60000 && phase !== 'EVENING';
      rows = liveFresh ? this.liveRows : this.scoreRows(nowMs, false);
    }
    return {
      enabled: this.enabled,
      phase,
      config: this.cfg(),
      eodDay: this.eod?.day || null,
      builtAt: this.eod?.builtAt || null,
      regime: this.eod?.regime || null,
      scoredCount: this.eod?.scoredCount || 0,
      rows,
      cautions: this.eod?.cautions || [],
      sources: {
        bhav: this.eod?.day || null,
        historyDays: this.cache.bhavDays().length,
        historyProgress: this.status.historyProgress,
        deals: this.eod ? { day: this.eod.day, n: this.eod.dealsCount } : null,
        poi: this.eod?.regime?.fiiLongPct != null ? this.eod.day : null,
        hourly: this.hourly.day ? { day: this.hourly.day, at: this.hourly.at, n: this.hourly.n || Object.keys(this.hourly.bySymbol || {}).length } : null,
        chain: this.chain.at ? { at: this.chain.at, n: Object.keys(this.chain.bySymbol).length, errors: this.chain.errors } : null,
        live: this.liveAt || null,
      },
      lock: this.lock,
      job: { running: this.status.running, lastError: this.status.lastError },
      backtest: bt
        ? {
            from: bt.from,
            to: bt.to,
            generatedAt: bt.generatedAt,
            nPicks: bt.nPicks,
            nDays: bt.nDays,
            overall: bt.overall,
            baseline: bt.baseline,
            topBand: (bt.universe?.calibration?.bands || []).find(b => b.band === '70–100') || null,
            topExcess: (bt.universe?.excess?.bands || []).find(b => b.band === '70–100') || null,
            years: (bt.byYear || []).map(y => ({
              year: y.year,
              n: y.universeTop?.n || 0,
              up5: y.universeTop?.d5?.upPct ?? null,
              avg5: y.universeTop?.d5?.avg ?? null,
              ex5: y.universeTopExcess5?.avg ?? null,
            })),
          }
        : null,
    };
  }

  getTrack({ days = 90 } = {}) {
    const since = addDays(getISTParts(new Date(this.now())).dateStr, -Math.max(1, Math.min(365, Number(days) || 90)));
    const picks = this.o.store.listDeliveryPicks(since);
    const by = key => {
      const m = new Map();
      for (const p of picks) {
        const k = key(p) ?? 'n/a';
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(p);
      }
      return [...m.entries()].map(([k, rs]) => ({ key: k, ...summarizePicks(rs) })).sort((a, b) => String(a.key).localeCompare(String(b.key), undefined, { numeric: true }));
    };
    const bt = this.getBacktest();
    return {
      live: {
        overall: summarizePicks(picks),
        byVerdict: by(p => p.verdict),
        byBand: by(p => bandOf(p.core_score)),
        picks: picks.slice(0, 200),
      },
      backtest: bt || null,
    };
  }

  async manualRefresh() {
    if (this.status.running) return { ok: false, error: `busy (${this.status.running})` };
    if (this.now() - (this.manualAt || 0) < 60000) return { ok: false, error: 'wait a minute between refreshes' };
    this.manualAt = this.now();
    this.tries.eod = 0;
    this.tries.hourly = 0;
    this.forceEod = true; // rebuild the latest day's evening scores
    this.hourly = { day: null, at: 0, bySymbol: {} };
    return { ok: true, started: this.tick() };
  }
}

module.exports = { DeliveryService, parseHm, addDays };
