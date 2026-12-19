'use strict';

const { getMarketStatus } = require('../market/hours');
const {
  DELIVERY_DAILY,
  istDay,
  dayStartMs,
  buildIndex,
  extractSignals,
  gradeFunnel,
  gradeDeliveryIntraday,
  buildFunnelScorecard,
  buildDeliveryScorecard,
} = require('../engine/scorecard');

const IN_SESSION_EVERY_MS = 10 * 60000; // grade the due horizons every 10 minutes while the market is open
const OFF_HOURS_EVERY_MS = 60 * 60000; // and hourly after the close while anything is still pending
const LOOKBACK_DAYS = 5; // calendar days of snapshots re-checked on a run
const MS_DAY = 86400000;

const isNum = v => typeof v === 'number' && Number.isFinite(v);

/**
 * Keeps the model scorecard up to date. Read-only on everything but its own table:
 *  - every few minutes in session it turns flow snapshots into funnel predictions and grades
 *    the 15 / 30 / 60 minute and close results as they fall due,
 *  - it copies each 10:00 delivery pick in, marks it hourly to the close, and adds the 1 / 3 / 5 / 10
 *    day results (and the market's move over the same days) once the NSE files arrive.
 * Never touches the alert, order-block or delivery logic and never places anything.
 */
class ScorecardService {
  /**
   * @param {object} o {
   *   store: FlowStore, enabled?: bool, now?: () => ms,
   *   getConfig?: () => config,
   *   getDelivery?: () => DeliveryService (for its NSE cache; optional)
   * }
   */
  constructor(o = {}) {
    this.o = o;
    this.store = o.store;
    this.enabled = o.enabled !== false;
    this.now = o.now || (() => Date.now());
    this.lastRunAt = 0;
    this.lastResult = null;
    this.lastError = null;
    this.running = false;
    this.seenDays = new Set(); // past days already extracted once
    this.universeCache = new Map(); // day → mean daily % move of the F&O universe
  }

  cfg() {
    const c = this.o.getConfig?.() || {};
    return { minAgree: Number(c.minAgree) > 0 ? Number(c.minAgree) : 4 };
  }

  /** Called every poll tick; decides whether a run is due. */
  tick(nowMs = this.now()) {
    if (!this.enabled || this.running) return false;
    const mkt = getMarketStatus(new Date(nowMs));
    const since = nowMs - this.lastRunAt;
    let due = false;
    if (!this.lastRunAt) due = true; // catch up once at start-up
    else if (mkt.open) due = since >= IN_SESSION_EVERY_MS;
    else due = since >= OFF_HOURS_EVERY_MS && this.hasPending();
    if (!due) return false;
    this.run(nowMs);
    return true;
  }

  hasPending() {
    try {
      return this.store.listScorecardRows('0000-00-00', { pendingOnly: true }).length > 0;
    } catch {
      return false;
    }
  }

  run(nowMs = this.now()) {
    if (!this.enabled || this.running) return null;
    this.running = true;
    const out = { funnelNew: 0, funnelGraded: 0, deliveryNew: 0, deliveryGraded: 0 };
    try {
      const indexByDay = new Map();
      const indexOf = day => {
        if (!indexByDay.has(day)) {
          const from = dayStartMs(day);
          indexByDay.set(day, buildIndex(this.store.listFlowSnapshots(from, from + MS_DAY)));
        }
        return indexByDay.get(day);
      };
      this.runFunnel(nowMs, indexOf, out);
      this.runDelivery(nowMs, indexOf, out);
      this.lastResult = { at: nowMs, ...out };
      this.lastError = null;
    } catch (err) {
      this.lastError = err.message;
      console.warn(`[scorecard] run failed: ${err.message}`);
    } finally {
      this.lastRunAt = nowMs;
      this.running = false;
    }
    return out;
  }

  runFunnel(nowMs, indexOf, out) {
    const today = istDay(nowMs);
    const days = new Set(
      this.store
        .listScorecardRows('0000-00-00', { model: 'FUNNEL_SIGNAL', pendingOnly: true })
        .map(r => r.session_date)
    );
    for (let i = 0; i <= LOOKBACK_DAYS; i++) {
      const d = istDay(nowMs - i * MS_DAY);
      if (d !== today && this.seenDays.has(d)) continue;
      if (this.store.countFlowSnapshots(d).count > 0) days.add(d);
    }
    const { minAgree } = this.cfg();
    for (const day of [...days].sort()) {
      const index = indexOf(day);
      if (index.snaps.length) {
        for (const sig of extractSignals(this.store.listFlowSnapshots(dayStartMs(day), dayStartMs(day) + MS_DAY), { minAgree })) {
          if (this.store.insertScorecardRow(sig)) out.funnelNew++;
        }
      }
      if (day !== today) this.seenDays.add(day);
      for (const row of this.store.listScorecardRows(day, { model: 'FUNNEL_SIGNAL', pendingOnly: true }).filter(r => r.session_date === day)) {
        const g = gradeFunnel(row, index, nowMs);
        if (g.changed) {
          this.store.updateScorecardRow(row.id, g);
          out.funnelGraded++;
        }
      }
    }
  }

