// Multi Subtitles: compares your voice with the speaker's in Shadowing (used by practice.js).
// Plain numbers in, numbers out: nothing here touches the page or plays sound.
//  - analyse(): every 10 ms, the loudness, the zero crossings and the pitch of a stretch of sound.
//    The pitch line is cleaned: octave slips are moved back, clicks dropped, short gaps (consonants)
//    joined, and it is given in semitones around the speaker's own middle, so a low and a high
//    voice can be compared.
//  - compare(): lines the two recordings up syllable by syllable (dynamic time warping on loudness
//    and zero crossings), scores how closely your melody follows the speaker's, and finds where you
//    paused or slowed down, with the words that are probably there.
'use strict';

var MSVoice = (() => {
  const median = a => {
    if (!a.length) return null;
    const s = Float64Array.from(a).sort();
    return s[s.length >> 1];
  };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  // ---------------------------------------------------------------- one recording
  // x: samples, rate: sample rate, a..b: seconds to look at.
  function analyse(x, rate, a, b) {
    const step = Math.max(1, Math.round(rate / 12000)), sr = rate / step;
    const i0 = Math.max(0, Math.floor(a * rate)), i1 = Math.min(x.length, Math.floor(b * rate));
    const n = Math.max(0, Math.floor((i1 - i0) / step));
    const y = new Float32Array(n);
    for (let k = 0; k < n; k++) { let t = 0; for (let j = 0; j < step; j++) t += x[i0 + k * step + j]; y[k] = t / step; }
    const win = Math.round(sr * 0.04), hop = Math.round(sr * 0.01);
    const minLag = Math.floor(sr / 400), maxLag = Math.ceil(sr / 70);
    const N = n >= win ? Math.floor((n - win) / hop) + 1 : 0;
    const en = new Float32Array(N), le = new Float32Array(N), zc = new Float32Array(N);
    let maxE = 0;
    for (let k = 0; k < N; k++) {
      const s0 = k * hop;
      let e = 0, z = 0;
      for (let i = 0; i < win; i++) {
        const v = y[s0 + i];
        e += v * v;
        if (i && (v >= 0) !== (y[s0 + i - 1] >= 0)) z++;
      }
      en[k] = e;
      le[k] = Math.log(e / win + 1e-10);
      zc[k] = z / win;
      if (e > maxE) maxE = e;
    }
    const hz = new Array(N).fill(null);
    const r = new Float32Array(maxLag + 2);
    for (let k = 0; k < N; k++) {
      const s0 = k * hop, e0 = en[k];
      if (s0 + win + maxLag + 1 > n || !(e0 > maxE * 0.03) || e0 < 1e-6) continue;
      let best = 0;
      for (let lag = minLag; lag <= maxLag + 1; lag++) {
        let c = 0, e1 = 0;
        for (let i = 0; i < win; i++) { const v = y[s0 + i + lag]; c += y[s0 + i] * v; e1 += v * v; }
        r[lag] = c / Math.sqrt(e0 * e1 + 1e-12);
        if (lag <= maxLag && r[lag] > best) best = r[lag];
      }
      if (best < 0.6) continue;
      // The first strong peak, not a multiple of it (which would read an octave too low).
      for (let lag = minLag + 1; lag <= maxLag; lag++) {
        if (r[lag] >= best * 0.9 && r[lag] >= r[lag - 1] && r[lag] >= r[lag + 1]) { hz[k] = sr / lag; break; }
      }
    }
    return { t0: a + win / 2 / sr, hop: hop / sr, n: N, le, zc, st: semitones(hz) };
  }

  // Hz -> a clean line in semitones around the middle of this voice (null where there is no voice).
  function semitones(hz) {
    const voiced = hz.filter(Boolean);
    if (voiced.length < 8) return null;
    const med = median(voiced);
    const raw = hz.map(f => (f ? 12 * Math.log2(f / med) : null));
    // Octave slips: a frame an octave away from its neighbours is moved back; what still jumps is dropped.
    let st = raw.map((v, k) => {
      if (v == null) return null;
      const near = [];
      for (let j = Math.max(0, k - 15); j <= Math.min(raw.length - 1, k + 15); j++) if (j !== k && raw[j] != null) near.push(raw[j]);
      if (near.length < 3) return v;
      const m = median(near);
      if (Math.abs(v - m) <= 5) return v;
      let w = v; // an octave off: moved back only if that lands it next to its neighbours
      while (w - m > 7) w -= 12;
      while (m - w > 7) w += 12;
      return Math.abs(w - m) <= 3 ? w : null;
    });
    // Voiced bits shorter than 50 ms are clicks or breath.
    for (let k = 0; k < st.length;) {
      if (st[k] == null) { k++; continue; }
      let e = k;
      while (e + 1 < st.length && st[e + 1] != null) e++;
      if (e - k + 1 < 5) for (let j = k; j <= e; j++) st[j] = null;
      k = e + 1;
    }
    // Median of 5, then join gaps of up to 120 ms (consonants) so a phrase reads as one line.
    st = st.map((v, k) => {
      if (v == null) return null;
      const w = [];
      for (let j = k - 2; j <= k + 2; j++) if (st[j] != null) w.push(st[j]);
      return median(w);
    });
    let last = -1;
    for (let k = 0; k < st.length; k++) {
      if (st[k] == null) continue;
      if (last >= 0 && k - last > 1 && k - last <= 13) {
        for (let j = last + 1; j < k; j++) st[j] = st[last] + (st[k] - st[last]) * (j - last) / (k - last);
      }
      last = k;
    }
    const left = st.filter(v => v != null);
    if (left.length < 8) return null;
    const mid = median(left);
    return st.map(v => (v == null ? null : clamp(v - mid, -12, 12)));
  }

  // ---------------------------------------------------------------- lining up two recordings
  function zs(arr) {
    let m = 0, s = 0;
    for (const v of arr) m += v;
    m /= arr.length || 1;
    for (const v of arr) s += (v - m) * (v - m);
    s = Math.sqrt(s / (arr.length || 1)) || 1;
    return Float32Array.from(arr, v => (v - m) / s);
  }
  function feats(A) {
    const e = zs(A.le), c = zs(A.zc);
    const d = Float32Array.from(e, (v, k) => (e[Math.min(A.n - 1, k + 2)] - e[Math.max(0, k - 2)]) / 2);
    return { e, c, d, n: A.n };
  }

  // Dynamic time warping. Returns, for each frame i of P, the frames lo[i]..hi[i] of Q it matches,
  // and for each frame j of Q the first frame of P it matches (iOf).
  // Long clips are lined up on every 2nd (3rd…) frame, then spread back, to keep it quick.
  function align(P, Q) {
    let f = 1;
    while ((P.n / f) * (Q.n / f) > 4e6) f++;
    if (f === 1) return alignFrames(P, Q);
    const thin = A => {
      const keep = Math.ceil(A.n / f), pickF = arr => Float32Array.from({ length: keep }, (_, k) => arr[k * f]);
      return { e: pickF(A.e), c: pickF(A.c), d: pickF(A.d), n: keep };
    };
    const t = alignFrames(thin(P), thin(Q));
    if (!t) return null;
    const n = P.n, m = Q.n, tn = t.lo.length, tm = t.iOf.length;
    const lo = new Int32Array(n), hi = new Int32Array(n), iOf = new Int32Array(m);
    for (let i = 0; i < n; i++) {
      const k = Math.min(tn - 1, Math.floor(i / f));
      lo[i] = Math.min(m - 1, t.lo[k] * f);
      hi[i] = Math.min(m - 1, t.hi[k] * f + f - 1);
    }
    for (let j = 0; j < m; j++) iOf[j] = Math.min(n - 1, t.iOf[Math.min(tm - 1, Math.floor(j / f))] * f);
    return { lo, hi, iOf };
  }
  function alignFrames(P, Q) {
    const n = P.n, m = Q.n;
    if (n < 2 || m < 2) return null;
    const band = Math.max(40, Math.round(0.35 * Math.max(n, m)));
    const D = new Float32Array(n * m).fill(Infinity);
    const step = new Uint8Array(n * m); // 0 diagonal, 1 from i-1, 2 from j-1
    for (let i = 0; i < n; i++) {
      const cj = i * (m - 1) / (n - 1);
      const j0 = Math.max(0, Math.floor(cj - band)), j1 = Math.min(m - 1, Math.ceil(cj + band));
      for (let j = j0; j <= j1; j++) {
        const a = P.e[i] - Q.e[j], b = P.c[i] - Q.c[j], c = P.d[i] - Q.d[j];
        const d = a * a + 0.5 * b * b + 0.5 * c * c;
        if (i === 0 && j === 0) { D[0] = d; continue; }
        let best = Infinity, s = 0;
        if (i > 0 && j > 0 && D[(i - 1) * m + j - 1] + 2 * d < best) { best = D[(i - 1) * m + j - 1] + 2 * d; s = 0; }
        if (i > 0 && D[(i - 1) * m + j] + d < best) { best = D[(i - 1) * m + j] + d; s = 1; }
        if (j > 0 && D[i * m + j - 1] + d < best) { best = D[i * m + j - 1] + d; s = 2; }
        D[i * m + j] = best;
        step[i * m + j] = s;
      }
    }
    if (!Number.isFinite(D[n * m - 1])) return null;
    const lo = new Int32Array(n).fill(m), hi = new Int32Array(n).fill(-1), iOf = new Int32Array(m).fill(n);
    let i = n - 1, j = m - 1;
    for (;;) {
      if (j < lo[i]) lo[i] = j;
      if (j > hi[i]) hi[i] = j;
      if (i < iOf[j]) iOf[j] = i;
      if (i === 0 && j === 0) break;
      const s = step[i * m + j];
      if (s === 0) { i--; j--; } else if (s === 1) i--; else j--;
    }
    return { lo, hi, iOf };
  }

  // Frames that are speech: within 20 dB of the loud part.
  function speechFlags(A) {
    const s = Float64Array.from(A.le).sort();
    const ref = s[Math.floor(s.length * 0.95)];
    return Array.from(A.le, v => v > ref - 4.6);
  }

  // Which word of the sentence is probably at frame i of the speaker: the letters of the words are
  // spread over the speaker's speech frames, pauses skipped. Approximate, so it is shown as "near".
  function wordMap(O, So, words) {
    if (!words || !words.length) return null;
    const cum = new Float32Array(O.n);
    let c = 0;
    for (let i = 0; i < O.n; i++) { if (So[i]) c++; cum[i] = c; }
    const total = c || 1;
    const lens = words.map(w => Math.max(1, w.replace(/['’]/g, '').length));
    const ends = [];
    let L = 0;
    for (const l of lens) { L += l; ends.push(L); }
    const pos = i => cum[clamp(i, 0, O.n - 1)] / total * L;
    return {
      at(i) { const p = pos(i); const k = ends.findIndex(e => e >= p); return k < 0 ? words.length - 1 : k; },
      gap(i) { // the word boundary closest to frame i: [word before, word after]
        if (words.length < 2) return [0, 0];
        const p = pos(i);
        let k = 0;
        for (let b = 1; b < words.length - 1; b++) if (Math.abs(ends[b] - p) < Math.abs(ends[k] - p)) k = b;
        return [k, k + 1];
      }
    };
  }

  // O: the speaker (analyse()), U: you, words: the sentence's words.
  // Returns { melody: 0..1 or null, u: your pitch line on the speaker's timeline, spots: [...] }.
  // Each spot: { kind: 'pause' | 'slow', words: [...], uFrom, uTo (seconds in your recording),
  // oFrom, oTo (seconds in the speaker's), and extra / oLen (pause) or ratio (slow) }.
  function compare(O, U, words) {
    const out = { melody: null, u: null, spots: [] };
    if (!O || !U || O.n < 10 || U.n < 10) return out;
    const map = align(feats(O), feats(U));
    if (!map) return out;
    const { lo, hi, iOf } = map;

    // Melody: your pitch moved onto the speaker's timeline, then compared shape by shape.
    if (O.st && U.st) {
      const u = new Array(O.n).fill(null);
      for (let i = 0; i < O.n; i++) {
        const vals = [];
        for (let j = lo[i]; j <= hi[i]; j++) if (U.st[j] != null) vals.push(U.st[j]);
        if (vals.length) u[i] = median(vals);
      }
      const both = [];
      let oVoiced = 0;
      for (let i = 0; i < O.n; i++) { if (O.st[i] != null) { oVoiced++; if (u[i] != null) both.push(i); } }
      if (both.length >= 15) {
        const off = median(both.map(i => O.st[i] - u[i]));
        let sum = 0;
        for (const i of both) sum += Math.abs(O.st[i] - u[i] - off);
        const mad = sum / both.length, cover = both.length / oVoiced;
        // Two parts: how far apart the lines are (1 semitone on average costs 20%), and whether they
        // rise and fall together (correlation). A flat or upside-down melody then scores low even when
        // it stays near the middle. When the speaker's own melody is nearly flat, only distance counts.
        const near = clamp(1 - mad / 5, 0, 1);
        const mo = both.reduce((t, i) => t + O.st[i], 0) / both.length, mu = both.reduce((t, i) => t + u[i], 0) / both.length;
        let so = 0, su = 0, cov = 0;
        for (const i of both) { const p = O.st[i] - mo, q = u[i] - mu; so += p * p; su += q * q; cov += p * q; }
        const sdo = Math.sqrt(so / both.length);
        const corr = so && su ? cov / Math.sqrt(so * su) : 0;
        const shape = sdo < 1 ? near : 0.5 * near + 0.5 * Math.max(0, corr);
        out.melody = shape * Math.min(1, cover / 0.7);
        out.corr = corr;
        out.mad = mad;
        out.cover = cover;
        out.u = u.map(v => (v == null ? null : clamp(v + off, -12, 12)));
      } else {
        out.u = u;
      }
    }

    const So = speechFlags(O), Su = speechFlags(U);
    const wm = wordMap(O, So, words);
    const tO = i => O.t0 + i * O.hop, tU = j => U.t0 + j * U.hop;
    const pick = (a, b) => (wm && words ? words.slice(a, b + 1).slice(0, 4) : []);

    // Pauses you made that the speaker doesn't (or makes much shorter).
    for (let j = 0; j < U.n;) {
      if (Su[j]) { j++; continue; }
      let e = j;
      while (e + 1 < U.n && !Su[e + 1]) e++;
      const len = (e - j + 1) * U.hop;
      if (j > 0 && e < U.n - 1 && len >= 0.25) { // quiet at the very start or end is not a pause
        const i = iOf[(j + e) >> 1];
        let oLen = 0;
        if (!So[i]) {
          let s = i, f = i;
          while (s > 0 && !So[s - 1]) s--;
          while (f < O.n - 1 && !So[f + 1]) f++;
          oLen = (f - s + 1) * O.hop;
        }
        const extra = len - oLen;
        if (extra >= 0.3) {
          const g = wm ? wm.gap(i) : null;
          out.spots.push({ kind: 'pause', extra, len, oLen, words: g ? pick(g[0], g[1]) : [], uFrom: tU(j), uTo: tU(e), oFrom: tO(i), oTo: tO(i) });
        }
      }
      j = e + 1;
    }

    // The slowest half second of the speaker's speech: how long your speech took for it (pauses left out).
    const W = Math.round(0.5 / O.hop);
    let best = null;
    for (let s = 0; s + W <= O.n; s += 5) {
      const e = s + W - 1;
      let of = 0, uf = 0;
      for (let i = s; i <= e; i++) if (So[i]) of++;
      if (of < W * 0.5) continue;
      for (let j = lo[s]; j <= hi[e]; j++) if (Su[j]) uf++;
      const ratio = (uf * U.hop) / (of * O.hop);
      if (!best || ratio > best.ratio) best = { ratio, s, e };
    }
    if (best && best.ratio >= 1.5) {
      out.spots.push({
        kind: 'slow', ratio: best.ratio,
        words: wm ? pick(wm.at(best.s), wm.at(best.e)) : [],
        uFrom: tU(lo[best.s]), uTo: tU(hi[best.e]), oFrom: tO(best.s), oTo: tO(best.e)
      });
    }
    out.spots.sort((p, q) => (p.kind === q.kind ? (q.extra || 0) - (p.extra || 0) : p.kind === 'pause' ? -1 : 1));
    return out;
  }

  return { analyse, compare, _semitones: semitones };
})();
