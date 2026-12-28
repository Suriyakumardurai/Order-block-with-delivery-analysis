#!/usr/bin/env node
'use strict';

/**
 * Packs the trained agents (data/agent/population.json) into the shipped seed brain
 * data/agent-seed/population.json.gz. A new machine (e.g. a 2-core cloud server) with no checkpoint
 * starts from this seed and only steps the weeks after it, instead of re-living all of history.
 * The seed is refused automatically if that machine's price history differs.
 *
 *   node scripts/agent-seed.js [--data data]
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const argv = process.argv.slice(2);
const i = argv.indexOf('--data');
const DATA = path.resolve(i >= 0 ? argv[i + 1] : path.join(__dirname, '..', 'data'));
const src = path.join(DATA, 'agent', 'population.json');
const outDir = path.join(DATA, 'agent-seed');
const out = path.join(outDir, 'population.json.gz');

const raw = fs.readFileSync(src);
const j = JSON.parse(raw.toString('utf8'));
fs.mkdirSync(outDir, { recursive: true });
const gz = zlib.gzipSync(raw, { level: 9 });
fs.writeFileSync(`${out}.tmp`, gz);
fs.renameSync(`${out}.tmp`, out);
console.log(`seed brain: week ${j.next}, ${j.agents.length} agents + Council · ${(raw.length / 1e6).toFixed(1)} MB → ${(gz.length / 1e6).toFixed(1)} MB gzip · ${out}`);
