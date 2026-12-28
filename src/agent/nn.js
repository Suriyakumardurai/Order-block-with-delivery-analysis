'use strict';

/**
 * A small, dependency-free neural network (multi-layer perceptron) with real backpropagation and
 * the AdamW optimiser. Used by the trading agent's two brains. Weights live in Float64Arrays so a
 * whole network can be saved to JSON and restored exactly.
 */

/** Seeded random numbers (mulberry32) so every run with the same seed is reproducible. */
function makeRng(seed = 1) {
  let s = seed >>> 0 || 1;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  rnd.normal = () => {
    let u = 0;
    while (u === 0) u = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
  };
  rnd.int = n => Math.floor(rnd() * n);
  rnd.state = () => s;
  rnd.setState = v => {
    s = v >>> 0;
  };
  return rnd;
}

const LEAK = 0.01;

class MLP {
  /**
   * @param {number[]} sizes  e.g. [36, 64, 32, 2]  (input, hidden..., output)
   * @param {object} o { seed, lr, weightDecay, clip }
   */
  constructor(sizes, o = {}) {
    this.sizes = sizes.slice();
    this.lr = o.lr ?? 1e-3;
    this.weightDecay = o.weightDecay ?? 1e-4;
    this.clip = o.clip ?? 5;
    this.beta1 = 0.9;
    this.beta2 = 0.999;
    this.t = 0;
    this.updates = 0;
    const rng = makeRng(o.seed ?? 1);
    this.W = [];
    this.b = [];
    this.mW = [];
    this.vW = [];
    this.mb = [];
    this.vb = [];
    for (let l = 0; l < sizes.length - 1; l++) {
      const fanIn = sizes[l];
      const fanOut = sizes[l + 1];
      const w = new Float64Array(fanIn * fanOut);
      // He initialisation for the leaky-ReLU hidden layers, small for the output layer
      const scale = l === sizes.length - 2 ? 0.1 / Math.sqrt(fanIn) : Math.sqrt(2 / fanIn);
      for (let i = 0; i < w.length; i++) w[i] = rng.normal() * scale;
      this.W.push(w);
      this.b.push(new Float64Array(fanOut));
      this.mW.push(new Float64Array(w.length));
      this.vW.push(new Float64Array(w.length));
      this.mb.push(new Float64Array(fanOut));
      this.vb.push(new Float64Array(fanOut));
    }
  }

  get nIn() {
    return this.sizes[0];
  }
  get nOut() {
    return this.sizes[this.sizes.length - 1];
  }

  /**
   * Forward pass for a batch. X is a Float64Array/Float32Array of n×nIn (row-major).
   * Returns { out: Float64Array n×nOut, acts: [per layer activations] } (acts kept for backprop).
   * Uses a transposed copy of the weights so each output is a contiguous dot product (about 2×
   * faster in V8).
   */
  forward(X, n) {
    const L = this.W.length;
    const acts = [X];
    let a = X;
    // transposed weights (fo × fi) so each output is a contiguous dot product; rebuilt on every
    // call (a few thousand copies, cheap next to a batch) so it can never go stale
    const WT = this.W.map((W, l) => {
      const fi = this.sizes[l];
      const fo = this.sizes[l + 1];
      const T = new Float64Array(fi * fo);
      for (let i = 0; i < fi; i++) for (let j = 0; j < fo; j++) T[j * fi + i] = W[i * fo + j];
      return T;
    });
    for (let l = 0; l < L; l++) {
      const fi = this.sizes[l];
      const fo = this.sizes[l + 1];
      const T = WT[l];
      const b = this.b[l];
      const z = new Float64Array(n * fo);
      const hidden = l < L - 1;
      for (let r = 0; r < n; r++) {
        const ao = r * fi;
        const zo = r * fo;
        for (let j = 0; j < fo; j++) {
          const to = j * fi;
          let s0 = b[j];
          let s1 = 0;
          let i = 0;
          for (; i + 1 < fi; i += 2) {
            s0 += a[ao + i] * T[to + i];
            s1 += a[ao + i + 1] * T[to + i + 1];
          }
          if (i < fi) s0 += a[ao + i] * T[to + i];
          const s = s0 + s1;
          z[zo + j] = hidden && s < 0 ? s * LEAK : s;
        }
      }
      acts.push(z);
      a = z;
    }
    return { out: a, acts };
  }

  predict(X, n) {
    return this.forward(X, n).out;
  }

