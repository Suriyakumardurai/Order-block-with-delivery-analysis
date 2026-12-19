'use strict';

/**
 * On-disk cache of NSE end-of-day files, one compact JSON per day and kind, shared by the live
 * delivery scanner and scripts/backtest-delivery.js:
 *   data/nse/bhav/<day>.json   { day, rows: { SYM: [o,h,l,c,prev,vol,delivQty,delivPct] } }  (F&O symbols only)
 *   data/nse/poi/<day>.json    participant-wise OI (FII/DII/PRO/CLIENT)
 *   data/nse/index/<day>.json  { day, nifty: {o,h,l,c,chgPct} }
 *   data/nse/deals/<day>.json  [{ kind, day, symbol, client, side, qty, price }]
 *   data/nse/missing.json      { "<kind>:<day>": ms } — files NSE confirmed absent (holidays); past days only
 */

const fs = require('node:fs');
const path = require('node:path');

const BHAV_FIELDS = ['o', 'h', 'l', 'c', 'prev', 'vol', 'delivQty', 'delivPct'];

// A session's PREVCLOSE is NSE's already-adjusted previous close, so prev/lastClose far from 1 marks a
// split / bonus / consolidation. Smaller gaps (dividends, rights issues, one missed download) are ignored.
const ACTION_LO = 0.88;
const ACTION_HI = 1.14;

/** index of the first element >= x in a sorted array */
function lowerBound(a, x) {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
/** index of the first element > x */
function upperBound(a, x) {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data));
  fs.renameSync(`${file}.tmp`, file);
}

function readJson(file) {
  try {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  } catch {
    return null;
  }
}