  runDelivery(nowMs, indexOf, out) {
    const delivery = this.o.getDelivery?.();
    const since = istDay(nowMs - 30 * MS_DAY);
    const picks = this.store.listDeliveryPicks(since);
    for (const p of picks) {
      if (!(Number(p.entry) > 0)) continue;
      const created = this.store.insertScorecardRow({
        model: 'DELIVERY',
        symbol: p.symbol,
        side: 'BULL',
        dir: 1,
        session_date: p.pick_date,
        t0: p.locked_at,
        entry: p.entry,
        features: { verdict: p.verdict, score: p.score, coreScore: p.core_score },
      });
      if (created) out.deliveryNew++;
    }
    const rows = this.store.listScorecardRows(since, { model: 'DELIVERY', pendingOnly: true });
    const pickBy = new Map(picks.map(p => [`${p.symbol}|${p.locked_at}`, p]));
    for (const row of rows) {
      let res = row.res;
      let changed = false;
      const g = gradeDeliveryIntraday(row, indexOf(row.session_date), nowMs);
      if (g.changed) {
        res = g.res;
        changed = true;
      }
      const pick = pickBy.get(`${row.symbol}|${row.t0}`);
      if (pick && delivery?.cache) {
        const d = this.dailyResults(pick, res, delivery.cache);
        if (d.changed) {
          res = d.res;
          changed = true;
        }
      }
      const done = isNum(res['10d']?.r);
      if (changed || done) {
        this.store.updateScorecardRow(row.id, { res, status: done ? 'DONE' : 'PENDING' });
        if (changed) out.deliveryGraded++;
      }
    }
  }

  /** Mean daily % move of the F&O universe on `day` (close vs previous close), or null. */
  universeDaily(cache, day) {
    if (this.universeCache.has(day)) return this.universeCache.get(day);
    const rows = cache.loadBhav(day);
    let sum = 0;
    let n = 0;
    for (const r of Object.values(rows || {})) {
      if (!(r.c > 0) || !(r.prev > 0)) continue;
      const x = (r.c / r.prev - 1) * 100;
      if (Math.abs(x) > 25) continue;
      sum += x;
      n++;
    }
    const v = n >= 30 ? Math.round((sum / n) * 1000) / 1000 : null;
    if (v !== null) this.universeCache.set(day, v); // a missing day is retried, not remembered
    return v;
  }

  /**
   * 1 / 3 / 5 / 10 day results of a pick, with the market's move over the same window:
   * the stretch from the lock to that day's close (from the snapshots) then the universe's daily moves.
   */
  dailyResults(pick, prevRes, cache) {
    const res = { ...prevRes };
    let changed = false;
    const after = cache.bhavDays().filter(d => d > pick.pick_date);
    const m0 = res.close?.m;
    for (const n of [1, 3, 5, 10]) {
      const key = `${n}d`;
      const r = pick[`ret_${n}d`];
      if (res[key] || !isNum(r) || after.length < n) continue;
      let m = isNum(m0) ? 1 + m0 / 100 : null;
      for (let k = 0; k < n && m !== null; k++) {
        const u = this.universeDaily(cache, after[k]);
        m = u === null ? null : m * (1 + u / 100);
      }
      res[key] = { r, m: m === null ? null : Math.round((m - 1) * 100000) / 1000 };
      changed = true;
    }
    return { res, changed };
  }

  getScorecard({ days = 30 } = {}) {
    const d = Math.max(1, Math.min(365, Number(days) || 30));
    const nowMs = this.now();
    const rows = this.store.listScorecardRows(istDay(nowMs - d * MS_DAY));
    const today = istDay(nowMs);
    const funnelRows = rows.filter(r => r.model === 'FUNNEL_SIGNAL');
    const deliveryRows = rows.filter(r => r.model === 'DELIVERY');
    return {
      days: d,
      generatedAt: nowMs,
      funnel: buildFunnelScorecard(funnelRows),
      delivery: buildDeliveryScorecard(deliveryRows),
      recentFunnel: funnelRows.slice(-60).reverse(),
      recentDelivery: deliveryRows.slice(-50).reverse(),
      status: {
        enabled: this.enabled,
        lastRunAt: this.lastRunAt || null,
        lastResult: this.lastResult,
        lastError: this.lastError,
        minAgree: this.cfg().minAgree,
        snapshotsToday: this.store.countFlowSnapshots(today),
        deliveryDays: DELIVERY_DAILY,
      },
    };
  }
}

module.exports = { ScorecardService };
