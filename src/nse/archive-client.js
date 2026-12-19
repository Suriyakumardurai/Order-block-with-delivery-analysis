'use strict';

/**
 * NSE's public end-of-day files from nsearchives.nseindia.com (no login, no cookie):
 *   - security-wise delivery bhavcopy  products/content/sec_bhavdata_full_DDMMYYYY.csv  (OHLC + delivery %)
 *   - bulk / block deals              content/equities/bulk.csv, block.csv            (latest day only)
 *   - participant-wise open interest  content/nsccl/fao_participant_oi_DDMMYYYY.csv  (FII/DII/Pro/Client)
 * Everything here is read-only. Redirects are never followed: a redirect off nsearchives is treated
 * as "not published" rather than trusted.
 */

const zlib = require('node:zlib');

const BASE = 'https://nsearchives.nseindia.com';
// sec_bhavdata_full_* exists from late 2019; before it the same data is the zipped cm bhavcopy
// (OHLC) plus the MTO file (delivery), both still served from the same archive host
const MODERN_BHAV_FROM = '2019-07-01';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/** yyyy-mm-dd → DDMMYYYY */
function ddmmyyyy(day) {
  const [y, m, d] = String(day).split('-');
  return `${d}${m}${y}`;
}

const MONTHS = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };

/** "18-Dec-2026" / "18-DEC-2026" → "2026-12-18" (null if unparseable) */
function nseDateToIso(s) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(String(s || '').trim());
  if (!m) return null;
  const mm = MONTHS[m[2].toUpperCase()];
  return mm ? `${m[3]}-${mm}-${m[1].padStart(2, '0')}` : null;
}

/** Minimal RFC-4180 CSV: quoted fields, doubled quotes, CRLF. Returns rows of trimmed strings. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some(v => v !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  row.push(field.trim());
  if (row.some(v => v !== '')) rows.push(row);
  return rows;
}

const num = v => {
  const t = String(v ?? '').replace(/,/g, '').trim();
  if (t === '' || t === '-') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

/**
 * Security-wise delivery bhavcopy → { day, rows: { SYMBOL: {o,h,l,c,prev,avg,vol,trades,turnoverLacs,delivQty,delivPct} } }.
 * Only the EQ series (BE/BZ etc. are trade-for-trade and always 100% delivery, which would swamp the scan).
 */
function parseDeliveryBhav(text) {
  const rows = parseCsv(text);
  if (!rows.length) return null;
  const head = rows[0].map(h => h.toUpperCase());
  const col = name => head.indexOf(name);
  const need = ['SYMBOL', 'SERIES', 'DATE1', 'CLOSE_PRICE', 'TTL_TRD_QNTY', 'DELIV_QTY', 'DELIV_PER'];
  if (need.some(n => col(n) < 0)) return null;
  const out = {};
  let day = null;
  for (const r of rows.slice(1)) {
    if (String(r[col('SERIES')]).toUpperCase() !== 'EQ') continue;
    const sym = String(r[col('SYMBOL')]).toUpperCase();
    day = day || nseDateToIso(r[col('DATE1')]);
    out[sym] = {
      prev: num(r[col('PREV_CLOSE')]),
      o: num(r[col('OPEN_PRICE')]),
      h: num(r[col('HIGH_PRICE')]),
      l: num(r[col('LOW_PRICE')]),
      c: num(r[col('CLOSE_PRICE')]),
      avg: num(r[col('AVG_PRICE')]),
      vol: num(r[col('TTL_TRD_QNTY')]),
      trades: num(r[col('NO_OF_TRADES')]),
      turnoverLacs: num(r[col('TURNOVER_LACS')]),
      delivQty: num(r[col('DELIV_QTY')]),
      delivPct: num(r[col('DELIV_PER')]),
    };
  }
  return day ? { day, rows: out } : null;
}

