'use strict';

/**
 * Decides whether a freshly retrained same-day brain (in tmpDir) replaces the live one (in agentDir).
 * Checks first, swap second; the old brain is kept as *.prev.json. Returns { status, reason, info }.
 */
const fs = require('node:fs');
const path = require('node:path');

const FILES = ['intraday-model.json', 'intraday-evidence.json', 'intraday-trades.json'];
const MIN_ACC = 52; // percent direction accuracy on the walk-forward test
const MAX_DROP = 1.5; // points below the current brain that still counts as "not worse"

function promote(tmpDir, agentDir) {
  const rd = f => JSON.parse(fs.readFileSync(path.join(tmpDir, f), 'utf8'));
  let ev, nm;
  try {
    ev = rd('intraday-evidence.json');
    nm = rd('intraday-model.json');
    fs.accessSync(path.join(tmpDir, 'intraday-trades.json'));
  } catch (e) {
    return { status: 'failed', reason: `the new brain's files are unreadable: ${e.message}`.slice(0, 200), info: {} };
  }
  let oldModel = null, oldEv = null;
  try { oldModel = JSON.parse(fs.readFileSync(path.join(agentDir, 'intraday-model.json'), 'utf8')); } catch { /* first brain */ }
  try { oldEv = JSON.parse(fs.readFileSync(path.join(agentDir, 'intraday-evidence.json'), 'utf8')); } catch { /* none */ }
  const s25 = (ev.summary || []).find(x => x.slip === 0.0025);
  const oldAcc = oldEv?.accuracy?.directionPct ?? null;
  const newAcc = ev.accuracy?.directionPct ?? null;
  const info = { oldAccuracyPct: oldAcc, newAccuracyPct: newAcc, to: nm.trainedTo };
  const no = reason => ({ status: 'rejected', reason, info });
  if (oldModel && !(nm.trainedTo > oldModel.trainedTo)) return no('the new brain was not trained on newer days');
  if (!(newAcc >= MIN_ACC)) return no(`new test accuracy ${newAcc}% is below the ${MIN_ACC}% floor`);
  if (oldAcc != null && newAcc < oldAcc - MAX_DROP) return no(`new test accuracy ${newAcc}% is more than ${MAX_DROP} points below the current ${oldAcc}%`);
  if (!s25 || !(s25.trades > 0)) return no('the new brain made no test trades');
  for (const [f, prev] of [['intraday-model.json', 'intraday-model.prev.json'], ['intraday-evidence.json', 'intraday-evidence.prev.json']]) {
    try { fs.copyFileSync(path.join(agentDir, f), path.join(agentDir, prev)); } catch { /* nothing to back up */ }
  }
  for (const f of FILES) fs.copyFileSync(path.join(tmpDir, f), path.join(agentDir, f));
  return { status: 'promoted', reason: '', info };
}

module.exports = { promote, MIN_ACC, MAX_DROP };
