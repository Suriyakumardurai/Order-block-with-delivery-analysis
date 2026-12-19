'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const WebSocket = require('ws');
const protobuf = require('protobufjs');
const { normalizeBearerToken, decodeJwtClaims, isJwtExpired } = require('./jwt');
const { AggressorTracker } = require('../engine/aggressor');
const { socketSilent, silentLimitMs, activeCount } = require('../engine/feed-health');
const { getMarketStatus } = require('../market/hours');

// wait before retrying after the 1st, 2nd, 3rd, 4th and later refused live-feed handshakes
const WS_REFUSED_BACKOFF_MS = [60, 120, 300, 600, 900].map(s => s * 1000);

const UPSTOX_API_BASE = 'https://api.upstox.com';
const INSTRUMENTS_NSE_URL = 'https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz';
const PROTO_PATH = path.join(__dirname, 'MarketDataFeedV3.proto');
const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const ANALYTICS_MIN_SPAN_MS = 30 * 86400 * 1000;
const TOKEN_VERIFY_KEY = 'NSE_EQ|INE002A01018';

function istDateStr(tsOrIso) {
  const num = typeof tsOrIso === 'string' && !/^\d+$/.test(tsOrIso.trim())
    ? Date.parse(tsOrIso)
    : Number(tsOrIso);
  if (!Number.isFinite(num) || num <= 0) return '';
  return new Date(num + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Computes buy% and order-book imbalance from Upstox total buy/sell quantities.
 */
/**
 * Resting-book stats. `bookBuyPct` is the SAME information as `imb` (both are tbq vs tsq),
 * so it is exposed for display only and must NOT feed the `buy_pct` confluence check —
 * that would count the order book twice. Trade-side buy% comes from AggressorTracker.
 */
function computeOrderBookStats(tbq, tsq) {
  const total = tbq + tsq;
  if (total <= 0) return { bookBuyPct: null, imb: null };
  const bookBuyPct = tbq > 0 && tsq > 0 ? Number(((tbq / total) * 100).toFixed(2)) : null;
  const imb = Number((((tbq - tsq) / total) * 100).toFixed(2));
  return { bookBuyPct, imb };
}

class UpstoxClient {
  constructor(options = {}) {
    this.apiKey = (options.apiKey !== undefined ? options.apiKey : process.env.UPSTOX_API_KEY || '').trim();
    this.apiSecret = (
      options.apiSecret !== undefined ? options.apiSecret : process.env.UPSTOX_API_SECRET || ''
    ).trim();
    this.redirectUri = (
      options.redirectUri !== undefined
        ? options.redirectUri
        : process.env.UPSTOX_REDIRECT_URI || `http://localhost:${process.env.PORT || 4600}/api/upstox/callback`
    ).trim();
    // REST requests wait without a limit unless this is set (scripts/backtest-ob.js sets 30 s)
    this.requestTimeoutMs = Number(options.requestTimeoutMs) > 0 ? Number(options.requestTimeoutMs) : 0;
    this.tokenFile = options.tokenFile || path.join(process.cwd(), 'data', 'upstox-token.json');
    this.instrumentsFile =
      options.instrumentsFile || path.join(process.cwd(), 'data', 'upstox-instruments-map.json');

    this.accessToken = normalizeBearerToken(
      options.accessToken !== undefined ? options.accessToken : process.env.UPSTOX_ACCESS_TOKEN || ''
    );
    this.extendedToken = normalizeBearerToken(
      options.extendedToken !== undefined ? options.extendedToken : process.env.UPSTOX_EXTENDED_TOKEN || ''
    );
    this.extendedTokenBlocked = false;
    this.tokenSource = options.tokenSource || '';
    this.authFailed = false;
    this.userProfile = null;
    this.issuedAt = 0;

    this.instrumentBySymbol = new Map(); // RELIANCE -> { sym, key, exchangeToken, name, isin, lotSize }
    this.symbolByInstrumentKey = new Map(); // NSE_EQ|INE002A01018 -> RELIANCE
    this.instrumentsLoadedAt = 0;
    // stock futures by underlying: RELIANCE -> [{ key: 'NSE_FO|59097', expiry (ms), lot }], nearest first
    this.futuresBySymbol = new Map();
    // live futures feed: instrument key -> { sym, oi, ltp, cp, ts } (subscribed contracts only)
    this.futureSymByKey = new Map();
    this.futureTicks = new Map();

    this.ws = null;
    this.wsConnected = false;
    this.wsReconnectTimer = null;
    this.wsAttempts = 0;
    this.wsWantedKeys = [];
    // silent-socket watchdog: stock ticks from the WebSocket only (lastTickAt also moves on REST polls)
    this.wsTickAt = 0;
    this.wsTickAtBySymbol = new Map();
    this.wsEquityKeys = 0;
    this.wsOpenedAt = 0;
    this.wsSilentStreak = 0;
    this.wsSilentReconnects = 0;
    this.wsWatchdog = null;
    this.onTickCallback = null;
    this.aggressor = new AggressorTracker({ minSamples: 20 });
    this.lastTickAt = 0;
    this.lastError = null;
    this.marketStatus = null;
    this.protoFeedResponse = null;
    this.candleCache = new Map();
    this.candleInFlight = new Map();

    this.loadSavedToken();
    this.loadCachedInstruments();
  }

  loadSavedToken() {
    try {
      if (!fs.existsSync(this.tokenFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.tokenFile, 'utf8'));
      const rawAccess = normalizeBearerToken(raw?.accessToken || '');
      const hadToken = Boolean(this.accessToken);
      if (rawAccess && !hadToken) {
        this.accessToken = rawAccess;
      }
      if (!this.extendedToken && raw?.extendedToken) {
        this.extendedToken = normalizeBearerToken(raw.extendedToken);
      }
      const sameToken = !hadToken || (rawAccess && rawAccess === this.accessToken);
      if (sameToken) {
        if (raw?.tokenSource) this.tokenSource = String(raw.tokenSource);
        if (raw?.userProfile) this.userProfile = raw.userProfile;
        if (raw?.issuedAt) this.issuedAt = Number(raw.issuedAt);
      }
    } catch {
      // ignore corrupted cache
    }
  }

  saveToken() {
    try {
      fs.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
      fs.writeFileSync(
        this.tokenFile,
        JSON.stringify(
          {
            accessToken: this.accessToken,
            extendedToken: this.extendedToken || undefined,
            tokenSource: this.tokenSource || undefined,
            userProfile: this.userProfile,
            issuedAt: this.issuedAt,
          },
          null,
          2
        ),
        { mode: 0o600 }
      );
    } catch {
      // ignore write failures
    }
  }

  clearToken() {
    this.accessToken = '';
    this.extendedToken = '';
    this.extendedTokenBlocked = false;
    this.tokenSource = '';
    this.authFailed = false;
    this.userProfile = null;
    this.issuedAt = 0;
    this.lastError = null;
    this.stopWebSocket();
    try {
      if (fs.existsSync(this.tokenFile)) fs.unlinkSync(this.tokenFile);
    } catch {
      // ignore
    }
  }

  updateConfig({ apiKey, apiSecret, redirectUri, accessToken, extendedToken, tokenSource }) {
    if (apiKey !== undefined) this.apiKey = String(apiKey).trim();
    if (apiSecret !== undefined && apiSecret !== '') this.apiSecret = String(apiSecret).trim();
    if (redirectUri !== undefined && redirectUri.trim()) {
      this.redirectUri = redirectUri.trim();
    }
    let tokenChanged = false;
    const cleanToken = accessToken !== undefined ? normalizeBearerToken(accessToken) : '';
    if (cleanToken) {
      this.accessToken = cleanToken;
      this.tokenSource = '';
      this.authFailed = false;
      this.extendedTokenBlocked = false;
      this.issuedAt = Date.now();
      const detectedType = this.getTokenInfo().tokenType;
      this.tokenSource =
        tokenSource ||
        (detectedType === 'analytics' ? 'analytics' : detectedType === 'daily_oauth' ? 'oauth' : 'manual');
      if (extendedToken === undefined) {
        this.extendedToken = '';
        this.userProfile = null;
      }
      tokenChanged = true;
    }
    if (extendedToken !== undefined) {
      this.extendedToken = normalizeBearerToken(extendedToken);
      this.extendedTokenBlocked = false;
      tokenChanged = true;
    }
    if (tokenChanged) this.saveToken();
    this.lastError = null;
  }

  isConfigured() {
    return Boolean(this.apiKey && this.apiSecret && this.redirectUri);
  }

  /**
   * Inspects the active access token without assuming JWT format for manual/test strings.
   */
  getTokenInfo() {
    const token = normalizeBearerToken(this.accessToken);
    if (!token) {
      return {
        hasToken: false,
        expired: false,
        authFailed: false,
        tokenType: 'none',
        expiresAt: null,
        expiresInHours: null,
        expiresInDays: null,
      };
    }

    const claims = decodeJwtClaims(token);
    const expMs = claims?.expMs || null;
    const iatMs = claims?.iatMs || null;
    const now = Date.now();
    const expired = expMs !== null ? now >= expMs : false;
    const remainingMs = expMs !== null ? Math.max(0, expMs - now) : null;
    const spanMs = expMs !== null && iatMs !== null ? expMs - iatMs : null;

    let tokenType = 'manual';
    if (spanMs !== null && spanMs >= ANALYTICS_MIN_SPAN_MS) {
      tokenType = 'analytics';
    } else if (this.tokenSource === 'analytics') {
      tokenType = 'analytics';
    } else if (expMs !== null) {
      tokenType = 'daily_oauth';
    }

    return {
      hasToken: true,
      expired,
      authFailed: Boolean(this.authFailed),
      tokenType,
      expiresAt: expMs,
      expiresInHours: remainingMs !== null ? Number((remainingMs / 3600000).toFixed(1)) : null,
      expiresInDays: remainingMs !== null ? Math.floor(remainingMs / 86400000) : null,
    };
  }

  isTokenExpired() {
    return this.getTokenInfo().expired;
  }

  isConnected() {
    const info = this.getTokenInfo();
    return info.hasToken && !info.expired && !info.authFailed;
  }

  getStatus() {
    const tokenInfo = this.getTokenInfo();
    return {
      configured: this.isConfigured(),
      hasApiKey: Boolean(this.apiKey),
      hasApiSecret: Boolean(this.apiSecret),
      apiKeyPreview: this.apiKey ? `${this.apiKey.slice(0, 6)}…${this.apiKey.slice(-4)}` : '',
      redirectUri: this.redirectUri,
      connected: this.isConnected(),
      hasToken: tokenInfo.hasToken,
      tokenType: tokenInfo.tokenType,
      tokenExpired: tokenInfo.expired,
      authFailed: tokenInfo.authFailed,
      expiresAt: tokenInfo.expiresAt,
      expiresInHours: tokenInfo.expiresInHours,
      expiresInDays: tokenInfo.expiresInDays,
      hasExtendedToken: Boolean(this.extendedToken && !this.extendedTokenBlocked),
      user: this.userProfile
        ? {
            userId: this.userProfile.user_id || '',
            userName: this.userProfile.user_name || '',
            email: this.userProfile.email || '',
          }
        : null,
      issuedAt: this.issuedAt || null,
      wsConnected: this.wsConnected,
      lastTickAt: this.lastTickAt || null,
      // the last stock tick from the WebSocket itself (lastTickAt also moves on REST polls)
      wsTickAt: this.wsTickAt || null,
      wsActiveStocks: activeCount(this.wsTickAtBySymbol, Date.now()),
      wsSilentReconnects: this.wsSilentReconnects,
      // why the live feed is down, and since when (null once it opens or is stopped on purpose)
      wsError: this.wsError || null,
      wsErrorSince: this.wsErrorSince || null,
      // refused handshakes in a row, and when the next attempt is due (null while open/opening)
      wsRefusals: this.wsRefusals || 0,
      wsRetryAt: this.wsRetryAt || null,
      instrumentsMapped: this.instrumentBySymbol.size,
      futuresMapped: this.futuresBySymbol.size,
      futuresLive: this.futureTicks.size,
      marketStatus: this.marketStatus,
      lastError: this.lastError,
    };
  }

  getAuthUrl(state = 'tredye_upstox') {
    if (!this.apiKey || !this.redirectUri) {
      throw new Error('Upstox API Key and Redirect URI must be configured first');
    }
    const url = new URL(`${UPSTOX_API_BASE}/v2/login/authorization/dialog`);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.apiKey);
    url.searchParams.set('redirect_uri', this.redirectUri);
    if (state) url.searchParams.set('state', String(state));
    return url.toString();
  }

  async exchangeCode(code) {
    if (!code) throw new Error('Authorization code is required');
    if (!this.isConfigured()) {
      throw new Error('Upstox API Key / API Secret / Redirect URI not configured');
    }

    const body = new URLSearchParams({
      code: String(code).trim(),
      client_id: this.apiKey,
      client_secret: this.apiSecret,
      redirect_uri: this.redirectUri,
      grant_type: 'authorization_code',
    });

    const res = await fetch(`${UPSTOX_API_BASE}/v2/login/authorization/token`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });

    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json?.access_token) {
      const msg =
        json?.errors?.[0]?.message || json?.message || `Upstox token exchange failed (HTTP ${res.status})`;
      this.lastError = msg;
      throw new Error(msg);
    }

    this.accessToken = normalizeBearerToken(json.access_token);
    this.extendedToken = normalizeBearerToken(json.extended_token || '');
    this.extendedTokenBlocked = false;
    this.tokenSource = 'oauth';
    this.authFailed = false;
    this.issuedAt = Date.now();
    this.userProfile = {
      user_id: json.user_id || '',
      user_name: json.user_name || '',
      email: json.email || '',
      exchanges: json.exchanges || [],
    };
    this.lastError = null;
    this.saveToken();
    return this.userProfile;
  }

  async _fetchJson(endpointPath, token) {
    const res = await fetch(`${UPSTOX_API_BASE}${endpointPath}`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      ...(this.requestTimeoutMs ? { signal: AbortSignal.timeout(this.requestTimeoutMs) } : {}),
    });
    const json = await res.json().catch(err => {
      // a body cut off by the timeout is a failed request, not an empty answer
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw err;
      return {};
    });
    return { res, json };
  }

  _extractErrorMessage(json, fallback) {
    return json?.errors?.[0]?.message || json?.message || fallback;
  }

  _hasExtendedAuthRestriction(json, status) {
    const code = String(json?.errors?.[0]?.errorCode || json?.errors?.[0]?.code || '');
    return status === 401 || status === 403 || code === 'UDAPI100067';
  }

  _canUseExtendedFallback() {
    return Boolean(
      this.extendedToken &&
        !this.extendedTokenBlocked &&
        !isJwtExpired(this.extendedToken) &&
        this.extendedToken !== this.accessToken
    );
  }

  async _tryExtendedFallback(endpointPath) {
    if (!this._canUseExtendedFallback()) return null;
    const { res, json } = await this._fetchJson(endpointPath, this.extendedToken);
    if (res.ok) {
      this.accessToken = this.extendedToken;
      this.tokenSource = 'extended';
      this.authFailed = false;
      this.lastError = null;
      this.saveToken();
      return json;
    }
    if (this._hasExtendedAuthRestriction(json, res.status)) {
      this.extendedTokenBlocked = true;
    }
    return null;
  }

  /**
   * Validates a manually pasted Upstox token (e.g. 1-Year Analytics Token) against a read-only
   * market-quote endpoint, which works without requiring a Static IP whitelist.
   */
  async verifyAccessToken(rawToken) {
    const token = normalizeBearerToken(rawToken);
    if (!token) {
      const err = new Error('Upstox token is required');
      err.status = 400;
      throw err;
    }

    const claims = decodeJwtClaims(token);
    if (claims?.expMs && Date.now() >= claims.expMs) {
      const err = new Error(
        `This Upstox token expired on ${new Date(claims.expMs).toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata',
        })} IST.`
      );
      err.status = 400;
      throw err;
    }

    const { res, json } = await this._fetchJson(
      `/v2/market-quote/quotes?instrument_key=${encodeURIComponent(TOKEN_VERIFY_KEY)}`,
      token
    );
    if (!res.ok) {
      const msg = this._extractErrorMessage(
        json,
        res.status === 401 || res.status === 403
          ? 'Invalid or expired Upstox token.'
          : `Upstox verification failed (HTTP ${res.status})`
      );
      const err = new Error(msg);
      err.status = res.status === 401 || res.status === 403 ? 401 : res.status || 502;
      throw err;
    }

    return { ok: true, token, claims };
  }

  async apiRequest(endpointPath) {
    // After an HTTP 429 every caller backs off until the window passes, instead of each retrying
    // (and each candle fallback adding more requests) and keeping the account rate-limited.
    if (this.rateLimitedUntil && Date.now() < this.rateLimitedUntil) {
      const err = new Error(`Upstox rate limit: backing off until ${new Date(this.rateLimitedUntil).toISOString()}`);
      err.status = 429;
      err.backoff = true;
      throw err;
    }
    if (!this.accessToken) {
      const err = new Error(
        'Upstox access token is missing. Paste a 1-Year Analytics Token or log in with Upstox.'
      );
      err.status = 401;
      throw err;
    }

    if (this.isTokenExpired()) {
      const promoted = await this._tryExtendedFallback(endpointPath);
      if (promoted) return promoted;

      const err = new Error(
        'Upstox daily token expired — paste a 1-Year Analytics Token in Settings or log in again today.'
      );
      err.status = 401;
      this.authFailed = true;
      this.lastError = err.message;
      this.wsConnected = false;
      throw err;
    }

    const { res, json } = await this._fetchJson(endpointPath, this.accessToken);
    if (res.status === 401) {
      const promoted = await this._tryExtendedFallback(endpointPath);
      if (promoted) return promoted;

      const err = new Error(
        this._extractErrorMessage(
          json,
          'Upstox token expired or rejected — paste a 1-Year Analytics Token or reconnect via Upstox OAuth.'
        )
      );
      err.status = 401;
      this.authFailed = true;
      this.lastError = err.message;
      this.wsConnected = false;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(this._extractErrorMessage(json, `Upstox API HTTP ${res.status}`));
      err.status = res.status;
      this.lastError = err.message;
      if (res.status === 429) {
        const retryAfter = Number(res.headers?.get?.('retry-after'));
        this.rateLimitedUntil = Date.now() + (retryAfter > 0 ? retryAfter * 1000 : 60000);
      }
      throw err;
    }

    this.authFailed = false;
    this.lastError = null;
    return json;
  }

  loadCachedInstruments() {
    try {
      if (!fs.existsSync(this.instrumentsFile)) return false;
      const raw = JSON.parse(fs.readFileSync(this.instrumentsFile, 'utf8'));
      if (!raw || !Array.isArray(raw.entries)) return false;
      this.instrumentBySymbol.clear();
      this.symbolByInstrumentKey.clear();
      for (const item of raw.entries) {
        this.instrumentBySymbol.set(item.sym, item);
        this.symbolByInstrumentKey.set(item.key, item.sym);
      }
      this.futuresBySymbol = new Map(Object.entries(raw.futures || {}));
      const firstEntryHasToken = !raw.entries.length || Boolean(raw.entries[0].exchangeToken);
      // a cache from before futures were kept (version < 3) is refetched on first use
      this.instrumentsLoadedAt = Number(raw.version || 1) >= 3 && firstEntryHasToken ? Number(raw.loadedAt || 0) : 0;
      return this.instrumentBySymbol.size > 0;
    } catch {
      return false;
    }
  }

  async ensureInstruments(force = false) {
    const ttlMs = 18 * 3600 * 1000;
    if (!force && this.instrumentBySymbol.size > 100 && Date.now() - this.instrumentsLoadedAt < ttlMs) {
      return;
    }

    const res = await fetch(INSTRUMENTS_NSE_URL, {
      headers: { 'Accept-Encoding': 'gzip, deflate' },
    });
    if (!res.ok) {
      if (this.instrumentBySymbol.size > 0) return;
      throw new Error(`Failed to fetch Upstox NSE instruments (HTTP ${res.status})`);
    }

    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
    const records = JSON.parse(text);

    const entries = [];
    const futures = {};
    this.instrumentBySymbol.clear();
    this.symbolByInstrumentKey.clear();

    for (const r of records) {
      if (!r || !r.instrument_key) continue;
      if (r.segment === 'NSE_FO' && r.instrument_type === 'FUT' && r.underlying_type === 'EQUITY' && r.underlying_symbol) {
        const u = String(r.underlying_symbol).toUpperCase().trim();
        (futures[u] = futures[u] || []).push({ key: r.instrument_key, expiry: Number(r.expiry) || 0, lot: Number(r.lot_size || 1) });
        continue;
      }
      if (r.segment === 'NSE_EQ' && r.instrument_type === 'EQ' && r.trading_symbol) {
        const sym = String(r.trading_symbol).toUpperCase().trim();
        if (!this.instrumentBySymbol.has(sym)) {
          const entry = {
            sym,
            key: r.instrument_key,
            exchangeToken: r.exchange_token ? String(r.exchange_token).trim() : '',
            name: r.name || sym,
            isin: r.isin || '',
            lotSize: Number(r.lot_size || 1),
          };
          entries.push(entry);
          this.instrumentBySymbol.set(sym, entry);
          this.symbolByInstrumentKey.set(entry.key, sym);
        }
      }
    }

    for (const list of Object.values(futures)) list.sort((a, b) => a.expiry - b.expiry);
    this.futuresBySymbol = new Map(Object.entries(futures));
    this.instrumentsLoadedAt = Date.now();
    try {
      fs.mkdirSync(path.dirname(this.instrumentsFile), { recursive: true });
      fs.writeFileSync(
        this.instrumentsFile,
        JSON.stringify({ version: 3, loadedAt: this.instrumentsLoadedAt, entries, futures })
      );
    } catch {
      // ignore disk cache failures
    }
  }

  getInstrumentKey(symbol) {
    const sym = String(symbol || '').toUpperCase().trim();
    return this.instrumentBySymbol.get(sym)?.key || null;
  }

  /**
   * The stock's futures contracts that count toward its open interest at `nowMs`: the nearest two
   * unexpired ones (near + next month). Summing both keeps OI change honest through the rollover week,
   * when positions move from the near contract to the next.
   */
  activeFutures(symbol, nowMs = Date.now()) {
    const list = this.futuresBySymbol.get(String(symbol || '').toUpperCase().trim()) || [];
    return list.filter(f => f.expiry > nowMs).slice(0, 2);
  }

  /** Latest open interest from the live feed, summed over the stock's subscribed contracts. */
  liveFuturesOi(symbol, nowMs = Date.now()) {
    const contracts = this.activeFutures(symbol, nowMs);
    if (!contracts.length) return null;
    let oi = 0;
    let seen = 0;
    let ts = 0;
    for (const f of contracts) {
      const t = this.futureTicks.get(f.key);
      if (!t || !(t.oi >= 0)) continue;
      oi += t.oi;
      seen++;
      ts = Math.max(ts, t.ts || 0);
    }
    if (seen !== contracts.length) return null; // a partial sum would read as an OI drop
    const near = this.futureTicks.get(contracts[0].key);
    return { oi, ts, contracts, nearLtp: near?.ltp || null, nearPrev: near?.cp || null };
  }

  /** Daily candles (with OI) for one instrument key, oldest first; `from`/`to` are IST yyyy-mm-dd. */
  async fetchDailyCandlesByKey(key, from, to) {
    if (!this.isConnected()) return null;
    const json = await this.apiRequest(`/v3/historical-candle/${encodeURIComponent(key)}/days/1/${to}/${from}`);
    return this.normalizeRawCandles(json?.data?.candles);
  }

  /**
   * Candles over a date range for one symbol (`unit` minutes|hours|days, IST yyyy-mm-dd bounds),
   * oldest first. Used for the delivery scanner's 1-hour order blocks.
   */
  async fetchCandlesRange(symbol, unit, interval, from, to) {
    if (!this.isConnected()) return null;
    await this.ensureInstruments();
    const key = this.getInstrumentKey(symbol);
    if (!key) return null;
    const json = await this.apiRequest(
      `/v3/historical-candle/${encodeURIComponent(key)}/${unit}/${interval}/${to}/${from}`
    );
    return this.normalizeRawCandles(json?.data?.candles);
  }

  /**
   * Put/call option chain for a stock's monthly expiry (Upstox /v2/option/chain). Returns
   * { expiry, spot, strikes: [{ strike, pcr, ce:{oi,prevOi,ltp,volume,iv}, pe:{…} }] } sorted by strike,
   * or null when the stock has no options or Upstox is not connected.
   */
  async fetchOptionChain(symbol, expiry = 'current_month') {
    if (!this.isConnected()) return null;
    await this.ensureInstruments();
    const key = this.getInstrumentKey(symbol);
    if (!key) return null;
    const q = `instrument_key=${encodeURIComponent(key)}&expiry_date=${encodeURIComponent(expiry)}`;
    const json = await this.apiRequest(`/v2/option/chain?${q}`);
    return normalizeOptionChain(json?.data);
  }

  async fetchQuotes(symbols = []) {
    if (!this.isConnected()) throw new Error('Upstox not connected');
    await this.ensureInstruments();

    const keyToSym = new Map();
    const keys = [];
    for (const rawSym of symbols) {
      const sym = String(rawSym || '').toUpperCase().trim();
      const entry = this.instrumentBySymbol.get(sym);
      if (entry) {
        keyToSym.set(entry.key, sym);
        keys.push(entry.key);
      }
    }
    if (keys.length === 0) return {};

    const out = {};
    const chunkSize = 400; // Upstox supports up to 500 keys per request
    for (let i = 0; i < keys.length; i += chunkSize) {
      const batch = keys.slice(i, i + chunkSize);
      const q = encodeURIComponent(batch.join(','));
      const json = await this.apiRequest(`/v2/market-quote/quotes?instrument_key=${q}`);
      const data = json?.data || {};

      for (const [respKey, val] of Object.entries(data)) {
        if (!val) continue;
        const instKey = val.instrument_token || '';
        const colonSym = respKey.includes(':') ? respKey.split(':')[1].toUpperCase() : '';
        const sym = keyToSym.get(instKey) || this.symbolByInstrumentKey.get(instKey) || colonSym;
        if (!sym) continue;

        const ltp = Number(val.last_price || 0);
        const ohlc = val.ohlc || {};
        // Upstox /v2/market-quote/quotes sets ohlc.close to today's closing bar; net_change gives true delta vs previous close
        const hasNetChg =
          val.net_change !== undefined && val.net_change !== null && !Number.isNaN(Number(val.net_change));
        const prevClose = hasNetChg
          ? Number((ltp - Number(val.net_change)).toFixed(4))
          : Number(ohlc.close || ltp);
        const chgPct = prevClose > 0 ? ((ltp - prevClose) / prevClose) * 100 : 0;
        const tbq = Number(val.total_buy_quantity || 0);
        const tsq = Number(val.total_sell_quantity || 0);
        const { bookBuyPct, imb } = computeOrderBookStats(tbq, tsq);

        const lastTradeDate =
          istDateStr(val.last_trade_time) || istDateStr(val.timestamp) || '';

        out[sym] = {
          symbol: sym,
          instrumentKey: instKey,
          ltp,
          prev: prevClose,
          chg_pct: Number(chgPct.toFixed(2)),
          open: Number(ohlc.open || ltp),
          high: Number(ohlc.high || ltp),
          low: Number(ohlc.low || ltp),
          volume: Number(val.volume || 0),
          vwap: Number(val.average_price || 0) || null,
          oi: Number(val.oi || 0) || null,
          tbq,
          tsq,
          book_buy_pct: bookBuyPct,
          imb,
          depth: val.depth || null,
          lastTradeDate,
        };
      }
    }

    this.lastTickAt = Date.now();
    this.lastError = null;
    return out;
  }

  normalizeRawCandles(raw) {
    if (!Array.isArray(raw) || raw.length === 0) return null;
    // Upstox returns newest-first [timestamp, o, h, l, c, v, oi]; normalize oldest-first
    return raw
      .slice()
      .reverse()
      .map(c => ({
        ts: Date.parse(c[0]) || 0,
        iso: String(c[0] || ''),
        o: Number(c[1]),
        h: Number(c[2]),
        l: Number(c[3]),
        c: Number(c[4]),
        v: Number(c[5] || 0),
        oi: Number(c[6] || 0),
      }))
      .filter(b => Number.isFinite(b.o) && Number.isFinite(b.c) && b.o > 0 && b.c > 0);
  }

  async fetchIntradayCandles(symbol, unit = 'minutes', interval = 3) {
    if (!this.isConnected()) return null;
    await this.ensureInstruments();
    const key = this.getInstrumentKey(symbol);
    if (!key) return null;

    const json = await this.apiRequest(
      `/v3/historical-candle/intraday/${encodeURIComponent(key)}/${unit}/${interval}`
    );
    return this.normalizeRawCandles(json?.data?.candles);
  }

  /**
   * One session's candles (`day` = IST yyyy-mm-dd): the intraday endpoint for today, the historical
   * endpoint for an earlier session. Returns null if the symbol is unknown or Upstox is not connected.
   */
  async fetchSessionCandles(symbol, day, unit = 'minutes', interval = 1) {
    if (!this.isConnected()) return null;
    await this.ensureInstruments();
    const key = this.getInstrumentKey(symbol);
    if (!key) return null;
    const today = istDateStr(Date.now());
    const url = day === today
      ? `/v3/historical-candle/intraday/${encodeURIComponent(key)}/${unit}/${interval}`
      : `/v3/historical-candle/${encodeURIComponent(key)}/${unit}/${interval}/${day}/${day}`;
    const json = await this.apiRequest(url);
    return this.normalizeRawCandles(json?.data?.candles);
  }

  async fetchOneDayCandles(symbol, interval = 5, { ttlMs = 45000 } = {}) {
    if (!this.isConnected()) return null;
    const normSym = String(symbol || '').trim().toUpperCase();
    if (!normSym) return null;

    const cacheKey = `${normSym}:${interval}`;
    const cached = this.candleCache.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.at < ttlMs) {
      return cached.data;
    }
    if (this.candleInFlight.has(cacheKey)) {
      return this.candleInFlight.get(cacheKey);
    }

    const work = (async () => {
      try {
        await this.ensureInstruments();
        const key = this.getInstrumentKey(normSym);
        if (!key) return null;

        let raw = null;
        try {
          const intraday = await this.apiRequest(
            `/v3/historical-candle/intraday/${encodeURIComponent(key)}/minutes/${interval}`
          );
          if (Array.isArray(intraday?.data?.candles) && intraday.data.candles.length > 0) {
            raw = intraday.data.candles;
          }
        } catch (_err) {
          // Fall back to recent 1 trading day from historical candles
        }

        if (!raw || raw.length === 0) {
          const toDate = istDateStr(Date.now() + 86400 * 1000);
          for (const lookbackDays of [3, 10]) {
            const fromDate = istDateStr(Date.now() - lookbackDays * 86400 * 1000);
            const hist = await this.apiRequest(
              `/v3/historical-candle/${encodeURIComponent(key)}/minutes/${interval}/${toDate}/${fromDate}`
            );
            const allRaw = hist?.data?.candles;
            if (Array.isArray(allRaw) && allRaw.length > 0) {
              let latestDay = '';
              for (const bar of allRaw) {
                const day = String(bar[0] || '').slice(0, 10);
                if (day > latestDay) latestDay = day;
              }
              if (latestDay) {
                raw = allRaw.filter(bar => String(bar[0] || '').startsWith(latestDay));
                break;
              }
            }
          }
        }

        const candles = this.normalizeRawCandles(raw);
        if (candles && candles.length > 0) {
          this.candleCache.set(cacheKey, { data: candles, at: Date.now() });
          return candles;
        }
        return cached?.data || null;
      } catch (_err) {
        return cached?.data || null;
      } finally {
        this.candleInFlight.delete(cacheKey);
      }
    })();

    this.candleInFlight.set(cacheKey, work);
    return work;
  }

  async fetchOneDayCandlesBatch(symbols = [], interval = 5, { concurrency = 10, ttlMs = 45000 } = {}) {
    const out = new Map();
    if (!this.isConnected() || !Array.isArray(symbols) || symbols.length === 0) {
      return out;
    }
    await this.ensureInstruments();

    const unique = [];
    const seen = new Set();
    for (const s of symbols) {
      const sym = String(s || '').trim().toUpperCase();
      if (sym && !seen.has(sym)) {
        seen.add(sym);
        unique.push(sym);
      }
    }

    let cursor = 0;
    const workerCount = Math.min(Math.max(1, concurrency), unique.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < unique.length) {
        const idx = cursor++;
        const sym = unique[idx];
        const bars = await this.fetchOneDayCandles(sym, interval, { ttlMs });
        if (bars && bars.length > 0) {
          out.set(sym, bars);
        }
      }
    });
    await Promise.all(workers);
    return out;
  }

  async loadProto() {
    if (this.protoFeedResponse) return this.protoFeedResponse;
    const root = await protobuf.load(PROTO_PATH);
    this.protoFeedResponse = root.lookupType('com.upstox.marketdatafeederv3udapi.rpc.proto.FeedResponse');
    return this.protoFeedResponse;
  }

  async startWebSocket(symbols = [], onTick) {
    if (!this.isConnected()) return false;
    this.onTickCallback = onTick;
    await this.ensureInstruments();

    const keys = [];
    for (const sym of symbols) {
      const k = this.getInstrumentKey(sym);
      if (k) keys.push(k);
    }
    // each stock's near + next-month future, for live open interest (equity keys first)
    this.futureSymByKey.clear();
    const futKeys = [];
    for (const sym of symbols) {
      for (const f of this.activeFutures(sym)) {
        this.futureSymByKey.set(f.key, String(sym).toUpperCase());
        futKeys.push(f.key);
      }
    }
    const wanted = [...keys.slice(0, 500), ...futKeys].slice(0, 1500);
    const sameKeys = wanted.join(',') === (this.wsWantedKeys || []).join(',');
    this.wsWantedKeys = wanted;
    this.wsEquityKeys = Math.min(keys.length, 500);
    if (this.wsWantedKeys.length === 0) return false;

    // Every poll calls this while the feed is down. With the same stocks, leave a socket that is
    // open, being opened, or waiting out a retry delay alone: one reconnect loop, not one per
    // poll (a second socket that opens holds one of Upstox's 2 connections per user).
    const handshaking = this.ws?.readyState === WebSocket.CONNECTING;
    if (sameKeys && (this.wsConnected || this.wsConnecting || handshaking || this.wsReconnectTimer)) return true;

    this.stopWebSocket(false);
    await this.connectWebSocketInternal();
    return true;
  }

  /**
   * Open the feed, one attempt at a time. A caller that arrives while an attempt is in flight
   * waits for it and uses its socket, instead of opening a second one that would replace the
   * first without closing it.
   */
  async connectWebSocketInternal() {
    while (this.wsConnecting) {
      await this.wsConnecting.catch(() => {});
      if (this.ws) return;
    }
    const attempt = this.openFeedSocket();
    this.wsConnecting = attempt;
    try {
      await attempt;
    } finally {
      if (this.wsConnecting === attempt) this.wsConnecting = null;
    }
  }

  async openFeedSocket() {
    if (!this.isConnected() || this.wsWantedKeys.length === 0) return;
    const gen = this.wsGen || 0;

    try {
      const FeedResponse = await this.loadProto();
      const authJson = await this.apiRequest('/v3/feed/market-data-feed/authorize');
      const wsUrl = authJson?.data?.authorized_redirect_uri;
      if (!wsUrl) throw new Error('Upstox WebSocket authorize returned no URL');
      // stopped (disconnect, provider switch, shutdown) while authorizing: open nothing
      if (gen !== (this.wsGen || 0) || !this.isConnected() || this.wsWantedKeys.length === 0) return;

      // never leave a socket behind: an unclosed one keeps a connection slot until the process exits
      if (this.ws) {
        const old = this.ws;
        this.ws = null;
        try {
          old.close();
        } catch {
          // ignore
        }
      }

      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${this.accessToken}` },
        followRedirects: true,
      });
      this.ws = ws;
      this.wsRetryAt = null;

      ws.on('open', () => {
        if (this.ws !== ws) return;
        this.wsConnected = true;
        this.wsAttempts = 0;
        this.wsRefusals = 0;
        this.lastError = null;
        this.wsError = null;
        this.wsErrorSince = null;
        this.wsOpenedAt = Date.now();
        this.startWsWatchdog();

        // Subscribe in batches of 100 in full mode
        for (let i = 0; i < this.wsWantedKeys.length; i += 100) {
          const batch = this.wsWantedKeys.slice(i, i + 100);
          const payload = JSON.stringify({
            guid: `tredye-${Date.now()}-${i}`,
            method: 'sub',
            data: {
              mode: 'full',
              instrumentKeys: batch,
            },
          });
          ws.send(Buffer.from(payload));
        }
      });

      ws.on('message', data => {
        if (this.ws !== ws) return; // a replaced socket's last frames would double-count ticks
        try {
          const decoded = FeedResponse.decode(Buffer.from(data));
          const obj = FeedResponse.toObject(decoded, { longs: Number, enums: String });
          if (obj?.marketInfo?.segmentStatus?.NSE_EQ) {
            this.marketStatus = obj.marketInfo.segmentStatus.NSE_EQ;
          }
          const feeds = obj?.feeds || {};
          const ticks = {};
          let count = 0;

          let futCount = 0;
          for (const [key, feed] of Object.entries(feeds)) {
            const futSym = this.futureSymByKey.get(key);
            if (futSym && feed) {
              const fm = feed.fullFeed?.marketFF;
              const fl = fm?.ltpc || feed.ltpc;
              const oi = Number(fm?.oi);
              if (Number.isFinite(oi) && oi > 0) {
                this.futureTicks.set(key, {
                  sym: futSym,
                  oi,
                  ltp: Number(fl?.ltp) || null,
                  cp: Number(fl?.cp) || null,
                  ts: Number(fl?.ltt) || Date.now(),
                });
                futCount++;
              }
              continue;
            }
            const sym = this.symbolByInstrumentKey.get(key);
            if (!sym || !feed) continue;

            const mff = feed.fullFeed?.marketFF;
            const ltpc = mff?.ltpc || feed.ltpc || feed.firstLevelWithGreeks?.ltpc;
            if (!ltpc || !ltpc.ltp) continue;

            const ltp = Number(ltpc.ltp);
            const prev = Number(ltpc.cp || 0);
            const chgPct = prev > 0 ? ((ltp - prev) / prev) * 100 : null;
            const tbq = Number(mff?.tbq || 0);
            const tsq = Number(mff?.tsq || 0);
            const { bookBuyPct, imb } = computeOrderBookStats(tbq, tsq);
            const bestQuote = mff?.marketLevel?.bidAskQuote?.[0];
            // Classify THIS snapshot's traded volume before batching (batches overwrite per symbol)
            const aggr = this.aggressor.update(sym, {
              ltp,
              vtt: mff?.vtt !== undefined ? Number(mff.vtt) : null,
              bid: bestQuote ? Number(bestQuote.bidP) : null,
              ask: bestQuote ? Number(bestQuote.askP) : null,
              ts: Number(ltpc.ltt) || Date.now(),
            });

            const dayOhlc = mff?.marketOHLC?.ohlc?.find(o => o.interval === '1d');
            let depth = null;
            if (Array.isArray(mff?.marketLevel?.bidAskQuote) && mff.marketLevel.bidAskQuote.length) {
              depth = {
                buy: mff.marketLevel.bidAskQuote.map(q => ({ price: q.bidP, quantity: q.bidQ })),
                sell: mff.marketLevel.bidAskQuote.map(q => ({ price: q.askP, quantity: q.askQ })),
              };
            }

            this.wsTickAtBySymbol.set(sym, Date.now());
            ticks[sym] = {
              symbol: sym,
              ltp,
              // exchange last-trade time (ms): a frame can arrive with only book changes, so this, not
              // the frame's arrival, says how old the price is
              ltt: Number(ltpc.ltt) || undefined,
              prev: prev || undefined,
              chg_pct: chgPct !== null ? Number(chgPct.toFixed(2)) : undefined,
              open: dayOhlc?.open || undefined,
              high: dayOhlc?.high || undefined,
              low: dayOhlc?.low || undefined,
              volume: mff?.vtt || undefined,
              vwap: mff?.atp || undefined,
              oi: mff?.oi || undefined,
              tbq,
              tsq,
              book_buy_pct: bookBuyPct !== null ? bookBuyPct : undefined,
              aggr_buy_pct: aggr?.reliable ? aggr.buyPct : undefined,
              aggr_delta: aggr?.reliable ? aggr.delta : undefined,
              aggr_samples: aggr?.samples,
              aggr_coverage_pct: aggr?.coveragePct,
              imb: imb !== null ? imb : undefined,
              depth,
            };
            count++;
          }

          if (count > 0 || futCount > 0) {
            if (count > 0) {
              this.lastTickAt = Date.now();
              this.wsTickAt = this.lastTickAt;
            }
            if (typeof this.onTickCallback === 'function') {
              this.onTickCallback(ticks, this.marketStatus, { futures: futCount });
            }
          }
        } catch {
          // ignore malformed tick frame
        }
      });

      ws.on('error', err => {
        this.lastError = err?.message || 'Upstox WebSocket error';
        if (this.ws !== ws) return;
        this.noteWsError(this.lastError);
        if (/Unexpected server response: 4\d\d/.test(this.lastError)) this.wsRefusals = (this.wsRefusals || 0) + 1;
      });

      ws.on('close', () => {
        // a socket replaced by a newer one, or stopped on purpose, says nothing about the feed
        if (this.ws !== ws) return;
        this.wsConnected = false;
        this.scheduleWsRetry();
      });
    } catch (err) {
      this.wsConnected = false;
      this.lastError = err.message;
      this.noteWsError(err.message);
      this.scheduleWsRetry();
    }
  }

  /**
   * One retry timer for the feed. A dropped connection is retried within seconds. A refused
   * handshake is not fixed by knocking every 20 s: Upstox answers 403 when all of the user's
   * connections are taken (2, or 5 with Upstox Plus, across every app, including sockets a
   * killed process never closed), so back off and give its side time to free them.
   */
  scheduleWsRetry() {
    if (!this.isConnected() || this.wsWantedKeys.length === 0) return;
    let delayMs;
    if (this.wsRefusals > 0) {
      delayMs = WS_REFUSED_BACKOFF_MS[Math.min(this.wsRefusals, WS_REFUSED_BACKOFF_MS.length) - 1];
    } else {
      this.wsAttempts = (this.wsAttempts || 0) + 1;
      delayMs = Math.min(30000, 2000 * Math.pow(1.6, Math.min(5, this.wsAttempts)));
    }
    clearTimeout(this.wsReconnectTimer);
    this.wsRetryAt = Date.now() + delayMs;
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null;
      this.wsRetryAt = null;
      this.connectWebSocketInternal().catch(() => {});
    }, delayMs);
    this.wsReconnectTimer.unref?.();
  }

  /**
   * Why the live feed is down, kept apart from lastError (which a later successful REST call
   * clears) so the Settings page can say so until the socket opens again.
   */
  noteWsError(message) {
    const refused = /Unexpected server response: (\d+)/.exec(String(message || ''));
    if (!this.wsError) this.wsErrorSince = Date.now();
    this.wsError = refused ? `Upstox refused the live feed (HTTP ${refused[1]})` : String(message || 'WebSocket error');
  }

  /** A new token was saved: close the old socket, forget its retry delay, and connect afresh. */
  resetFeedForNewToken() {
    this.wsRefusals = 0;
    this.wsAttempts = 0;
    this.stopWebSocket(false);
  }

  /** Every 10 s: an open socket with no stock tick for too long in market hours is reconnected. */
  startWsWatchdog() {
    if (this.wsWatchdog) return;
    this.wsWatchdog = setInterval(() => this.checkWsSilence(), 10000);
    this.wsWatchdog.unref?.();
  }

  checkWsSilence(nowMs = Date.now()) {
    const active = activeCount(this.wsTickAtBySymbol, nowMs);
    const marketOpen = Boolean(getMarketStatus(new Date(nowMs)).open);
    // a healthy minute clears the backoff
    if (active >= Math.max(5, Math.ceil(this.wsEquityKeys * 0.1))) this.wsSilentStreak = 0;
    const silent = socketSilent({
      marketOpen,
      connected: Boolean(this.ws && this.wsConnected),
      nowMs,
      openedMs: this.wsOpenedAt,
      activeStocks: active,
      subscribed: this.wsEquityKeys,
      streak: this.wsSilentStreak,
    });
    if (!silent) return false;
    console.warn(`[upstox-ws] open but only ${active}/${this.wsEquityKeys} stocks ticked in the last minute (market open): reconnecting (grace was ${silentLimitMs(this.wsSilentStreak) / 1000}s)`);
    this.wsSilentStreak += 1;
    this.wsSilentReconnects += 1;
    this.lastError = `WebSocket went quiet (${active}/${this.wsEquityKeys} stocks ticking); reconnected`;
    this.stopWebSocket(false);
    this.connectWebSocketInternal().catch(() => {});
    return true;
  }

  stopWebSocket(clearWanted = true) {
    clearTimeout(this.wsReconnectTimer);
    this.wsReconnectTimer = null;
    this.wsRetryAt = null;
    this.wsGen = (this.wsGen || 0) + 1; // an attempt still authorizing opens nothing
    if (clearWanted) {
      this.wsWantedKeys = [];
      clearInterval(this.wsWatchdog);
      this.wsWatchdog = null;
      // stopped on purpose (disconnect, provider switch, shutdown): not a failure
      this.wsError = null;
      this.wsErrorSince = null;
      this.wsRefusals = 0;
    }
    this.wsConnected = false;
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close();
      } catch {
        // ignore
      }
    }
  }
}

function normalizeOptionLeg(o) {
  const m = o?.market_data || {};
  const g = o?.option_greeks || {};
  const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  return { oi: num(m.oi), prevOi: num(m.prev_oi), ltp: num(m.ltp), volume: num(m.volume), iv: num(g.iv) };
}

function normalizeOptionChain(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const strikes = rows
    .map(r => ({
      strike: Number(r.strike_price),
      pcr: Number.isFinite(Number(r.pcr)) ? Number(r.pcr) : null,
      ce: normalizeOptionLeg(r.call_options),
      pe: normalizeOptionLeg(r.put_options),
    }))
    .filter(r => Number.isFinite(r.strike) && r.strike > 0)
    .sort((a, b) => a.strike - b.strike);
  if (!strikes.length) return null;
  return {
    expiry: rows[0].expiry || null,
    spot: Number(rows[0].underlying_spot_price) || null,
    strikes,
  };
}

module.exports = { UpstoxClient, normalizeBearerToken, decodeJwtClaims, normalizeOptionChain };