/** bulk.csv / block.csv → [{ day, symbol, client, side: BUY|SELL, qty, price }] */
function parseDeals(text, kind = 'BULK') {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const head = rows[0].map(h => h.toUpperCase());
  const find = re => head.findIndex(h => re.test(h));
  const iDate = find(/^DATE/);
  const iSym = find(/^SYMBOL/);
  const iClient = find(/CLIENT/);
  const iSide = find(/BUY\s*\/\s*SELL/);
  const iQty = find(/QUANTITY/);
  const iPx = find(/PRICE/);
  if ([iDate, iSym, iClient, iSide, iQty].some(i => i < 0)) return [];
  const out = [];
  for (const r of rows.slice(1)) {
    const day = nseDateToIso(r[iDate]);
    const side = String(r[iSide] || '').toUpperCase();
    const qty = num(r[iQty]);
    if (!day || !qty || (side !== 'BUY' && side !== 'SELL')) continue;
    out.push({
      kind,
      day,
      symbol: String(r[iSym]).toUpperCase(),
      client: String(r[iClient] || ''),
      side,
      qty,
      price: iPx >= 0 ? num(r[iPx]) : null,
    });
  }
  return out;
}

/**
 * Participant-wise OI → { day?, byType: { FII: { futIdxLong, futIdxShort, futStkLong, futStkShort, totalLong, totalShort }, DII, PRO, CLIENT } }.
 * The file's first line is a title ("…as on Dec 18, 2026") and its headers carry trailing spaces.
 */
function parseParticipantOi(text) {
  const rows = parseCsv(text);
  const hi = rows.findIndex(r => String(r[0]).toUpperCase().startsWith('CLIENT TYPE'));
  if (hi < 0) return null;
  const head = rows[hi].map(h => h.toUpperCase().replace(/\s+/g, ' ').trim());
  const col = name => head.indexOf(name);
  const pick = (r, name) => num(r[col(name)]);
  const byType = {};
  for (const r of rows.slice(hi + 1)) {
    const type = String(r[0]).toUpperCase().trim();
    if (!['FII', 'DII', 'PRO', 'CLIENT'].includes(type)) continue;
    byType[type] = {
      futIdxLong: pick(r, 'FUTURE INDEX LONG'),
      futIdxShort: pick(r, 'FUTURE INDEX SHORT'),
      futStkLong: pick(r, 'FUTURE STOCK LONG'),
      futStkShort: pick(r, 'FUTURE STOCK SHORT'),
      totalLong: pick(r, 'TOTAL LONG CONTRACTS'),
      totalShort: pick(r, 'TOTAL SHORT CONTRACTS'),
    };
  }
  // The title cell holds "as on Dec 18, 2026" — its comma splits the CSV cell, so read the raw line.
  const title = String(text).split(/\r?\n/, 1)[0];
  const m = /as on\s+([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{4})/i.exec(title);
  const day = m && MONTHS[m[1].toUpperCase()] ? `${m[3]}-${MONTHS[m[1].toUpperCase()]}-${m[2].padStart(2, '0')}` : null;
  return Object.keys(byType).length ? { day, byType } : null;
}

/** ind_close_all_DDMMYYYY.csv → { day, byName: { 'NIFTY 50': {o,h,l,c,chgPct}, … } } */
function parseIndexClose(text) {
  const rows = parseCsv(text);
  if (!rows.length) return null;
  const head = rows[0].map(h => h.toUpperCase());
  const col = re => head.findIndex(h => re.test(h));
  const iName = col(/^INDEX NAME/);
  const iDate = col(/^INDEX DATE/);
  const iO = col(/^OPEN/);
  const iH = col(/^HIGH/);
  const iL = col(/^LOW/);
  const iC = col(/^CLOSING/);
  const iChg = col(/^CHANGE\(%\)/);
  if (iName < 0 || iC < 0) return null;
  const byName = {};
  let day = null;
  for (const r of rows.slice(1)) {
    const name = String(r[iName] || '').toUpperCase().trim();
    if (!name || byName[name]) continue;
    if (!day && iDate >= 0) {
      const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(r[iDate]).trim());
      if (m) day = `${m[3]}-${m[2]}-${m[1]}`;
    }
    byName[name] = { o: num(r[iO]), h: num(r[iH]), l: num(r[iL]), c: num(r[iC]), chgPct: iChg >= 0 ? num(r[iChg]) : null };
  }
  return Object.keys(byName).length ? { day, byName } : null;
}


