'use strict';

// One-off worker: builds today's same-day calls off the main thread (the feature build reads 17 years of files).
const { parentPort, workerData } = require('node:worker_threads');
const { loadModel, predictToday } = require('./intraday');

try {
  const { dataDir, model, day, opens, wallet } = workerData;
  parentPort.postMessage({ ok: true, calls: predictToday(dataDir, loadModel(model), day, opens, wallet) });
} catch (e) {
  parentPort.postMessage({ ok: false, error: e.message });
}
