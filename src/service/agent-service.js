'use strict';

/**
 * Runs the learning agent (src/agent) in a worker thread so the terminal never stalls, tells it
 * when new NSE sessions have arrived, and keeps its latest snapshot for /api/agent.
 * Paper trading only: nothing here places an order.
 */

const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const CHECK_EVERY_MS = 5 * 60000;

function istDay(ms) {
  return new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

class AgentService {
  /** @param {object} o { dataDir, enabled?, now?, getDelivery?: () => DeliveryService } */
  constructor(o = {}) {
    this.o = o;
    this.dataDir = o.dataDir;
    this.enabled = o.enabled !== false && process.env.AGENT_DISABLED !== '1';
    this.now = o.now || (() => Date.now());
    this.worker = null;
    this.snapshot = null;
    this.lastCheckAt = 0;
    this.lastSeen = null;
    this.restarts = 0;
    this.lastError = null;
    this.logs = [];
    this.pendingAdvice = new Map();
    this.adviceSeq = 0;
  }

  start() {
    if (!this.enabled || this.worker) return;
    // show the last known state immediately after a restart
    try {
      const f = path.join(this.dataDir, 'agent', 'summary.json');
      if (fs.existsSync(f)) this.snapshot = { ...JSON.parse(fs.readFileSync(f, 'utf8')), phase: 'resuming' };
    } catch {
      // nothing saved yet
    }
    const w = new Worker(path.join(__dirname, '..', 'agent', 'worker.js'), {
      workerData: { dataDir: this.dataDir, nowDay: istDay(this.now()) },
    });
    this.worker = w;
    w.on('message', m => {
      if (m.type === 'snapshot') this.snapshot = m.snapshot;
      else if (m.type === 'rpc-result') {
        const p = this.pendingAdvice.get(m.id);
        if (p) {
          this.pendingAdvice.delete(m.id);
          p(m.result);
        }
      }
      else if (m.type === 'log') this.note(m.msg);
      else if (m.type === 'error') {
        this.lastError = m.error;
        this.note(`agent error: ${String(m.error).split('\n')[0]}`);
      }
    });
    w.on('error', err => {
      this.lastError = err.stack || err.message;
      this.note(`agent worker crashed: ${err.message}`);
    });
    w.on('exit', code => {
      this.worker = null;
      if (this.stopped) return;
      this.restarts++;
      if (this.restarts <= 5) setTimeout(() => this.start(), 60000 * this.restarts).unref?.();
      this.note(`agent worker exited (${code})`);
    });
  }

  note(msg) {
    this.logs.push({ at: this.now(), msg });
    if (this.logs.length > 50) this.logs.shift();
    console.log(`🤖 ${msg}`);
  }

  latestBhavDay() {
    try {
      const files = fs.readdirSync(path.join(this.dataDir, 'nse', 'bhav')).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f));
      files.sort();
      return files.length ? files[files.length - 1].slice(0, 10) : null;
    } catch {
      return null;
    }
  }

  /** Called on every poll tick: when a new session file or a new day appears, the agent steps. */
  tick(nowMs = this.now()) {
    if (!this.enabled) return;
    if (!this.worker && !this.stopped && this.restarts === 0) this.start();
    if (!this.worker || nowMs - this.lastCheckAt < CHECK_EVERY_MS) return;
    this.lastCheckAt = nowMs;
    const seen = `${this.latestBhavDay()}|${istDay(nowMs)}`;
    if (seen === this.lastSeen) return;
    this.lastSeen = seen;
    let deliveryRows = [];
    try {
      deliveryRows = (this.o.getDelivery?.()?.getSnapshot?.().rows || []).map(r => ({
        symbol: r.symbol,
        score: r.score ?? null,
        verdict: r.verdict || r.band || null,
      }));
    } catch {
      deliveryRows = [];
    }
    this.worker.postMessage({ type: 'refresh', nowDay: istDay(nowMs), deliveryRows });
  }

  /** One request to the worker thread and its answer. */
  call(method, input, timeoutMs = 20000) {
    if (!this.enabled) return Promise.resolve({ ok: false, error: 'agent disabled' });
    if (!this.worker) return Promise.resolve({ ok: false, error: 'the agent is not running yet' });
    const id = ++this.adviceSeq;
    return new Promise(resolve => {
      const t = setTimeout(() => {
        this.pendingAdvice.delete(id);
        resolve({ ok: false, error: 'the agent is busy; try again in a minute' });
      }, timeoutMs);
      t.unref?.();
      this.pendingAdvice.set(id, r => {
        clearTimeout(t);
        resolve(r);
      });
      this.worker.postMessage({ type: 'rpc', id, method, input });
    });
  }

  /** The Council's advice for the user's own wallet (read-only: nothing is learned or traded). */
  advise(input) {
    return this.call('advise', input);
  }

  /** Starts (or restarts) the paper account with the user's paper money; the brains are untouched. */
  paperStart(cash) {
    const ist = new Date(this.now() + 5.5 * 3600e3).toISOString();
    return this.call('paper-start', { cash, todayIST: ist.slice(0, 10), timeIST: ist.slice(11, 16) });
  }

  paperStop() {
    return this.call('paper-stop', {});
  }

  getSnapshot() {
    if (!this.enabled) return { ok: false, enabled: false, error: 'agent disabled (AGENT_DISABLED=1 or demo mode)' };
    return {
      ...(this.snapshot || { ok: true, phase: 'starting' }),
      enabled: true,
      worker: { running: Boolean(this.worker), restarts: this.restarts, lastError: this.lastError },
      logs: this.logs.slice(-10),
    };
  }

  stop() {
    this.stopped = true;
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'stop' });
      } catch {
        // already gone
      }
      const w = this.worker;
      setTimeout(() => w.terminate().catch(() => {}), 3000).unref?.();
    }
  }
}

module.exports = { AgentService, istDay };