  /** Gradients of the loss for every weight and bias (no update). */
  grads(acts, dOut, n) {
    const L = this.W.length;
    const gW = new Array(L);
    const gb = new Array(L);
    let delta = dOut;
    for (let l = L - 1; l >= 0; l--) {
      const fi = this.sizes[l];
      const fo = this.sizes[l + 1];
      const aIn = acts[l];
      const W = this.W[l];
      // transposes: AT (fi × n), DT (fo × n) → every gradient entry is a contiguous dot product
      const AT = new Float64Array(fi * n);
      for (let r = 0; r < n; r++) {
        const ao = r * fi;
        for (let i = 0; i < fi; i++) AT[i * n + r] = aIn[ao + i];
      }
      const DT = new Float64Array(fo * n);
      for (let r = 0; r < n; r++) {
        const dO = r * fo;
        for (let j = 0; j < fo; j++) DT[j * n + r] = delta[dO + j];
      }
      const g = new Float64Array(fi * fo);
      const gbl = new Float64Array(fo);
      for (let j = 0; j < fo; j++) {
        const d0 = j * n;
        let s = 0;
        for (let r = 0; r < n; r++) s += DT[d0 + r];
        gbl[j] = s;
      }
      for (let i = 0; i < fi; i++) {
        const a0 = i * n;
        const wo = i * fo;
        for (let j = 0; j < fo; j++) {
          const d0 = j * n;
          let s0 = 0;
          let s1 = 0;
          let r = 0;
          for (; r + 1 < n; r += 2) {
            s0 += AT[a0 + r] * DT[d0 + r];
            s1 += AT[a0 + r + 1] * DT[d0 + r + 1];
          }
          if (r < n) s0 += AT[a0 + r] * DT[d0 + r];
          g[wo + j] = s0 + s1;
        }
      }
      gW[l] = g;
      gb[l] = gbl;
      if (l > 0) {
        const prev = new Float64Array(n * fi);
        for (let r = 0; r < n; r++) {
          const po = r * fi;
          const dO = r * fo;
          for (let i = 0; i < fi; i++) {
            const wo = i * fo;
            let s = 0;
            for (let j = 0; j < fo; j++) s += W[wo + j] * delta[dO + j];
            prev[po + i] = aIn[po + i] < 0 ? s * LEAK : s;
          }
        }
        delta = prev;
      }
    }
    return { gW, gb };
  }

  /**
   * Backpropagation + one AdamW step. dOut = dLoss/dOutput (n×nOut), already averaged over the batch.
   * Returns the gradient norm (before clipping).
   */
  backward(acts, dOut, n) {
    const L = this.W.length;
    const { gW, gb } = this.grads(acts, dOut, n);
    // global-norm clipping
    let sq = 0;
    for (let l = 0; l < L; l++) {
      for (const v of gW[l]) sq += v * v;
      for (const v of gb[l]) sq += v * v;
    }
    const norm = Math.sqrt(sq);
    const k = norm > this.clip ? this.clip / norm : 1;
    this.t += 1;
    this.updates += 1;
    const bc1 = 1 - Math.pow(this.beta1, this.t);
    const bc2 = 1 - Math.pow(this.beta2, this.t);
    const step = (p, m, v, g, decay) => {
      for (let i = 0; i < p.length; i++) {
        const gi = g[i] * k;
        m[i] = this.beta1 * m[i] + (1 - this.beta1) * gi;
        v[i] = this.beta2 * v[i] + (1 - this.beta2) * gi * gi;
        p[i] -= this.lr * ((m[i] / bc1) / (Math.sqrt(v[i] / bc2) + 1e-8) + decay * p[i]);
      }
    };
    for (let l = 0; l < L; l++) {
      step(this.W[l], this.mW[l], this.vW[l], gW[l], this.weightDecay);
      step(this.b[l], this.mb[l], this.vb[l], gb[l], 0);
    }
    return norm;
  }

  copyFrom(other) {
    if (other.sizes.join() !== this.sizes.join()) {
      const c = MLP.fromJSON(other.toJSON());
      Object.assign(this, c);
        return this;
    }
    for (let l = 0; l < this.W.length; l++) {
      this.W[l].set(other.W[l]);
      this.b[l].set(other.b[l]);
      this.mW[l].set(other.mW[l]);
      this.vW[l].set(other.vW[l]);
      this.mb[l].set(other.mb[l]);
      this.vb[l].set(other.vb[l]);
    }
    this.t = other.t;
    return this;
  }

  clone() {
    return MLP.fromJSON(this.toJSON());
  }

  paramCount() {
    return this.W.reduce((s, w) => s + w.length, 0) + this.b.reduce((s, b) => s + b.length, 0);
  }

  toJSON() {
    const arr = a => Array.from(a, v => Math.round(v * 1e9) / 1e9);
    return {
      sizes: this.sizes,
      lr: this.lr,
      weightDecay: this.weightDecay,
      clip: this.clip,
      t: this.t,
      updates: this.updates,
      W: this.W.map(arr),
      b: this.b.map(arr),
      mW: this.mW.map(arr),
      vW: this.vW.map(arr),
      mb: this.mb.map(arr),
      vb: this.vb.map(arr),
    };
  }

  static fromJSON(j) {
    const m = new MLP(j.sizes, { lr: j.lr, weightDecay: j.weightDecay, clip: j.clip });
    m.t = j.t || 0;
    m.updates = j.updates || 0;
    for (const k of ['W', 'b', 'mW', 'vW', 'mb', 'vb']) m[k] = j[k].map(a => Float64Array.from(a));
    return m;
  }
}

module.exports = { MLP, makeRng };
