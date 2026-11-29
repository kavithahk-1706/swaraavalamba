/**
 * Swarāvalamba — tala action classifier (JS port of the Colab notebook).
 *
 * Pipeline, identical to training:
 *   MediaPipe landmarks (mirrored frame, as the app already uses)
 *   -> FrameResampler   (30 fps grid, linear interpolation, gaps > 0.2 s invalid)
 *   -> frameFeatures    (68 numbers per frame)
 *   -> WindowBuffer     (45 frames = 1.5 s, standardised with the training mean/std)
 *   -> CNN              (TensorFlow.js, weights loaded from a plain file; 8 class probabilities per window)
 *   -> decodeEvents     (runs -> events, most-confident-first with a refractory gap)
 *   -> splitReps + judgeRep  (state machine: ok / missing X / extra X / expected X got Y)
 *
 * Everything except TalaClassifier.load()/predict is plain maths with no dependencies,
 * and is checked number-by-number against the Python notebook (see test/parity.mjs).
 */

export const FPS = 30;
export const WIN = 45;
export const N_FEATURES = 68;
export const CLASSES = ['idle', 'beat', 'wave', 'pinky', 'ring', 'middle', 'index', 'thumb'];
export const MAX_GAP_S = 0.2;

// What a correct rep looks like, per kriya (the state machine compares against this)
export const SEQ = {
  tisra_laghu:    ['beat', 'pinky', 'ring'],
  chatusra_laghu: ['beat', 'pinky', 'ring', 'middle'],
  khanda_laghu:   ['beat', 'pinky', 'ring', 'middle', 'index'],
  misra_laghu:    ['beat', 'pinky', 'ring', 'middle', 'index', 'thumb', 'pinky'],
  sankirna_laghu: ['beat', 'pinky', 'ring', 'middle', 'index', 'thumb', 'pinky', 'ring', 'middle'],
};
export const EXPECTED = { ...SEQ, anudrutam: ['beat'], drutam: ['beat', 'wave'] };

// ───────────────────────── 1. resampling to 30 fps ─────────────────────────
/**
 * Streaming version of the notebook's resample(): feed raw frames as they arrive,
 * get back frames on a regular 30 fps grid.
 * Raw frame = (tMs, lm) where lm is MediaPipe's 21 {x,y,z} points, or null when no hand.
 * A grid point is "valid" only if the two real samples around it are <= 0.2 s apart.
 */
export class FrameResampler {
  constructor(fps = FPS, maxGapS = MAX_GAP_S) {
    this.dt = 1 / fps; this.maxGap = maxGapS;
    this.prev = null;          // last real sample {t, x[63]}
    this.nextT = null;         // next grid time to emit
  }
  reset() { this.prev = null; this.nextT = null; }

  /** @returns {Array<{t:number, x:Float64Array, valid:boolean}>} zero or more grid frames */
  push(tMs, lm) {
    if (!lm) return [];                                    // a missing frame just widens the gap to the next real one
    const t = tMs / 1000;
    const x = new Float64Array(63);
    for (let i = 0; i < 21; i++) { x[3 * i] = lm[i].x; x[3 * i + 1] = lm[i].y; x[3 * i + 2] = lm[i].z; }
    const out = [];
    if (this.prev === null) { this.prev = { t, x }; this.nextT = t; return out; }
    if (t <= this.prev.t) return out;                      // timestamps must increase
    const gapOk = (t - this.prev.t) <= this.maxGap;
    while (this.nextT <= t + 1e-9) {
      const a = (this.nextT - this.prev.t) / (t - this.prev.t);
      const g = new Float64Array(63);
      for (let j = 0; j < 63; j++) g[j] = this.prev.x[j] + a * (x[j] - this.prev.x[j]);
      out.push({ t: this.nextT, x: g, valid: gapOk });
      this.nextT += this.dt;
    }
    this.prev = { t, x };
    return out;
  }
}

// ───────────────────────── 2. per-frame features ─────────────────────────
const P3 = (X, k) => [X[3 * k], X[3 * k + 1], X[3 * k + 2]];
const hypot3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** wrist x,y, hand size (wrist -> middle knuckle, min 1e-3) for one raw frame (63 numbers) */
function wristAndSize(X) {
  const size = Math.max(Math.hypot(X[27] - X[0], X[28] - X[1], X[29] - X[2]), 1e-3);
  return { wx: X[0], wy: X[1], size };
}

