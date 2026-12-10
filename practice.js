// Multi Subtitles: practice modes on the clips page, for the clips currently shown.
//  - Dictation: hear a clip, type what you heard (the whole sentence, or only the gaps), then see
//    each word marked right, nearly right (accent, apostrophe or a small slip) or missed.
//  - Shadowing: hear a clip, repeat it into the microphone, then play the original and your version
//    one after the other and compare their shapes. Your recordings stay in this page only.
// Uses the clips page's helpers (clips.js): $, el, shown, urlOf, stopPlaying, render.
/* global $, el, shown, urlOf, stopPlaying, render, MSClips, msReadWav, msWav, trimChanges, storeClip, closeEditor, MSVoice */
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

  // ---------------------------------------------------------------- what you said (speech recognition)
  // Chrome's built-in speech recognition. It uses the system's default microphone, and Chrome sends
  // the sound to Google to turn it into text, so it is off until you tick it.
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  const SR_KEY = 'msShadowCheck';
  const BCP = { it: 'it-IT', en: 'en-US', es: 'es-ES', fr: 'fr-FR', de: 'de-DE', pt: 'pt-PT', nl: 'nl-NL', pl: 'pl-PL',
    uk: 'uk-UA', ru: 'ru-RU', ja: 'ja-JP', ko: 'ko-KR', zh: 'zh-CN', tr: 'tr-TR', sv: 'sv-SE' };
  const bcp = l => { l = String(l || ''); return /-/.test(l) ? l : BCP[l.toLowerCase()] || l; };
  const srLangOk = l => !!l && !/^file:/.test(l);

  // Starts listening; stop() resolves to { text, error } once Chrome has delivered the last words.
  function listenWords(lang, onLive) {
    const r = new SR();
    r.lang = bcp(lang);
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    let finals = '', interim = '', error = null, done;
    const ended = new Promise(res => { done = res; });
    r.onresult = e => {
      interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finals += ' ' + t; else interim += ' ' + t;
      }
      if (onLive) onLive((finals + ' ' + interim).trim());
    };
    r.onerror = e => { if (e.error !== 'aborted') error = e.error; };
    r.onend = () => done();
    try { r.start(); } catch (e) { error = 'start'; done(); }
    return {
      async stop() {
        try { r.stop(); } catch (e) { /* already stopped */ }
        await Promise.race([ended, new Promise(res => setTimeout(res, 2500))]);
        return { text: (finals + ' ' + interim).replace(/\s+/g, ' ').trim(), error };
      },
      abort() { try { r.abort(); } catch (e) { /* already stopped */ } }
    };
  }
  const SR_ERRORS = {
    'no-speech': 'it heard no speech',
    'not-allowed': 'Chrome did not allow speech recognition',
    'service-not-allowed': 'Chrome did not allow speech recognition',
    network: "it couldn't reach Google's speech service (offline?)",
    'language-not-supported': "Chrome can't recognise this language",
    'audio-capture': 'no microphone was available to it',
    start: "it didn't start"
  };

  // ---------------------------------------------------------------- melody (pitch: see voice.js)
  // Pitch lines that share one timeline (the speaker's, yours lined up onto it), across the full width.
  function drawMelody(canvas, tracks) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.width = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const h = canvas.height = Math.max(1, Math.round(canvas.clientHeight * dpr));
    const g = canvas.getContext('2d');
    g.clearRect(0, 0, w, h);
    g.strokeStyle = 'rgba(255,255,255,.12)';
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(0, h / 2); g.lineTo(w, h / 2); g.stroke();
    for (const [track, color] of tracks) {
      if (!track || track.length < 2) continue;
      g.strokeStyle = color;
      g.lineWidth = 2.5 * dpr;
      g.lineJoin = g.lineCap = 'round';
      g.beginPath();
      let pen = false;
      track.forEach((v, k) => {
        if (v == null) { pen = false; return; }
        const px = (k / (track.length - 1)) * w, py = h / 2 - (v / 12) * (h * 0.45);
        if (pen) g.lineTo(px, py); else g.moveTo(px, py);
        pen = true;
      });
      g.stroke();
    }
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

  // ---------------------------------------------------------------- trim (in Shadowing)
  // Cut a breath, noise or a neighbour's words off the start or end of the clip, right where you
  // practise it. Save replaces the clip's sound and updates its Anki card; the first untrimmed sound
  // is kept, so "Restore the original sound" (here or on the clips page) brings it back.
  // Trimming can only shorten a clip: sound that was never recorded can't be added.
  function trimmer(c, onSaved, onCancel) {
    const box = el('div', 'trim');
    const canvas = el('canvas', 'pwave twave');
    const aOut = el('output'), bOut = el('output'), lenOut = el('span', 'muted');
    const msg = el('p', 'muted small', 'Drag the white edges, or use − / +. ← / → move the edge you touched last by 0.05 s (Shift: 0.01 s).');
    let T = null;   // { x, rate, a, b, dur, speech, last, restored }
    let url = null; // WAV of the kept part, for playing
    const nud = (label, k, d) => btn(label, `${k === 'a' ? 'Start' : 'End'} ${d < 0 ? 'earlier' : 'later'} by ${Math.abs(d)} s (Shift: 0.01 s)`,
      e => { if (T) { T.last = k; setEdge(k, T[k] + (e.shiftKey ? d / 10 : d)); } }, 'nudge');
    const times = el('div', 'row times');
    const g1 = el('span', 'grp'), g2 = el('span', 'grp');
    g1.append('Start ', nud('−', 'a', -0.1), aOut, nud('+', 'a', 0.1));
    g2.append('End ', nud('−', 'b', -0.1), bOut, nud('+', 'b', 0.1));
    times.append(g1, g2, lenOut);

    const tools = el('div', 'row');
    tools.append(
      btn('▶ Kept part', 'Play what will be kept', () => T && playKept(T.a, T.b)),
      btn('▶ First 1.5 s', 'Check the start', () => T && playKept(T.a, Math.min(T.b, T.a + 1.5))),
      btn('▶ Last 1.5 s', 'Check the end', () => T && playKept(Math.max(T.a, T.b - 1.5), T.b)),
      btn('Fit to the speech', 'Move both edges to where the speech starts and ends (check by ear: music or noise can fool it)', () => {
        if (!T) return;
        T.a = T.speech.a; T.b = T.speech.b; update();
      }),
      btn('Reset', 'Keep the whole clip again', () => { if (T) { T.a = 0; T.b = T.dur; update(); } })
    );
    const acts = el('div', 'row');
    const saveB = btn(c.anki ? 'Save (and update Anki)' : 'Save', 'Keep only the part between the edges', () => save(), 'primary');
    const cancelB = btn('Cancel', 'Close without changing the clip', () => { forget(); onCancel(); });
    acts.append(saveB, cancelB);
    if (c.audioOriginal) {
      acts.append(btn('Restore the original sound', 'Load the sound as it was first recorded (nothing changes until Save)', async () => {
        try { await load(c.audioOriginal, true); msg.textContent = 'This is the original sound. Save to keep it, or Cancel.'; } catch (e) { msg.textContent = "Can't load it: " + ((e && e.message) || e); }
      }, 'link'));
    }
    box.append(canvas, times, tools, acts, msg);

    async function load(blob, restored) {
      const { x, rate } = msReadWav(await blob.arrayBuffer());
      const dur = x.length / rate;
      T = { x, rate, a: 0, b: dur, dur, speech: speechSpan(x, rate, 0), last: 'b', restored: !!restored };
      peaks = null;
      update();
    }

    let peaks = null;
    function draw(at) {
      if (!T) return;
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
      if (canvas.width !== w || canvas.height !== h || !peaks) {
        canvas.width = w; canvas.height = h;
        peaks = new Float32Array(w);
        const per = T.x.length / w;
        let top = 1e-4;
        for (let i = 0; i < w; i++) {
          let m = 0;
          for (let j = Math.floor(i * per), e = Math.floor((i + 1) * per); j < e; j++) m = Math.max(m, Math.abs(T.x[j]));
          peaks[i] = m; top = Math.max(top, m);
        }
        for (let i = 0; i < w; i++) peaks[i] /= top;
      }
      const g = canvas.getContext('2d');
      g.clearRect(0, 0, w, h);
      const xa = T.a / T.dur * w, xb = T.b / T.dur * w;
      for (let i = 0; i < w; i++) {
        const y = Math.max(1, peaks[i] * h * 0.46);
        const kept = i >= xa && i <= xb;
        g.fillStyle = kept ? '#e50914' : '#6b6e78';
        g.globalAlpha = kept ? 1 : 0.45;
        g.fillRect(i, h / 2 - y, 1, y * 2);
      }
      g.globalAlpha = 0.55;
      g.fillStyle = '#000';
      g.fillRect(0, 0, xa, h);
      g.fillRect(xb, 0, w - xb, h);
      g.globalAlpha = 1;
      g.fillStyle = '#fff';
      for (const xx of [xa, xb]) { g.fillRect(Math.round(xx) - dpr, 0, 2 * dpr, h); g.fillRect(Math.round(xx) - 5 * dpr, 0, 10 * dpr, 6 * dpr); }
      if (at != null) { g.fillStyle = '#ffd24a'; g.fillRect(Math.round(at / T.dur * w), 0, dpr, h); }
    }
    function update() {
      if (!T) return;
      aOut.textContent = T.a.toFixed(2) + ' s';
      bOut.textContent = T.b.toFixed(2) + ' s';
      const whole = T.a <= 0.0005 && T.b >= T.dur - 0.0005;
      lenOut.textContent = whole ? `whole clip, ${T.dur.toFixed(2)} s` : `keeps ${(T.b - T.a).toFixed(2)} of ${T.dur.toFixed(2)} s`;
      saveB.disabled = whole && !T.restored;
      draw();
    }
    function setEdge(k, t) {
      T[k] = k === 'a' ? Math.max(0, Math.min(t, T.b - 0.1)) : Math.min(T.dur, Math.max(t, T.a + 0.1));
      update();
    }

    // Plays a..b of the sound being trimmed, with a moving line on the wave.
    function playKept(a, b) {
      forget();
      const i0 = Math.floor(a * T.rate), i1 = Math.ceil(b * T.rate);
      url = URL.createObjectURL(msWav(T.x.subarray(i0, i1), T.rate));
      const p = playUrl(url), my = playSeq, mine = T;
      (function tick() {
        if (T !== mine || playSeq !== my) { draw(); return; }
        draw(a + player.currentTime);
        if (!player.paused) requestAnimationFrame(tick); else draw();
      })();
      return p;
    }
    function forget() { if (url) { stopSound(); URL.revokeObjectURL(url); url = null; } }

    let drag = null;
    const timeAt = e => { const r = canvas.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * T.dur; };
    canvas.addEventListener('pointerdown', e => {
      if (!T) return;
      const t = timeAt(e);
      drag = T.last = Math.abs(t - T.a) <= Math.abs(t - T.b) ? 'a' : 'b';
      canvas.setPointerCapture(e.pointerId);
      setEdge(drag, t);
    });
    canvas.addEventListener('pointermove', e => {
      if (!T) return;
      if (drag) { setEdge(drag, timeAt(e)); return; }
      const t = timeAt(e), r = canvas.getBoundingClientRect();
      canvas.style.cursor = Math.min(Math.abs(t - T.a), Math.abs(t - T.b)) / T.dur * r.width < 10 ? 'ew-resize' : 'pointer';
    });
    canvas.addEventListener('pointercancel', () => { drag = null; });
    canvas.addEventListener('pointerup', () => {
      if (!drag) return;
      const k = drag;
      drag = null;
      if (k === 'a') playKept(T.a, Math.min(T.b, T.a + 1.5)); else playKept(Math.max(T.a, T.b - 1.5), T.b); // hear the edge you moved
    });

    async function save() {
      if (!T) return;
      const whole = T.a <= 0.0005 && T.b >= T.dur - 0.0005;
      const changes = !whole ? trimChanges(c, T.x, T.rate, T.a, T.b)
        : T.restored && c.audioOriginal ? { audio: c.audioOriginal, audioOriginal: null, duration: T.dur } : null;
      if (!changes) return;
      forget();
      saveB.disabled = cancelB.disabled = true;
      msg.textContent = 'Saving…';
      try {
        const ankiNote = await storeClip(c, changes);
        onSaved((whole ? 'The original sound is back.' : `✂ Trimmed to ${c.duration.toFixed(2)} s.`) + ankiNote);
      } catch (e) {
        msg.textContent = 'Not saved: ' + ((e && e.message) || e);
        saveB.disabled = cancelB.disabled = false;
      }
    }

    // ← / → nudge the edge touched last.
    function key(e) {
      if (!T || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return false;
      setEdge(T.last, T[T.last] + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 0.01 : 0.05));
      return true;
    }
    const changed = () => !!T && (T.restored || T.a > 0.0005 || T.b < T.dur - 0.0005);
    return { box, load: () => load(c.audio, false), key, forget, changed, redraw: () => draw() };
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
    closeEditor(true); // the clips page's own trim editor would keep the old sound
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
    if (S && S.trimForget) S.trimForget();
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
    if (S.trimForget) S.trimForget();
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
  // ---------------------------------------------------------------- shadowing
  // A wave you can click (play from there) or drag over (play that part on a loop; a click on it
  // stops the loop). A moving line shows where the sound is while it plays; spots can be shaded.
  function waveView(canvas, color, onPick) {
    const dpr = () => window.devicePixelRatio || 1;
    const W = { canvas, x: null, rate: 1, a: 0, b: 0, secs: 1, base: 0, url: null, shades: [], img: null, sel: null, at: null };
    W.len = () => Math.max(0, W.b - W.a);
    W.set = o => { Object.assign(W, o); W.paint(); };
    W.paint = () => {
      drawWave(canvas, W.x, W.rate, W.a, W.b, W.secs, color);
      const g = canvas.getContext('2d'), w = canvas.width, h = canvas.height;
      if (W.x) {
        for (const s of W.shades) {
          const x0 = (s.from - W.a) / W.secs * w, x1 = (s.to - W.a) / W.secs * w;
          g.fillStyle = s.color;
          g.fillRect(x0, 0, Math.max(3 * dpr(), x1 - x0), h);
        }
      }
      W.img = w > 1 && h > 1 ? g.getImageData(0, 0, w, h) : null;
      W.over(W.at);
    };
    W.over = at => {
      W.at = at;
      if (!W.img) return;
      const g = canvas.getContext('2d'), w = canvas.width, h = canvas.height, X = t => t / W.secs * w;
      g.putImageData(W.img, 0, 0);
      if (W.sel) { g.fillStyle = 'rgba(255,255,255,.18)'; g.fillRect(X(W.sel[0]), 0, X(W.sel[1]) - X(W.sel[0]), h); }
      if (at != null) { g.fillStyle = '#ffd24a'; g.fillRect(Math.round(X(at)), 0, 2 * dpr(), h); }
    };
    const offAt = e => {
      const r = canvas.getBoundingClientRect();
      return Math.max(0, Math.min(W.len(), (e.clientX - r.left) / r.width * W.secs));
    };
    let down = null;
    canvas.addEventListener('pointerdown', e => {
      if (!W.url || !W.x) return;
      down = { x: e.clientX, off: offAt(e), drag: false };
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', e => {
      if (!down) return;
      if (!down.drag && Math.abs(e.clientX - down.x) < 6) return;
      down.drag = true;
      const o = offAt(e);
      W.sel = [Math.min(down.off, o), Math.max(down.off, o)];
      W.over(W.at);
    });
    canvas.addEventListener('pointerup', () => {
      if (!down) return;
      const d = down;
      down = null;
      if (d.drag && W.sel && W.sel[1] - W.sel[0] >= 0.15) onPick(W, 'loop', W.sel[0], W.sel[1]);
      else { if (d.drag) { W.sel = null; W.over(W.at); } onPick(W, 'from', d.off); }
    });
    canvas.addEventListener('pointercancel', () => { down = null; });
    canvas.classList.add('click');
    canvas.title = 'Click: play from here · Drag over a part: play it on a loop (click to stop)';
    return W;
  }

  const SHADE_PAUSE = 'rgba(255, 159, 64, .32)', SHADE_SLOW = 'rgba(255, 210, 74, .22)';

  function shadowing(c) {
    S.cur = c;
    S.trimKey = S.toggleTrim = S.trimForget = S.trimRedraw = S.redraw = S.loop = null;
    const view = S.view = {};
    const here = () => !!S && S.view === view; // still showing this clip
    forgetMine();
    const body = el('div', 'pbody shadow');
    const text = el('div', 'say', clean(c.text));
    const tr = el('div', 'tr', (c.translations || []).map(t => t.text).join('\n'));
    const showT = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = S.showText;
    cb.onchange = () => { S.showText = cb.checked; text.hidden = tr.hidden = !cb.checked; };
    showT.append(cb, ' Show the text');
    text.hidden = tr.hidden = !S.showText;

    // ---- the buttons, in a bar that stays at the bottom of the window
    const keyBtn = (label, key, title, fn, cls) => {
      const b = btn('', title, fn, cls);
      b.addEventListener('mousedown', e => e.preventDefault()); // a click leaves the focus where it was: Enter stays "repeat"
      b.append(el('span', 'lb', label));
      if (key) b.append(el('kbd', '', key));
      return b;
    };
    const setLb = (b, t) => { b.querySelector('.lb').textContent = t; };
    const repeatB = keyBtn('● Repeat after it', '⏎', 'Plays the clip, beeps, then records you. Enter again stops.', () => repeatAfter(), 'primary');
    const mineB = keyBtn('▶ You', '⌥M', 'Play your take', () => playMine());
    const bothB = keyBtn('▶ Both', '⌥B', 'The original, then you', () => both());
    const trimB = keyBtn('✂ Trim', '⌥T', 'Cut the start or end of this clip here. Saves the clip and updates its Anki card.', () => toggleTrim());
    const back = keyBtn('←', '', 'Previous clip (←)', () => go(S.i - 1));
    back.disabled = S.i === 0;
    mineB.disabled = bothB.disabled = true;
    const pbar = el('div', 'pbar');
    pbar.append(
      keyBtn('▶ Original', '⌥P', 'Play the clip', () => play(c)),
      keyBtn('🐢 0.75×', '⌥L', 'Play it slower', () => play(c, 0.75)),
      repeatB, mineB, bothB, trimB, el('span', 'sp'), back,
      keyBtn('Next →', '', 'Next clip (→)', () => go(S.i + 1))
    );

    // ---- trim
    const trimHold = el('div', '');
    let trim = null;
    function closeTrim() {
      if (trim) trim.forget();
      trim = null;
      if (!here()) return;
      S.trimKey = S.trimRedraw = null;
      trimHold.textContent = '';
      trimB.classList.remove('on');
      wl1.hidden = cv1.hidden = false;
      redraw();
    }
    async function toggleTrim() {
      if (trim) { closeTrim(); return; }
      if (S.busy) { say('Finish the recording first, then trim.'); return; }
      endLoop();
      stopSound();
      trim = trimmer(c, note => {
        if (!here()) return; // you moved on while it saved: the clip is saved all the same
        closeTrim();
        loadOrig().then(() => { if (here() && S.mine && S.mine.U) evaluate(); });
        say(note + ' Practise it again: ● Repeat after it.');
      }, closeTrim);
      trimHold.append(trim.box);
      trimB.classList.add('on');
      wl1.hidden = cv1.hidden = true; // the trimmer shows the whole original
      S.trimKey = trim.key;
      S.trimRedraw = trim.redraw;
      try { await trim.load(); } catch (e) { if (here()) { closeTrim(); say("Can't trim this clip: " + ((e && e.message) || e)); } }
    }
    S.toggleTrim = toggleTrim;
    S.trimForget = () => { if (trim) trim.forget(); };

    // ---- waves and melody
    const wl1 = el('div', 'wlabel', 'Original');
    const cv1 = el('canvas', 'pwave');
    const wl2 = el('div', 'wlabel', 'You');
    const cv2 = el('canvas', 'pwave');
    const wl3 = el('div', 'wlabel', 'Melody · red: the speaker, blue: you, lined up syllable by syllable · higher = higher voice');
    const cv3 = el('canvas', 'pwave melody');
    wl3.hidden = cv3.hidden = true;
    const w1 = waveView(cv1, '#e50914', pick);
    const w2 = waveView(cv2, '#3b82f6', pick);
    function endLoop() {
      const L = S && S.loop;
      if (!L) return;
      S.loop = null;
      L.W.sel = null;
      L.W.over(L.W.at);
    }
    function pick(W, kind, s, e) {
      if (!here() || S.busy) return;
      if (kind === 'from' && S.loop && S.loop.W === W) { endLoop(); stopSound(); return; } // a click stops the loop
      if (kind === 'from') { playUrl(W.url, 1, W.base + s); return; }
      endLoop(); // the other wave may have had one
      playUrl(W.url, 1, W.base + s);
      S.loop = { seq: playSeq, W, start: W.base + s, end: W.base + e };
      W.sel = [s, e];
      W.over(W.at);
    }

    // ---- results of the last try
    const spoken = el('div', 'spoken'); // what the recognizer hears, while you speak
    const card = el('div', 'rcard');
    card.hidden = true;

    // ---- opt-in word check, and the microphone with a live level
    const srRow = el('label', 'check srcheck');
    const srBox = el('input');
    srBox.type = 'checkbox';
    srBox.checked = !!SR && localStorage.getItem(SR_KEY) === '1';
    srBox.disabled = !SR || !srLangOk(c.lang);
    srBox.onchange = () => localStorage.setItem(SR_KEY, srBox.checked ? '1' : '0');
    srRow.title = !SR ? "This Chrome has no speech recognition." : !srLangOk(c.lang) ? "This clip's language is unknown."
      : "Chrome's speech recognition writes down what you said and compares it word by word with the sentence. It uses the system's default microphone, and Chrome sends the sound to Google for this.";
    srRow.append(srBox, ' Check my words (Chrome sends the sound to Google)');
    msgEl = el('p', 'muted pmsg', 'Press Enter (or ● Repeat after it): you hear the clip, then a beep. Say it the same way, with the same speed and melody.');
    const micRow = el('div', 'row microw');
    const micSel = el('select');
    micSel.title = 'Microphone';
    const bar = el('div', 'meter'), fill = el('div', 'fill');
    bar.title = 'Microphone level: it should move when you speak';
    bar.append(fill);
    micRow.append(el('span', 'muted', '🎙'), micSel, bar, srRow);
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
      if (!here()) return;
      const lv = micLevel();
      held = Math.max(lv, held * 0.93); // falls back slowly, so short sounds stay visible
      fill.style.width = Math.min(100, Math.sqrt(held) * 140) + '%';
      fill.classList.toggle('rec', !!S.rec);
      // Two seconds of recording with nothing at all: say so straight away.
      quiet = S.rec && lv < 0.003 ? quiet + 1 : 0;
      if (quiet === 120) say('● Recording, but the microphone hears nothing. ' + SILENT_HELP);
      // Moving lines on the waves, and the loop.
      for (const W of [w1, w2]) {
        let at = null;
        if (W.url && !player.paused && player.src === W.url) {
          const t = player.currentTime - W.base;
          if (t >= -0.05 && t <= W.len() + 0.1) at = Math.max(0, Math.min(W.len(), t));
        }
        if (at !== W.at) W.over(at);
      }
      const L = S.loop;
      if (L) {
        if (playSeq !== L.seq) endLoop();
        else if (player.currentTime >= L.end || player.ended) {
          player.currentTime = L.start;
          if (player.paused) player.play().catch(() => {});
        }
      }
      requestAnimationFrame(tick);
    })();

    body.append(showT, text, tr, micRow, msgEl, spoken, card, trimHold, wl1, cv1, wl2, cv2, wl3, cv3, pbar);

    // Both sides are compared by their speech only: the clip also holds padding and pauses around it.
    let orig = null;
    function loadOrig() {
      const audio = c.audio;
      return audio.arrayBuffer().then(buf => {
        if (c.audio !== audio) return; // trimmed meanwhile
        try {
          orig = msReadWav(buf);
          orig.span = speechSpan(orig.x, orig.rate, 0);
          orig.O = MSVoice.analyse(orig.x, orig.rate, orig.span.a, orig.span.b);
        } catch (e) { orig = null; }
        redraw();
      });
    }
    loadOrig();
    const origSpeech = () => (orig ? orig.span.b - orig.span.a : c.duration || 0);
    function redraw() {
      if (!here()) return;
      const od = origSpeech();
      const md = S.mine ? S.mine.b - S.mine.a : 0;
      const secs = Math.max(od, md, 0.5);
      const res = S.mine && S.mine.res;
      const spots = (res && res.spots) || [];
      if (orig) {
        w1.set({
          x: orig.x, rate: orig.rate, a: orig.span.a, b: orig.span.b, secs, base: orig.span.a, url: urlOf(c),
          shades: spots.map(p => ({ from: p.oFrom, to: p.oTo, color: p.kind === 'pause' ? SHADE_PAUSE : SHADE_SLOW }))
        });
      }
      if (S.mine) {
        w2.set({
          x: S.mine.x, rate: S.mine.rate, a: S.mine.a, b: S.mine.b, secs, base: 0, url: S.mine.url,
          shades: spots.map(p => ({ from: p.uFrom, to: p.uTo, color: p.kind === 'pause' ? SHADE_PAUSE : SHADE_SLOW }))
        });
      } else {
        w2.set({ x: null, url: null, shades: [], sel: null });
      }
      const showMelody = !!(res && res.u && orig && orig.O && orig.O.st && res.u.some(v => v != null));
      wl3.hidden = cv3.hidden = !showMelody;
      if (showMelody) drawMelody(cv3, [[orig.O.st, '#e50914'], [res.u, '#3b82f6']]);
    }
    S.redraw = redraw;

    // Compares your last take with the speaker and fills the results card.
    function evaluate() {
      const m = S.mine;
      if (!m || !here()) return;
      const od = origSpeech(), md = m.b - m.a;
      m.speed = od ? Math.round((md / od - 1) * 100) : 0;
      m.res = orig && orig.O && m.U ? MSVoice.compare(orig.O, m.U, words(c.text)) : null;
      showCard();
      redraw();
    }

    const metric = (value, label, cls, title) => {
      const d = el('div', 'metric ' + cls);
      if (title) d.title = title;
      d.append(el('span', 'v', value), el('span', 'k', label));
      return d;
    };
    function showCard() {
      const m = S.mine;
      card.textContent = '';
      card.hidden = !m;
      if (!m) return;
      const row = el('div', 'metrics');
      const w = m.words;
      if (w && w.text) {
        const pct = Math.round(w.r.score * 100);
        row.append(metric(pct + '%', 'Words', pct >= 90 ? 'good' : pct >= 60 ? 'mid' : 'low',
          `${w.r.right} of ${w.r.total} words recognised` + (w.r.close ? `, ${w.r.close} nearly` : '')));
      }
      const d = m.speed;
      row.append(metric(Math.abs(d) < 12 ? '✓' : (d > 0 ? '+' : '−') + Math.abs(d) + '%',
        Math.abs(d) < 12 ? 'Speed like the speaker' : d > 0 ? 'Slower' : 'Faster',
        Math.abs(d) < 12 ? 'good' : Math.abs(d) < 30 ? 'mid' : 'low',
        'How long your speech took compared with the speaker\'s (silence before and after left out)'));
      const res = m.res;
      if (res && res.melody != null) {
        const pct = Math.round(res.melody * 100);
        row.append(metric(pct + '%', 'Melody', pct >= 75 ? 'good' : pct >= 50 ? 'mid' : 'low',
          'How closely your voice rises and falls with the speaker\'s, syllable by syllable'));
      } else {
        row.append(metric('—', 'Melody', 'none', 'Not enough voice in one of the recordings to compare the melody'));
      }
      card.append(row);

      // What to change: where you paused or slowed down, then the melody.
      const tips = [];
      const near = ws => (ws && ws.length ? ` near “${ws.join(' ')}”` : '');
      for (const p of ((res && res.spots) || []).slice(0, 2)) {
        if (p.kind === 'pause') {
          tips.push(['pause', `⏸ You paused ${p.extra.toFixed(1)} s${near(p.words)}` +
            (p.oLen >= 0.1 ? `, where the speaker pauses only ${p.oLen.toFixed(1)} s.` : ', where the speaker goes straight on.')]);
        } else {
          tips.push(['slow', `🐢 Slowest${near(p.words)}: ${p.ratio.toFixed(1)}× the speaker's time.`]);
        }
      }
      if (!tips.length) {
        tips.push(['', Math.abs(d) < 12 ? 'Your speed is close to the speaker\'s.'
          : d > 0 ? `You took about ${d}% longer. Try to keep the words together.` : `You were about ${-d}% faster than the speaker.`]);
      } else {
        tips.push(['muted', 'Shaded on the waves: click there to hear it, or drag over it to loop it.']);
      }
      if (res && res.melody != null) {
        tips.push(['', res.melody >= 0.75 ? 'Your melody follows the speaker\'s.'
          : 'Melody: where the blue line leaves the red one, your voice goes up or down differently. Click the original wave there to hear it.']);
      }
      for (const [cls, t] of tips) card.append(el('p', 'tip ' + cls, t));
      if (w) {
        if (w.text) {
          card.append(diffView(w.r.ops),
            el('p', 'muted small', `Heard: “${w.text}”. Speech recognition also makes mistakes: a missed word may be the recognizer, not you.`));
        } else {
          card.append(el('p', 'muted small', 'Word check: ' + (SR_ERRORS[w.error] || (w.error ? w.error : 'it heard nothing')) + '.'));
        }
      }
    }

    async function both() {
      const p = play(c), my = playSeq;
      await p;
      if (!here() || playSeq !== my) return;
      await new Promise(r => setTimeout(r, 350));
      if (here() && playSeq === my) await playMine();
    }
    S.both = both;

    let heard = null; // speech recognition while recording
    async function repeatAfter() {
      if (S.rec) { stopRec(); return; }
      if (S.busy) return;
      if (trim && trim.changed()) { say('Save or cancel the trim first.'); return; }
      if (trim) closeTrim(); // practise the clip as it is saved
      S.busy = true;
      let done = false;
      try {
        const stream = await getMic();
        if (!stream || !here()) return;
        say('Listen…');
        await play(c);
        if (!here()) return;
        await beep();
        if (!here()) return;
        setLb(repeatB, '■ Stop');
        say('● Recording… say it now. It stops by itself, or press Enter.');
        spoken.textContent = '';
        heard = srBox.checked && !srBox.disabled
          ? listenWords(c.lang, t => { if (here()) spoken.textContent = '🗣 ' + t; })
          : null;
        const blob = await record(stream, (c.duration || 3) * 1.6 + 1.2);
        setLb(repeatB, '● Again');
        const said = heard ? await heard.stop() : null;
        heard = null;
        if (!here()) return;
        spoken.textContent = '';
        const buf = await ctx().decodeAudioData(await blob.arrayBuffer());
        const x = buf.getChannelData(0);
        const rate = buf.sampleRate;
        const span = speechSpan(x, rate);
        forgetMine();
        const url = URL.createObjectURL(msWav(x.subarray(Math.floor(span.a * rate), Math.ceil(span.b * rate)), rate));
        S.mine = { x, rate, a: span.a, b: span.b, url };
        mineB.disabled = bothB.disabled = false;
        if (span.peak < 0.01) {
          card.hidden = true;
          redraw();
          const name = (stream.getAudioTracks()[0] || {}).label || 'the microphone';
          say(`The recording is silent: “${name}” picked up almost nothing. ${SILENT_HELP}`);
          return;
        }
        S.mine.U = MSVoice.analyse(x, rate, span.a, span.b);
        if (said) S.mine.words = said.text ? { text: said.text, r: compare(c.text, said.text, { accents: true }) } : { error: said.error || 'nothing' };
        say('');
        evaluate();
        // Kept with the clip: tries, and the word and melody scores (latest and best).
        const res = S.mine.res, wr = S.mine.words && S.mine.words.r;
        const prev = c.shadow || { tries: 0 };
        c.shadow = { tries: prev.tries + 1, at: Date.now() };
        if (wr) { c.shadow.words = wr.score; c.shadow.bestWords = Math.max(prev.bestWords || 0, wr.score); }
        else if (prev.bestWords != null) c.shadow.bestWords = prev.bestWords;
        if (res && res.melody != null) { c.shadow.melody = res.melody; c.shadow.bestMelody = Math.max(prev.bestMelody || 0, res.melody); }
        else if (prev.bestMelody != null) c.shadow.bestMelody = prev.bestMelody;
        MSClips.update(c.id, { shadow: c.shadow }).catch(() => {});
        S.res = S.res || new Map();
        S.res.set(c, { words: wr ? wr.score : null, melody: res && res.melody != null ? res.melody : null });
        if (!S.scores.includes(c)) S.scores.push(c);
        done = true;
      } catch (e) {
        say('Recording failed: ' + ((e && e.message) || e));
        setLb(repeatB, '● Repeat after it');
      } finally {
        if (heard) { heard.abort(); heard = null; }
        if (S) S.busy = false;
      }
      // The try is over: the waves, Trim and Enter work while you hear both (a new try stops them).
      if (done && here()) await both();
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
      const res = [...(S.res || new Map())];
      const avg = key => {
        const v = res.map(([, r]) => r[key]).filter(x => x != null);
        return v.length ? Math.round(v.reduce((p, q) => p + q, 0) / v.length * 100) : null;
      };
      const aw = avg('words'), am = avg('melody');
      if (aw != null || am != null) {
        d.append(el('p', '', [aw != null ? `Words recognised: ${aw}%` : '', am != null ? `Melody: ${am}%` : ''].filter(Boolean).join(' · ') + ' on average.'));
      }
      // Clips to say again: few words recognised, or a melody far from the speaker's.
      const weak = ([, r]) => (r.words != null && r.words < 0.8) || (r.melody != null && r.melody < 0.5);
      const low = ([, r]) => Math.min(r.words != null ? r.words : 1, r.melody != null ? r.melody : 1);
      const hard = res.filter(weak).sort((p, q) => low(p) - low(q));
      if (hard.length) {
        d.append(el('h2', '', 'Say these again'));
        const ul = el('ul', 'hard');
        for (const [c, r] of hard.slice(0, 10)) {
          const li = el('li', '');
          const pb = btn('▶', 'Play', () => play(c));
          pb.className = 'mini';
          const parts = [r.words != null ? `words ${Math.round(r.words * 100)}%` : '', r.melody != null ? `melody ${Math.round(r.melody * 100)}%` : ''].filter(Boolean);
          li.append(pb, ` ${parts.join(', ')} · ${clean(c.text)}`);
          ul.append(li);
        }
        d.append(ul, btn(`Shadow these ${hard.length} again`, '', () => {
          S = { mode: 'shadowing', order: hard.map(([c]) => c), i: 0, scores: [], showText: S.showText, seed: S.seed };
          show();
        }, 'primary'));
      }
    }
    const row = el('div', 'row');
    row.append(btn('Start again', '', () => open(S.mode)), btn('Back to the clips', '', close));
    d.append(row);
    return d;
  }

  window.addEventListener('resize', () => { if (S && S.redraw) S.redraw(); if (S && S.trimRedraw) S.trimRedraw(); });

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
    if (e.altKey && e.code === 'KeyT') { e.preventDefault(); if (S.toggleTrim) S.toggleTrim(); return; }
    if (S.trimKey && S.trimKey(e)) { e.preventDefault(); return; } // ← / → move a trim edge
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
