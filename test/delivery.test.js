'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  NseArchiveClient,
  parseDeliveryBhav,
  parseDeals,
  parseParticipantOi,
  parseIndexClose,
  parseMto,
  parseCmBhav,
  unzipFirstText,
  nseDateToIso,
  parseCsv,
} = require('../src/nse/archive-client');
const { weekdaysBack, EodCache } = require('../src/nse/eod-cache');
const zlib = require('node:zlib');
const {
  deliveryComponent,
  gapComponent,
  dealsComponent,
  derivComponent,
  regimeOf,
  combine,
  scoreStock,
  calibrate,
  bandOf,
  referenceLevels,
  isInstitution,
} = require('../src/engine/delivery-score');
const { htfBlocks, pickSupport, trueRangeAtr, dailyBarsToCandles } = require('../src/engine/htf-orderblocks');
const { advancePick, summarizePicks } = require('../src/engine/delivery-outcomes');
const { DeliveryService, parseHm } = require('../src/service/delivery-service');
const { FlowStore } = require('../src/store/db');
const { normalizeOptionChain } = require('../src/upstox/client');

// ---------------------------------------------------------------- fixtures (formats copied from NSE's files)

const BHAV = `SYMBOL, SERIES, DATE1, PREV_CLOSE, OPEN_PRICE, HIGH_PRICE, LOW_PRICE, LAST_PRICE, CLOSE_PRICE, AVG_PRICE, TTL_TRD_QNTY, TURNOVER_LACS, NO_OF_TRADES, DELIV_QTY, DELIV_PER
20MICRONS, EQ, 18-Dec-2026, 167.92, 167.97, 172.06, 166.12, 167.00, 167.58, 167.92, 22159, 37.21, 1146, 11774, 53.13
21STCENMGM, BE, 18-Dec-2026, 50.71, 51.20, 51.50, 49.00, 51.50, 51.24, 51.01, 3381, 1.72, 54, -, -
RELIANCE, EQ, 18-Dec-2026, 1244.00, 1247.90, 1261.00, 1239.20, 1246.10, 1246.00, 1251.48, 14151721, 177105.79, 158907, 8375506, 59.18
`;

const DEALS = `Date,Symbol,Security Name,Client Name,Buy/Sell,Quantity Traded,Trade Price / Wght. Avg. Price,Remarks
18-DEC-2026,ATOMBERG,Atomberg Technologies Ltd,MICROCURVES TRADING PRIVATE LIMITED,BUY,5072404,178.48,-
18-DEC-2026,ATOMBERG,Atomberg Technologies Ltd,"FIDELITY FUNDS - INDIA FOCUS FUND",BUY,8139148,173.83,-
18-DEC-2026,ATOMBERG,Atomberg Technologies Ltd,MICROCURVES TRADING PRIVATE LIMITED,SELL,5072404,179.10,-
`;

const POI = `""Participant wise Open Interest (no. of contracts) in Equity Derivatives as on Dec 18, 2026"",,,,,,,,,,,,,,
Client Type,Future Index Long,Future Index Short,Future Stock Long,Future Stock Short       ,Option Index Call Long,Option Index Put Long,Option Index Call Short,Option Index Put Short,Option Stock Call Long,Option Stock Put Long,Option Stock Call Short,Option Stock Put Short,Total Long Contracts      ,Total Short Contracts
Client,171363,72725,3363476,295019,3631731,3255041,3647094,3672124,2769461,921247,1403836,1048507,14112319,10139305
DII,45936,28938,371840,4485671,8099,53461,2030,1864,39521,44103,544250,29347,562960,5092100
FII,46339,141284,3490070,2767288,1,1,1,1,1,1,1,1,5671458,5052179
TOTAL,1,1,1,1,1,1,1,1,1,1,1,1,1,1
`;

