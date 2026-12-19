'use strict';

/**
 * Delivery scanner score (v2): long-only, research only. Every component returns
 *   { key, label, pts, max, core, reasons: [string], flags: { caution?: string }, data: {...}, pending? }
 * `core` marks components the historical backtest can replay from free data (bhavcopy delivery,
 * prior returns, daily order blocks, the opening gap, the 09:15–10:00 tape). The rest (deals,
 * 1-hour blocks, aggressor, flow engine, derivatives) are proven only by live tracking.
 *
 * Weights come from a feature study on Jun–Dec 2026 (27,841 stock-days, market-adjusted 5-day
 * returns, sign checked separately on the first two thirds and the last third), then were checked
 * on an earlier period the study never saw. What held up in both halves:
 *   + delivery % LEVEL (high-delivery stocks outperform, low-delivery ones lag)
 *   − volume spikes (crowded days underperform — the opposite of the usual "volume spike" advice)
 *   − prior 5-day return (short-term reversal: recent losers bounce)
 *   + a gap-DOWN open (the deepest gap-downs recovered most over 5 days)
 * What did not: the delivery spike (z / delivered-qty ratio), close location, daily order blocks
 * and the 10:00 VWAP / CVD checks — they keep small weights as context.
 * On the unseen holdout (Dec 2025–Jun 2026) delivery level and the gap-down held up; the 5-day
 * reversal flipped sign, so it carries no weight (shown as context only).
 *
 * Nothing here is a prediction. The UI shows the backtest's hit rate for each score band.
 */

const { pickSupport, pickResistance, brokenSupport } = require('./htf-orderblocks');