/**
 * MTO_DDMMYYYY.DAT (security-wise delivery position, 2006 →) → { day, rows: { SYM: { traded, delivQty, delivPct } } }.
 * Detail lines look like "20,1,20MICRONS,EQ,36282,22411,61.77"; EQ series only.
 */
function parseMto(text) {
  const out = {};
  let day = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!day) {
      const m = /Trade Date <(\d{1,2}-[A-Za-z]{3}-\d{4})>/.exec(line);
      if (m) day = nseDateToIso(m[1]);
    }
    const f = line.split(',');
    if (f[0] !== '20' || f.length < 7 || String(f[3]).trim().toUpperCase() !== 'EQ') continue;
    const traded = num(f[4]);
    const delivQty = num(f[5]);
    const delivPct = num(f[6]);
    if (!(traded > 0) || delivQty == null || delivPct == null) continue;
    out[String(f[2]).trim().toUpperCase()] = { traded, delivQty, delivPct };
  }
  return day && Object.keys(out).length ? { day, rows: out } : null;
}

/** cmDDMONYYYYbhav.csv (the zipped end-of-day bhavcopy) → { day, rows: { SYM: {o,h,l,c,prev,vol} } }, EQ series only. */
function parseCmBhav(text) {
  const rows = parseCsv(text);
  if (!rows.length) return null;
  const head = rows[0].map(h => h.toUpperCase());
  const col = name => head.indexOf(name);
  if (['SYMBOL', 'SERIES', 'OPEN', 'CLOSE', 'PREVCLOSE', 'TOTTRDQTY', 'TIMESTAMP'].some(n => col(n) < 0)) return null;
  const out = {};
  let day = null;
  for (const r of rows.slice(1)) {
    if (String(r[col('SERIES')]).toUpperCase() !== 'EQ') continue;
    day = day || nseDateToIso(r[col('TIMESTAMP')]);
    out[String(r[col('SYMBOL')]).toUpperCase()] = {
      o: num(r[col('OPEN')]),
      h: num(r[col('HIGH')]),
      l: num(r[col('LOW')]),
      c: num(r[col('CLOSE')]),
      prev: num(r[col('PREVCLOSE')]),
      vol: num(r[col('TOTTRDQTY')]),
    };
  }
  return day ? { day, rows: out } : null;
}

/** The first file of a .zip as text. Reads the central directory, so entries with a data descriptor work. */
function unzipFirstText(buf) {
  if (!buf || buf.length < 30 || buf.readUInt32LE(0) !== 0x04034b50) return null;
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) return null;
  const cd = buf.readUInt32LE(e + 16);
  if (buf.readUInt32LE(cd) !== 0x02014b50) return null;
  const method = buf.readUInt16LE(cd + 10);
  const compSize = buf.readUInt32LE(cd + 20);
  const lho = buf.readUInt32LE(cd + 42);
  const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
  const data = buf.subarray(start, start + compSize);
  if (method === 0) return data.toString('utf8');
  if (method === 8) return zlib.inflateRawSync(data).toString('utf8');
  return null;
}

const MON3 = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

class NseArchiveClient {
  constructor({ fetchImpl, timeoutMs = 30000, retries = 3, pauseMs = 1500 } = {}) {
    this.fetchImpl = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.pauseMs = pauseMs;
  }

