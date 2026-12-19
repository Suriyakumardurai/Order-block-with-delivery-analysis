'use strict';

/**
 * Who may reach the dashboard. Locally nothing changes: it binds 127.0.0.1 and has no login.
 * On a host (Render, a VPS) it binds 0.0.0.0, accepts the public hostname, and REQUIRES a password,
 * because the page can change the broker token and the rules.
 */

const crypto = require('node:crypto');

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

/** `HOST` if set, else 0.0.0.0 on Render, else loopback only. */
function resolveBindHost(env = process.env) {
  const h = String(env.HOST || '').trim();
  if (h) return h;
  return env.RENDER ? '0.0.0.0' : '127.0.0.1';
}

const isLoopbackHost = host => LOOPBACK.has(String(host).trim().toLowerCase());

/** Throws when the server would be reachable from outside without a password. */
function assertSafeToBind(host, env = process.env) {
  if (isLoopbackHost(host)) return;
  if (!String(env.DASHBOARD_PASSWORD || '').trim()) {
    throw new Error(
      `Refusing to listen on ${host} without a password: set DASHBOARD_PASSWORD (and optionally DASHBOARD_USER). ` +
        'This page can change the broker token and the rules, so it must not be public without a login.'
    );
  }
}

/** Public hostnames (no port) the Host header may carry besides localhost. */
function extraAllowedHosts(env = process.env) {
  const out = new Set();
  for (const h of String(env.ALLOWED_HOSTS || '').split(',')) if (h.trim()) out.add(h.trim().toLowerCase());
  if (env.RENDER_EXTERNAL_HOSTNAME) out.add(String(env.RENDER_EXTERNAL_HOSTNAME).trim().toLowerCase());
  return out;
}

function isAllowedExtraHost(hostHeader, env = process.env) {
  const raw = String(hostHeader || '').trim().toLowerCase().replace(/:\d+$/, '');
  return Boolean(raw) && extraAllowedHosts(env).has(raw);
}

function safeEqual(a, b) {
  // hash first so the compare is constant-time whatever the lengths
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** true when no password is configured, or the Authorization header carries the right Basic credentials. */
function basicAuthOk(authorization, env = process.env) {
  const password = String(env.DASHBOARD_PASSWORD || '');
  if (!password.trim()) return true;
  const user = String(env.DASHBOARD_USER || 'admin');
  const m = /^Basic\s+(.+)$/i.exec(String(authorization || ''));
  if (!m) return false;
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  if (i < 0) return false;
  const okUser = safeEqual(decoded.slice(0, i), user);
  const okPass = safeEqual(decoded.slice(i + 1), password);
  return okUser && okPass;
}

module.exports = { resolveBindHost, isLoopbackHost, assertSafeToBind, extraAllowedHosts, isAllowedExtraHost, basicAuthOk };
