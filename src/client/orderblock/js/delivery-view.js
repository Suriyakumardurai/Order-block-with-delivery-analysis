/* Delivery Scanner tab (toggle beside the funnel). Reads /api/delivery and /api/delivery/track.
   Research only: shows every component of the score and the backtest's measured hit rate beside it. */
(function () {
  'use strict';
  if (typeof document === 'undefined') return;

  const PHASES = {
    NO_DATA: ['Waiting for NSE data', 'Downloading the first delivery history from NSE — a minute or two.'],
    EVENING: ['Evening shortlist', "Built from tonight's NSE delivery file. Scores update at 09:15 and lock at the lock time."],
    PRE_MARKET: ['Pre-market', "The shortlist from the last session's delivery data. The opening gap and the tape arrive at 09:15."],
    LIVE_CONFIRM: ['Live · confirming', 'Opening gap, tape, flow and option chain are being added every poll until the lock.'],
    LOCKED: ['Locked · tracking', "The shortlist was recorded at the lock time and is being tracked. Scores below keep moving (post-lock)."],
    LOCKED_CLOSED: ['Closed · picks tracked', "Today's picks are recorded. Tonight's NSE file builds the next shortlist."],
    CLOSED: ['Closed', "Market closed. Tonight's NSE file builds the next shortlist."],
  };
  const COMP_COLORS = {
    delivery: 'var(--bull)',
    gap: '#B08CFF',
    htf: 'var(--vwap)',
    deals: 'var(--amber)',
    confirm: '#3FD0E0',
    deriv: '#FF7AC8',
    reversal: 'var(--ink-4)',
  };
  const S = { on: false, data: null, track: null, showTrack: false, sort: 'score', dir: -1, open: new Set(), timer: null, busy: false };

  const $ = sel => document.querySelector(sel);
  const esc = v =>
    String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isNum = v => typeof v === 'number' && Number.isFinite(v);
  const n2 = v => (isNum(v) ? v.toFixed(2) : '—');
  const n1 = v => (isNum(v) ? v.toFixed(1) : '—');
  const pct = v => (isNum(v) ? `${v > 0 ? '+' : ''}${v.toFixed(2)}%` : '—');
  const rupee = v => (isNum(v) ? `₹${v >= 1000 ? Math.round(v).toLocaleString('en-IN') : v.toFixed(2)}` : '—');
  const hhmm = ms =>
    ms ? new Date(ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }) : '—';
  const cls = v => (isNum(v) ? (v > 0 ? 'up' : v < 0 ? 'dn' : '') : '');

  // ------------------------------------------------------------------ view switching

  function setView(view, { save = true } = {}) {
    const on = view === 'delivery';
    S.on = on;
    document.body.classList.toggle('dv-on', on);
    const host = $('#dvView');
    if (host) host.hidden = !on;
    document.querySelectorAll('.dv-tab').forEach(b => {
      const active = b.dataset.view === view;
      b.classList.toggle('on', active);
      b.setAttribute('aria-selected', String(active));
    });
    if (save) {
      try {
        localStorage.setItem('dv_view', view);
      } catch {}
      const url = new URL(location.href);
      url.hash = on ? 'delivery' : '';
      history.replaceState(null, '', url.pathname + url.search + (on ? '#delivery' : ''));
    }
    clearInterval(S.timer);
    if (on) {
      load();
      S.timer = setInterval(() => {
        if (!document.hidden) load();
      }, 30000);
    } else {
      // the funnel sizes itself on resize; nudge it after being hidden
      window.dispatchEvent(new Event('resize'));
    }
  }

  async function load() {
    if (S.busy) return;
    S.busy = true;
    try {
      const res = await fetch('/api/delivery', { cache: 'no-store' });
      const j = await res.json();
      if (!j.ok) throw new Error(j.error || `HTTP ${res.status}`);
      S.data = j;
      if (S.showTrack) await loadTrack();
      render();
    } catch (err) {
      renderError(err.message);
    } finally {
      S.busy = false;
    }
  }

  async function loadTrack() {
    try {
      const res = await fetch('/api/delivery/track?days=120', { cache: 'no-store' });
      const j = await res.json();
      if (j.ok) S.track = j;
    } catch {}
  }

  async function refresh(btn) {
    btn.disabled = true;
    btn.textContent = 'Rebuilding…';
    try {
      const res = await fetch('/api/delivery/refresh', { method: 'POST' });
      const j = await res.json();
      btn.textContent = j.ok ? 'Started' : j.error || 'Busy';
      setTimeout(load, 4000);
    } catch {
      btn.textContent = 'Failed';
    }
    setTimeout(() => {
      btn.disabled = false;
      btn.textContent = 'Rebuild';
    }, 6000);
  }

  // ------------------------------------------------------------------ render

  function renderError(msg) {
    const host = $('#dvView');
    if (host && !S.data) host.innerHTML = `<div class="dv-wrap"><div class="dv-empty">Delivery scanner unavailable: ${esc(msg)}</div></div>`;
  }

  function sectorFilter() {
    const v = $('#obSecSel')?.value || 'ALL';
    return v === 'ALL' ? null : v.toUpperCase();
  }

  function sortedRows() {
    const sec = sectorFilter();
    const rows = (S.data?.rows || []).filter(r => !sec || String(r.sector || '').toUpperCase() === sec);
    const key = {
      score: r => r.score,
      core: r => r.coreScore,
      deliv: r => comp(r, 'delivery')?.data?.delivPct ?? -1,
      chg: r => r.chgPct ?? -999,
      symbol: r => r.symbol,
    }[S.sort];
    return rows.slice().sort((a, b) => {
      const x = key(a);
      const y = key(b);
      return (typeof x === 'string' ? x.localeCompare(y) : x - y) * S.dir;
    });
  }

  function comp(r, key) {
    return (r.components || []).find(c => c.key === key) || null;
  }

  function scoreBar(r) {
    const parts = (r.components || []).filter(c => c.max > 0 && !c.pending);
    const totalMax = parts.reduce((s, c) => s + c.max, 0) || 1;
    return `<div class="dv-bar" aria-hidden="true">${parts
      .map(c => {
        const w = (c.pts / totalMax) * 100;
        return w > 0 ? `<i style="width:${w.toFixed(2)}%;background:${COMP_COLORS[c.key] || 'var(--ink-3)'}" title="${esc(c.label)} ${c.pts}/${c.max}"></i>` : '';
      })
      .join('')}</div>`;
  }

  function calibLine(r) {
    const c = r.calibration;
    if (!c) return '<span class="dv-muted">no backtest yet</span>';
    const scale = r.calibrationScale === 'evening' ? 'evening score' : 'score';
    const d5 = c.d5 || {};
    return `<span class="${c.thin ? 'dv-muted' : ''}" title="Backtest picks with a ${esc(scale)} in ${esc(c.band)}: share up after 5 trading days, average 5-day return, sample size${
      c.thin ? ' — fewer than 20 picks, too few to trust' : ''
    }">${n1(d5.upPct)}% up · ${pct(d5.avg)} <small>n=${c.n}${c.thin ? ' · thin' : ''}</small></span>`;
  }

  function verdictTag(r) {
    const v = r.verdict || 'WEAK';
    const caution = (r.why || []).length ? `<span class="dv-caution" title="${esc(r.why.join(' · '))}">⚠</span>` : '';
    return `<span class="dv-tag v-${v.toLowerCase()}">${v}</span>${caution}`;
  }

  function header(d) {
    const [phaseLabel, phaseHelp] = PHASES[d.phase] || [d.phase, ''];
    const rg = d.regime;
    const rgCls = rg ? `rg-${String(rg.label).toLowerCase()}` : '';
    const src = d.sources || {};
    const chip = (label, val, ok, tip) =>
      `<span class="dv-src ${ok ? 'ok' : 'off'}" title="${esc(tip || '')}"><b>${esc(label)}</b> ${esc(val)}</span>`;
    const bt = d.backtest;
    return `
      <div class="dv-head">
        <div class="dv-title">
          <h2>Delivery Scanner</h2>
          <span class="dv-phase p-${esc(String(d.phase).toLowerCase())}" title="${esc(phaseHelp)}">${esc(phaseLabel)}</span>
          ${d.eodDay ? `<span class="dv-muted">EOD ${esc(d.eodDay)} · ${d.scoredCount} scored · top ${d.config?.shortlist}</span>` : ''}
        </div>
        <div class="dv-actions">
          ${rg ? `<span class="dv-regime ${rgCls}" title="${esc((rg.reasons || []).join(' · '))}">Regime ${esc(rg.label)} ×${n2(rg.mult)}</span>` : ''}
          <button type="button" class="dv-btn" data-act="track" aria-pressed="${S.showTrack}">${S.showTrack ? 'Hide' : 'Show'} track record</button>
          <button type="button" class="dv-btn" data-act="refresh" title="Re-download tonight's NSE files and rebuild the shortlist">Rebuild</button>
        </div>
      </div>
      <div class="dv-sources">
        ${chip('Delivery', src.bhav || '—', Boolean(src.bhav), `NSE security-wise delivery bhavcopy; ${src.historyDays || 0} sessions cached${src.historyProgress ? ` (downloading ${src.historyProgress})` : ''}`)}
        ${chip('Deals', src.deals ? `${src.deals.n}` : '—', Boolean(src.deals), 'NSE bulk + block deals for that day (institutions only count)')}
        ${chip('FII OI', src.poi || '—', Boolean(src.poi), 'NSE participant-wise open interest (FII index futures long/short)')}
        ${chip('1H blocks', src.hourly ? `${src.hourly.n}` : '—', Boolean(src.hourly && src.hourly.day === d.eodDay), '1-hour order blocks from Upstox candles for the shortlist')}
        ${chip('Option chain', src.chain ? `${hhmm(src.chain.at)} (${src.chain.n})` : 'from 09:45', Boolean(src.chain), 'Upstox option chain (monthly expiry) for the shortlist: put/call writing, PCR, walls')}
        ${chip('Live', src.live ? hhmm(src.live) : '—', Boolean(src.live), 'Last live re-score from the terminal feed')}
        ${chip('Lock', d.lock?.day ? `${d.lock.day} ${hhmm(d.lock.at)} · ${d.lock.n}` : d.config ? `at ${String(Math.floor(d.config.lockMin / 60)).padStart(2, '0')}:${String(d.config.lockMin % 60).padStart(2, '0')}` : '—', Boolean(d.lock?.day), 'When the shortlist is recorded for tracking (entry = LTP then)')}
        ${d.job?.running ? `<span class="dv-src run">working: ${esc(d.job.running)}…</span>` : ''}
        ${d.job?.lastError ? `<span class="dv-src err" title="${esc(d.job.lastError)}">last job failed</span>` : ''}
      </div>
      ${bt ? backtestBanner(bt) : `<div class="dv-note">No backtest yet — it runs after the evening build (a few minutes), then every evening.</div>`}`;
  }

  /** Pooled market-adjusted 5-day edge of the 70+ group over a range of years. */
  function pooledExcess(years, fromYear) {
    const ys = (years || []).filter(y => Number(y.year) >= fromYear && y.ex5 != null && y.n > 0);
    const n = ys.reduce((s, y) => s + y.n, 0);
    return n ? { n, avg: ys.reduce((s, y) => s + y.ex5 * y.n, 0) / n } : null;
  }

  function backtestBanner(bt) {
    const top = bt.topBand;
    const ex = bt.topExcess;
    const base = bt.baseline?.d5 || {};
    const all = bt.overall?.d5 || {};
    const early = pooledExcess((bt.years || []).filter(y => Number(y.year) <= 2017), 0);
    const late = pooledExcess(bt.years, 2018);
    const last = (bt.years || []).slice(-1)[0];
    return `<div class="dv-note">
      <b>What ${esc(bt.nDays)} sessions of history say</b> (${esc(bt.from)} → ${esc(bt.to)}, every F&amp;O stock scored each day):
      stocks scoring <b>70+ after the open</b> rose ${n1(top?.d5?.upPct)}% of the time over 5 days (avg ${pct(top?.d5?.avg)}, n=${top?.n})${
        ex ? `, and beat the same-day market by ${pct(ex.excess5?.avg)} (${n1(ex.excess5?.upPct)}% of them beat it, spread over ${ex.days} different days)` : ''
      }.
      <b>But the edge faded:</b> ${early ? `${pct(early.avg)} vs the market in 2010–2017` : ''}${late ? `, only ${pct(late.avg)} a trade since 2018` : ''}${
        last ? ` and ${pct(last.ex5)} in ${esc(last.year)}` : ''
      } — below trading costs (~0.25%).
      The nightly shortlist alone was up ${n1(all.upPct)}% vs ${n1(base.upPct)}% for all stocks (avg ${pct(all.avg)} vs ${pct(base.avg)}): not enough, and nothing is STRONG until the 09:15 gap is known.
      Today's F&amp;O list is used for all years, which flatters older results. Research list, not signals. <a href="#" data-act="track">Details</a>
    </div>`;
  }

  function table(rows) {
    if (!rows.length) {
      return `<div class="dv-empty">${S.data?.eodDay ? 'No stocks in this sector on the shortlist.' : 'The shortlist appears once NSE delivery data is downloaded.'}</div>`;
    }
    const th = (key, label, tip) =>
      `<th class="${key ? 'sortable' : ''} ${S.sort === key ? 'sorted' : ''}" ${key ? `data-sort="${key}"` : ''} title="${esc(tip || '')}">${label}${
        S.sort === key ? (S.dir < 0 ? ' ▾' : ' ▴') : ''
      }</th>`;
    const body = rows
      .map((r, i) => {
        const dc = comp(r, 'delivery')?.data || {};
        const gp = comp(r, 'gap');
        const dv = comp(r, 'deriv')?.data || {};
        const price = isNum(r.ltp) ? r.ltp : r.close;
        const open = S.open.has(r.symbol);
        return `<tr class="dv-row ${open ? 'open' : ''}" data-sym="${esc(r.symbol)}" tabindex="0" aria-expanded="${open}">
          <td class="num">${i + 1}</td>
          <td><b>${esc(r.symbol)}</b><small>${esc(r.sector)}</small></td>
          <td class="num">${rupee(price)}${isNum(r.chgPct) ? `<small class="${cls(r.chgPct)}">${pct(r.chgPct)}</small>` : '<small class="dv-muted">close</small>'}</td>
          <td class="dv-scorecell"><span class="dv-score">${n1(r.score)}</span>${scoreBar(r)}</td>
          <td class="num" title="Backtested part of the score">${n1(r.coreScore)}</td>
          <td>${verdictTag(r)}</td>
          <td>${calibLine(r)}</td>
          <td class="num">${n1(dc.delivPct)}%<small>avg ${n1(dc.avgDelivPct)}%</small></td>
          <td class="num">${gp?.pending ? '<span class="dv-muted" title="The opening gap is known at 09:15">pending</span>' : pct(gp?.data?.gapPct)}</td>
          <td>${esc(r.flow?.buildup ? r.flow.buildup.toLowerCase() : '—')}${isNum(dv.pcr) ? `<small>PCR ${n2(dv.pcr)}</small>` : ''}</td>
          <td class="num">${rupee(r.levels?.stop)}<small>${rupee(r.levels?.target)}</small></td>
        </tr>
        ${open ? `<tr class="dv-detail"><td colspan="11">${detail(r)}</td></tr>` : ''}`;
      })
      .join('');
    return `<div class="dv-tablewrap"><table class="dv-table">
      <thead><tr>
        ${th('', '#')}
        ${th('symbol', 'Stock')}
        ${th('chg', 'Price')}
        ${th('score', 'Score', 'All components, normalised to what is available now, × regime')}
        ${th('core', 'Core', 'The part the backtest can replay: delivery level, opening gap, daily order block')}
        ${th('', 'Verdict')}
        ${th('', 'Historically', 'How backtest picks with a similar core score did after 5 trading days')}
        ${th('deliv', 'Delivery')}
        ${th('', 'Gap')}
        ${th('', 'F&O')}
        ${th('', 'Ref stop / 2R', 'Reference levels only, not advice: stop under the demand zone (or 1.5 ATR), target 2R')}
      </tr></thead><tbody>${body}</tbody></table></div>`;
  }

  function detail(r) {
    const badge = c =>
      c.max === 0 ? '<em class="b-ctx">context</em>' : c.core ? '<em class="b-core">backtested</em>' : c.mixed ? `<em class="b-mixed" title="${c.key === 'htf' ? 'Daily order blocks were backtested (they did not help); 1-hour blocks are live-only' : 'Tape and VWAP were backtested; aggressor buy % and flow strength are live-only'}">partly backtested</em>` : '<em class="b-live">live-only · untested</em>';
    const cards = (r.components || [])
      .map(
        c => `<div class="dv-card" style="--cc:${COMP_COLORS[c.key] || 'var(--ink-3)'}">
          <div class="dv-card-h"><span>${esc(c.label)}</span><span>${c.pending ? 'pending' : `${n1(c.pts)} / ${c.max}`}</span></div>
          ${badge(c)}
          <ul>${(c.reasons || []).map(t => `<li>${esc(t)}</li>`).join('')}</ul>
        </div>`
      )
      .join('');
    const why = (r.why || []).length ? `<div class="dv-cautions">⚠ ${r.why.map(esc).join(' · ')}</div>` : '';
    const f = r.flow;
    const flow = f
      ? `<div class="dv-muted">Terminal flow: ${esc(f.side || '—')} · ${f.agree ?? '—'}/${f.totalChecks ?? 5} checks · strength ${isNum(f.strengthScore) ? Math.round(f.strengthScore) : '—'}${
          isNum(f.doi) ? ` · futures OI ${pct(f.doi)}` : ''
        }</div>`
      : '';
    return `<div class="dv-detailbox">${why}<div class="dv-cards">${cards}</div>${flow}
      <div class="dv-muted">Evening score ${n1(r.eveningScore)} → now ${n1(r.score)}. Reference levels are for study, not orders.</div></div>`;
  }

  function trackPanel() {
    const t = S.track;
    if (!t) return '<div class="dv-track"><div class="dv-empty">Loading track record…</div></div>';
    const live = t.live || {};
    const bt = t.backtest;
    const sumRow = (label, s) =>
      s
        ? `<tr><td>${esc(label)}</td><td class="num">${s.n}</td><td class="num">${n1(s.d1?.upPct)}%</td><td class="num">${n1(s.d5?.upPct)}%</td><td class="num ${cls(s.d5?.avg)}">${pct(
            s.d5?.avg
          )}</td><td class="num">${n1(s.d10?.upPct)}%</td><td class="num ${cls(s.d10?.avg)}">${pct(s.d10?.avg)}</td><td class="num">${n1(s.targetFirstPct)}%</td><td class="num">${n1(
            s.stopFirstPct
          )}%</td></tr>`
        : '';
    const head = `<thead><tr><th></th><th>n</th><th>up 1d</th><th>up 5d</th><th>avg 5d</th><th>up 10d</th><th>avg 10d</th><th>target 1st</th><th>stop 1st</th></tr></thead>`;
    const bands = (rows, label) =>
      `<h4>${esc(label)}</h4><table class="dv-mini">${head}<tbody>${(rows || [])
        .map(b => sumRow(b.band + (b.n < 20 ? ' (thin)' : ''), b))
        .join('')}</tbody></table>`;
    const excessBands = rows =>
      rows?.length
        ? `<h4>Same bands against the market (stock return minus that day's average F&amp;O stock)</h4><table class="dv-mini"><thead><tr><th></th><th>n</th><th>days</th><th>busiest 10 days</th><th>beat market 5d</th><th>vs market 5d</th><th>vs market 1d</th></tr></thead><tbody>${rows
            .map(
              b =>
                `<tr><td>${esc(b.band)}</td><td class="num">${b.n}</td><td class="num">${b.days}</td><td class="num">${n1(b.top10DaysSharePct)}%</td><td class="num">${n1(b.excess5?.upPct)}%</td><td class="num ${cls(b.excess5?.avg)}">${pct(b.excess5?.avg)}</td><td class="num ${cls(b.excess1?.avg)}">${pct(b.excess1?.avg)}</td></tr>`
            )
            .join('')}</tbody></table>`
        : '';
    const yearTable = rows =>
      rows?.length
        ? `<h4>Year by year (core score 70+, every stock, entered at the next open)</h4><table class="dv-mini"><thead><tr><th>Year</th><th>n</th><th>up 5d</th><th>avg 5d</th><th>vs market 5d</th><th>shortlist up 5d</th><th>all stocks up 5d</th></tr></thead><tbody>${rows
            .map(
              y =>
                `<tr><td>${esc(y.year)}</td><td class="num">${y.universeTop?.n ?? 0}</td><td class="num">${n1(y.universeTop?.d5?.upPct)}%</td><td class="num ${cls(y.universeTop?.d5?.avg)}">${pct(y.universeTop?.d5?.avg)}</td><td class="num ${cls(y.universeTopExcess5?.avg)}">${pct(y.universeTopExcess5?.avg)}</td><td class="num">${n1(y.picks?.d5?.upPct)}%</td><td class="num">${n1(y.baseline?.d5?.upPct)}%</td></tr>`
            )
            .join('')}</tbody></table>`
        : '';
    const picks = (live.picks || []).slice(0, 40);
    return `<div class="dv-track">
      <h3>Live track record <small>(picks locked at the lock time, followed 10 trading days)</small></h3>
      ${
        live.overall?.n
          ? `<table class="dv-mini">${head}<tbody>${sumRow('All live picks', live.overall)}${(live.byVerdict || []).map(v => sumRow(v.key, v)).join('')}</tbody></table>`
          : '<div class="dv-empty">No live picks yet — the first lock happens at the next session.</div>'
      }
      ${
        picks.length
          ? `<table class="dv-mini"><thead><tr><th>Day</th><th>Stock</th><th>Verdict</th><th>Score</th><th>Entry</th><th>0d</th><th>1d</th><th>3d</th><th>5d</th><th>10d</th><th>First hit</th></tr></thead><tbody>${picks
              .map(
                p => `<tr><td>${esc(p.pick_date)}</td><td>${esc(p.symbol)}</td><td>${esc(p.verdict)}</td><td class="num">${n1(p.score)}</td><td class="num">${rupee(p.entry)}</td>${[
                  'ret_0d',
                  'ret_1d',
                  'ret_3d',
                  'ret_5d',
                  'ret_10d',
                ]
                  .map(k => `<td class="num ${cls(p[k])}">${pct(p[k])}</td>`)
                  .join('')}<td>${esc(p.first_hit || '—')}</td></tr>`
              )
              .join('')}</tbody></table>`
          : ''
      }
      ${
        bt
          ? `<h3>Backtest <small>${esc(bt.from)} → ${esc(bt.to)} · ${bt.nDays} sessions · ${bt.nPicks} picks (${bt.coverage?.withTape || 0} with 10:00 tape)</small></h3>
        <p class="dv-muted">${esc(bt.method)}</p>
        <table class="dv-mini">${head}<tbody>${sumRow('Shortlist picks', bt.overall)}${sumRow('All F&O stocks (baseline)', bt.baseline)}${sumRow(`Since ${bt.recent?.from}`, bt.recent?.overall)}</tbody></table>
        ${bands(bt.universe?.calibration?.bands, 'Whole market by session core score (does the score sort all 218 stocks?)')}
        ${excessBands(bt.universe?.excess?.bands)}
        ${yearTable(bt.byYear)}
        ${bands(bt.calibration?.bands, 'Shortlist by session core score')}
        ${bands(bt.eveningCalibration?.bands, 'Shortlist by evening core score (before the open)')}
        <h4>Which parts mattered (picks above vs below the median of each part)</h4>
        <table class="dv-mini"><thead><tr><th>Part</th><th>above: up 5d</th><th>avg 5d</th><th>below: up 5d</th><th>avg 5d</th></tr></thead><tbody>${(bt.lift || [])
          .filter(l => l.hi?.n || l.lo?.n)
          .map(
            l => `<tr><td>${esc(l.key)}</td><td class="num">${n1(l.hi?.d5?.upPct)}%</td><td class="num ${cls(l.hi?.d5?.avg)}">${pct(l.hi?.d5?.avg)}</td><td class="num">${n1(
              l.lo?.d5?.upPct
            )}%</td><td class="num ${cls(l.lo?.d5?.avg)}">${pct(l.lo?.d5?.avg)}</td></tr>`
          )
          .join('')}</tbody></table>`
          : '<div class="dv-empty">The backtest has not run yet.</div>'
      }
    </div>`;
  }

  function render() {
    const host = $('#dvView');
    if (!host || !S.data) return;
    const d = S.data;
    const cautions = (d.cautions || []).length
      ? `<details class="dv-cautionlist"><summary>${d.cautions.length} stocks with cautions (untested warnings)</summary><ul>${d.cautions
          .map(c => `<li><b>${esc(c.symbol)}</b> ${esc(c.why.join(' · '))}</li>`)
          .join('')}</ul></details>`
      : '';
    const scrollTop = host.scrollTop;
    host.innerHTML = `<div class="dv-wrap">
      ${header(d)}
      ${table(sortedRows())}
      ${cautions}
      ${S.showTrack ? trackPanel() : ''}
      <footer class="dv-foot">Research only — not investment advice. This terminal never places orders. Score components marked "live-only · untested" have no free history and are judged only by the live track record.</footer>
    </div>`;
    host.scrollTop = scrollTop;
  }

  // ------------------------------------------------------------------ events

  function onClick(e) {
    const act = e.target.closest('[data-act]');
    if (act) {
      e.preventDefault();
      if (act.dataset.act === 'refresh') return refresh(act);
      if (act.dataset.act === 'track') {
        S.showTrack = !S.showTrack;
        if (S.showTrack && !S.track) loadTrack().then(render);
        return render();
      }
    }
    const th = e.target.closest('th[data-sort]');
    if (th) {
      const k = th.dataset.sort;
      if (S.sort === k) S.dir *= -1;
      else {
        S.sort = k;
        S.dir = k === 'symbol' ? 1 : -1;
      }
      return render();
    }
    const row = e.target.closest('tr.dv-row');
    if (row) {
      const s = row.dataset.sym;
      if (S.open.has(s)) S.open.delete(s);
      else S.open.add(s);
      render();
    }
  }

  function boot() {
    const host = $('#dvView');
    if (!host) return;
    host.addEventListener('click', onClick);
    host.addEventListener('keydown', e => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('tr.dv-row')) {
        e.preventDefault();
        onClick(e);
      }
    });
    document.querySelectorAll('.dv-tab').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));
    // phones: the top bar is hidden in the stacked layout, so a floating switch stands in for it
    const fab = document.createElement('button');
    fab.type = 'button';
    fab.className = 'dv-fab';
    fab.textContent = 'Delivery';
    fab.title = 'Toggle the Delivery Scanner';
    fab.addEventListener('click', () => setView(S.on ? 'funnel' : 'delivery'));
    document.body.appendChild(fab);
    $('#obSecSel')?.addEventListener('change', () => S.on && render());
    window.addEventListener('hashchange', () => setView(location.hash === '#delivery' ? 'delivery' : 'funnel', { save: false }));
    let saved = null;
    try {
      saved = localStorage.getItem('dv_view');
    } catch {}
    const start = location.hash === '#delivery' ? 'delivery' : location.hash ? 'funnel' : saved || 'funnel';
    if (start === 'delivery') setView('delivery', { save: false });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