  /** GET a file; returns its bytes, or null when NSE has not published it (404 / redirect / HTML page). */
  async getBytes(relPath) {
    const url = `${BASE}/${relPath.replace(/^\//, '')}`;
    let lastErr = null;
    for (let attempt = 1; attempt <= this.retries; attempt++) {
      try {
        const res = await this.fetchImpl(url, {
          headers: { 'User-Agent': USER_AGENT, Accept: '*/*' },
          redirect: 'manual',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res.status === 404 || (res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') return null;
        if (!res.ok) {
          lastErr = new Error(`NSE ${relPath}: HTTP ${res.status}`);
          lastErr.status = res.status;
        } else {
          const buf = res.arrayBuffer ? Buffer.from(await res.arrayBuffer()) : Buffer.from(await res.text());
          // NSE sometimes answers a missing file with an HTML page
          if (buf.subarray(0, 64).toString('utf8').trimStart().startsWith('<')) return null;
          return buf;
        }
      } catch (err) {
        lastErr = err;
      }
      if (attempt < this.retries) await new Promise(r => setTimeout(r, this.pauseMs * attempt));
    }
    throw lastErr || new Error(`NSE ${relPath}: failed`);
  }

  /** GET a text file; null when not published. */
  async getText(relPath) {
    const buf = await this.getBytes(relPath);
    return buf ? buf.toString('utf8') : null;
  }

  /**
   * One session's OHLC + delivery per EQ stock. Uses sec_bhavdata_full where NSE publishes it
   * (late 2019 →) and otherwise (or when it is missing) the older MTO + zipped cm bhavcopy pair.
   */
  async fetchDeliveryBhav(day) {
    if (day >= MODERN_BHAV_FROM) {
      const text = await this.getText(`products/content/sec_bhavdata_full_${ddmmyyyy(day)}.csv`);
      const parsed = text ? parseDeliveryBhav(text) : null;
      if (parsed && parsed.day === day) return parsed;
    }
    return this.fetchLegacyBhav(day);
  }

  async fetchLegacyBhav(day) {
    const mtoText = await this.getText(`archives/equities/mto/MTO_${ddmmyyyy(day)}.DAT`);
    const mto = mtoText ? parseMto(mtoText) : null;
    if (!mto || mto.day !== day) return null; // a holiday has neither file
    const [y, m, d] = day.split('-');
    const zip = await this.getBytes(`content/historical/EQUITIES/${y}/${MON3[Number(m) - 1]}/cm${d}${MON3[Number(m) - 1]}${y}bhav.csv.zip`);
    const text = zip ? unzipFirstText(zip) : null;
    const cm = text ? parseCmBhav(text) : null;
    if (!cm || cm.day !== day) return null;
    const rows = {};
    for (const [sym, r] of Object.entries(cm.rows)) {
      const dv = mto.rows[sym];
      if (!dv || !(r.c > 0)) continue;
      rows[sym] = { ...r, delivQty: dv.delivQty, delivPct: dv.delivPct };
    }
    return Object.keys(rows).length ? { day, rows } : null;
  }

  async fetchParticipantOi(day) {
    const text = await this.getText(`content/nsccl/fao_participant_oi_${ddmmyyyy(day)}.csv`);
    const parsed = text ? parseParticipantOi(text) : null;
    if (!parsed) return null;
    return { ...parsed, day: parsed.day || day };
  }

  async fetchIndexClose(day) {
    const text = await this.getText(`content/indices/ind_close_all_${ddmmyyyy(day)}.csv`);
    const parsed = text ? parseIndexClose(text) : null;
    return parsed ? { ...parsed, day: parsed.day || day } : null;
  }

  /** The latest published bulk + block deals (NSE keeps only one day here). */
  async fetchLatestDeals() {
    const [bulk, block] = await Promise.all([
      this.getText('content/equities/bulk.csv').catch(() => null),
      this.getText('content/equities/block.csv').catch(() => null),
    ]);
    return [...(bulk ? parseDeals(bulk, 'BULK') : []), ...(block ? parseDeals(block, 'BLOCK') : [])];
  }
}

module.exports = {
  NseArchiveClient,
  parseCsv,
  parseDeliveryBhav,
  parseDeals,
  parseParticipantOi,
  parseIndexClose,
  parseMto,
  parseCmBhav,
  unzipFirstText,
  nseDateToIso,
  ddmmyyyy,
};
