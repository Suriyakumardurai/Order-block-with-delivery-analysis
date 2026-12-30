'use strict';
function rng(seed) { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; }
const gauss = r => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());

/** one synthetic session: planted = stocks with a hidden trend that the funnel / buy% partly reveals */
function makeDay(day, seed, planted, nStock = 60) {
  const r = rng(seed);
  const trend = Array.from({ length: nStock }, () => (r() < 0.5 ? -1 : 1) * (0.5 + r()));
  const px = Array.from({ length: nStock }, (_, i) => 100 + i);
  const open = px.slice();
  const snaps = [];
  for (let mn = 556; mn <= 920; mn++) {
    const t = Date.parse(`${day}T${String(Math.floor(mn / 60)).padStart(2, '0')}:${String(mn % 60).padStart(2, '0')}:00+05:30`);
    const rows = [];
    for (let i = 0; i < nStock; i++) {
      px[i] *= 1 + (planted ? trend[i] * 0.00012 : 0) + gauss(r) * 0.0005;
      const reveal = planted && r() < 0.7;
      const dir = reveal ? Math.sign(trend[i]) : r() < 0.5 ? 1 : -1;
      rows.push([`S${i}`, +px[i].toFixed(2), +(px[i] * 0.999).toFixed(2), 50 + dir * 8 + gauss(r) * 5, Math.round(dir * 1e5), gauss(r) * 3, dir > 0 ? 'B' : 'R', 40 + r() * 40, 3, 5, open[i]]);
    }
    snaps.push({ t, r: rows });
  }
  return snaps;
}

module.exports = { rng, gauss, makeDay };