/**
 * The 68 features of one frame. `vel` = wrist x/y velocity, already computed by the caller
 * (central difference of the wrist across neighbouring frames, in frame units).
 * Layout: 60 shape | 2 wrist velocity | 1 palm direction | 1 openness | 4 finger lifts
 */
export function rowFeatures(X, velXY) {
  const { size } = wristAndSize(X);
  const wr = P3(X, 0);
  const out = new Float64Array(N_FEATURES);
  let o = 0;
  for (let k = 1; k < 21; k++) for (let d = 0; d < 3; d++) out[o++] = (X[3 * k + d] - wr[d]) / size;   // 60
  out[o++] = velXY[0] * FPS / size / 10;                                                               // vel x
  out[o++] = velXY[1] * FPS / size / 10;                                                               // vel y
  out[o++] = (X[3 * 5] - X[3 * 17]) / size;                                                            // palm direction
  let open = 0;
  for (const k of [4, 8, 12, 16, 20]) {
    open += Math.hypot((X[3 * k] - wr[0]) / size, (X[3 * k + 1] - wr[1]) / size, (X[3 * k + 2] - wr[2]) / size);
  }
  out[o++] = open / 5;                                                                                 // openness
  for (const [t, k] of [[8, 5], [12, 9], [16, 13], [20, 17]]) out[o++] = (X[3 * t + 1] - X[3 * k + 1]) / size;  // lifts
  return out;
}

/** Batch version (used by the parity test): frames = array of Float64Array(63). Same as frame_features(). */
export function frameFeatures(frames) {
  const n = frames.length, out = [];
  for (let i = 0; i < n; i++) {
    let vx, vy;                                    // np.gradient: central inside, one-sided at the two ends
    if (i === 0)          { vx = frames[1][0] - frames[0][0];       vy = frames[1][1] - frames[0][1]; }
    else if (i === n - 1) { vx = frames[i][0] - frames[i - 1][0];   vy = frames[i][1] - frames[i - 1][1]; }
    else                  { vx = (frames[i + 1][0] - frames[i - 1][0]) / 2; vy = (frames[i + 1][1] - frames[i - 1][1]) / 2; }
    out.push(rowFeatures(frames[i], [vx, vy]));
  }
  return out;
}

// ───────────────────────── 3. sliding window ─────────────────────────
/**
 * Streaming feature + window builder. Wrist velocity needs the NEXT frame, so features for
 * frame i come out when frame i+1 arrives (a 1/30 s delay). Each call to push() returns
 * {t, window, lost} for every new complete window, or [].
 *   window = Float32Array(45 * 68), standardised with mean/std from the training set
 *   lost   = true if more than 20% of the 45 frames were interpolated across a hand dropout
 */
export class WindowBuffer {
  constructor(mean, std) {
    this.mean = mean; this.std = std;
    this.raw = [];                  // last 3 grid frames
    this.rows = [];                 // last WIN standardised feature rows (Float32Array(68))
    this.valid = [];
  }
  reset() { this.raw = []; this.rows = []; this.valid = []; }

  push(gridFrame) {
    this.raw.push(gridFrame);
    if (this.raw.length > 3) this.raw.shift();
    if (this.raw.length < 2) return [];
    // the frame we can finish now is the middle one (or the first one at the very start)
    const out = [];
    const n = this.raw.length;
    const mid = n === 3 ? this.raw[1] : this.raw[0];
    const prev = n === 3 ? this.raw[0] : this.raw[0];
    const next = n === 3 ? this.raw[2] : this.raw[1];
    const scale = n === 3 ? 2 : 1;
    const vel = [(next.x[0] - prev.x[0]) / scale, (next.x[1] - prev.x[1]) / scale];
    const f = rowFeatures(mid.x, vel);
    const row = new Float32Array(N_FEATURES);
    for (let j = 0; j < N_FEATURES; j++) row[j] = (f[j] - this.mean[j]) / this.std[j];
    this.rows.push(row); this.valid.push(mid.valid);
    if (this.rows.length > WIN) { this.rows.shift(); this.valid.shift(); }
    if (this.rows.length === WIN) {
      const window = new Float32Array(WIN * N_FEATURES);
      for (let i = 0; i < WIN; i++) window.set(this.rows[i], i * N_FEATURES);
      const lost = this.valid.filter(v => !v).length / WIN > 0.2;
      out.push({ t: mid.t + 1 / FPS, window, lost });   // training labelled a window with the time of the frame AFTER its last frame
    }
    return out;
  }
}

