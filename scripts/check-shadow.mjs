// Read-only health check for the shadow-test: node scripts/check-shadow.mjs
// Prints whether the server is up, whether picks locked and flow snapshots are being written.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbFile = path.join(root, 'data', 'tredye-alerts.db');
const port = process.env.PORT || 4600;
const istDate = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const rows = [];
const add = (name, ok, note) => rows.push({ check: name, status: ok === null ? 'INFO' : ok ? 'OK' : 'FAIL', note });

try {
  const r = await fetch(`http://localhost:${port}/api/delivery`, { signal: AbortSignal.timeout(4000) });
  add('server up', r.ok, `HTTP ${r.status} on :${port}`);
} catch (e) {
  add('server up', false, `no answer on :${port} (${e.cause?.code || e.message}). Start: npm start`);
}

try {
  const eodFile = fs.readdirSync(path.join(root, 'data', 'delivery')).filter(f => /^eod-.*\.json$/.test(f)).sort().pop();
  const eod = eodFile && JSON.parse(fs.readFileSync(path.join(root, 'data', 'delivery', eodFile), 'utf8'));
  add('evening shortlist', !!eod?.shortlist?.length, eod ? `${eod.day}: ${eod.shortlist.length} picks, regime ${eod.regime?.label}` : 'none');
} catch (e) {
  add('evening shortlist', false, e.message);
}

const db = new DatabaseSync(dbFile, { readOnly: true });
const one = (sql, ...a) => db.prepare(sql).get(...a);
const picks = one('SELECT COUNT(*) c FROM delivery_picks WHERE pick_date = ?', istDate).c;
const trackedDays = one('SELECT COUNT(DISTINCT pick_date) c FROM delivery_picks').c;
const done = one("SELECT COUNT(*) c FROM delivery_picks WHERE status != 'TRACKING'").c;
add('picks locked today', null, `${picks} for ${istDate} (locks at 10:00 IST on trading days)`);
add('delivery days tracked', null, `${trackedDays} day(s), ${done} finished (aim for 20+ sessions before judging)`);

const snap = one('SELECT COUNT(*) c, MAX(ts) last FROM flow_snapshots WHERE session_date = ?', istDate);
const age = snap.last ? Math.round((Date.now() - snap.last) / 60000) : null;
add('flow snapshots today', null, `${snap.c} written${age !== null ? `, last ${age} min ago` : ''}`);
add('flow snapshot days', null, `${one('SELECT COUNT(DISTINCT session_date) c FROM flow_snapshots').c} session day(s) stored (kept 60 days)`);
const sc = (m, where = '') => one(`SELECT COUNT(*) c, SUM(status = 'DONE') done, MAX(updated_at) last FROM scorecard_eval WHERE model = ? ${where}`, m);
const fs_ = sc('FUNNEL_SIGNAL');
const dl_ = sc('DELIVERY');
const lastGrade = Math.max(fs_.last || 0, dl_.last || 0);
add('scorecard funnel signals', null, `${fs_.c} recorded, ${fs_.done || 0} fully graded (page: /app/scorecard)`);
add('scorecard delivery picks', null, `${dl_.c} recorded, ${dl_.done || 0} fully graded${lastGrade ? `, last update ${Math.round((Date.now() - lastGrade) / 60000)} min ago` : ''}`);
add('funnel alerts', null, `${one('SELECT COUNT(*) c FROM alerts').c} saved, ${one('SELECT COUNT(*) c FROM alert_outcomes').c} with outcomes`);

console.table(rows);
if (rows.some(r => r.status === 'FAIL')) process.exitCode = 1;