/** yyyy-mm-dd of the IST calendar date `ms` falls on. */
function istDayOf(ms) {
  return new Date(Number(ms) + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

/** Weekdays (Mon–Fri) on or before `day`, newest first. Holidays are found by missing files. */
function weekdaysBack(day, n) {
  const out = [];
  let t = Date.parse(`${day}T12:00:00Z`);
  while (out.length < n) {
    const d = new Date(t);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
    t -= 86400000;
  }
  return out;
}

class EodCache {
  /**
   * @param {object} o { dir, nse: NseArchiveClient, symbols: Set|Array (F&O universe), now? }
   */
  constructor({ dir, nse, symbols, now, adjustDays = 140 } = {}) {
    this.dir = dir;
    // how many of the newest cached sessions are scanned for splits/bonuses (Infinity for a full-history backtest)
    this.adjustDays = adjustDays;
    this.nse = nse;
    this.symbols = new Set([...(symbols || [])].map(s => String(s).toUpperCase()));
    this.now = now || (() => Date.now());
    this.bhav = new Map(); // day → { SYM: row }
    this.missing = readJson(path.join(dir, 'missing.json')) || {};
  }

  file(kind, day) {
    return path.join(this.dir, kind, `${day}.json`);
  }

  isMissing(kind, day) {
    return Boolean(this.missing[`${kind}:${day}`]);
  }

  markMissing(kind, day) {
    // only a past day can be confirmed absent; today's file may still be on its way
    if (day >= istDayOf(this.now())) return;
    this.missing[`${kind}:${day}`] = this.now();
    try {
      writeJsonAtomic(path.join(this.dir, 'missing.json'), this.missing);
    } catch {
      // in memory is enough
    }
  }

  /** Days with a cached bhavcopy, oldest first. */
  bhavDays() {
    if (this._days) return this._days;
    try {
      this._days = fs
        .readdirSync(path.join(this.dir, 'bhav'))
        .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
        .map(f => f.slice(0, 10))
        .sort();
    } catch {
      this._days = [];
    }
    return this._days;
  }

  /**
   * Corporate actions per symbol: Map SYM → [{ i, f }] where i is the session index (within the scanned
   * window) of the ex-date and f = prevClose / lastClose, the factor that puts earlier prices on the new basis.
   */
  actions() {
    if (this._actions) return this._actions;
    const all = this.bhavDays();
    const from = Number.isFinite(this.adjustDays) ? Math.max(0, all.length - this.adjustDays) : 0;
    this._winStart = from;
    const last = new Map();
    const events = new Map();
    for (let i = from; i < all.length; i++) {
      const raw = readJson(this.file('bhav', all[i]));
      if (!raw?.rows) continue;
      for (const [sym, t] of Object.entries(raw.rows)) {
        const c = t[3];
        const prev = t[4];
        const lc = last.get(sym);
        if (lc > 0 && prev > 0) {
          const f = prev / lc;
          if (f < ACTION_LO || f > ACTION_HI) {
            if (!events.has(sym)) events.set(sym, []);
            events.get(sym).push({ i, f });
          }
        }
        if (c > 0) last.set(sym, c);
      }
    }
    this._actions = events;
    return events;
  }

  loadBhav(day) {
    if (this.bhav.has(day)) return this.bhav.get(day);
    const raw = readJson(this.file('bhav', day));
    if (!raw || !raw.rows) return null;
    const events = this.actions();
    const di = events.size ? this.bhavDays().indexOf(day) : -1;
    const rows = {};
    for (const [sym, t] of Object.entries(raw.rows)) {
      const r = { d: day };
      BHAV_FIELDS.forEach((f, i) => (r[f] = t[i]));
      const ev = events.get(sym);
      if (ev) {
        // every later split/bonus puts this row's prices on today's basis
        let m = 1;
        for (const e of ev) if (e.i > di) m *= e.f;
        if (m !== 1) {
          for (const f of ['o', 'h', 'l', 'c', 'prev']) if (r[f] != null) r[f] *= m;
          for (const f of ['vol', 'delivQty']) if (r[f] != null) r[f] /= m;
        }
      }
      rows[sym] = r;
    }
    this.bhav.set(day, rows);
    return rows;
  }

  /**
   * Makes sure one day's files are cached. Returns { bhav: bool, poi: bool, index: bool }.
   * Network only for files not cached and not confirmed missing.
   */
  async ensureDay(day, kinds = ['bhav', 'poi', 'index']) {
    const got = {};
    for (const kind of kinds) {
      if (fs.existsSync(this.file(kind, day))) {
        got[kind] = true;
        continue;
      }
      if (this.isMissing(kind, day)) {
        got[kind] = false;
        continue;
      }
      let data = null;
      if (kind === 'bhav') {
        const parsed = await this.nse.fetchDeliveryBhav(day);
        if (parsed) {
          const rows = {};
          for (const [sym, r] of Object.entries(parsed.rows)) {
            if (this.symbols.size && !this.symbols.has(sym)) continue;
            rows[sym] = BHAV_FIELDS.map(f => r[f]);
          }
          data = { day, rows };
        }
      } else if (kind === 'poi') {
        data = await this.nse.fetchParticipantOi(day);
      } else if (kind === 'index') {
        const parsed = await this.nse.fetchIndexClose(day);
        const nifty = parsed?.byName?.['NIFTY 50'];
        if (nifty) data = { day, nifty };
      }
      if (data) {
        writeJsonAtomic(this.file(kind, day), data);
        if (kind === 'bhav') {
          this.bhav.clear();
          this._days = null;
          this._actions = null;
        }
        got[kind] = true;
      } else {
        this.markMissing(kind, day);
        got[kind] = false;
      }
    }
    return got;
  }

  /** Saves the latest bulk/block deals under the day they belong to. Returns that day or null. */
  async refreshDeals() {
    const deals = await this.nse.fetchLatestDeals();
    if (!deals.length) return null;
    const day = deals.map(d => d.day).sort().pop();
    writeJsonAtomic(
      this.file('deals', day),
      deals.filter(d => d.day === day)
    );
    return day;
  }

  deals(day) {
    return readJson(this.file('deals', day)) || [];
  }

  poi(day) {
    return readJson(this.file('poi', day));
  }

  /** Participant OI (byType) for the `n` cached sessions BEFORE `day`, oldest first. */
  poiHistory(day, n = 20) {
    const out = [];
    const days = this.bhavDays();
    const end = lowerBound(days, day);
    for (const d of days.slice(Math.max(0, end - n), end)) {
      const p = readJson(this.file('poi', d));
      if (p?.byType) out.push(p.byType);
    }
    return out;
  }

  /** Nifty closes for the `n` cached days up to and including `day`, oldest first. */
  niftyCloses(day, n = 25) {
    const out = [];
    const days = this.bhavDays();
    const end = upperBound(days, day);
    for (const d of days.slice(Math.max(0, end - n), end)) {
      const ix = readJson(this.file('index', d));
      if (ix?.nifty?.c) out.push(ix.nifty.c);
    }
    return out;
  }

  /** One symbol's daily rows up to and including `day`, oldest first (at most `n`). */
  history(symbol, day, n = 60) {
    const sym = String(symbol).toUpperCase();
    const out = [];
    const days = this.bhavDays();
    const end = upperBound(days, day);
    for (const d of days.slice(Math.max(0, end - n), end)) {
      const r = this.loadBhav(d)?.[sym];
      if (r) out.push(r);
    }
    return out;
  }

  /** Daily rows strictly after `day` (for outcomes), oldest first. */
  after(symbol, day, n = 12) {
    const sym = String(symbol).toUpperCase();
    const out = [];
    const days = this.bhavDays();
    const start = lowerBound(days, day);
    for (const d of days.slice(start, start + n + 1)) {
      const r = this.loadBhav(d)?.[sym];
      if (r) out.push(r);
    }
    return out;
  }
}

module.exports = { EodCache, weekdaysBack, istDayOf, writeJsonAtomic, readJson, BHAV_FIELDS };
