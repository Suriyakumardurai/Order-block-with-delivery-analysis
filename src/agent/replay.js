'use strict';

/**
 * Prioritised experience replay (Schaul et al. 2016). Every experience the agent has already lived
 * through is kept; the ones where its prediction was most wrong get a higher priority, so it
 * revisits its biggest mistakes more often. Only PAST experiences are ever stored: an item is
 * added after the market has revealed its result.
 *
 * Items are small integer references (week index, row index) into the dataset, not feature copies.
 */
class SumTree {
  constructor(capacity) {
    let cap = 1;
    while (cap < capacity) cap <<= 1;
    this.cap = cap;
    this.tree = new Float64Array(2 * cap);
  }
  set(i, p) {
    let k = i + this.cap;
    const d = p - this.tree[k];
    while (k >= 1) {
      this.tree[k] += d;
      k >>= 1;
    }
  }
  get(i) {
    return this.tree[i + this.cap];
  }
  total() {
    return this.tree[1];
  }
  /** index of the leaf where the running sum passes `s` */
  find(s) {
    let k = 1;
    while (k < this.cap) {
      const l = 2 * k;
      if (s <= this.tree[l] || this.tree[l + 1] <= 0) k = l;
      else {
        s -= this.tree[l];
        k = l + 1;
      }
    }
    return k - this.cap;
  }
}

class PrioritizedReplay {
  constructor(capacity = 1 << 18, { alpha = 0.6, eps = 0.01 } = {}) {
    this.capacity = capacity;
    this.alpha = alpha;
    this.eps = eps;
    this.tree = new SumTree(capacity);
    this.week = new Int32Array(capacity);
    this.row = new Int32Array(capacity);
    this.size = 0;
    this.next = 0;
    this.maxP = 1;
  }

  add(week, row, err = null) {
    const i = this.next;
    this.week[i] = week;
    this.row[i] = row;
    const p = err == null ? this.maxP : Math.pow(Math.abs(err) + this.eps, this.alpha);
    this.tree.set(i, p);
    this.maxP = Math.max(this.maxP, p);
    this.next = (this.next + 1) % this.capacity;
    this.size = Math.min(this.size + 1, this.capacity);
    return i;
  }

  update(i, err) {
    const p = Math.pow(Math.abs(err) + this.eps, this.alpha);
    this.tree.set(i, p);
    if (p > this.maxP) this.maxP = p;
  }

  /** Multiply the priority of items from weeks [fromWeek, toWeek] — used after a bust: "study the crash". */
  boostWeeks(fromWeek, toWeek, factor = 2) {
    for (let i = 0; i < this.size; i++) {
      const w = this.week[i];
      if (w >= fromWeek && w <= toWeek) {
        const p = Math.min(this.tree.get(i) * factor, this.maxP * 4);
        this.tree.set(i, p);
        if (p > this.maxP) this.maxP = p;
      }
    }
  }

  /** Stratified sample of n items. Returns { idx, week, row, isw } (importance-sampling weights, max 1). */
  sample(n, rng, beta = 0.4) {
    const total = this.tree.total();
    const idx = new Int32Array(n);
    const week = new Int32Array(n);
    const row = new Int32Array(n);
    const isw = new Float64Array(n);
    const seg = total / n;
    let maxW = 0;
    for (let k = 0; k < n; k++) {
      const s = Math.min(total - 1e-12, seg * (k + rng()));
      let i = this.tree.find(s);
      if (i >= this.size) i = rng.int(this.size);
      idx[k] = i;
      week[k] = this.week[i];
      row[k] = this.row[i];
      const p = this.tree.get(i) / total;
      isw[k] = Math.pow(this.size * Math.max(p, 1e-12), -beta);
      if (isw[k] > maxW) maxW = isw[k];
    }
    for (let k = 0; k < n; k++) isw[k] /= maxW || 1;
    return { idx, week, row, isw };
  }

  toJSON() {
    const pr = new Float64Array(this.size);
    for (let i = 0; i < this.size; i++) pr[i] = this.tree.get(i);
    return {
      capacity: this.capacity,
      alpha: this.alpha,
      eps: this.eps,
      size: this.size,
      next: this.next,
      maxP: this.maxP,
      week: Array.from(this.week.subarray(0, this.size)),
      row: Array.from(this.row.subarray(0, this.size)),
      p: Array.from(pr, v => Math.round(v * 1e6) / 1e6),
    };
  }

  static fromJSON(j) {
    const r = new PrioritizedReplay(j.capacity, { alpha: j.alpha, eps: j.eps });
    r.size = j.size;
    r.next = j.next;
    r.maxP = j.maxP;
    for (let i = 0; i < j.size; i++) {
      r.week[i] = j.week[i];
      r.row[i] = j.row[i];
      r.tree.set(i, j.p[i]);
    }
    return r;
  }
}

module.exports = { PrioritizedReplay, SumTree };
