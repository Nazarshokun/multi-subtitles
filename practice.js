// Multi Subtitles: practice modes on the clips page, for the clips currently shown.
//  - Dictation: hear a clip, type what you heard (the whole sentence, or only the gaps), then see
//    each word marked right, nearly right (accent, apostrophe or a small slip) or missed.
//  - Shadowing: hear a clip, repeat it into the microphone, then play the original and your version
//    one after the other and compare their shapes. Your recordings stay in this page only.
// Uses the clips page's helpers (clips.js): $, el, shown, urlOf, stopPlaying, render.
/* global $, el, shown, urlOf, stopPlaying, render, MSClips, msReadWav, msWav */
'use strict';

const Practice = (() => {
  const box = $('practice');
  const player = new Audio();
  let S = null;     // session: { mode, order, i, scores, cur, mine, rec, showText }
  let mic = null;   // microphone stream, kept while shadowing
  let actx = null;  // for decoding your recordings and the beep

  // ---------------------------------------------------------------- words and comparison
  const clean = t => String(t || '')
    .replace(/\[[^\]]*\]|♪/g, ' ')
    .replace(/^\s*[-–—]\s*/gm, '')
    .replace(/\s+/g, ' ').trim();
  // "l'estate" -> "l'", "estate": typing "l estate" or "lestate" then still mostly matches.
  const words = t => clean(t).match(/[\p{L}\p{N}]+['’]?/gu) || [];
  const strict = w => w.toLowerCase().replace(/’/g, "'");
  const loose = w => strict(w).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/'/g, '');

  function lev(a, b) {
    const d = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      let prev = d[0];
      d[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const t = d[j];
        d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = t;
      }
    }
    return d[b.length];
  }

  // Aligns what was typed with the sentence (longest common subsequence on the words).
  // Each op: ok | close (accent/apostrophe/small slip) | wrong (another word) | miss | extra.
  function compare(target, typed, o = {}) {
    const A = words(target), B = words(typed);
    const a = A.map(loose), b = B.map(loose);
    const n = a.length, m = b.length;
    const L = Array.from({ length: n + 1 }, () => new Int16Array(m + 1));
    // "lestate" or "ce" typed for "l'" + "estate" or "c'" + "è": one typed word covering an elided pair.
    const pair = (i, j) => i + 1 < n && /'|’/.test(A[i]) && a[i] + a[i + 1] === b[j];
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
        if (pair(i, j)) L[i][j] = Math.max(L[i][j], L[i + 2][j + 1] + 2);
      }
    }
    const ops = [];
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && pair(i, j) && L[i][j] === L[i + 2][j + 1] + 2) {
        ops.push({ t: A[i], y: B[j], k: 'close', acc: true }, { t: A[i + 1], y: B[j], k: strict(A[i + 1]) === loose(A[i + 1]) ? 'ok' : 'close', acc: true });
        i += 2; j++;
      } else if (i < n && j < m && a[i] === b[j]) { ops.push({ t: A[i], y: B[j], k: strict(A[i]) === strict(B[j]) ? 'ok' : 'close', acc: true }); i++; j++; }
      else if (j < m && (i === n || L[i][j + 1] >= L[i + 1][j])) { ops.push({ y: B[j], k: 'extra' }); j++; }
      else { ops.push({ t: A[i], k: 'miss' }); i++; }
    }
    // A missed word next to an extra typed word is one word heard wrong (or a spelling slip).
    const out = [];
    for (let k = 0; k < ops.length; k++) {
      const o = ops[k], nx = ops[k + 1];
      if (nx && ((o.k === 'miss' && nx.k === 'extra') || (o.k === 'extra' && nx.k === 'miss'))) {
        const t = o.k === 'miss' ? o.t : nx.t, y = o.k === 'extra' ? o.y : nx.y;
        const close = lev(loose(t), loose(y)) <= Math.max(1, Math.floor(loose(t).length / 4));
        out.push({ t, y, k: close ? 'close' : 'wrong' });
        k++;
        continue;
      }
      out.push(o);
    }
    // "Ignore accents": a word that differs only by an accent or apostrophe counts as right.
    if (o.accents) for (const x of out) if (x.k === 'close' && x.acc) x.k = 'ok';
    const right = out.filter(x => x.k === 'ok').length;
    const close = out.filter(x => x.k === 'close').length;
    return { ops: out, right, close, total: n, score: n ? (right + close * 0.5) / n : 1 };
  }

  function diffView(ops) {
    const d = el('div', 'diff');
    for (const o of ops) {
      if (o.k === 'extra') {
        const s = el('s', 'w extra', o.y);
        s.title = 'Not in the sentence';
        d.append(s);
      } else if (o.k === 'wrong') {
        const s = el('span', 'w wrong');
        s.title = `You typed “${o.y}”`;
        s.append(el('s', 'typed', o.y), ' ', o.t);
        d.append(s);
      } else {
        const s = el('span', 'w ' + o.k, o.t);
        if (o.k === 'close') s.title = `You typed “${o.y}”`;
        if (o.k === 'miss') s.title = 'Missed';
        d.append(s);
      }
      if (!/['’]$/.test(o.t || o.y || '')) d.append(' '); // keep "l'estate" together
    }
    return d;
  }

  // ---------------------------------------------------------------- sound
  function stopSound() {
    player.pause();
    if (player.onended) player.onended();
  }

  function play(c, rate = 1) { return playUrl(urlOf(c), rate); }

  let playSeq = 0; // goes up with every new sound, so a sequence can tell it was interrupted
  function playUrl(url, rate = 1, from = 0) {
    stopSound();
    playSeq++;
    return new Promise(resolve => {
      const done = () => { player.onended = player.onerror = null; resolve(); };
      player.onended = player.onerror = done;
      if (player.src !== url) player.src = url;
      player.currentTime = Math.max(0, from);
      player.defaultPlaybackRate = player.playbackRate = rate;
      player.preservesPitch = true;
      player.play().catch(done);
    });
  }

  function ctx() {
    if (!actx) actx = new AudioContext();
    if (actx.state === 'suspended') actx.resume();
    return actx;
  }

  // Your take plays through the same <audio> element as the original, as a WAV of the part with
  // speech. (An AudioContext can stay tied to the output that was in use before the microphone
  // opened, e.g. AirPods switching mode, and then plays nothing.)
  function playMine() {
    const m = S && S.mine;
    return m ? playUrl(m.url) : Promise.resolve();
  }
  function forgetMine() {
    if (S && S.mine) { URL.revokeObjectURL(S.mine.url); S.mine = null; }
  }

  function beep() {
    const c = ctx(), o = c.createOscillator(), g = c.createGain();
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.12, c.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, c.currentTime + 0.15);
    o.connect(g).connect(c.destination);
    o.start();
    o.stop(c.currentTime + 0.16);
    return new Promise(r => setTimeout(r, 200));
  }

  // Nothing plays while you speak, so echo cancellation is not needed. It is off on purpose: on
  // macOS it routes the microphone through the system's voice processing, which on some Macs
  // delivers silence.
  const MIC_KEY = 'msPracticeMic';
  let meter = null; // { src, an, buf }: live level of the microphone
  // The chosen microphone is required ("exact"): with only a preference Chrome quietly falls back
  // to the built-in one when, say, an iPhone microphone takes a moment to connect.
  // One request at a time: opening the page and pressing Enter at once must not open two
  // microphones (the second would stay on after closing).
  let micP = null;
  function getMic() {
    if (mic && mic.active) return Promise.resolve(mic);
    if (!micP) micP = openMic().finally(() => { micP = null; });
    return micP;
  }
  async function openMic() {
    const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: true };
    const id = localStorage.getItem(MIC_KEY);
    try {
      try {
        mic = await navigator.mediaDevices.getUserMedia({ audio: id ? { ...audio, deviceId: { exact: id } } : audio });
      } catch (e) {
        if (!id || e.name === 'NotAllowedError') throw e;
        localStorage.removeItem(MIC_KEY);
        mic = await navigator.mediaDevices.getUserMedia({ audio });
        say(`The chosen microphone did not open (${e.name}), so the default one is used. Pick it again once it is connected.`);
      }
    } catch (e) {
      say('Chrome did not allow the microphone. Click the microphone or lock icon in the address bar, allow it, then try again.');
      return null;
    }
    if (!S || S.mode !== 'shadowing') { dropMic(); return null; } // closed while Chrome was asking
    if (meter) meter.src.disconnect();
    const c = ctx(), src = c.createMediaStreamSource(mic), an = c.createAnalyser();
    an.fftSize = 1024;
    src.connect(an);
    meter = { src, an, buf: new Float32Array(an.fftSize) };
    return mic;
  }
  function micLevel() {
    if (!meter) return 0;
    meter.an.getFloatTimeDomainData(meter.buf);
    let m = 0;
    for (let i = 0; i < meter.buf.length; i++) m = Math.max(m, Math.abs(meter.buf[i]));
    return m;
  }
  function dropMic() {
    if (meter) { meter.src.disconnect(); meter = null; }
    if (mic) { mic.getTracks().forEach(t => t.stop()); mic = null; }
  }
  async function fillMics(sel) {
    const list = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput' && d.deviceId);
    const tr = mic && mic.getAudioTracks()[0];
    const cur = tr ? tr.getSettings().deviceId : '';
    sel.textContent = '';
    for (const d of list) {
      const o = el('option', '', d.label || 'Microphone');
      o.value = d.deviceId;
      o.selected = d.deviceId === cur;
      sel.append(o);
    }
  }
  const SILENT_HELP = 'Is the Mac\'s lid closed? Its built-in microphone is off then: pick another microphone above. ' +
    'Otherwise check System Settings → Privacy & Security → Microphone (Google Chrome must be on) and System Settings → Sound → Input.';

  function record(stream, maxSec) {
    return new Promise(resolve => {
      const parts = [];
      const rec = new MediaRecorder(stream);
      const timer = setTimeout(() => { if (rec.state !== 'inactive') rec.stop(); }, maxSec * 1000);
      rec.ondataavailable = e => { if (e.data.size) parts.push(e.data); };
      rec.onstop = () => {
        clearTimeout(timer);
        if (S && S.rec === rec) S.rec = null;
        resolve(new Blob(parts, { type: rec.mimeType }));
      };
      S.rec = rec;
      rec.start();
    });
  }
  function stopRec() { if (S && S.rec && S.rec.state !== 'inactive') S.rec.stop(); }

  // Where speech starts and ends in a recording (skips the silence before and after).
  // The first 0.25 s is skipped: the click of the microphone opening and the end of the beep.
  const SKIP = 0.25;
  function speechSpan(x, rate, skip = SKIP) {
    const s0 = Math.min(x.length - 1, Math.floor(skip * rate));
    let peak = 0;
    for (let i = s0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
    const th = Math.max(0.015, peak * 0.12);
    let f = s0, l = x.length - 1;
    while (f < x.length && Math.abs(x[f]) < th) f++;
    while (l > f && Math.abs(x[l]) < th) l--;
    if (f >= l) return { a: s0 / rate, b: x.length / rate, peak };
    return { a: Math.max(s0 / rate, f / rate - 0.12), b: Math.min(x.length / rate, l / rate + 0.2), peak };
  }

  // Draws x[a..b] (seconds) so that `secs` seconds fill the canvas: both waves share one time scale.
  function drawWave(canvas, x, rate, a, b, secs, color) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.width = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const h = canvas.height = Math.max(1, Math.round(canvas.clientHeight * dpr));
    const g = canvas.getContext('2d');
    g.clearRect(0, 0, w, h);
    if (!x) return;
    const cols = Math.min(w, Math.round(w * (b - a) / secs));
    const per = Math.max(1, Math.floor((b - a) * rate / Math.max(1, cols)));
    let peak = 1e-4;
    const v = new Float32Array(cols);
    for (let c = 0; c < cols; c++) {
      const s0 = Math.floor(a * rate) + c * per;
      let m = 0;
      for (let i = s0; i < s0 + per && i < x.length; i++) m = Math.max(m, Math.abs(x[i]));
      v[c] = m;
      peak = Math.max(peak, m);
    }
    g.fillStyle = color;
    for (let c = 0; c < cols; c++) {
      const y = Math.max(1, (v[c] / peak) * h * 0.46);
      g.fillRect(c, h / 2 - y, 1, y * 2);
    }
  }

  // ---------------------------------------------------------------- page
  const btn = (label, title, fn, cls) => {
    const b = el('button', cls || '', label);
    b.type = 'button';
    if (title) b.title = title;
    b.onclick = fn;
    return b;
  };
  let msgEl = null;
  const say = t => { if (msgEl) msgEl.textContent = t; };

  function open(mode) {
    stopPlaying();
    let order = shown().slice();
    if (!order.length) return;
    if (mode === 'dictation' && opts.weak) {
      order.sort(weakFirst);
    } else if ($('shuffle').checked) {
      for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    } else {
      order.sort((a, b) => (a.title || '').localeCompare(b.title || '') || a.vtStart - b.vtStart);
    }
    S = { mode, order, i: 0, scores: [], showText: true, seed: Math.floor(Math.random() * 1e6) };
    document.body.classList.add('practicing');
    box.hidden = false;
    show();
  }

  function close() {
    stopRec();
    stopSound();
    forgetMine();
    dropMic();
    S = null;
    box.hidden = true;
    box.textContent = '';
    document.body.classList.remove('practicing');
    render();
  }

  function go(i) {
    stopRec();
    stopSound();
    S.i = i;
    show();
  }

  function show() {
    box.textContent = '';
    const inner = el('div', 'pin');
    const head = el('div', 'phead');
    const title = S.mode === 'dictation' ? 'Dictation' : 'Shadowing';
    head.append(el('h1', '', title));
    if (S.i < S.order.length) head.append(el('span', 'muted', `${S.i + 1} of ${S.order.length}`));
    head.append(btn('× Close', 'Back to the clips (Esc)', close));
    inner.append(head);
    if (S.i >= S.order.length) inner.append(summary());
    else inner.append(S.mode === 'dictation' ? dictation(S.order[S.i]) : shadowing(S.order[S.i]));
    box.append(inner);
    box.scrollTop = 0;
    // Take focus off the page behind (the button that opened this would catch Enter).
    const f = box.querySelector('textarea, .cloze input');
    if (f) f.focus();
    else { box.tabIndex = -1; box.focus({ preventScroll: true }); }
  }

  // ---------------------------------------------------------------- dictation
  // Options, kept between visits.
  const OPT_KEY = 'msDictation';
  const opts = (() => {
    const d = { gaps: false, clue: false, accents: false, weak: false, autoplay: 1 };
    try { return Object.assign(d, JSON.parse(localStorage.getItem(OPT_KEY) || '{}')); } catch (e) { return d; }
  })();
  const saveOpts = () => localStorage.setItem(OPT_KEY, JSON.stringify(opts));
  const bestOf = c => (c.dict ? c.dict.best : -1); // never practised first
  const weakFirst = (a, b) => bestOf(a) - bestOf(b) || (a.title || '').localeCompare(b.title || '') || a.vtStart - b.vtStart;

  function hash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  // Which words become gaps: about a third, longer words first; the same while this round lasts.
  function gapSet(c, ws) {
    const cand = ws.map((w, i) => ({ i, n: loose(w).length, r: hash(`${c.id}:${S.seed}:${i}`) })).filter(x => x.n >= 2);
    cand.sort((a, b) => (b.n >= 4) - (a.n >= 4) || a.r - b.r);
    const k = Math.max(1, Math.round(ws.length / 3));
    return new Set(cand.slice(0, k).map(x => x.i));
  }

  // Grades one typed word against one word of the sentence.
  function gradeWord(t, y) {
    if (!y.trim()) return 'miss';
    const ys = words(y).join('');
    if (strict(t) === strict(ys)) return 'ok';
    if (loose(t) === loose(ys)) return opts.accents ? 'ok' : 'close';
    return lev(loose(t), loose(ys)) <= Math.max(1, Math.floor(loose(t).length / 4)) ? 'close' : 'wrong';
  }

  // Accented letters of the language being practised, taken from the clips' own text.
  function accentLetters() {
    const set = new Set();
    for (const c of S.order) for (const ch of clean(c.text).toLowerCase()) if (/\p{L}/u.test(ch) && ch > '\u007f') set.add(ch);
    return [...set].sort((a, b) => a.localeCompare(b)).slice(0, 16);
  }

  function optionsRow() {
    const row = el('div', 'row popts');
    const tick = (key, label, title, after) => {
      const l = el('label', 'check');
      const i = el('input');
      i.type = 'checkbox';
      i.checked = !!opts[key];
      i.onchange = () => { opts[key] = i.checked; saveOpts(); after(); };
      l.title = title;
      l.append(i, ' ' + label);
      return l;
    };
    const redo = () => show();
    const ap = el('label', '', 'Play on start ');
    const sel = el('select');
    for (const [v, t] of [[0, 'off'], [1, 'once'], [2, 'twice']]) {
      const o = el('option', '', t);
      o.value = v;
      o.selected = opts.autoplay === v;
      sel.append(o);
    }
    sel.onchange = () => { opts.autoplay = +sel.value; saveOpts(); };
    ap.append(sel);
    row.append(
      tick('gaps', 'Only the gaps', 'Easier: the sentence is shown with some words missing; type only those', redo),
      tick('clue', 'Show the translation', 'See the translation while you listen', redo),
      tick('accents', 'Ignore accents', 'A word with a missing or wrong accent or apostrophe counts as right', () => {}),
      tick('weak', 'Weakest first', 'Clips you have never done, then those with the lowest best score', () => {
        if (opts.weak) S.order = S.order.slice(0, S.i).concat(S.order.slice(S.i).sort(weakFirst));
        show();
      }),
      ap);
    return row;
  }

  function dictation(c) {
    S.cur = c;
    const view = S.view = {}; // this page of the round; loops from an earlier page stop
    S.checked = false;
    const st = { listens: 0, hints: 0, revealed: new Set(), field: null };
    const body = el('div', 'pbody');
    const target = words(c.text);
    let gaps = opts.gaps ? gapSet(c, target) : null;
    if (gaps && !gaps.size) gaps = null; // nothing long enough to blank out: type the whole sentence

    // --- sound: buttons and a wave you can click to replay from that point
    const listen = (rate = 1, from = 0) => { st.listens++; return playUrl(urlOf(c), rate, from); };
    const ctl = el('div', 'row');
    const hintB = btn('💡 Hint', 'First letters, then one word at a time (⌥H)', () => hint());
    ctl.append(
      btn('▶ Play', '⌥P', () => listen()),
      btn('🐢 0.75×', '⌥L', () => listen(0.75)),
      btn('0.5×', 'Very slow', () => listen(0.5)),
      hintB);
    const wbox = el('div', 'wavebox');
    const cv = el('canvas', 'pwave small');
    const head = el('div', 'phead-line');
    wbox.title = 'Click to replay from that point';
    wbox.append(cv, head);
    let orig = null;
    c.audio.arrayBuffer().then(buf => {
      try { orig = msReadWav(buf); } catch (e) { orig = null; }
      if (orig && S && S.cur === c) { const d = orig.x.length / orig.rate; drawWave(cv, orig.x, orig.rate, 0, d, d, '#e50914'); }
    });
    const dur = () => (orig ? orig.x.length / orig.rate : c.duration || 1);
    wbox.onclick = e => {
      const r = wbox.getBoundingClientRect();
      listen(1, Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * dur() - 0.1);
    };
    (function tick() {
      if (!S || S.view !== view) return;
      const on = !player.paused && player.src === urlOf(c);
      head.hidden = !on;
      if (on) head.style.left = Math.min(100, player.currentTime / dur() * 100) + '%';
      requestAnimationFrame(tick);
    })();

    const hintLine = el('div', 'hint');
    hintLine.hidden = true;
    const clue = el('div', 'tr', (c.translations || []).map(t => t.text).join('\n'));
    clue.hidden = !opts.clue;

    // --- where you type
    let ta = null;
    const inputs = [];
    let cloze = null;
    if (gaps) {
      cloze = el('div', 'cloze');
      const text = clean(c.text);
      let pos = 0, k = 0;
      for (const m of text.matchAll(/[\p{L}\p{N}]+['’]?/gu)) {
        cloze.append(text.slice(pos, m.index));
        if (gaps.has(k)) {
          const inp = el('input');
          inp.type = 'text';
          inp.spellcheck = false;
          inp.autocomplete = 'off';
          inp.setAttribute('autocapitalize', 'off');
          inp.dataset.k = k;
          inp.style.width = `${Math.max(3, [...m[0]].length) + 1.5}ch`;
          inp.onfocus = () => { st.field = inp; };
          inp.onkeydown = e => {
            if (e.key !== 'Enter' || e.isComposing) return;
            e.preventDefault();
            if (S.checked) return go(S.i + 1);
            const n = inputs.indexOf(inp);
            if (n < inputs.length - 1 && !e.shiftKey) inputs[n + 1].focus();
            else check();
          };
          inputs.push(inp);
          cloze.append(inp);
        } else {
          cloze.append(m[0]);
        }
        pos = m.index + m[0].length;
        k++;
      }
      cloze.append(text.slice(pos));
    } else {
      ta = el('textarea');
      ta.rows = 3;
      ta.placeholder = 'Type what you hear, then press Enter';
      ta.spellcheck = false;
      ta.setAttribute('autocorrect', 'off');
      ta.setAttribute('autocapitalize', 'off');
      ta.onfocus = () => { st.field = ta; };
      ta.onkeydown = e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!S.checked) check(); else go(S.i + 1); }
      };
    }

    // --- accent keys (they type into the field you were in)
    const keys = el('div', 'accents');
    for (const ch of accentLetters()) {
      const b = btn(ch, `Type ${ch}`, () => {
        const f = st.field || ta || inputs[0];
        if (!f || f.readOnly) return;
        f.focus();
        f.setRangeText(ch, f.selectionStart, f.selectionEnd, 'end');
      });
      b.onmousedown = e => e.preventDefault(); // keep the cursor where it was
      keys.append(b);
    }

    // --- hints: first the shape of every word, then one word at a time
    function shape() {
      return target.map((w, i) => {
        if (gaps && !gaps.has(i)) return w;
        if (st.revealed.has(i)) return w;
        const ch = [...w];
        return ch[0] + '·'.repeat(Math.max(0, ch.length - 1));
      }).join(' ');
    }
    function hint() {
      if (S.checked) return;
      if (hintLine.hidden) { hintLine.hidden = false; hintLine.textContent = shape(); st.hints++; return; }
      // Reveal the first word you don't have yet.
      let next = -1;
      if (gaps) {
        const inp = inputs.find(x => !x.readOnly && gradeWord(target[+x.dataset.k], x.value) !== 'ok');
        if (inp) { next = +inp.dataset.k; inp.value = target[next]; inp.readOnly = true; inp.classList.add('given'); }
      } else {
        const r = compare(c.text, ta.value);
        let i = 0;
        for (const o of r.ops) {
          if (o.k === 'extra') continue;
          if (o.k !== 'ok' && o.k !== 'close' && !st.revealed.has(i)) { next = i; break; }
          i++;
        }
      }
      if (next < 0) { hintLine.textContent = shape() + '   (you have every word)'; return; }
      st.revealed.add(next);
      st.hints++;
      hintLine.textContent = shape();
      if (gaps) { const f = inputs.find(x => !x.readOnly); if (f) f.focus(); } else ta.focus();
    }

    // --- checking
    const result = el('div', 'result');
    const acts = el('div', 'row');
    const checkB = btn('Check', 'Enter', () => check(), 'primary');
    const giveUp = btn("I don't know", 'Show the sentence', () => check(true));
    const retryB = btn('↻ Try again', 'Same clip, a clean page (⌥R)', () => go(S.i));
    const nextB = btn('Next →', 'Enter', () => go(S.i + 1), 'primary');
    retryB.hidden = nextB.hidden = true;
    const back = btn('← Previous', '', () => go(S.i - 1));
    back.disabled = S.i === 0;
    const skip = btn('Skip', 'Go to the next clip without checking', () => go(S.i + 1));
    acts.append(back, checkB, giveUp, skip, retryB, nextB);

    function check(gaveUp) {
      if (S.checked) return;
      S.checked = true;
      let score, line, diffEl, missed;
      if (gaps) {
        const marks = inputs.map(inp => {
          const t = target[+inp.dataset.k];
          const k = inp.classList.contains('given') ? 'given' : gradeWord(t, gaveUp ? '' : inp.value);
          return { inp, t, y: inp.value, k };
        });
        const right = marks.filter(m => m.k === 'ok').length, close = marks.filter(m => m.k === 'close').length;
        score = marks.length ? (right + close * 0.5) / marks.length : 1;
        missed = marks.filter(m => m.k === 'miss' || m.k === 'wrong').map(m => m.t);
        line = `${right} of ${marks.length} gaps right` + (close ? `, ${close} nearly` : '');
        for (const m of marks) {
          const s = m.k === 'wrong'
            ? (() => { const w = el('span', 'w wrong'); w.append(el('s', 'typed', m.y), ' ', m.t); return w; })()
            : el('span', 'w ' + m.k, m.t);
          if (m.y && m.k !== 'ok' && m.k !== 'given') s.title = `You typed “${m.y}”`;
          if (m.k === 'given') s.title = 'Shown by a hint';
          m.inp.replaceWith(s);
        }
      } else {
        const r = compare(c.text, gaveUp ? '' : ta.value, { accents: opts.accents });
        ta.readOnly = true;
        score = r.score;
        missed = r.ops.filter(o => o.k === 'miss' || o.k === 'wrong').map(o => o.t);
        line = `${r.right} of ${r.total} words right` + (r.close ? `, ${r.close} nearly` : '');
        diffEl = diffView(r.ops);
      }
      checkB.hidden = giveUp.hidden = skip.hidden = hintB.hidden = true;
      keys.hidden = true;
      retryB.hidden = nextB.hidden = false;
      hintLine.hidden = true;
      clue.hidden = true;
      const pct = Math.round(score * 100);
      const extra = [st.listens > 1 ? `listened ${st.listens}×` : '', st.hints ? `${st.hints} hint${st.hints > 1 ? 's' : ''}` : ''].filter(Boolean).join(', ');
      result.textContent = '';
      result.append(el('p', 'score ' + (pct >= 90 ? 'good' : pct >= 60 ? 'mid' : 'low'), `${pct}% · ${line}` + (extra ? ` · ${extra}` : '')));
      if (diffEl) result.append(diffEl);
      if (!gaps) result.append(el('div', 'say', clean(c.text)));
      const tr = (c.translations || []).map(t => t.text).join('\n');
      if (tr) result.append(el('div', 'tr', tr));
      if (c.note) result.append(el('div', 'note', c.note));
      const legend = el('p', 'legend muted');
      legend.append(el('span', 'w ok', 'right'), ' ', el('span', 'w close', 'nearly'), ' ', el('span', 'w miss', 'missed'), ' ');
      if (gaps) legend.append(el('span', 'w given', 'from a hint'));
      else legend.append(el('s', 'w extra', 'extra'));
      result.append(legend);
      // One entry per clip in this round: trying again replaces it.
      const entry = { c, score, missed, listens: st.listens, hints: st.hints };
      const at = S.scores.findIndex(x => x.c === c);
      if (at >= 0) S.scores[at] = entry; else S.scores.push(entry);
      const prev = c.dict || { tries: 0, best: 0 };
      c.dict = { tries: prev.tries + 1, best: Math.max(prev.best || 0, score), last: score, at: Date.now() };
      MSClips.update(c.id, { dict: c.dict }).catch(() => {});
      nextB.focus();
    }
    nextB.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); go(S.i + 1); } };
    S.hint = hint;
    S.listen = listen;
    S.retry = () => { if (S.checked) go(S.i); };

    const best = c.dict ? `Your best: ${Math.round(c.dict.best * 100)}% (${c.dict.tries}×)` : 'New clip';
    body.append(optionsRow(), ctl, wbox, el('p', 'muted small', best + ' · click the wave to replay from any point'), clue, hintLine,
      gaps ? cloze : ta, keys, acts, result);
    if (opts.autoplay) {
      setTimeout(async () => {
        for (let n = 0; n < opts.autoplay; n++) {
          if (!S || S.view !== view || S.checked) return;
          if (n) await new Promise(r => setTimeout(r, 900));
          if (!S || S.view !== view || S.checked) return;
          const seq = playSeq;
          await listen();
          if (playSeq !== seq + 1) return; // you started something else
        }
      }, 250);
    }
    return body;
  }

  // ---------------------------------------------------------------- shadowing
  function shadowing(c) {
    S.cur = c;
    const view = S.view = {};
    forgetMine();
    const body = el('div', 'pbody');
    const text = el('div', 'say', clean(c.text));
    const tr = el('div', 'tr', (c.translations || []).map(t => t.text).join('\n'));
    const showT = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = S.showText;
    cb.onchange = () => { S.showText = cb.checked; text.hidden = tr.hidden = !cb.checked; };
    showT.append(cb, ' Show the text');
    text.hidden = tr.hidden = !S.showText;

    const ctl = el('div', 'row');
    const repeatB = btn('● Repeat after it', 'Plays the clip, beeps, then records you (Enter). Enter again stops.', () => repeatAfter(), 'primary');
    ctl.append(
      btn('▶ Original', '⌥P', () => play(c)),
      btn('🐢 0.75×', '⌥L', () => play(c, 0.75)),
      repeatB
    );

    const wl1 = el('div', 'wlabel', 'Original');
    const cv1 = el('canvas', 'pwave');
    const wl2 = el('div', 'wlabel', 'You');
    const cv2 = el('canvas', 'pwave');
    const cmp = el('div', 'row');
    const mineB = btn('▶ You', '⌥M', () => playMine());
    const bothB = btn('▶ Original, then you', '⌥B', () => both());
    mineB.disabled = bothB.disabled = true;
    cmp.append(mineB, bothB);
    msgEl = el('p', 'muted pmsg', 'Press Enter (or ● Repeat after it): you hear the clip, then a beep. Say it the same way, with the same speed and melody.');

    // Microphone: which one, and a live level so you can see it hears you before recording.
    const micRow = el('div', 'row microw');
    const micSel = el('select');
    micSel.title = 'Microphone';
    const bar = el('div', 'meter'), fill = el('div', 'fill');
    bar.title = 'Microphone level: it should move when you speak';
    bar.append(fill);
    micRow.append(el('span', 'muted', '🎙'), micSel, bar);
    micSel.onchange = async () => {
      if (S.rec) stopRec();
      localStorage.setItem(MIC_KEY, micSel.value);
      const name = micSel.selectedOptions[0] ? micSel.selectedOptions[0].textContent : 'the microphone';
      micSel.disabled = true;
      say(`Opening ${name}…`);
      if (micP) await micP.catch(() => {});
      dropMic();
      const m = await getMic();
      micSel.disabled = false;
      if (m && m.getAudioTracks()[0] && m.getAudioTracks()[0].getSettings().deviceId === micSel.value) say(`Using ${name}. Speak: the bar should move.`);
      fillMics(micSel);
    };
    getMic().then(m => { if (m) fillMics(micSel); });
    let quiet = 0, held = 0;
    (function tick() {
      if (!S || S.view !== view) return;
      const lv = micLevel();
      held = Math.max(lv, held * 0.93); // falls back slowly, so short sounds stay visible
      fill.style.width = Math.min(100, Math.sqrt(held) * 140) + '%';
      fill.classList.toggle('rec', !!S.rec);
      // Two seconds of recording with nothing at all: say so straight away.
      quiet = S.rec && lv < 0.003 ? quiet + 1 : 0;
      if (quiet === 120) say('● Recording, but the microphone hears nothing. ' + SILENT_HELP);
      requestAnimationFrame(tick);
    })();

    const nav = el('div', 'row');
    const back = btn('← Previous', '←', () => go(S.i - 1));
    back.disabled = S.i === 0;
    nav.append(back, btn('Next →', '→', () => go(S.i + 1)));

    body.append(showT, text, tr, micRow, ctl, wl1, cv1, wl2, cv2, cmp, msgEl, nav);

    // Both sides are compared by their speech only: the clip also holds padding and pauses around it.
    let orig = null;
    c.audio.arrayBuffer().then(buf => {
      try { orig = msReadWav(buf); orig.span = speechSpan(orig.x, orig.rate, 0); } catch (e) { orig = null; }
      redraw();
    });
    const origSpeech = () => (orig ? orig.span.b - orig.span.a : c.duration || 0);
    function redraw() {
      if (!S || S.cur !== c) return;
      const od = origSpeech();
      const md = S.mine ? S.mine.b - S.mine.a : 0;
      const secs = Math.max(od, md, 0.5);
      if (orig) drawWave(cv1, orig.x, orig.rate, orig.span.a, orig.span.b, secs, '#e50914');
      if (S.mine) drawWave(cv2, S.mine.x, S.mine.rate, S.mine.a, S.mine.b, secs, '#3b82f6');
      else drawWave(cv2, null);
    }

    async function both() {
      const p = play(c), my = playSeq;
      await p;
      if (!S || S.cur !== c || playSeq !== my) return;
      await new Promise(r => setTimeout(r, 350));
      if (S && S.cur === c && playSeq === my) await playMine();
    }
    S.both = both;

    async function repeatAfter() {
      if (S.rec) { stopRec(); return; }
      if (S.busy) return;
      S.busy = true;
      try {
        const stream = await getMic();
        if (!stream || !S || S.cur !== c) return;
        say('Listen…');
        await play(c);
        if (!S || S.cur !== c) return;
        await beep();
        if (!S || S.cur !== c) return;
        repeatB.textContent = '■ Stop';
        say('● Recording… say it now. It stops by itself, or press Enter.');
        const blob = await record(stream, (c.duration || 3) * 1.6 + 1.2);
        repeatB.textContent = '● Again';
        if (!S || S.cur !== c) return;
        const buf = await ctx().decodeAudioData(await blob.arrayBuffer());
        const x = buf.getChannelData(0);
        const rate = buf.sampleRate;
        const span = speechSpan(x, rate);
        forgetMine();
        const url = URL.createObjectURL(msWav(x.subarray(Math.floor(span.a * rate), Math.ceil(span.b * rate)), rate));
        S.mine = { x, rate, a: span.a, b: span.b, url };
        mineB.disabled = bothB.disabled = false;
        redraw();
        if (span.peak < 0.01) {
          const name = (stream.getAudioTracks()[0] || {}).label || 'the microphone';
          say(`The recording is silent: “${name}” picked up almost nothing. ${SILENT_HELP}`);
          return;
        }
        const od = origSpeech();
        const md = span.b - span.a;
        const diff = od ? Math.round((md / od - 1) * 100) : 0;
        say(Math.abs(diff) < 12 ? 'Your speed is close to the original. Listen to both and compare the melody.'
          : diff > 0 ? `You took about ${diff}% longer than the original. Try to keep the words together.`
            : `You were about ${-diff}% faster than the original.`);
        const prev = c.shadow || { tries: 0 };
        c.shadow = { tries: prev.tries + 1, at: Date.now() };
        MSClips.update(c.id, { shadow: c.shadow }).catch(() => {});
        if (!S.scores.includes(c)) S.scores.push(c);
        await both();
      } catch (e) {
        say('Recording failed: ' + ((e && e.message) || e));
        repeatB.textContent = '● Repeat after it';
      } finally {
        if (S) S.busy = false;
      }
    }
    S.repeatAfter = repeatAfter;
    requestAnimationFrame(redraw);
    return body;
  }

  // ---------------------------------------------------------------- end of a round
  function summary() {
    const d = el('div', 'pbody');
    if (S.mode === 'dictation') {
      const done = S.scores;
      if (!done.length) {
        d.append(el('p', '', 'No clips checked this time.'));
      } else {
        const avg = Math.round(done.reduce((s, x) => s + x.score, 0) / done.length * 100);
        const perfect = done.filter(x => x.score >= 0.999).length;
        d.append(el('p', 'score', `Done: ${done.length} clips, ${avg}% right on average, ${perfect} perfect.`));
        // The words you missed most: often the same few sounds.
        const n = new Map();
        for (const x of done) for (const w of x.missed || []) { const k = strict(w); n.set(k, (n.get(k) || 0) + 1); }
        if (n.size) {
          d.append(el('h2', '', 'Words you missed'));
          const chips = el('div', 'chips');
          for (const [w, k] of [...n].sort((a, b) => b[1] - a[1]).slice(0, 30)) chips.append(el('span', 'chip', k > 1 ? `${w} ×${k}` : w));
          d.append(chips);
        }
        const hard = done.filter(x => x.score < 0.9).sort((a, b) => a.score - b.score);
        if (hard.length) {
          d.append(el('h2', '', 'Hardest'));
          const ul = el('ul', 'hard');
          for (const x of hard.slice(0, 10)) {
            const li = el('li', '');
            const pb = btn('▶', 'Play', () => play(x.c));
            pb.className = 'mini';
            li.append(pb, ` ${Math.round(x.score * 100)}% · ${clean(x.c.text)}`);
            ul.append(li);
          }
          d.append(ul);
          d.append(btn(`Practise these ${hard.length} again`, '', () => {
            S = { mode: 'dictation', order: hard.map(x => x.c), i: 0, scores: [], showText: true, seed: S.seed };
            show();
          }, 'primary'));
        } else {
          d.append(el('p', '', 'Every clip was 90% or better.'));
        }
      }
    } else {
      d.append(el('p', 'score', `Done: you repeated ${S.scores.length} of ${S.order.length} clips.`));
    }
    const row = el('div', 'row');
    row.append(btn('Start again', '', () => open(S.mode)), btn('Back to the clips', '', close));
    d.append(row);
    return d;
  }

  // ---------------------------------------------------------------- keys
  document.addEventListener('keydown', e => {
    if (!S) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    const c = S.i < S.order.length ? S.order[S.i] : null;
    if (!c) return;
    const hear = rate => (S.mode === 'dictation' && S.listen ? S.listen(rate) : play(c, rate));
    if (e.altKey && e.code === 'KeyP') { e.preventDefault(); hear(1); return; }
    if (e.altKey && e.code === 'KeyL') { e.preventDefault(); hear(0.75); return; }
    if (S.mode === 'dictation') {
      if (e.altKey && e.code === 'KeyH') { e.preventDefault(); if (S.hint) S.hint(); }
      else if (e.altKey && e.code === 'KeyR') { e.preventDefault(); if (S.retry) S.retry(); }
      return;
    }
    if (e.target.matches('textarea, input, select')) return;
    if (e.altKey && e.code === 'KeyM') { e.preventDefault(); playMine(); }
    else if (e.altKey && e.code === 'KeyB') { e.preventDefault(); if (S.both) S.both(); }
    else if (e.key === 'Enter' && !e.target.matches('button')) { e.preventDefault(); if (S.repeatAfter) S.repeatAfter(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); go(S.i + 1); }
    else if (e.key === 'ArrowLeft' && S.i > 0) { e.preventDefault(); go(S.i - 1); }
  }, true);

  return { open, compare };
})();

$('dictation').onclick = () => Practice.open('dictation');
$('shadowing').onclick = () => Practice.open('shadowing');