const INDEX = `Index Name,Index Date,Open Index Value,High Index Value,Low Index Value,Closing Index Value,Points Change,Change(%),Volume,Turnover (Rs. Cr.),P/E,P/B,Div Yield
Nifty 50,18-12-2026,25709.6,25819.6,25543.3,25728.55,68.3,.27,409263110,46592.29,20.96,3.16,1.33
Nifty Next 50,18-12-2026,73021.25,73221.55,72568.65,73045.45,251.6,.35,662762305,15488.53,17.7,3.51,1.28
`;

// ---------------------------------------------------------------- parsers

test('NSE parsers read the delivery bhavcopy, deals, participant OI and index closes', () => {
  assert.equal(nseDateToIso('18-Dec-2026'), '2026-12-18');
  assert.equal(nseDateToIso('18-DEC-2026'), '2026-12-18');
  assert.equal(nseDateToIso('bad'), null);
  assert.deepEqual(parseCsv('a,"b, c",d\n"x""y",2,3'), [
    ['a', 'b, c', 'd'],
    ['x"y', '2', '3'],
  ]);

  const b = parseDeliveryBhav(BHAV);
  assert.equal(b.day, '2026-12-18');
  assert.deepEqual(Object.keys(b.rows).sort(), ['20MICRONS', 'RELIANCE'], 'EQ series only');
  assert.equal(b.rows.RELIANCE.delivPct, 59.18);
  assert.equal(b.rows.RELIANCE.vol, 14151721);
  assert.equal(b.rows.RELIANCE.c, 1246);

  const d = parseDeals(DEALS, 'BULK');
  assert.equal(d.length, 3);
  assert.equal(d[1].client, 'FIDELITY FUNDS - INDIA FOCUS FUND');
  assert.equal(d[1].side, 'BUY');

  const p = parseParticipantOi(POI);
  assert.equal(p.day, '2026-12-18');
  assert.equal(p.byType.FII.futIdxLong, 46339);
  assert.equal(p.byType.FII.futIdxShort, 141284);
  assert.equal(p.byType.DII.futStkShort, 4485671);
  assert.equal(p.byType.TOTAL, undefined);

  const ix = parseIndexClose(INDEX);
  assert.equal(ix.day, '2026-12-18');
  assert.equal(ix.byName['NIFTY 50'].c, 25728.55);
});

test('NseArchiveClient treats 404, redirects and HTML pages as "not published", and never follows redirects', async () => {
  const seen = [];
  const answers = {
    'products/content/sec_bhavdata_full_18122026.csv': { status: 200, body: BHAV },
    'products/content/sec_bhavdata_full_19122026.csv': { status: 404, body: '' },
    'content/nsccl/fao_participant_oi_18122026.csv': { status: 301, body: '' },
    'content/indices/ind_close_all_18122026.csv': { status: 200, body: '<html>Not found</html>' },
  };
  const nse = new NseArchiveClient({
    pauseMs: 1,
    fetchImpl: async (url, opts) => {
      seen.push(opts.redirect);
      const a = answers[url.replace('https://nsearchives.nseindia.com/', '')] || { status: 404, body: '' };
      return { status: a.status, ok: a.status >= 200 && a.status < 300, text: async () => a.body };
    },
  });
  assert.equal((await nse.fetchDeliveryBhav('2026-12-18')).rows.RELIANCE.delivPct, 59.18);
  assert.equal(await nse.fetchDeliveryBhav('2026-12-19'), null);
  assert.equal(await nse.fetchParticipantOi('2026-12-18'), null);
  assert.equal(await nse.fetchIndexClose('2026-12-18'), null);
  assert.ok(seen.every(r => r === 'manual'));
});

// ---------------------------------------------------------------- 2010-era files