// ───────────────────────── 4. probabilities -> events ─────────────────────────
export const DETECTOR = { CONF: 0.4, MIN_RUN: 4, REFRACT: 0.6 };   // tuned on the validation clips only

/**
 * Turn a stretch of per-window predictions into a list of events [{t, name, conf}].
 * frames = [{t, probs: number[8], lost: boolean}] in time order; bpm = the exercise tempo.
 *  - a window below CONF, or one with a lost hand, counts as 'idle' (never guessed)
 *  - a run of the same class lasting >= MIN_RUN windows is a candidate event
 *  - candidates are kept most-confident-first; one closer than REFRACT beats to a kept one is dropped
 *    (two counts can't happen within a fraction of a beat), same-class ones within 0.25 s always merge
 */
export function decodeEvents(frames, bpm, opts = {}) {
  const { CONF, MIN_RUN, REFRACT } = { ...DETECTOR, ...opts };
  const n = frames.length, cls = new Int32Array(n), cf = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let best = 0;
    for (let k = 1; k < 8; k++) if (frames[i].probs[k] > frames[i].probs[best]) best = k;   // first max wins, like argmax
    cf[i] = frames[i].probs[best];
    cls[i] = (cf[i] < CONF || frames[i].lost) ? 0 : best;
  }
  const cands = [];
  let i = 0;
  while (i < n) {
    if (cls[i] === 0) { i++; continue; }
    let j = i;
    while (j + 1 < n && cls[j + 1] === cls[i]) j++;
    if (j - i + 1 >= MIN_RUN) {
      let score = 0, tsum = 0;
      for (let k = i; k <= j; k++) { score += cf[k]; tsum += frames[k].t; }
      cands.push({ score, t: tsum / (j - i + 1) - 0.125, name: CLASSES[cls[i]], conf: score / (j - i + 1) });
    }
    i = j + 1;
  }
  const gap = bpm ? REFRACT * 60 / bpm : 0.25;
  cands.sort((a, b) => b.score - a.score || b.t - a.t || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  const kept = [];
  for (const c of cands) {
    if (kept.every(k => Math.abs(c.t - k.t) >= Math.max(gap, c.name === k.name ? 0.25 : 0))) kept.push(c);
  }
  return kept.sort((a, b) => a.t - b.t).map(({ t, name, conf }) => ({ t, name, conf }));   // conf = mean model probability over the run
}

// ───────────────────────── 5. state machine ─────────────────────────
/** Cut the events at every 'beat' into reps. dropEdges=true also drops the first and last rep (they may be cut off). */
export function splitReps(events, dropEdges = false) {
  const reps = [];
  for (const e of events) {
    if (e.name === 'beat') reps.push([e]);
    else if (reps.length) reps[reps.length - 1].push(e);
  }
  return dropEdges ? reps.slice(1, -1) : reps;
}

/**
 * Compare one rep with the expected pattern. Never auto-corrects, only describes the mismatch.
 * @returns {{ok:boolean, notes:string[]}}  notes like 'missing ring', 'extra thumb', 'expected index got thumb'
 * (Uses a longest-common-subsequence alignment; the Python notebook uses difflib, which can word a few
 *  ambiguous cases differently, but flags exactly the same reps as wrong.)
 */
