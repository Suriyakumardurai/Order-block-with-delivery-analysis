'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { resolveBindHost, assertSafeToBind, isAllowedExtraHost, basicAuthOk } = require('../src/server/access');
const { createDashboardServer } = require('../src/server/server');

const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

test('bind host: loopback by default, 0.0.0.0 on Render, HOST wins', () => {
  assert.equal(resolveBindHost({}), '127.0.0.1');
  assert.equal(resolveBindHost({ RENDER: 'true' }), '0.0.0.0');
  assert.equal(resolveBindHost({ RENDER: 'true', HOST: '10.0.0.5' }), '10.0.0.5');
});

test('a public bind without a password is refused; loopback and password are fine', () => {
  assert.throws(() => assertSafeToBind('0.0.0.0', {}), /DASHBOARD_PASSWORD/);
  assert.throws(() => assertSafeToBind('0.0.0.0', { DASHBOARD_PASSWORD: '   ' }), /DASHBOARD_PASSWORD/);
  assert.doesNotThrow(() => assertSafeToBind('0.0.0.0', { DASHBOARD_PASSWORD: 'pw' }));
  assert.doesNotThrow(() => assertSafeToBind('127.0.0.1', {}));
  assert.doesNotThrow(() => assertSafeToBind('localhost', {}));
});

test('basic auth: no password means open (local), otherwise exact user and password only', () => {
  assert.equal(basicAuthOk(undefined, {}), true);
  const env = { DASHBOARD_PASSWORD: 's3cret' };
  assert.equal(basicAuthOk(undefined, env), false);
  assert.equal(basicAuthOk('Bearer abc', env), false);
  assert.equal(basicAuthOk(basic('admin', 's3cret'), env), true);
  assert.equal(basicAuthOk(basic('admin', 'wrong'), env), false);
  assert.equal(basicAuthOk(basic('root', 's3cret'), env), false);
  assert.equal(basicAuthOk(basic('admin', 's3cret!'), env), false);
  assert.equal(basicAuthOk('Basic !!notbase64', env), false);
  assert.equal(basicAuthOk(basic('boss', 'pw:with:colons'), { DASHBOARD_USER: 'boss', DASHBOARD_PASSWORD: 'pw:with:colons' }), true);
});

test('extra hosts come only from ALLOWED_HOSTS and RENDER_EXTERNAL_HOSTNAME', () => {
  const env = { ALLOWED_HOSTS: 'my.example.com, other.test', RENDER_EXTERNAL_HOSTNAME: 'app.onrender.com' };
  for (const h of ['my.example.com', 'OTHER.test:443', 'app.onrender.com']) assert.equal(isAllowedExtraHost(h, env), true, h);
  for (const h of ['evil.com', '', undefined, 'app.onrender.com.evil.com']) assert.equal(isAllowedExtraHost(h, env), false, String(h));
  assert.equal(isAllowedExtraHost('app.onrender.com', {}), false);
});

function request(port, { host, auth, path = '/app/scorecard' } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (host) headers.Host = host;
    if (auth) headers.Authorization = auth;
    const req = http.request({ host: '127.0.0.1', port, path, headers }, res => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, www: res.headers['www-authenticate'] }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('server: healthz is open, the rest needs the login, foreign hosts are refused', async t => {
  const saved = { ...process.env };
  t.after(() => {
    for (const k of ['DASHBOARD_PASSWORD', 'DASHBOARD_USER', 'ALLOWED_HOSTS', 'RENDER_EXTERNAL_HOSTNAME']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const { server } = createDashboardServer({});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const port = server.address().port;

  // local mode: no password set, nothing changes
  delete process.env.DASHBOARD_PASSWORD;
  assert.equal((await request(port)).status, 200);

  // deployed mode
  process.env.DASHBOARD_PASSWORD = 'pw';
  process.env.RENDER_EXTERNAL_HOSTNAME = 'app.onrender.com';
  const locked = await request(port);
  assert.equal(locked.status, 401);
  assert.match(locked.www, /^Basic/);
  assert.equal((await request(port, { auth: basic('admin', 'bad') })).status, 401);
  assert.equal((await request(port, { auth: basic('admin', 'pw') })).status, 200);
  // the public hostname is accepted (with the login); an unknown one is not
  assert.equal((await request(port, { host: 'app.onrender.com', auth: basic('admin', 'pw') })).status, 200);
  assert.equal((await request(port, { host: 'evil.com', auth: basic('admin', 'pw') })).status, 403);
  // the API is locked too
  assert.equal((await request(port, { path: '/api/state' })).status, 401);
  // the health check answers without a login, whatever Host the platform sends
  assert.equal((await request(port, { path: '/healthz', host: '10.1.2.3:10000' })).status, 200);
});
