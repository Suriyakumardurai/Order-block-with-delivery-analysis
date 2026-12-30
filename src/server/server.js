'use strict';

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const compression = require('compression');
const { getFontsBundleCss } = require('./fonts-bundle');
const {
  getOrderBlockCssBundle,
  getOrderBlockLightCss,
  getOrderBlockJsBundle,
} = require('../client/orderblock');

const { isAllowedExtraHost, basicAuthOk } = require('./access');

const PUBLIC_DIR = path.join(__dirname, 'public');
const CLIENT_SETTINGS_DIR = path.resolve(__dirname, '../client/settings');
const NODE_MODULES_DIR = path.join(process.cwd(), 'node_modules');

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isAllowedLocalHost(hostHeader, boundPort) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  if (boundPort) {
    if (raw === `localhost:${boundPort}` || raw === `127.0.0.1:${boundPort}` || raw === `[::1]:${boundPort}`) {
      return true;
    }
    if (Number(boundPort) === 80 && (raw === 'localhost' || raw === '127.0.0.1' || raw === '[::1]')) {
      return true;
    }
    return false;
  }
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(raw);
}

function createDashboardServer(appController) {
  const sseClients = new Set();

  function broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(msg);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', 'strong');

  const server = http.createServer(app);

  // Liveness probe for a host's health check (Render). No data, no login, answered before any other rule.
  app.get('/healthz', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.type('text/plain').send('ok');
  });

  // Reject DNS-rebinding requests whose Host header is not localhost:<port> or 127.0.0.1:<port>
  // (or a public hostname listed in ALLOWED_HOSTS / RENDER_EXTERNAL_HOSTNAME when deployed)
  app.use((req, res, next) => {
    const boundPort = server.address()?.port;
    if (!isAllowedLocalHost(req.headers.host, boundPort) && !isAllowedExtraHost(req.headers.host)) {
      return res.status(403).json({ error: 'Forbidden: invalid Host header' });
    }
    return next();
  });

  // Login for a deployed copy: HTTP Basic when DASHBOARD_PASSWORD is set (the server refuses to listen
  // publicly without it). Locally, with no password, this does nothing.
  app.use((req, res, next) => {
    if (basicAuthOk(req.headers.authorization)) return next();
    res.set('WWW-Authenticate', 'Basic realm="Tredye", charset="UTF-8"');
    return res.status(401).send('Login required');
  });

  // Gzip / Deflate compression for all HTML, CSS, JS, fonts, and API JSON (skip SSE stream)
  app.use(
    compression({
      threshold: 512,
      filter: (req, res) => {
        if (req.path === '/api/events') return false;
        return compression.filter(req, res);
      },
    })
  );

  app.use(express.json({ limit: '1mb' }));

  // Handle malformed JSON payloads cleanly
  app.use((err, _req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    return next(err);
  });

  // Helper to wrap async handlers cleanly
  const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // SSE endpoint (real-time push)
  app.get('/api/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`event: state\ndata: ${JSON.stringify(appController.getPublicState())}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
  });

  // Full dashboard state
  app.get('/api/state', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(appController.getPublicState());
  });

  // 5-Stage Visual Funnel Live Snapshot (/api/ob/live/snapshot)
  app.get(
    ['/api/ob/live/snapshot', '/api/ob/sample/snapshot'],
    asyncHandler(async (req, res) => {
      const sector = String(req.query.sector || 'ALL');
      const side = String(req.query.side || 'ALL');
      const sort = String(req.query.sort || 'MAX_GAINS');
      const snap = await appController.getOrderBlockFunnelSnapshot({ sector, side, sort });
      res.set('Cache-Control', 'private, no-cache');
      res.json(snap);
    })
  );

  // Stock detail (candles + OBs + depth + profile)
  app.get(
    '/api/stock/:symbol',
    asyncHandler(async (req, res) => {
      const symbol = decodeURIComponent(req.params.symbol).toUpperCase();
      const detail = await appController.getStockDetail(symbol);
      if (!detail) {
        return res.status(404).json({ error: `Stock ${symbol} not found in current snapshot` });
      }
      res.set('Cache-Control', 'no-store');
      res.json(detail);
    })
  );

  // Trigger immediate poll or demo replay
  app.post(
    '/api/poll',
    asyncHandler(async (req, res) => {
      const body = req.body || {};
      const result = await appController.runPollCycle({
        forceDemo: Boolean(body.demo),
        manual: true,
      });
      res.json({ ok: true, ...result, state: appController.getPublicState() });
    })
  );

  // Update settings
  app.post('/api/settings', (req, res) => {
    try {
      const updated = appController.updateConfig(req.body || {});
      res.json({ ok: true, config: updated });
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 500;
      res.status(status).json({ ok: false, error: err?.message || 'Failed to save settings' });
    }
  });

  // Upstox OAuth2 & Real-time Feed Endpoints
  app.get('/api/upstox/status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, status: appController.getUpstoxStatus() });
  });

  app.post('/api/upstox/config', (req, res) => {
    const body = req.body || {};
    const out = appController.updateUpstoxConfig(body);
    res.json(out);
  });

  app.post(
    '/api/upstox/token',
    asyncHandler(async (req, res) => {
      try {
        const token = req.body?.token ?? req.body?.accessToken ?? '';
        const out = await appController.saveUpstoxAccessToken(token);
        res.json(out);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
        res.status(status).json({ ok: false, error: err?.message || 'Failed to save Upstox token' });
      }
    })
  );

  app.get('/api/upstox/login', (_req, res) => {
    try {
      const url = appController.upstox.getAuthUrl();
      res.redirect(302, url);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get(
    '/api/upstox/callback',
    asyncHandler(async (req, res) => {
      const { code, error, error_description: errorDesc } = req.query;
      if (error) {
        return res
          .status(400)
          .send(
            `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:sans-serif;padding:40px">` +
              `<h2 style="color:#FF3B5C">Upstox Authorization Failed</h2>` +
              `<p>${escapeHtml(errorDesc || error)}</p>` +
              `<a href="/" style="color:#19E58C">Return to Terminal</a></body>`
          );
      }
      if (!code) {
        return res.status(400).send('Missing Upstox authorization code.');
      }
      const { profile } = await appController.completeUpstoxOAuth(String(code));
      res.send(
        `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:-apple-system,sans-serif;padding:40px">` +
          `<h2 style="color:#19E58C">Upstox Real-Time Feed Connected</h2>` +
          `<p>Signed in as <strong>${escapeHtml(profile.user_name || profile.user_id || 'Upstox User')}</strong>.</p>` +
          `<p>Live quotes &amp; WebSocket V3 feed are now active on your local terminal.</p>` +
          `<div style="margin-top:20px;display:flex;gap:12px">` +
            `<a href="/app/orderblock" style="padding:10px 16px;background:#19E58C;color:#04060A;font-weight:700;border-radius:8px;text-decoration:none">Open Order Block Terminal</a>` +
          `</div>` +
          `<script>setTimeout(function(){ window.location.href = '/app/orderblock'; }, 1600);</script>` +
        `</body>`
      );
    })
  );

  app.post('/api/upstox/disconnect', (_req, res) => {
    const status = appController.disconnectUpstox();
    res.json({ ok: true, status });
  });

  // Market Data Provider Switch & Zerodha Kite MCP Endpoints
  app.post('/api/provider', (req, res) => {
    const provider = req.body?.provider ?? req.body?.marketProvider ?? 'upstox';
    // from the Settings page, only switch to a broker that is connected: switching to one that
    // is not would cut off market data, and the choice is saved to .env for the next start
    const out = appController.setMarketProvider(provider, { requireConnected: true });
    res.status(out.ok === false ? 400 : 200).json(out);
  });

  app.get('/api/zerodha/status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      marketProvider: appController.marketProvider,
      status: appController.getZerodhaMcpStatus(),
    });
  });

  app.post('/api/zerodha/config', (req, res) => {
    const body = req.body || {};
    if ('mcpCommand' in body || 'mcpArgs' in body) {
      return res.status(400).json({
        ok: false,
        error: 'mcpCommand and mcpArgs can only be configured via environment variables (.env)',
      });
    }
    let cleanMcpUrl;
    if (body.mcpUrl !== undefined && String(body.mcpUrl).trim()) {
      const rawUrl = String(body.mcpUrl).trim();
      if (/[\r\n\0\u2028\u2029]/.test(rawUrl)) {
        return res.status(400).json({ ok: false, error: 'ZERODHA_MCP_URL must be a single line' });
      }
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return res.status(400).json({ ok: false, error: 'mcpUrl must use http: or https:' });
        }
        cleanMcpUrl = parsed.href;
      } catch {
        return res.status(400).json({ ok: false, error: 'Invalid mcpUrl' });
      }
    }
    const allowedTransport =
      body.mcpTransport !== undefined ? String(body.mcpTransport).trim().toLowerCase() : undefined;
    if (allowedTransport !== undefined && !['auto', 'http', 'sse'].includes(allowedTransport)) {
      return res.status(400).json({ ok: false, error: 'mcpTransport must be auto, http, or sse' });
    }
    try {
      const out = appController.updateZerodhaMcpConfig({
        mcpUrl: cleanMcpUrl,
        mcpTransport: allowedTransport,
        apiKey: body.apiKey,
        apiSecret: body.apiSecret,
        accessToken: body.accessToken,
        pollIntervalMs: body.pollIntervalMs,
        activate: body.activate,
      });
      return res.json(out);
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
      return res.status(status).json({ ok: false, error: err?.message || 'Invalid Zerodha MCP config' });
    }
  });

  app.post(
    '/api/zerodha/login',
    asyncHandler(async (req, res) => {
      try {
        const host = req.get?.('host');
        const proto = req.protocol || 'http';
        const redirectUri = host ? `${proto}://${host}/api/zerodha/callback` : undefined;
        const out = await appController.initiateZerodhaMcpLogin(redirectUri);
        res.json(out);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
        res.status(status).json({
          ok: false,
          error: err?.message || 'Failed to initiate Zerodha MCP login',
          loginUrl: err?.loginUrl || undefined,
        });
      }
    })
  );

  app.get(
    '/api/zerodha/callback',
    asyncHandler(async (req, res) => {
      const { code, state, error, error_description: errorDesc } = req.query;
      if (error) {
        return res
          .status(400)
          .send(
            `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:sans-serif;padding:40px">` +
              `<h2 style="color:#FF3B5C">Zerodha Kite MCP Authorization Failed</h2>` +
              `<p>${escapeHtml(errorDesc || error)}</p>` +
              `<a href="/app/settings" style="color:#19E58C">Return to Settings</a></body>`
          );
      }
      if (!code) {
        return res.status(400).send('Missing Zerodha MCP authorization code.');
      }
      const { profile } = await appController.completeZerodhaMcpOAuth(String(code), state ? String(state) : '');
      const who = escapeHtml(profile?.user_name || profile?.user_id || 'Zerodha User');
      res.send(
        `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:-apple-system,sans-serif;padding:40px">` +
          `<h2 style="color:#19E58C">Zerodha Kite MCP Connected</h2>` +
          `<p>Signed in as <strong>${who}</strong>.</p>` +
          `<p>Live quotes, historical candles &amp; MCP polling are now active on your local terminal.</p>` +
          `<div style="margin-top:20px;display:flex;gap:12px">` +
            `<a href="/app/orderblock" style="padding:10px 16px;background:#19E58C;color:#04060A;font-weight:700;border-radius:8px;text-decoration:none">Open Order Block Terminal</a>` +
            `<a href="/app/settings" style="padding:10px 16px;border:1px solid #2A3444;color:#EEF3FA;border-radius:8px;text-decoration:none">Back to Settings</a>` +
          `</div>` +
          `<script>setTimeout(function(){ window.location.href = '/app/orderblock'; }, 1600);</script>` +
        `</body>`
      );
    })
  );

  app.post(
    '/api/zerodha/token',
    asyncHandler(async (req, res) => {
      try {
        const token = req.body?.token ?? req.body?.accessToken ?? '';
        const activate = req.body?.activate !== undefined ? Boolean(req.body.activate) : true;
        const out = await appController.verifyAndSaveZerodhaMcpSession(token, { activate });
        res.json(out);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
        res.status(status).json({
          ok: false,
          error: err?.message || 'Failed to verify Zerodha MCP session',
          loginUrl: err?.loginUrl || undefined,
        });
      }
    })
  );

  app.post('/api/zerodha/disconnect', (_req, res) => {
    const status = appController.disconnectZerodhaMcp();
    res.json({ ok: true, status });
  });

  // Local npm-installed vendor assets (immutable aggressive caching)
  const vendorCacheOpts = { maxAge: '365d', immutable: true };
  app.get('/vendor/fonts.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(getFontsBundleCss());
  });
  app.use('/vendor/fonts', express.static(path.join(NODE_MODULES_DIR, '@fontsource'), vendorCacheOpts));
  app.get('/vendor/gsap.min.js', (_req, res) => {
    res.sendFile(path.join(NODE_MODULES_DIR, 'gsap/dist/gsap.min.js'), vendorCacheOpts);
  });

  // Modular OrderBlock & Settings client bundles (ETag revalidated)
  app.get('/static/ob/orderblock.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockCssBundle());
  });
  app.get('/static/ob/orderblock-light.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockLightCss());
  });
  app.get('/static/ob/orderblock.js', (_req, res) => {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.send(getOrderBlockJsBundle());
  });
  app.get('/static/settings/settings.css', (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'settings.css'));
  });
  app.get(['/settings.js', '/static/settings/settings-controller.js'], (_req, res) => {
    res.sendFile(path.join(CLIENT_SETTINGS_DIR, 'settings-controller.js'));
  });
  app.get('/market-hours.js', (_req, res) => {
    res.sendFile(path.resolve(__dirname, '../market/hours.js'));
  });

  // Order Block Terminal & dedicated Settings page
  app.get(['/', '/app', '/app/orderblock'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'orderblock.html'));
  });
  // Alert outcome / edge report (forward returns, MFE/MAE, T1-vs-stop by signal group)
  app.get('/api/edge-report', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(
      appController.getEdgeReport({
        days: req.query.days,
        includeDemo: String(req.query.demo || '') === '1',
      })
    );
  });

  // Week-by-week edge of each order-block rule, from the backtest (refreshed after each session)
  app.get('/api/edge/ob-rules', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const t = appController.getObRuleTrend?.();
    res.json(t ? { ok: true, ...t } : { ok: false, error: 'No rule trend yet: run npm run backtest:trend' });
  });

  // Delivery scanner: the shortlist with every component, its phase and data freshness
  app.get('/api/delivery', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.getDeliverySnapshot) return res.status(404).json({ ok: false, error: 'delivery scanner unavailable' });
    res.json({ ok: true, ...appController.getDeliverySnapshot() });
  });
  // past 10:00 picks and their outcomes, plus the historical backtest
  app.get('/api/delivery/track', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.getDeliveryTrack) return res.status(404).json({ ok: false, error: 'delivery scanner unavailable' });
    res.json({ ok: true, ...appController.getDeliveryTrack({ days: req.query.days }) });
  });
  app.post(
    '/api/delivery/refresh',
    asyncHandler(async (_req, res) => {
      if (!appController.refreshDelivery) return res.status(404).json({ ok: false, error: 'delivery scanner unavailable' });
      const r = await appController.refreshDelivery();
      res.status(r.ok ? 200 : 429).json(r);
    })
  );

  // Model scorecard: hourly + daily accuracy of the funnel's signals and the delivery picks vs the market
  app.get('/api/scorecard', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.getScorecard) return res.status(404).json({ ok: false, error: 'scorecard unavailable' });
    res.json({ ok: true, ...appController.getScorecard({ days: req.query.days }) });
  });
  app.get(['/scorecard', '/app/scorecard'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'scorecard.html'));
  });

  // Learning agent: walk-forward reinforcement learning on weekly delivery trades (paper only)
  app.get('/api/agent', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.getAgent) return res.status(404).json({ ok: false, error: 'agent unavailable' });
    res.json(appController.getAgent());
  });
  // "What would the Council do with MY wallet?" Read-only advice; it never places an order.
  app.post('/api/agent/advise', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.adviseAgent) return res.status(404).json({ ok: false, error: 'agent unavailable' });
    const b = req.body || {};
    const num = (v, max) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 && n <= max ? n : null;
    };
    const cash = num(b.cash ?? 0, 1e9);
    if (cash == null) return res.status(400).json({ ok: false, error: 'cash must be a number between 0 and 1,00,00,00,000' });
    const SYM = /^[A-Z0-9&\-]{1,20}$/;
    const holdings = [];
    for (const h of Array.isArray(b.holdings) ? b.holdings.slice(0, 50) : []) {
      const sym = String(h?.sym || '').trim().toUpperCase();
      const qty = num(h?.qty, 1e7);
      if (!SYM.test(sym) || qty == null || qty === 0) return res.status(400).json({ ok: false, error: `bad holding: ${String(h?.sym || '').slice(0, 20)}` });
      const avg = num(h?.avg ?? 0, 1e7);
      holdings.push({ sym, qty: Math.floor(qty), avg: avg || null });
    }
    const prices = {};
    for (const [k, v] of Object.entries(b.prices && typeof b.prices === 'object' ? b.prices : {}).slice(0, 60)) {
      const sym = String(k).trim().toUpperCase();
      const px = num(v, 1e7);
      if (SYM.test(sym) && px) prices[sym] = px;
    }
    res.json(await appController.adviseAgent({ cash, holdings, prices }));
  });
  // The user's own wallet for the Real tab, remembered on the server (new login / other browser)
  app.get('/api/agent/account', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.getAgentAccount) return res.status(404).json({ ok: false, error: 'agent unavailable' });
    res.json(appController.getAgentAccount());
  });
  app.put('/api/agent/account', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.saveAgentAccount) return res.status(404).json({ ok: false, error: 'agent unavailable' });
    try {
      res.json(appController.saveAgentAccount(req.body || {}));
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });
  // Is a same-day / few-day trade allowed by the evidence? (never places anything)
  app.get('/api/agent/tactical', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.getTactical) return res.status(404).json({ ok: false, error: 'agent unavailable' });
    res.json(appController.getTactical());
  });
  app.get('/api/agent/intraday', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.getIntradayCalls) return res.status(404).json({ ok: false, error: 'agent unavailable' });
    const w = Number(req.query.wallet);
    res.json(await appController.getIntradayCalls(w > 0 && w <= 1e8 ? w : 3600));
  });
  // Intraday PAPER account: the same-day brain trades practice money by itself, every session
  app.get('/api/agent/minute', (_req, res) => {
    if (!appController.getMinute) return res.status(404).json({ ok: false, error: 'agent unavailable' });
    res.json(appController.getMinute());
  });
  app.get('/api/agent/paper-intraday', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.getPaperIntraday) return res.status(404).json({ ok: false, error: 'agent unavailable' });
    res.json(await appController.getPaperIntraday());
  });
  app.post('/api/agent/paper-intraday/start', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const cash = Number(req.body?.cash);
    if (!Number.isFinite(cash) || cash < 1000 || cash > 1e8) return res.status(400).json({ ok: false, error: 'paper money must be between ₹1,000 and ₹10,00,00,000' });
    res.json(appController.paperIntradayStart(cash));
  });
  app.post('/api/agent/paper-intraday/stop', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(appController.paperIntradayStop());
  });
  // The user's trading journal: what they bought and sold on the assistant's advice (never places an order)
  app.get('/api/agent/journal', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.getJournal) return res.status(404).json({ ok: false, error: 'agent unavailable' });
    res.json(await appController.getJournal());
  });
  for (const [route, fn] of [['buy', 'journalBuy'], ['close', 'journalClose'], ['skip', 'journalSkip']]) {
    app.post(`/api/agent/journal/${route}`, (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!appController[fn]) return res.status(404).json({ ok: false, error: 'agent unavailable' });
      const out = appController[fn](req.body || {});
      res.status(out.ok ? 200 : 400).json(out);
    });
  }
  app.post('/api/agent/journal/remove', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.journalRemove) return res.status(404).json({ ok: false, error: 'agent unavailable' });
    res.json(appController.journalRemove(req.body?.id));
  });
  // Paper account: the agents' knowledge with the user's paper money (own file, never trained on)
  app.get('/api/agent/paper', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!appController.getPaper) return res.status(404).json({ ok: false, error: 'agent unavailable' });
    res.json(await appController.getPaper());
  });
  app.post('/api/agent/paper/start', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const cash = Number(req.body?.cash);
    if (!Number.isFinite(cash) || cash < 1000 || cash > 1e8) return res.status(400).json({ ok: false, error: 'paper money must be between ₹1,000 and ₹10,00,00,000' });
    res.json(await appController.paperStart(cash));
  });
  app.post('/api/agent/paper/stop', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await appController.paperStop());
  });
  app.get(['/agent', '/app/agent'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'agent.html'));
  });

  app.get(['/edge', '/app/edge'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'edge.html'));
  });

  app.get(['/settings', '/app/settings'], (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'settings.html'));
  });

  // Static assets from src/server/public
  app.use(
    express.static(PUBLIC_DIR, {
      etag: true,
      maxAge: 0,
    })
  );

  // 404 fallback
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Central error handler
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message || 'Internal Server Error' });
  });

  return { server, broadcast };
}

module.exports = { createDashboardServer };