export function judgeRep(rep, expected) {
  const got = rep.map(e => e.name);
  if (got.length === expected.length && got.every((g, i) => g === expected[i])) return { ok: true, notes: [] };
  const a = expected, b = got, A = a.length, B = b.length;
  const L = Array.from({ length: A + 1 }, () => new Int32Array(B + 1));
  for (let i = A - 1; i >= 0; i--) for (let j = B - 1; j >= 0; j--)
    L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const notes = [];
  let i = 0, j = 0, miss = [], extra = [];
  const flush = () => {
    if (miss.length && extra.length) notes.push(`expected ${miss.join('+')} got ${extra.join('+')}`);
    else if (miss.length) notes.push(`missing ${miss.join('+')}`);
    else if (extra.length) notes.push(`extra ${extra.join('+')}`);
    miss = []; extra = [];
  };
  while (i < A || j < B) {
    if (i < A && j < B && a[i] === b[j]) { flush(); i++; j++; }
    else if (j < B && (i === A || L[i][j + 1] >= L[i + 1][j])) extra.push(b[j++]);
    else miss.push(a[i++]);
  }
  flush();
  return { ok: false, notes };
}

// ───────────────────────── 6. the TensorFlow.js model ─────────────────────────
/**
 * The CNN, rebuilt layer by layer with the TensorFlow.js layers API (same architecture as the notebook's
 * build_model()). We do NOT use the tensorflowjs converter: the notebook exports the weights as one plain
 * float32 file + a meta JSON, and setWeights() puts them in. Weight order is Keras' get_weights() order.
 * Needs the global `tf`, e.g. <script src="https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js"></script>
 */
export function buildModel(tf) {
  const inp = tf.input({ shape: [WIN, N_FEATURES] });
  let x = tf.layers.conv1d({ filters: 32, kernelSize: 5, padding: 'same', activation: 'relu' }).apply(inp);
  x = tf.layers.batchNormalization().apply(x);
  x = tf.layers.conv1d({ filters: 64, kernelSize: 5, padding: 'same', activation: 'relu' }).apply(x);
  x = tf.layers.batchNormalization().apply(x);
  x = tf.layers.maxPooling1d({ poolSize: 2 }).apply(x);
  x = tf.layers.conv1d({ filters: 64, kernelSize: 5, padding: 'same', activation: 'relu' }).apply(x);
  x = tf.layers.batchNormalization().apply(x);
  x = tf.layers.maxPooling1d({ poolSize: 2 }).apply(x);
  x = tf.layers.conv1d({ filters: 128, kernelSize: 3, padding: 'same', activation: 'relu' }).apply(x);
  x = tf.layers.batchNormalization().apply(x);
  x = tf.layers.flatten().apply(x);
  x = tf.layers.dropout({ rate: 0.4 }).apply(x);            // inactive at inference
  x = tf.layers.dense({ units: 64, activation: 'relu' }).apply(x);
  const out = tf.layers.dense({ units: 8, activation: 'softmax' }).apply(x);
  return tf.model({ inputs: inp, outputs: out });
}

/**
 * Put the exported weights (Float32Array of everything concatenated, Keras order) into the model.
 * Done layer by layer: model.setWeights() in TensorFlow.js orders ALL trainable weights before ALL
 * non-trainable ones (batch-norm moving averages), which is not Keras' order.
 */
export function loadWeights(tf, model, flat, shapes) {
  let off = 0, s = 0;
  for (const layer of model.layers) {
    const n = layer.getWeights().length;
    if (!n) continue;
    const ts = [];
    for (let k = 0; k < n; k++, s++) {
      const shape = shapes[s], size = shape.reduce((a, b) => a * b, 1);
      ts.push(tf.tensor(flat.slice(off, off + size), shape)); off += size;
    }
    layer.setWeights(ts);
  }
  if (s !== shapes.length || off !== flat.length) throw new Error(`weights file does not match the model (${s}/${shapes.length} tensors, ${off}/${flat.length} numbers)`);
}

// Windows are sent to the network in fixed groups of BATCH: WebGL cost is mostly per-call overhead, so one call of 4 costs about the
// same as one call of 1, and a single fixed shape is compiled once (during warm-up) instead of stalling mid-run on a new shape.
const BATCH = 4, MAX_IN_FLIGHT = 3;