const MTO = `Security Wise Delivery Position - Compulsory Rolling Settlement
10,MTO,04012010,340550324,0001250
Trade Date <04-JAN-2010>,Settlement Type <N>,Settlement No <2010001>,Settlement Date <06-JAN-2010>
Record Type,Sr No,Name of Security,Quantity Traded,Deliverable Quantity(gross across client level),% of Deliverable Quantity to Traded Quantity
20,1,20MICRONS,EQ,36282,22411,61.77
20,2,ABAN,EQ,1302036,600000,46.08
20,3,JUNKBE,BE,100,100,100.00
`;
const CM = `SYMBOL,SERIES,OPEN,HIGH,LOW,CLOSE,LAST,PREVCLOSE,TOTTRDQTY,TOTTRDVAL,TIMESTAMP,
20MICRONS,EQ,46,47.9,45.7,47.55,47.5,46.05,36282,1719201.35,4-JAN-2010,
ABAN,EQ,1289,1343.8,1285.9,1332.1,1338,1283.65,1302036,1708370801.3,4-JAN-2010,
JUNKBE,BE,10,10,10,10,10,10,100,1000,4-JAN-2010,
`;

/** A one-file .zip with the sizes in the central directory only (flag bit 3), as NSE's archives are written. */
function makeZip(name, text) {
  const data = zlib.deflateRawSync(Buffer.from(text));
  const nm = Buffer.from(name);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(8, 8);
  lh.writeUInt16LE(nm.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(data.length, 20);
  cd.writeUInt32LE(text.length, 24);
  cd.writeUInt16LE(nm.length, 28);
  cd.writeUInt32LE(0, 42);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(46 + nm.length, 12);
  eocd.writeUInt32LE(30 + nm.length + data.length, 16);
  return Buffer.concat([lh, nm, data, cd, nm, eocd]);
}

test('2010-era files: MTO delivery + zipped cm bhavcopy merge into the modern row shape', async () => {
  const mto = parseMto(MTO);
  assert.equal(mto.day, '2010-01-04');
  assert.deepEqual(Object.keys(mto.rows), ['20MICRONS', 'ABAN'], 'EQ only');
  assert.equal(mto.rows.ABAN.delivPct, 46.08);
  assert.equal(unzipFirstText(makeZip('cm04JAN2010bhav.csv', CM)), CM);
  const cm = parseCmBhav(CM);
  assert.equal(cm.day, '2010-01-04');
  assert.equal(cm.rows.ABAN.prev, 1283.65);

  const zip = makeZip('cm04JAN2010bhav.csv', CM);
  const urls = [];
  const nse = new NseArchiveClient({
    pauseMs: 1,
    fetchImpl: async url => {
      urls.push(url);
      const hit = url.includes('MTO_04012010') ? Buffer.from(MTO) : url.includes('cm04JAN2010bhav.csv.zip') ? zip : null;
      return hit
        ? { status: 200, ok: true, arrayBuffer: async () => hit.buffer.slice(hit.byteOffset, hit.byteOffset + hit.length) }
        : { status: 404, ok: false, arrayBuffer: async () => new ArrayBuffer(0) };
    },
  });
  const day = await nse.fetchDeliveryBhav('2010-01-04');
  assert.equal(day.rows.ABAN.c, 1332.1);
  assert.equal(day.rows.ABAN.delivQty, 600000);
  assert.ok(!urls.some(u => u.includes('sec_bhavdata_full')), 'the modern file is not tried for 2010');
  assert.equal(await nse.fetchDeliveryBhav('2010-01-05'), null, 'a holiday has no MTO file');
});

test('cache puts earlier prices on the post-split basis and looks days up by position', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eod-adj-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const days = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06'];
  // [o,h,l,c,prev,vol,delivQty,delivPct]; a 1:2 split takes effect on 03-05 (prev = 500 after adjustment)
  const close = [1000, 1010, 1000, 505, 510];
  days.forEach((d, i) => {
    const prev = i === 0 ? 990 : i === 3 ? 500 : close[i - 1];
    const row = [close[i], close[i] + 5, close[i] - 5, close[i], prev, 1000, 400, 40];
    fs.mkdirSync(path.join(dir, 'bhav'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bhav', `${d}.json`), JSON.stringify({ day: d, rows: { SPLIT: row } }));
  });
  const cache = new EodCache({ dir, nse: {}, symbols: ['SPLIT'], adjustDays: Infinity });
  const h = cache.history('SPLIT', '2026-03-06', 10);
  assert.deepEqual(h.map(r => r.c), [500, 505, 500, 505, 510], 'pre-split closes halved');
  assert.equal(h[0].vol, 2000, 'pre-split volume doubled');
  assert.equal(h[0].delivPct, 40, 'delivery % is a ratio, untouched');
  assert.deepEqual(cache.history('SPLIT', '2026-03-04', 2).map(r => r.d), ['2026-03-03', '2026-03-04']);
  assert.deepEqual(cache.after('SPLIT', '2026-03-05', 5).map(r => r.d), ['2026-03-05', '2026-03-06']);
});

// ---------------------------------------------------------------- score components

function hist({ n = 25, delivPct = 40, lastDeliv = 40, vol = 1e6, lastVol = 1e6, closes } = {}) {
  const days = weekdaysBack('2026-12-18', n).reverse();
  return days.map((d, i) => {
    const c = closes ? closes[i] : 100 + i * 0.1;
    const last = i === n - 1;
    const v = last ? lastVol : vol;
    const p = last ? lastDeliv : delivPct + (i % 3) - 1;
    return { d, o: c - 0.5, h: c + 1, l: c - 1, c, prev: c - 0.1, vol: v, delivQty: (v * p) / 100, delivPct: p };
  });
}

test('delivery component rewards the delivery LEVEL and marks a crowded volume spike down', () => {
  const low = deliveryComponent(hist({ lastDeliv: 30 }));
  const high = deliveryComponent(hist({ lastDeliv: 72 }));
  assert.ok(high.pts > low.pts + 10, `${high.pts} vs ${low.pts}`);
  const crowded = deliveryComponent(hist({ lastDeliv: 72, lastVol: 3e6 }));
  assert.ok(crowded.pts < high.pts, 'a 3× volume day scores lower than a normal one');
  assert.match(crowded.reasons.join(' '), /crowded/);
  assert.equal(deliveryComponent([]).pts, 0);
});

test('opening gap: a gap-down scores, a gap-up does not, nothing before the open', () => {
  assert.equal(gapComponent({ open: 97, prev: 100 }).pts, 15);
  assert.equal(gapComponent({ open: 101, prev: 100 }).pts, 0);
  assert.equal(gapComponent(null).pending, true);
});

test('institutional deals count long-only funds, net out same-day flips and ignore prop desks', () => {
  assert.ok(isInstitution('FIDELITY FUNDS - INDIA FOCUS FUND'));
  assert.ok(isInstitution('HDFC MUTUAL FUND'));
  assert.ok(!isInstitution('MICROCURVES TRADING PRIVATE LIMITED'));
  const deals = parseDeals(DEALS, 'BULK');
  const c = dealsComponent(deals, 40e6);
  assert.equal(c.data.netInstQty, 8139148);
  assert.ok(c.pts > 0);
  assert.equal(dealsComponent([], 1e6).pts, 0);
});

test('derivatives: put writing below price and a high PCR score; a fresh short build-up is a caution', () => {
  const chain = {
    strikes: [
      { strike: 95, ce: { oi: 100, prevOi: 100 }, pe: { oi: 5000, prevOi: 2000 } },
      { strike: 100, ce: { oi: 500, prevOi: 400 }, pe: { oi: 3000, prevOi: 1000 } },
      { strike: 105, ce: { oi: 800, prevOi: 700 }, pe: { oi: 100, prevOi: 100 } },
    ],
  };
  const c = derivComponent({ ltp: 100, buildup: 'LONG BUILD-UP', doi: 4, chain });
  assert.ok(c.pts >= 12, String(c.pts));
  assert.equal(c.data.support.strike, 95);
  const s = derivComponent({ ltp: 100, buildup: 'SHORT BUILD-UP', doi: 8, chain: null });
  assert.match(s.flags.caution, /short build-up/);
});

test('regime reads the FII change vs its own average, not the absolute level', () => {
  const t = l => ({ FII: { futIdxLong: l, futIdxShort: 100 - l } });
  const flat = regimeOf({ poi: t(25), poiHistory: Array(20).fill(t(25)), niftyCloses: Array(25).fill(100) });
  assert.equal(flat.mult, 1, 'a low but usual FII long % is not hostile');
  const cut = regimeOf({ poi: t(15), poiHistory: Array(20).fill(t(25)), niftyCloses: [...Array(24).fill(110), 100] });
  assert.ok(cut.mult < 1);
  assert.equal(cut.niftyAbove, false);
});

test('combine normalises to the available components and verdicts follow the score', () => {
  const a = { pts: 20, max: 25 };
  const b = { pts: 0, max: 15, pending: true };
  assert.equal(combine([a, b], { mult: 1 }), 80);
  assert.equal(combine([a, b], { mult: 0.9 }), 72);
  assert.equal(bandOf(72), '70–100');
  assert.equal(bandOf(41), '40–50');
  const table = { bands: [{ band: '70–100', n: 5, d5: { upPct: 60 } }] };
  assert.equal(calibrate(75, table).thin, true);
  assert.equal(calibrate(75, null), null);
});

test('nothing is STRONG before the opening gap is known', () => {
  const { verdictOf } = require('../src/engine/delivery-score');
  const pending = [{ key: 'gap', pts: 0, max: 15, pending: true }];
  const known = [{ key: 'gap', pts: 10, max: 15 }];
  assert.equal(verdictOf({ score: 80, coreScore: 90, components: pending }).verdict, 'WATCH');
  assert.equal(verdictOf({ score: 80, coreScore: 90, components: known }).verdict, 'STRONG');
  assert.equal(verdictOf({ score: 40, coreScore: 90, components: known }).verdict, 'WEAK');
});

test('reference levels: stop under the support zone, target 2R, never wider than 8%', () => {
  const r = referenceLevels({ entry: 100, support: { bot: 97, top: 99 }, dailyAtr: 2 });
  assert.equal(r.stop, 96.5);
  assert.equal(r.target, 107);
  assert.equal(referenceLevels({ entry: 100, support: null, dailyAtr: 20 }).stop, 92);
});

// ---------------------------------------------------------------- higher-timeframe blocks

test('daily order blocks: a down candle before an impulse becomes support while price holds above it', () => {
  const rows = [];
  const days = weekdaysBack('2026-12-18', 30).reverse();
  let p = 100;
  days.forEach((d, i) => {
    let o = p;
    let c = p + (i % 2 ? 0.3 : -0.3);
    if (i === 15) c = p - 1.5; // the last down candle…
    if (i === 16 || i === 17) c = o + 5; // …before a 2-bar impulse
    rows.push({ d, o, h: Math.max(o, c) + 0.4, l: Math.min(o, c) - 0.4, c, vol: 1e5 });
    p = c;
  });
  const candles = dailyBarsToCandles(rows);
  assert.ok(trueRangeAtr(candles) > 0);
  const last = rows[rows.length - 1].c;
  const ob = rows[15];
  const { blocks } = htfBlocks(candles, ob.h + 0.5, 'D');
  const sup = pickSupport(blocks, ob.h + 0.5);
  assert.ok(sup && sup.bull, 'a bullish block is found');
  assert.ok(sup.bot <= ob.l + 1e-9 && sup.top >= ob.h - 1e-9);
  assert.ok(last > sup.top);
});

// ---------------------------------------------------------------- outcomes

test('advancePick: horizons, MFE/MAE, stop wins when one bar touches both, DONE after 10 sessions', () => {
  const days = weekdaysBack('2027-01-05', 12).reverse();
  const bars = days.map((d, i) => ({ d, o: 100 + i, h: 101 + i, l: 99 + i, c: 100 + i }));
  const pick = { pick_date: days[0], entry: 100, stop: 95, target: 110 };
  const o = advancePick(pick, { bars });
  assert.equal(o.ret_0d, 0);
  assert.equal(o.ret_1d, 1);
  assert.equal(o.ret_5d, 5);
  assert.equal(o.ret_10d, 10);
  assert.equal(o.first_hit, 'TARGET');
  assert.equal(o.status, 'DONE');
  const both = advancePick(pick, { bars: [bars[0], { ...bars[1], h: 111, l: 94 }] });
  assert.equal(both.first_hit, 'STOP');
  assert.equal(both.status, 'TRACKING');
  const s = summarizePicks([o, { ...o, ret_5d: -2 }]);
  assert.equal(s.d5.upPct, 50);
});

test('option chain rows normalise to sorted strikes with call/put legs', () => {
  const ch = normalizeOptionChain([
    { expiry: '2026-12-31', underlying_spot_price: 101, strike_price: 105, pcr: 0.8, call_options: { market_data: { oi: 10, prev_oi: 8 } }, put_options: { market_data: { oi: 3 } } },
    { expiry: '2026-12-31', underlying_spot_price: 101, strike_price: 100, call_options: {}, put_options: { market_data: { oi: 7, prev_oi: 2 }, option_greeks: { iv: 30 } } },
  ]);
  assert.equal(ch.spot, 101);
  assert.deepEqual(ch.strikes.map(s => s.strike), [100, 105]);
  assert.equal(ch.strikes[0].pe.prevOi, 2);
  assert.equal(ch.strikes[0].pe.iv, 30);
  assert.equal(normalizeOptionChain([]), null);
});

// ---------------------------------------------------------------- the service timeline

function fakeNse(symbols) {
  const calls = [];
  return {
    calls,
    async fetchDeliveryBhav(day) {
      calls.push(['bhav', day]);
      const t = Date.parse(`${day}T12:00:00Z`);
      const wd = new Date(t).getUTCDay();
      if (wd === 0 || wd === 6 || day > '2026-12-18') return null;
      const k = Math.floor(t / 86400000) % 7;
      const rows = {};
      symbols.forEach((s, i) => {
        const c = 100 + i * 10 + k * 0.5;
        const deliv = s === 'AAA' && day === '2026-12-18' ? 80 : 35 + ((k + i) % 5);
        rows[s] = { o: c - 0.5, h: c + 1, l: c - 1, c, prev: c - 0.2, vol: 1e6, delivQty: 1e6 * deliv / 100, delivPct: deliv };
      });
      return { day, rows };
    },
    async fetchParticipantOi(day) {
      return { day, byType: { FII: { futIdxLong: 30, futIdxShort: 70 } } };
    },
    async fetchIndexClose(day) {
      return { day, byName: { 'NIFTY 50': { c: 25000 } } };
    },
    async fetchLatestDeals() {
      return [];
    },
  };
}

function makeDelivery(t, nowMs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-'));
  const store = new FlowStore(path.join(dir, 'flow.db'));
  t.after(() => {
    store.close(); // Windows keeps the SQLite file locked until it is closed
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const symbols = ['AAA', 'BBB', 'CCC'];
  const clock = { now: nowMs };
  const live = {};
  const svc = new DeliveryService({
    dataDir: dir,
    store,
    nse: fakeNse(symbols),
    now: () => clock.now,
    getUniverse: () => symbols.map(s => ({ symbol: s, name: s, sector: 'Test' })),
    getConfig: () => ({ deliveryShortlist: 10 }),
    getBroker: () => null,
    isLiveData: () => true,
    getLive: sym => live[sym] || null,
    pauseMs: 0,
  });
  return { svc, store, clock, live, dir };
}

test('delivery service: builds the evening shortlist from NSE files after 18:30', async t => {
  const { svc } = makeDelivery(t, Date.parse('2026-12-18T19:00:00+05:30'));
  assert.equal(svc.eodTargetDay(), '2026-12-18');
  assert.equal(svc.eodTargetDay(Date.parse('2026-12-18T17:00:00+05:30')), '2026-12-17');
  assert.equal(svc.eodTargetDay(Date.parse('2026-12-20T12:00:00+05:30')), '2026-12-18', 'Sunday → Friday');
  await svc.backfillHistory('2026-12-18');
  await svc.runEod('2026-12-18');
  assert.equal(svc.eod.day, '2026-12-18');
  assert.equal(svc.phase(), 'EVENING');
  assert.equal(svc.eod.shortlist[0].symbol, 'AAA', '80% delivery tops the list');
  const snap = svc.getSnapshot();
  assert.equal(snap.rows.length, 3);
  assert.ok(snap.rows[0].components.find(c => c.key === 'gap').pending, 'no gap before the open');
  assert.equal(snap.sources.bhav, '2026-12-18');
});

test('delivery service: jobs wait for the right time, and the shortlist locks once at 10:00', async t => {
  const { svc, store, clock, live } = makeDelivery(t, Date.parse('2026-12-18T19:00:00+05:30'));
  await svc.backfillHistory('2026-12-18');
  await svc.runEod('2026-12-18');

  // Monday 09:30: live, before the lock — no history download in market hours
  clock.now = Date.parse('2026-12-21T09:30:00+05:30');
  svc.status.historyReady = false;
  assert.notEqual(svc.nextJob(clock.now)?.name, 'history');
  assert.equal(svc.phase(), 'LIVE_CONFIRM');
  for (const s of ['AAA', 'BBB', 'CCC']) {
    live[s] = { stock: { ltp: 120, prev: 121, vwap: 119 }, card: { side: 'BULL', strengthScore: 70 }, candles1m: [] };
  }
  svc.onPoll(clock.now);
  assert.equal(store.listDeliveryPicks().length, 0, 'not locked before 10:00');
  assert.ok(svc.liveRows.length);
  assert.equal(svc.liveRows[0].components.find(c => c.key === 'gap').pending, true, 'no 1-minute bars → no open yet');

  clock.now = Date.parse('2026-12-21T10:00:30+05:30');
  svc.onPoll(clock.now);
  svc.onPoll(clock.now + 60000);
  const picks = store.listDeliveryPicks();
  assert.equal(picks.length, 3);
  assert.equal(picks[0].entry, 120);
  assert.equal(svc.phase(), 'LOCKED');
  assert.equal(store.listTrackingDeliveryPicks().length, 3);
});

test('parseHm keeps the lock inside the session', () => {
  assert.equal(parseHm('10:00', 0), 600);
  assert.equal(parseHm('08:00', 600), 600);
  assert.equal(parseHm('nope', 600), 600);
});

// ---------------------------------------------------------------- API + settings

test('GET /api/delivery serves the snapshot; settings validate the delivery rules', async t => {
  const { TredyeFlowService } = require('../src/service/flow-service');
  const { createDashboardServer } = require('../src/server/server');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-api-'));
  const svc = new TredyeFlowService({
    dryRun: true,
    dbPath: path.join(dir, 'flow.db'),
    envPath: path.join(dir, '.env'),
    upstox: { tokenFile: path.join(dir, 'tok.json'), instrumentsFile: path.join(dir, 'inst.json') },
  });
  const { server } = createDashboardServer(svc);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
    svc.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const j = await (await fetch(`${base}/api/delivery`)).json();
  assert.equal(j.ok, true);
  assert.equal(j.enabled, false, 'off in tests unless asked');
  assert.equal(j.phase, 'NO_DATA');
  const tr = await (await fetch(`${base}/api/delivery/track`)).json();
  assert.equal(tr.ok, true);

  svc.updateConfig({ deliveryShortlist: 99, deliveryLockTime: '9:45' });
  assert.equal(svc.config.deliveryShortlist, 50);
  assert.equal(svc.config.deliveryLockTime, '09:45');
  assert.throws(() => svc.updateConfig({ deliveryLockTime: '16:00' }), /deliveryLockTime/);
});