// reversal: 0 — it helped on Jun–Dec 2026 but hurt on the unseen Dec 2025–Jun 2026 holdout, so it is
// shown as context only. htf: 5 — no difference either way in any period; kept small, as context.
const WEIGHTS = {
  delivery: 25,
  reversal: 0,
  htf: 5,
  gap: 15,
  confirmCore: 10,
  confirmLive: 5,
  deals: 10,
  deriv: 15,
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const r1 = v => (isNum(v) ? Math.round(v * 10) / 10 : null);
const r2 = v => (isNum(v) ? Math.round(v * 100) / 100 : null);
const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const std = a => {
  if (a.length < 2) return null;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
};
const fmtQty = q => {
  if (!isNum(q)) return '—';
  const a = Math.abs(q);
  if (a >= 1e7) return `${r1(q / 1e7)} cr`;
  if (a >= 1e5) return `${r1(q / 1e5)} lakh`;
  if (a >= 1e3) return `${r1(q / 1e3)}k`;
  return String(Math.round(q));
};
const sign = v => (v >= 0 ? '+' : '');

// ---------------------------------------------------------------- 1. delivery quality (25, core)

/**
 * @param {Array} hist daily rows oldest first, last = the day being scored:
 *   { d, o, h, l, c, prev, vol, delivQty, delivPct }
 */
function deliveryComponent(hist, { lookback = 20 } = {}) {
  const max = WEIGHTS.delivery;
  const out = { key: 'delivery', label: 'Delivery', pts: 0, max, core: true, reasons: [], flags: {}, data: {} };
  if (!Array.isArray(hist) || hist.length < 6) {
    out.reasons.push('Not enough delivery history yet');
    return out;
  }
  const today = hist[hist.length - 1];
  const base = hist.slice(-1 - lookback, -1).filter(r => isNum(r.delivPct) && r.vol > 0);
  if (!isNum(today.delivPct) || !(today.vol > 0) || base.length < 5) {
    out.reasons.push('No delivery data for this day');
    return out;
  }
  const p = today.delivPct;
  const m = mean(base.map(r => r.delivPct));
  const s = std(base.map(r => r.delivPct)) || 0;
  const z = (p - m) / Math.max(s, 3);
  const avgVol = mean(base.map(r => r.vol));
  const avgDq = mean(base.map(r => r.delivQty || 0));
  const volRatio = avgVol > 0 ? today.vol / avgVol : null;
  const dqRatio = avgDq > 0 ? (today.delivQty || 0) / avgDq : null;
  const range = today.h - today.l;
  const closeLoc = range > 0 ? (today.c - today.l) / range : 0.5;
  const chgPct = today.prev > 0 ? ((today.c - today.prev) / today.prev) * 100 : 0;

  // the level carries the signal; the spike adds a little; a crowded (high-volume) day subtracts
  let pts = 18 * clamp((p - 30) / 40, 0, 1) + 4 * clamp(z / 2.5, 0, 1);
  if (isNum(volRatio)) pts += volRatio <= 1 ? 3 : volRatio >= 2.5 ? -3 : 3 - 4 * (volRatio - 1);
  out.pts = r1(clamp(pts, 0, max));

  out.data = { delivPct: r1(p), avgDelivPct: r1(m), z: r2(z), volRatio: r2(volRatio), dqRatio: r2(dqRatio), closeLoc: r2(closeLoc), chgPct: r2(chgPct), day: today.d };
  out.reasons.push(`Delivery ${r1(p)}% (${base.length}d avg ${r1(m)}%, z ${r2(z)})`);
  out.reasons.push(
    isNum(volRatio) && volRatio >= 2
      ? `Volume ${r2(volRatio)}× normal — crowded day (historically a drag)`
      : `Volume ${r2(volRatio)}× normal, close ${sign(chgPct)}${r2(chgPct)}%`
  );
  return out;
}

// ---------------------------------------------------------------- 2. short-term reversal (10, core)

function reversalComponent(hist) {
  const max = WEIGHTS.reversal;
  const out = { key: 'reversal', label: '5d reversal', pts: 0, max, core: true, reasons: [], flags: {}, data: {} };
  if (!Array.isArray(hist) || hist.length < 6) return out;
  const last = hist[hist.length - 1];
  const ref = hist[hist.length - 6];
  if (!(last.c > 0) || !(ref.c > 0)) return out;
  const r5 = (last.c / ref.c - 1) * 100;
  out.pts = r1(max * clamp(-r5 / 8, 0, 1)); // down 8% in 5 sessions → full (max is 0: context only)
  out.context = true;
  out.data = { ret5d: r2(r5) };
  out.reasons.push(
    r5 <= -2 ? `Down ${r2(-r5)}% in 5 sessions — reversal setup` : r5 >= 4 ? `Up ${r2(r5)}% in 5 sessions — extended` : `${sign(r5)}${r2(r5)}% over 5 sessions`
  );
  return out;
}

// ---------------------------------------------------------------- 3. institutional deals (10, live-only)

// Long-only money: mutual funds, insurers, pension / sovereign funds, foreign funds & banks' fund arms.
const INSTITUTION_RE =
  /MUTUAL\s*FUND|\bMF\b|INSURANCE|ASSURANCE|PENSION|PROVIDENT|SOVEREIGN|GOVERNMENT\s+OF|INVESTMENT\s+AUTHORITY|ABU\s+DHABI|NORGES|\bFUNDS?\b|FIDELITY|VANGUARD|BLACKROCK|SOCIETE\s+GENERALE|GOLDMAN\s+SACHS|MORGAN\s+STANLEY|NOMURA|CITIGROUP|BNP\s+PARIBAS|MERRILL|\bBOFA\b|\bUBS\b|\bCLSA\b|\bHSBC\b|BARCLAYS|J\.?\s*P\.?\s*MORGAN|JPMORGAN|\bLIC\b|\bSBI\b.*\bFUND/i;
// High-frequency / proprietary desks that flip intraday — their prints say nothing about delivery.
const PROP_RE =
  /MICROCURVES|GRAVITON|\bQE\s+SECURITIES|JUNOMONETA|HRTI|ALPHAGREP|MATHISYS|IRAGE|NK\s+SECURITIES|TOWER\s+RESEARCH|JANE\s+STREET|CITADEL|VIRTU|SILVERLEAF|PACE\s+STOCK|ELIXIR|PLUTUS|BEELINE|SHARE\s*INDIA|MANSI\s+SHARE|DOVETAIL|EDELWEISS\s+CUSTODIAL/i;

function isInstitution(client) {
  const c = String(client || '');
  return INSTITUTION_RE.test(c) && !PROP_RE.test(c);
}

/**
 * @param {Array} deals this symbol's bulk/block deals for the scored day
 * @param {number} dayVolume the day's traded quantity
 */
function dealsComponent(deals, dayVolume) {
  const max = WEIGHTS.deals;
  const out = { key: 'deals', label: 'Inst. deals', pts: 0, max, core: false, reasons: [], flags: {}, data: {} };
  const list = Array.isArray(deals) ? deals : [];
  if (!list.length) {
    out.reasons.push('No bulk/block deals');
    return out;
  }
  // net per client first, so a desk that bought and sold the same day nets to ~0
  const byClient = new Map();
  for (const d of list) {
    const k = d.client.toUpperCase();
    const cur = byClient.get(k) || { client: d.client, net: 0, kinds: new Set() };
    cur.net += d.side === 'BUY' ? d.qty : -d.qty;
    cur.kinds.add(d.kind);
    byClient.set(k, cur);
  }
  const inst = [...byClient.values()].filter(c => isInstitution(c.client) && c.net !== 0);
  const net = inst.reduce((s, c) => s + c.net, 0);
  const pctOfVol = dayVolume > 0 ? (net / dayVolume) * 100 : null;
  out.data = { netInstQty: net, pctOfVol: r2(pctOfVol), institutions: inst.map(c => ({ client: c.client, net: c.net })) };
  if (!inst.length) {
    out.reasons.push(`${list.length} deal(s), none by long-only institutions`);
    return out;
  }
  const top = inst.slice().sort((a, b) => Math.abs(b.net) - Math.abs(a.net)).slice(0, 2);
  for (const c of top) out.reasons.push(`${c.client} ${c.net > 0 ? 'bought' : 'sold'} ${fmtQty(Math.abs(c.net))} shares (${[...c.kinds].join('/').toLowerCase()})`);
  if (net > 0) out.pts = r1(max * clamp((pctOfVol ?? 0) / 5, 0.3, 1)); // 5% of the day's volume → full
  else if (pctOfVol !== null && pctOfVol <= -3) out.flags.caution = `Institutions net sold ${r1(-pctOfVol)}% of the day's volume`;
  return out;
}

// ---------------------------------------------------------------- 4. higher-timeframe order block (10)

/**
 * @param {object} p { ltp, daily: {blocks, atr}, hourly?: {blocks, atr} }
 * @param {boolean} coreOnly only the daily timeframe (what the backtest can replay)
 */
function htfComponent({ ltp, daily, hourly }, { coreOnly = false } = {}) {
  const max = WEIGHTS.htf;
  const out = { key: coreOnly ? 'htfDaily' : 'htf', label: 'Order block', pts: 0, max, core: coreOnly, mixed: !coreOnly, reasons: [], flags: {}, data: {} };
  if (!(ltp > 0)) return out;
  const score = b => {
    if (!b) return 0;
    const base = b.inZone ? 1 : b.distPct <= 1 ? 0.8 : b.distPct <= 2 ? 0.6 : 0.4;
    return max * base * clamp(b.quality / 100, 0.3, 1);
  };
  const dSup = pickSupport(daily?.blocks, ltp);
  const hSup = coreOnly ? null : pickSupport(hourly?.blocks, ltp);
  let pts = Math.max(score(dSup), score(hSup));
  if (dSup && hSup) pts += 0.2 * max; // daily and hourly agree
  const dRes = pickResistance(daily?.blocks, ltp) || (coreOnly ? null : pickResistance(hourly?.blocks, ltp));
  if (dRes) pts -= 0.3 * max;
  out.pts = r1(clamp(pts, 0, max));
  const zone = b => `₹${b.bot}–${b.top}`;
  if (dSup) out.reasons.push(`${dSup.inZone ? 'Inside' : `${r2(dSup.distPct)}% above`} daily demand zone ${zone(dSup)} (quality ${dSup.quality})`);
  if (hSup) out.reasons.push(`${hSup.inZone ? 'Inside' : `${r2(hSup.distPct)}% above`} 1-hour demand zone ${zone(hSup)}`);
  if (!dSup && !hSup) out.reasons.push('No fresh demand zone within 3% below price');
  if (dRes) out.reasons.push(`Supply zone ${zone(dRes)} ${r2(dRes.distPct)}% above`);
  const broken = brokenSupport(daily?.blocks, ltp) || (coreOnly ? null : brokenSupport(hourly?.blocks, ltp));
  if (broken && !dSup && !hSup) out.reasons.push(`Below the ${broken.tf === 'D' ? 'daily' : '1-hour'} demand zone ${zone(broken)} it lost`);
  const sup = dSup || hSup;
  out.data = { support: sup, resistance: dRes, dailyAtr: r2(daily?.atr) };
  return out;
}

// ---------------------------------------------------------------- 5. opening gap (15, core)

/** The session's open vs the previous close. Gap-downs historically recovered; gap-ups did slightly worse. */
function gapComponent(live) {
  const max = WEIGHTS.gap;
  const out = { key: 'gap', label: 'Opening gap', pts: 0, max, core: true, reasons: [], flags: {}, data: {} };
  if (!live || !(live.open > 0) || !(live.prev > 0)) {
    out.reasons.push('Waiting for the 09:15 open');
    out.pending = true;
    return out;
  }
  const gap = (live.open / live.prev - 1) * 100;
  out.pts = r1(gap <= -0.5 ? max * clamp((-gap - 0.5) / 2.5, 0, 1) : 0); // −3% gap → full
  out.data = { gapPct: r2(gap) };
  out.reasons.push(
    gap <= -0.5 ? `Opened ${r2(-gap)}% below yesterday's close — gap-down` : gap >= 1.5 ? `Gapped up ${r2(gap)}% — chasing` : `Opened ${sign(gap)}${r2(gap)}%`
  );
  return out;
}

// ---------------------------------------------------------------- 6. 10:00 tape (10 core + 5 live)

/**
 * @param {object} live {
 *   ltp, vwap, open, prev,          // the session so far
 *   tape: { cvd, volume, buyPct },  // tapeFlowStats over 09:15→now 1-minute bars (core)
 *   support,                        // the HTF support block (is it holding?)
 *   aggressorBuyPct, aggressorReliable, flowSide, strengthScore   // live-only extras
 * }
 */
function confirmComponent(live, { coreOnly = false } = {}) {
  const max = coreOnly ? WEIGHTS.confirmCore : WEIGHTS.confirmCore + WEIGHTS.confirmLive;
  const out = { key: coreOnly ? 'confirmCore' : 'confirm', label: '10:00 tape', pts: 0, max, core: coreOnly, mixed: !coreOnly, reasons: [], flags: {}, data: {} };
  if (!live || !(live.ltp > 0)) {
    out.reasons.push('Waiting for the 09:15 open');
    out.pending = true;
    return out;
  }
  let pts = 0;
  const { ltp, vwap, prev, tape, support } = live;
  if (vwap > 0) {
    if (ltp > vwap) {
      pts += 4;
      out.reasons.push(`Above VWAP ₹${r2(vwap)}`);
    } else out.reasons.push(`Below VWAP ₹${r2(vwap)}`);
  }
  if (tape && tape.volume > 0 && isNum(tape.cvd)) {
    const ratio = tape.cvd / tape.volume;
    pts += 3 * clamp(ratio / 0.2, 0, 1);
    out.reasons.push(`Tape CVD ${sign(ratio)}${r1(ratio * 100)}% of volume`);
  }
  const tapeBuy = tape?.buyPct;
  if (isNum(tapeBuy)) pts += 3 * clamp((tapeBuy - 50) / 15, 0, 1);
  if (support && ltp < support.bot) {
    pts = Math.max(0, pts - 3);
    out.reasons.push(`Lost the demand zone (< ₹${support.bot})`);
  }
  if (!coreOnly) {
    if (live.aggressorReliable && isNum(live.aggressorBuyPct)) {
      pts += 2.5 * clamp((live.aggressorBuyPct - 50) / 15, 0, 1);
      out.reasons.push(`Live aggressive buyers ${r1(live.aggressorBuyPct)}%`);
    }
    if (live.flowSide === 'BULL' && isNum(live.strengthScore)) {
      pts += 2.5 * clamp(live.strengthScore / 100, 0, 1);
      out.reasons.push(`Flow engine bullish, strength ${Math.round(live.strengthScore)}`);
    } else if (live.flowSide === 'BEAR') out.reasons.push('Flow engine reads bearish');
  }
  const chgPct = prev > 0 ? ((ltp - prev) / prev) * 100 : 0;
  if (vwap > 0 && ltp < vwap && tape && tape.cvd < 0 && chgPct <= -2) {
    out.flags.caution = `Still being sold at 10:00: ${r2(chgPct)}%, below VWAP, negative CVD`;
  }
  out.pts = r1(clamp(pts, 0, max));
  out.data = { chgPct: r2(chgPct), tapeBuyPct: r1(tapeBuy), cvdRatio: tape?.volume > 0 ? r2(tape.cvd / tape.volume) : null };
  return out;
}

// ---------------------------------------------------------------- 7. derivatives (15, live-only)

/**
 * @param {object} p { ltp, buildup, doi, chain: { strikes: [{strike, ce:{oi,prevOi}, pe:{oi,prevOi}}] } }
 */
function derivComponent({ ltp, buildup, doi, chain }) {
  const max = WEIGHTS.deriv;
  const out = { key: 'deriv', label: 'Derivatives', pts: 0, max, core: false, reasons: [], flags: {}, data: {} };
  let pts = 0;
  const bu = String(buildup || '').toUpperCase();
  if (bu) {
    if (bu === 'LONG BUILD-UP') pts += 6;
    else if (bu === 'SHORT COVERING') pts += 3;
    out.reasons.push(`Futures: ${bu.toLowerCase()}${isNum(doi) ? ` (OI ${sign(doi)}${r1(doi)}%)` : ''}`);
  }
  const strikes = chain?.strikes || [];
  if (strikes.length && ltp > 0) {
    const lo = ltp * 0.95;
    const hi = ltp * 1.05;
    let putAdd = 0;
    let callAdd = 0;
    let putOi = 0;
    let callOi = 0;
    let support = null;
    let resistance = null;
    for (const s of strikes) {
      putOi += s.pe?.oi || 0;
      callOi += s.ce?.oi || 0;
      const dPut = (s.pe?.oi ?? 0) - (s.pe?.prevOi ?? s.pe?.oi ?? 0);
      const dCall = (s.ce?.oi ?? 0) - (s.ce?.prevOi ?? s.ce?.oi ?? 0);
      if (s.strike <= ltp && s.strike >= lo) {
        putAdd += Math.max(0, dPut);
        if (!support || (s.pe?.oi || 0) > (support.oi || 0)) support = { strike: s.strike, oi: s.pe?.oi || 0, add: dPut };
      }
      if (s.strike >= ltp && s.strike <= hi) {
        callAdd += Math.max(0, dCall);
        if (!resistance || (s.ce?.oi || 0) > (resistance.oi || 0)) resistance = { strike: s.strike, oi: s.ce?.oi || 0, add: dCall };
      }
    }
    const writing = putAdd + callAdd > 0 ? (putAdd - callAdd) / (putAdd + callAdd) : 0;
    pts += 6 * clamp(writing, 0, 1);
    const pcr = callOi > 0 ? putOi / callOi : null;
    if (isNum(pcr)) pts += pcr >= 1 ? 3 : pcr >= 0.7 ? 1.5 : 0;
    out.data = { pcr: r2(pcr), putAdd, callAdd, writing: r2(writing), support, resistance, expiry: chain.expiry || null };
    out.reasons.push(`Option writers: puts +${fmtQty(putAdd)} below vs calls +${fmtQty(callAdd)} above${isNum(pcr) ? `, PCR ${r2(pcr)}` : ''}`);
    if (support) out.reasons.push(`Put wall ₹${support.strike} (OI ${fmtQty(support.oi)})`);
    if (resistance) {
      out.reasons.push(`Call wall ₹${resistance.strike} (OI ${fmtQty(resistance.oi)})`);
      if (((resistance.strike - ltp) / ltp) * 100 <= 1) pts -= 2;
    }
  } else if (!bu) out.reasons.push('No futures/options data yet');
  if (bu === 'SHORT BUILD-UP' && isNum(doi) && doi >= 5) out.flags.caution = `Fresh short build-up in futures (OI +${r1(doi)}%)`;
  out.pts = r1(clamp(pts, 0, max));
  return out;
}

// ---------------------------------------------------------------- regime

/**
 * FIIs are structurally net short index futures (hedges), so the ABSOLUTE long % says little — it sat
 * below 30% on 94% of days in 2026. The signal is the CHANGE: FIIs adding longs vs their own 20-day
 * average. Shown as context; it only scales the score gently (×0.9–1.05).
 * @param {object} p { poi: today's byType, poiHistory: [byType, … oldest first], niftyCloses: [...] }
 */
function regimeOf({ poi, poiHistory, niftyCloses } = {}) {
  const longPct = t => {
    const l = t?.FII?.futIdxLong;
    const s = t?.FII?.futIdxShort;
    return l + s > 0 ? (l / (l + s)) * 100 : null;
  };
  const fiiLongPct = longPct(poi);
  const past = (poiHistory || []).map(longPct).filter(isNum).slice(-20);
  const fiiAvg = past.length >= 5 ? mean(past) : null;
  const fiiDelta = isNum(fiiLongPct) && isNum(fiiAvg) ? fiiLongPct - fiiAvg : null;
  const closes = (niftyCloses || []).filter(isNum);
  const sma20 = closes.length >= 20 ? mean(closes.slice(-20)) : null;
  const nifty = closes.length ? closes[closes.length - 1] : null;
  const niftyAbove = isNum(sma20) && isNum(nifty) ? nifty >= sma20 : null;
  let mult = 1;
  if (isNum(fiiDelta)) mult *= fiiDelta <= -5 ? 0.93 : fiiDelta >= 5 ? 1.05 : 1;
  if (niftyAbove === false) mult *= 0.97;
  mult = clamp(mult, 0.9, 1.05);
  const label = mult >= 1 ? 'SUPPORTIVE' : mult >= 0.95 ? 'CAUTIOUS' : 'HOSTILE';
  const reasons = [];
  if (isNum(fiiLongPct)) {
    reasons.push(
      `FIIs ${r1(fiiLongPct)}% long in index futures${isNum(fiiDelta) ? ` (${sign(fiiDelta)}${r1(fiiDelta)} pts vs their 20-day average)` : ''}`
    );
  }
  if (niftyAbove !== null) reasons.push(`Nifty ${niftyAbove ? 'above' : 'below'} its 20-day average (${r1(nifty)} vs ${r1(sma20)})`);
  return { mult: r2(mult), label, fiiLongPct: r1(fiiLongPct), fiiAvg20: r1(fiiAvg), fiiDelta: r1(fiiDelta), nifty: r1(nifty), niftySma20: r1(sma20), niftyAbove, reasons };
}

// ---------------------------------------------------------------- combine

/**
 * Sum of components, normalised to the points that were available (so an evening score with no
 * open yet is still 0–100), then scaled by the regime multiplier.
 */
function combine(components, regime) {
  const list = components.filter(Boolean).filter(c => !c.pending);
  const maxPts = list.reduce((s, c) => s + c.max, 0);
  const pts = list.reduce((s, c) => s + (c.pts || 0), 0);
  const raw = maxPts > 0 ? (pts / maxPts) * 100 : 0;
  return r1(clamp(raw * (regime?.mult ?? 1), 0, 100));
}

/** STRONG / WATCH / WEAK from the score; cautions (untested warnings) are listed, never hidden. */
function verdictOf({ score, coreScore, components, minScore = 50 }) {
  const cautions = components.filter(Boolean).map(c => c.flags?.caution).filter(Boolean);
  // STRONG needs the opening gap: in the backtest a high evening core score (no gap yet) did no
  // better than the market (≈48% up at 5 days); the 70+ edge only appeared once the gap was in.
  const gapKnown = components.some(c => c && c.key === 'gap' && !c.pending);
  let verdict = 'WEAK';
  if (gapKnown && score >= 70 && coreScore >= 60) verdict = 'STRONG';
  else if (score >= minScore) verdict = 'WATCH';
  return { verdict, why: cautions };
}

/** Reference levels for a long: stop under the support zone (or 1.5 ATR), target 2R. */
function referenceLevels({ entry, support, dailyAtr }) {
  if (!(entry > 0)) return { stop: null, target: null };
  let stop = null;
  if (support && support.bot < entry) stop = support.bot - 0.25 * (dailyAtr || 0);
  if (!(stop > 0) && dailyAtr > 0) stop = entry - 1.5 * dailyAtr;
  if (!(stop > 0) || stop >= entry) return { stop: null, target: null };
  // a stop more than 8% away is not a usable swing stop for small capital
  if ((entry - stop) / entry > 0.08) stop = entry * 0.92;
  return { stop: r2(stop), target: r2(entry + 2 * (entry - stop)) };
}

// ---------------------------------------------------------------- one stock

/**
 * Scores one stock in any phase.
 * @param {object} p {
 *   hist,                 // daily bhavcopy rows, last = latest EOD
 *   deals,                // that day's bulk/block deals for the symbol
 *   daily, hourly,        // htfBlocks() results (hourly optional)
 *   live,                 // { ltp, vwap, open, prev, tape, … } or null before 09:15
 *   session,              // { open, prev } when only the open is known (backtest without tape)
 *   deriv,                // { buildup, doi, chain } or null
 *   regime,               // regimeOf()
 *   refPrice,             // last close (evening) or LTP (live)
 *   minScore,
 * }
 * @returns {{ score, coreScore, verdict, why, components, levels }}
 */
function scoreStock(p) {
  const refPrice = p.refPrice;
  const delivery = deliveryComponent(p.hist);
  const reversal = reversalComponent(p.hist);
  const htfCore = htfComponent({ ltp: refPrice, daily: p.daily }, { coreOnly: true });
  const htf = htfComponent({ ltp: refPrice, daily: p.daily, hourly: p.hourly });
  const sup = htf.data.support || null;
  const live = p.live ? { ...p.live, support: sup } : null;
  // the gap needs only the session's open and the previous close (`session`), not the live tape
  const gap = gapComponent(p.session || live);
  const confirm = confirmComponent(live);
  const deals = dealsComponent(p.deals, p.hist?.[p.hist.length - 1]?.vol);
  const deriv = p.deriv ? derivComponent({ ltp: refPrice, ...p.deriv }) : null;

  // core = what the backtest replays and what held up there; the 10:00 tape checks did not, so they
  // count in the full score only (as context), like the live-only components
  const coreScore = combine([delivery, reversal, htfCore, gap], p.regime);
  const components = [delivery, reversal, deals, htf, gap, confirm, deriv].filter(Boolean);
  const score = combine(components, p.regime);
  const { verdict, why } = verdictOf({ score, coreScore, components, minScore: p.minScore });
  const levels = referenceLevels({ entry: refPrice, support: sup, dailyAtr: p.daily?.atr });
  return { score, coreScore, verdict, why, components, levels };
}

// ---------------------------------------------------------------- calibration

const SCORE_BANDS = [
  [0, 30],
  [30, 40],
  [40, 50],
  [50, 60],
  [60, 70],
  [70, 101],
];

function bandOf(score) {
  const b = SCORE_BANDS.find(([lo, hi]) => score >= lo && score < hi) || SCORE_BANDS[0];
  return `${b[0]}–${b[1] > 100 ? 100 : b[1]}`;
}

/** The backtest's row for this score's band (flagged `thin` under `minN` picks), or null. */
function calibrate(coreScore, table, minN = 20) {
  if (!table || !Array.isArray(table.bands) || !isNum(coreScore)) return null;
  const row = table.bands.find(b => b.band === bandOf(coreScore));
  if (!row) return null;
  return row.n < minN ? { ...row, thin: true } : row;
}

module.exports = {
  WEIGHTS,
  SCORE_BANDS,
  INSTITUTION_RE,
  isInstitution,
  deliveryComponent,
  reversalComponent,
  dealsComponent,
  htfComponent,
  gapComponent,
  confirmComponent,
  derivComponent,
  regimeOf,
  combine,
  verdictOf,
  referenceLevels,
  scoreStock,
  bandOf,
  calibrate,
};