export class TalaClassifier {
  /** weightsUrl = swara_weights.bin, metaUrl = swara_meta.json (both written by notebook cell 7.8) */
  static async load(weightsUrl, metaUrl) {
    const meta = await (await fetch(metaUrl)).json();
    const flat = new Float32Array(await (await fetch(weightsUrl)).arrayBuffer());
    const model = buildModel(tf);
    loadWeights(tf, model, flat, meta.weightShapes);
    const clf = new TalaClassifier(model, meta);
    await clf.warmUp();
    return clf;
  }
  constructor(model, meta) {
    this.model = model; this.meta = meta;
    this.resampler = new FrameResampler();
    this.buffer = new WindowBuffer(meta.mean, meta.std);
    this.history = [];              // [{t, probs, lost}] kept for the decoder; probs is null until the model has answered
    this.pending = Promise.resolve();
    this.queue = []; this.inFlight = 0; this.maxInFlight = MAX_IN_FLIGHT;   // tests set Infinity (they push frames faster than real time)
    this.stats = { frames: 0, inferN: 0, inferMs: 0, inferMax: 0, dropped: 0 };   // for the console debug line: how fast is this device?
  }
  reset() { this.resampler.reset(); this.buffer.reset(); this.history = []; this.queue = []; this.inFlight = 0; this.pending = Promise.resolve(); }

  /**
   * Run the network once on dummy input, for the batch sizes a live frame produces. The first call on a GPU backend
   * compiles shaders and can freeze the page for seconds; do it while the "loading" message is still showing.
   */
  async warmUp() {
    await tf.ready();
    for (let n = 1; n <= BATCH; n++) {
      const x = tf.zeros([n, WIN, N_FEATURES]);
      const y = this.model.predict(x);
      await y.data();
      x.dispose(); y.dispose();
    }
  }

  /** Class probabilities for one standardised window (Float32Array(45*68)). Blocking; used by the tests. */
  predictWindow(window) {
    return Array.from(tf.tidy(() => this.model.predict(tf.tensor(window, [1, WIN, N_FEATURES])).dataSync()));
  }

  /**
   * Classify several windows with ONE call and read the result back asynchronously, so the camera loop is never blocked
   * waiting for the GPU. Fills in `entries[i].probs` when the answer arrives (a few ms later).
   */
  _infer(entries, windows) {
    if (this.inFlight >= this.maxInFlight) { this.stats.dropped += entries.length; return; }   // device can't keep up: skip, don't snowball
    this.inFlight++;
    const t0 = performance.now(), k = this.meta.classes.length, size = WIN * N_FEATURES;
    const flat = new Float32Array(windows.length * size);
    windows.forEach((w, i) => flat.set(w, i * size));
    const out = tf.tidy(() => this.model.predict(tf.tensor(flat, [windows.length, WIN, N_FEATURES])));
    const job = out.data().then(arr => {
      entries.forEach((f, i) => { f.probs = Array.from(arr.subarray(i * k, (i + 1) * k)); });
      out.dispose(); this.inFlight--;
      const dt = performance.now() - t0, st = this.stats;
      st.inferN++; st.inferMs += dt; if (dt > st.inferMax) st.inferMax = dt;
    });
    this.pending = this.pending.then(() => job);
  }

  /** Resolves when every window pushed so far has its probabilities. */
  flush() {
    if (this.queue.length) { const grp = this.queue.splice(0); this._infer(grp.map(g => g.f), grp.map(g => g.w)); }
    return this.pending;
  }

  /** Feed one raw MediaPipe frame (tMs from performance.now(), lm = 21 points or null). Returns the new prediction frames. */
  push(tMs, lm, keepSeconds = 12) {
    const fresh = [];
    this.stats.frames++;
    for (const g of this.resampler.push(tMs, lm)) {
      for (const w of this.buffer.push(g)) {
        const f = { t: w.t, probs: null, lost: w.lost };
        this.history.push(f); fresh.push(f); this.queue.push({ f, w: w.window });
      }
    }
    while (this.queue.length >= BATCH) {
      const grp = this.queue.splice(0, BATCH);
      this._infer(grp.map(g => g.f), grp.map(g => g.w));
    }
    const cut = (fresh.length ? fresh[fresh.length - 1].t : 0) - keepSeconds;
    while (this.history.length && this.history[0].t < cut) this.history.shift();
    return fresh;
  }

  /** Events in the recent history. bpm = exercise tempo (needed for the refractory gap). Windows still waiting for the model are skipped. */
  events(bpm) { return decodeEvents(this.history.filter(f => f.probs), bpm, this.meta.detector); }
}
