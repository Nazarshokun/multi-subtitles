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

  // onWord(i), if given: a click on the sentence's i-th word.
  function diffView(ops, onWord) {
    const d = el('div', 'diff');
    let i = 0;
    for (const o of ops) {
      if (o.k === 'extra') {
        const s = el('s', 'w extra', o.y);
        s.title = 'Not in the sentence';
        d.append(s);
      } else {
        let s;
        if (o.k === 'wrong') {
          s = el('span', 'w wrong');
          s.title = `You typed “${o.y}”`;
          s.append(el('s', 'typed', o.y), ' ', o.t);
        } else {
          s = el('span', 'w ' + o.k, o.t);
          if (o.k === 'close') s.title = `You typed “${o.y}”`;
          if (o.k === 'miss') s.title = 'Missed';
        }
        if (onWord) hearable(s, i, onWord);
        d.append(s);
        i++;
      }
      if (!/['’]$/.test(o.t || o.y || '')) d.append(' '); // keep "l'estate" together
    }
    return d;
  }
  function hearable(s, i, onWord) {
    s.classList.add('hear');
    s.title = (s.title ? s.title + ' · ' : '') + 'Click to hear this part (the spot is estimated)';
    s.onclick = () => onWord(i);
    s.onmousedown = e => e.preventDefault(); // Enter still goes to the next clip
  }

  // ---------------------------------------------------------------- sound
  // Goes up whenever a sound starts or is stopped, so a sequence (original, then you) can tell it
  // was interrupted.
  let playSeq = 0;
  function stopSound() {
    playSeq++;
    player.pause();
    if (player.onended) player.onended();
  }

  function play(c, rate = 1) { return playUrl(urlOf(c), rate); }

  // Plays url from `from` (seconds) to the end, or only up to `to`.
  function playUrl(url, rate = 1, from = 0, to = null) {
    stopSound();
    const my = playSeq;
    return new Promise(resolve => {
      // Runs once, and clears only its own handlers: a play() that fails late (the sound was
      // stopped before it started) must not take the handlers of the sound that came after it.
      let over = false;
      const done = () => {
        if (over) return;
        over = true;
        if (player.onended === done) player.onended = null;
        if (player.onerror === done) player.onerror = null;
        resolve();
      };
      player.onended = player.onerror = done;
      if (player.src !== url) player.src = url;
      player.currentTime = Math.max(0, from);
      player.defaultPlaybackRate = player.playbackRate = rate;
      player.preservesPitch = true;
      player.play().catch(done);
      if (to == null) return;
      (function watch() {
        if (playSeq !== my || player.onended !== done) return; // stopped, or ended by itself
        if (player.currentTime >= to) { player.pause(); done(); return; }
        requestAnimationFrame(watch);
      })();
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
      // A recorder that failed to start (its microphone was closed) must not count as recording.
      try { rec.start(); } catch (e) { clearTimeout(timer); throw e; }
      S.rec = rec;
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
  // A button that shows its key. A click leaves the focus where it was: Enter keeps its job, and
  // in Dictation the cursor stays where you type.
  const keyBtn = (label, key, title, fn, cls) => {
    const b = btn('', title, fn, cls);
    b.addEventListener('mousedown', e => e.preventDefault());
    b.append(el('span', 'lb', label));
    if (key) b.append(el('kbd', '', key));
    return b;
  };
  const setLb = (b, t) => { b.querySelector('.lb').textContent = t; };
  const setKey = (b, k) => { const kb = b.querySelector('kbd'); if (kb) { kb.textContent = k; kb.hidden = !k; } };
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

  // "3 of 20", and in Dictation "· 82% so far": the average of the clips checked in this round.
  function progress() {
    let t = `${S.i + 1} of ${S.order.length}`;
    if (S.mode === 'dictation' && S.scores.length) {
      t += ` · ${Math.round(S.scores.reduce((p, x) => p + x.score, 0) / S.scores.length * 100)}% so far`;
    }
    return t;
  }

  function show() {
    box.textContent = '';
    const inner = el('div', 'pin');
    const head = el('div', 'phead');
    const title = S.mode === 'dictation' ? 'Dictation' : 'Shadowing';
    head.append(el('h1', '', title));
    if (S.i < S.order.length) head.append(el('span', 'muted prog', progress()));
    head.append(btn('× Close', 'Back to the clips (Esc)', close));
    inner.append(head);
    if (S.i >= S.order.length) {
      // The last clip's page is gone: its frame loop, wave and handlers stop.
      S.view = {};
      S.loop = S.redraw = S.trimRedraw = S.enter = S.repiece = S.clue = null;
      inner.append(summary());
    } else inner.append(S.mode === 'dictation' ? dictation(S.order[S.i]) : shadowing(S.order[S.i]));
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
    const d = { gaps: false, clue: false, pieces: true, accents: false, weak: false, autoplay: 1, more: false };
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
  const ruleText = () => (opts.accents
    ? "Capitals, punctuation and accents don't count. A small slip counts as half right."
    : "Capitals and punctuation don't count. A wrong accent or apostrophe, or a small slip, counts as half right.");

  // Small words: short, unstressed and said fast, so they are the easiest to miss.
  const SMALL = {
    it: new Set(("il lo la i gli le l' un uno una un' di d' a ad da in con su per tra fra " +
      "del dello della dei degli delle dell' al allo alla ai agli alle all' dal dallo dalla dai dagli dalle dall' " +
      "nel nello nella nei negli nelle nell' sul sullo sulla sui sugli sulle sull' col coi " +
      "mi ti si ci vi ne me te se ce ve li m' t' s' c' v' n' e ed o od ma che non ho hai ha è").split(' '))
  };
  const isSmall = (w, lang) => (SMALL[lang] ? SMALL[lang].has(strict(w)) : loose(w).length <= 3);

  // The language of this round ('it', 'fr', …). A subtitle file you loaded yourself has none:
  // then it is Italian if Italian small words are common in the text.
  function roundLang() {
    if (S.lang != null) return S.lang;
    const n = new Map();
    for (const c of S.order) {
      const l = String(c.lang || '').toLowerCase();
      if (l && !/^file:/.test(l)) { const b = l.split(/[-_]/)[0]; n.set(b, (n.get(b) || 0) + 1); }
    }
    if (n.size) return (S.lang = [...n].sort((a, b) => b[1] - a[1])[0][0]);
    const ws = S.order.flatMap(c => words(c.text).map(strict));
    return (S.lang = ws.length && ws.filter(w => SMALL.it.has(w)).length / ws.length > 0.15 ? 'it' : '');
  }

  // Accent keys: every accented letter of the language, so the keys don't tell which ones are
  // coming, and any other accented letter in this round's clips.
  const ACCENTS = {
    it: 'àèéìòù', es: 'áéíñóúü', fr: 'àâæçéèêëîïôœùûüÿ', pt: 'áàâãçéêíóôõú', de: 'äöüß', ca: 'àçèéíïòóúü',
    nl: 'éëïóöü', sv: 'åäö', da: 'æøå', nb: 'æøå', no: 'æøå', pl: 'ąćęłńóśźż', cs: 'áčďéěíňóřšťúůýž',
    ro: 'ăâîșț', tr: 'çğıöşü', hu: 'áéíóöőúüű'
  };
  function accentLetters() {
    const lang = roundLang(), set = new Set(ACCENTS[lang] || '');
    for (const c of S.order) {
      for (const ch of clean(c.text).toLowerCase()) {
        if (ch > '\u007f' && /\p{L}/u.test(ch) && (!ACCENTS[lang] || /\p{Script=Latin}/u.test(ch))) set.add(ch);
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b)).slice(0, 20);
  }

  // Long lines in pieces: a cut every 1.2 to 3.2 seconds of speech, at a quiet moment. Lines with
  // up to about 3.5 s of speech stay whole.
  const PIECE_MAX = 3.6;
  function piecesOf(x, rate, text = '') {
    const dur = x.length / rate, sp = speechSpan(x, rate, 0);
    if (sp.b - sp.a <= PIECE_MAX) return [{ cut: 0, a: 0, b: dur }];
    const fr = Math.max(1, Math.round(rate / 100)), n = Math.floor(x.length / fr); // 10 ms frames
    const F = t => Math.round(t * rate / fr), T = i => i * fr / rate;
    const e = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = i * fr; j < (i + 1) * fr; j++) s += x[j] * x[j];
      e[i] = Math.sqrt(s / fr);
    }
    const sm = new Float32Array(n); // over 90 ms: a quiet moment, not one quiet sample
    for (let i = 0; i < n; i++) {
      let s = 0, k = 0;
      for (let j = Math.max(0, i - 4); j <= Math.min(n - 1, i + 4); j++) { s += e[j]; k++; }
      sm[i] = s / k;
    }
    // The quietest moment is often not between words: a double consonant (the tt of "tutto", the
    // cch of "macchina") is a short silence inside a word, as quiet and as long as a comma's pause.
    // The text tells them apart, roughly: each word's share of the letters says when it is said,
    // so where the words end, where a comma or full stop is, and where the double consonants are.
    const raw = clean(text).split(' ');
    const toks = raw.map(w => loose(w).replace(/[^\p{L}\p{N}]/gu, ''));
    const len = toks.map(w => w ? w.length + 1 : 0);
    const tot = len.reduce((p, q) => p + q, 0) || 1, at = k => sp.a + (sp.b - sp.a) * k / tot;
    const ends = [], stops = [], doubles = [];
    for (let k = 0, acc = 0; k < toks.length; k++) {
      if (!toks[k]) continue;
      for (const m of toks[k].matchAll(/([bcdfglmnpqrstvz])\1|cq/g)) doubles.push(at(acc + m.index + 1));
      acc += len[k];
      if (k < toks.length - 1) (/[,.;:!?…]["»”)]*$/.test(raw[k]) ? stops : ends).push(at(acc));
    }
    const dist = (t, list) => list.reduce((d, u) => Math.min(d, Math.abs(t - u)), Infinity);
    const atPause = i => dist(T(i), stops) <= 0.35;
    const nearEnd = i => dist(T(i), ends.concat(stops)) <= dist(T(i), doubles);
    const cuts = [];
    for (let s = sp.a; sp.b - s > PIECE_MAX;) {
      // Pieces of about even length: aim at an even split, look for a quiet moment near it.
      const left = sp.b - s, even = s + left / Math.max(2, Math.ceil(left / 2.8));
      const win = d => [F(Math.max(s + 1.2, even - d)), Math.min(n - 1, F(Math.min(s + 3.2, sp.b - 1, even + d)))];
      let [lo, hi] = win(1);
      if (hi < lo) break;
      // At a comma or full stop if there is one; else the quietest moment nearer a word's end
      // than a double consonant; else simply the quietest.
      const quietest = ok => {
        let k = -1;
        for (let i = lo; i <= hi; i++) if (ok(i) && (k < 0 || sm[i] < sm[k])) k = i;
        return k;
      };
      let best = quietest(atPause);
      const pause = best >= 0;
      if (!pause) [lo, hi] = win(0.6);
      if (best < 0) best = quietest(nearEnd);
      if (best < 0) best = quietest(() => true);
      // The middle of the quiet stretch around it.
      const q = sm[best] * 1.15 + 1e-4;
      let l = best, r = best;
      while (l > lo && sm[l - 1] <= q) l--;
      while (r < hi && sm[r + 1] <= q) r++;
      cuts.push({ t: T((l + r) / 2), pause });
      s = cuts[cuts.length - 1].t;
    }
    // Each piece starts a little before its cut and ends a little after the next. At a pause that
    // is enough. Elsewhere the cut may be inside a word, so the pieces overlap by about a syllable
    // more, and that word is heard whole in both.
    return [{ t: 0 }, ...cuts].map((c, i) => ({
      cut: c.t,
      a: i ? Math.max(0, c.t - (c.pause ? 0.05 : 0.25)) : 0,
      b: i < cuts.length ? Math.min(dur, cuts[i].t + (cuts[i].pause ? 0.12 : 0.35)) : dur
    }));
  }

  function optionsRow() {
    const wrap = el('div', 'popts-wrap');
    const row = el('div', 'row popts'), more = el('div', 'row popts more');
    // After an option, Enter checks (or goes on) again: the focus goes back to where you type.
    const refocus = () => {
      const f = box.querySelector('textarea:not([readonly]), .cloze input:not([readonly])') ||
        [...box.querySelectorAll('.pbody button.primary')].find(b => !b.hidden);
      if (f) f.focus();
    };
    const tick = (key, label, title, after) => {
      const l = el('label', 'check');
      const i = el('input');
      i.type = 'checkbox';
      i.checked = !!opts[key];
      i.onchange = () => { opts[key] = i.checked; saveOpts(); after(); refocus(); };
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
    sel.onchange = () => { opts.autoplay = +sel.value; saveOpts(); refocus(); };
    ap.append(sel);
    // The options that set how hard it is stay in view; the rest are one click away.
    const gear = btn('⚙ Options', 'Accents, the order of the clips, playing on start', () => {
      opts.more = !opts.more;
      saveOpts();
      more.hidden = !opts.more;
      gear.classList.toggle('on', opts.more);
    }, 'link gear');
    gear.addEventListener('mousedown', e => e.preventDefault());
    gear.classList.toggle('on', opts.more);
    more.hidden = !opts.more;
    row.append(
      tick('gaps', 'Only the gaps', 'Easier: the sentence is shown with some words missing; type only those', redo),
      tick('clue', 'Show the translation', 'See the translation while you listen', () => {
        if (S.clue) S.clue(); // what you typed stays
      }),
      tick('pieces', 'Long lines in pieces', 'A line with more than about 3.5 s of speech plays one piece at a time: type it, then Enter plays the next piece', () => {
        if (S.repiece) S.repiece(); // what you typed stays
      }),
      gear);
    more.append(
      tick('accents', 'Ignore accents', 'A word with a missing or wrong accent or apostrophe counts as right', () => {
        const r = box.querySelector('.rule');
        if (r) r.textContent = ruleText();
      }),
      tick('weak', 'Weakest first', 'From the next clip: those you have never done, then those with the lowest best score', () => {
        // The clip you are on stays, with what you typed; the ones after it are put in order.
        if (opts.weak) S.order = S.order.slice(0, S.i + 1).concat(S.order.slice(S.i + 1).sort(weakFirst));
      }),
      ap);
    wrap.append(row, more);
    return wrap;
  }

  function dictation(c) {
    S.cur = c;
    S.loop = null;
    const view = S.view = {}; // this page of the round; loops from an earlier page stop
    const here = () => !!S && S.view === view;
    S.checked = false;
    // piece: the one ▶ and ⌥P play; reached: the furthest one heard, so Enter goes on from there.
    const st = { hints: 0, revealed: new Set(), field: null, pieces: null, piece: 0, reached: 0, pos: 0, extra: 0, per: [] };
    const body = el('div', 'pbody dict');
    const target = words(c.text);
    let gaps = opts.gaps ? gapSet(c, target) : null;
    if (gaps && !gaps.size) gaps = null; // nothing long enough to blank out: type the whole sentence

    // --- sound
    let orig = null, span = null;
    const dur = () => (orig ? orig.x.length / orig.rate : c.duration || 1);
    // How many times you heard the line: each play of it (or of a part), and in pieces, the
    // piece you heard most. Hearing 4 pieces once each is one listen, not four.
    const listens = () => st.extra + st.per.reduce((m, v) => Math.max(m, v || 0), 0);
    // from..to in seconds (without `to`: to the end); k: the piece, if it is one.
    const listen = (rate = 1, from = 0, to = null, k = -1) => {
      if (k >= 0) st.per[k] = (st.per[k] || 0) + 1; else st.extra++;
      return playUrl(urlOf(c), rate, from, to);
    };
    const inPieces = () => !!st.pieces && st.pieces.length > 1;
    const morePieces = () => inPieces() && st.reached < st.pieces.length - 1;
    // ▶ and ⌥P: the piece you are on, or the whole line.
    function hear(rate = 1) {
      if (!inPieces()) return listen(rate);
      const p = st.pieces[st.piece];
      return listen(rate, p.a, p.b, st.piece);
    }
    function goPiece(k) {
      st.piece = Math.max(0, Math.min(st.pieces.length - 1, k));
      st.reached = Math.max(st.reached, st.piece);
      showPieces();
      return hear();
    }
    const nextPiece = () => goPiece(st.reached + 1);
    // ⌥A: the 2 seconds up to where the sound is, or where it stopped.
    function again() {
      const on = !player.paused && player.src === urlOf(c);
      let end = on ? player.currentTime : st.pos;
      if (end < 0.3) end = Math.min(dur(), 2); // nothing heard yet: the first 2 seconds
      return listen(1, Math.max(0, end - 2), end);
    }
    // After Check: around word i. Where it is said is estimated from its share of the sentence's letters.
    function hearWord(i) {
      const sp = span || { a: 0, b: dur() };
      const w = target.map(x => loose(x).length + 1);
      const upTo = k => w.slice(0, k).reduce((p, q) => p + q, 0);
      const total = upTo(w.length) || 1, len = sp.b - sp.a;
      const a = sp.a + len * upTo(i) / total, b = sp.a + len * upTo(i + 1) / total;
      return listen(1, Math.max(0, a - 0.6), Math.min(dur(), b + 0.6));
    }

    const playB = keyBtn('▶ Play', '⌥P', 'Play the line (in pieces: the piece you are on)', () => hear());
    const nextPB = keyBtn('Next piece', '⏎', 'Play the next piece you haven\'t heard (Enter)', () => nextPiece());
    const wholeB = keyBtn('▶ Whole', '', 'Play the whole line', () => listen());
    const hintB = keyBtn('💡 Hint', '⌥H', 'First letters, then one word at a time', () => hint());
    nextPB.hidden = wholeB.hidden = true;
    const ctl = el('div', 'row dctl');
    ctl.append(playB,
      keyBtn('🐢 0.75×', '⌥L', 'Slower', () => hear(0.75)),
      keyBtn('0.5×', '', 'Very slow', () => hear(0.5)),
      keyBtn('↺ 2 s', '⌥A', 'The last 2 seconds again', () => again()),
      nextPB, wholeB, hintB);

    // --- the wave: click to play from there (in pieces: that piece), drag over a part to loop it
    const cv = el('canvas', 'pwave small');
    const W = waveView(cv, '#e50914', (_, kind, s, e) => {
      if (!here()) return;
      if (kind === 'from' && S.loop && S.loop.W === W) { endLoop(); stopSound(); return; } // a click stops the loop
      if (kind === 'loop') { st.extra++; startLoop(W, s, e); return; }
      if (inPieces()) {
        let k = 0;
        st.pieces.forEach((p, i) => { if (s >= p.cut) k = i; });
        goPiece(k);
        return;
      }
      listen(1, Math.max(0, s - 0.1));
    });
    const best = c.dict ? `Your best: ${Math.round(c.dict.best * 100)}% (${c.dict.tries}×)` : 'New clip';
    const info = el('p', 'muted small', best);
    function paintWave() {
      if (!orig) return;
      const d = dur(), shades = [];
      if (inPieces()) {
        const next = st.pieces[st.piece + 1];
        shades.push({ from: st.pieces[st.piece].cut, to: next ? next.cut : d, color: 'rgba(255, 255, 255, .1)' });
        for (const q of st.pieces.slice(1)) shades.push({ from: q.cut, to: q.cut, color: 'rgba(255, 255, 255, .5)' });
      }
      W.set({ x: orig.x, rate: orig.rate, a: 0, b: d, secs: d, base: 0, url: urlOf(c), shades });
    }
    function showPieces() {
      const on = inPieces();
      setLb(playB, on ? `▶ Piece ${st.piece + 1} of ${st.pieces.length}` : '▶ Play');
      wholeB.hidden = !on;
      nextPB.hidden = !on || S.checked;
      nextPB.disabled = !morePieces();
      setKey(nextPB, morePieces() && !S.checked ? '⏎' : ''); // Enter goes to one of the two
      setKey(checkB, morePieces() ? '' : '⏎');
      if (ta) ta.placeholder = on ? 'Type what you hear. Enter plays the next piece; after the last one, it checks.' : 'Type what you hear, then press Enter';
      cv.title = (on ? 'Click a piece to hear it' : 'Click: play from here') + ' · Drag over a part: play it on a loop (click to stop)';
      info.textContent = best + (on
        ? ` · ${st.pieces.length} pieces: click one to hear it again, drag over a part to loop it`
        : ' · click the wave to play from there, drag over a part to loop it');
      paintWave();
    }
    const ready = c.audio.arrayBuffer().then(buf => {
      try { orig = msReadWav(buf); } catch (e) { orig = null; }
      if (!orig || !here()) return;
      span = speechSpan(orig.x, orig.rate, 0);
      st.pieces = opts.pieces ? piecesOf(orig.x, orig.rate, c.text) : null;
      showPieces();
    }).catch(() => {});
    S.redraw = paintWave;
    (function tick() {
      if (!here()) return;
      if (!player.paused && player.src === urlOf(c)) st.pos = player.currentTime;
      followHead(W);
      loopTick();
      requestAnimationFrame(tick);
    })();

    const hintLine = el('div', 'hint');
    hintLine.hidden = true;
    const clue = el('div', 'tr', (c.translations || []).map(t => t.text).join('\n'));
    clue.hidden = !opts.clue;

    // --- where you type. Enter: the next piece while there is one, then Check, then the next clip.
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
            if (morePieces()) return nextPiece(); // Tab moves between the gaps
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
        if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
        e.preventDefault();
        if (S.checked) go(S.i + 1);
        else if (morePieces()) nextPiece();
        else check();
      };
    }
    const rule = el('p', 'muted small rule', ruleText());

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
    const checkB = keyBtn('Check', '⏎', 'Check what you typed', () => check(), 'primary');
    const giveUp = btn("I don't know", 'Show the sentence', () => check(true));
    const retryB = btn('↻ Try again', 'Same clip, a clean page (⌥R)', () => go(S.i));
    const nextB = keyBtn('Next →', '⏎', 'The next clip', () => go(S.i + 1), 'primary');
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
          const i = +inp.dataset.k, t = target[i];
          const k = inp.classList.contains('given') ? 'given' : gradeWord(t, gaveUp ? '' : inp.value);
          return { inp, i, t, y: inp.value, k };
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
          hearable(s, m.i, hearWord);
          m.inp.replaceWith(s);
        }
      } else {
        const r = compare(c.text, gaveUp ? '' : ta.value, { accents: opts.accents });
        ta.readOnly = true;
        score = r.score;
        missed = r.ops.filter(o => o.k === 'miss' || o.k === 'wrong').map(o => o.t);
        line = `${r.right} of ${r.total} words right` + (r.close ? `, ${r.close} nearly` : '');
        diffEl = diffView(r.ops, hearWord);
      }
      checkB.hidden = giveUp.hidden = skip.hidden = hintB.hidden = nextPB.hidden = true;
      keys.hidden = rule.hidden = true;
      retryB.hidden = nextB.hidden = false;
      hintLine.hidden = true;
      clue.hidden = true;
      const pct = Math.round(score * 100);
      const extra = [listens() > 1 ? `listened ${listens()}×` : '', st.hints ? `${st.hints} hint${st.hints > 1 ? 's' : ''}` : ''].filter(Boolean).join(', ');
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
      legend.append(' · click a word to hear that part (the spot is estimated)');
      result.append(legend);
      // One entry per clip in this round: trying again replaces it.
      const entry = { c, score, missed, listens: listens(), hints: st.hints };
      const at = S.scores.findIndex(x => x.c === c);
      if (at >= 0) S.scores[at] = entry; else S.scores.push(entry);
      const pg = box.querySelector('.phead .prog');
      if (pg) pg.textContent = progress();
      const prev = c.dict || { tries: 0, best: 0 };
      c.dict = { tries: prev.tries + 1, best: Math.max(prev.best || 0, score), last: score, at: Date.now() };
      MSClips.update(c.id, { dict: c.dict }).catch(() => {});
      nextB.focus();
    }
    nextB.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); go(S.i + 1); } };
    S.hint = hint;
    S.listen = hear;
    S.again = again;
    S.retry = () => { if (S.checked) go(S.i); };
    S.clue = () => { clue.hidden = !opts.clue || S.checked; }; // after Check the translation is in the result
    // Enter when the cursor is not in a field (after a click on the page): what Enter in the field does.
    S.enter = () => {
      if (S.checked) { go(S.i + 1); return; }
      if (morePieces()) nextPiece();
      else if (!gaps) { check(); return; }
      const f = st.field && st.field.isConnected && !st.field.readOnly ? st.field : ta || inputs.find(x => !x.readOnly);
      if (f) f.focus();
    };
    S.repiece = () => {
      st.extra = listens(); // what you heard so far still counts
      st.per = [];
      st.pieces = opts.pieces && orig ? piecesOf(orig.x, orig.rate, c.text) : null;
      st.piece = st.reached = 0;
      showPieces();
    };

    body.append(optionsRow(), ctl, cv, info, clue, hintLine, gaps ? cloze : ta, rule, keys, acts, result);
    if (opts.autoplay) {
      setTimeout(async () => {
        await ready; // in pieces, the first piece
        for (let n = 0; n < opts.autoplay; n++) {
          if (!here() || S.checked) return;
          const seq = playSeq;
          if (n) {
            await new Promise(r => setTimeout(r, 900));
            if (!here() || S.checked || playSeq !== seq) return; // you played something during the pause
          }
          await hear();
          if (playSeq !== seq + 1) return; // you started something else
        }
      }, 250);
    }
    return body;
  }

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
    canvas.addEventListener('mousedown', e => e.preventDefault()); // the cursor stays where you type: Enter keeps working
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

  // A part of a wave played on a loop: S.loop = { seq, W, start, end }. Any other sound, or a
  // stop, ends it. loopTick() runs on every frame of the page that shows the wave.
  function startLoop(W, s, e) {
    endLoop(); // another wave may have had one
    playUrl(W.url, 1, W.base + s);
    S.loop = { seq: playSeq, W, start: W.base + s, end: W.base + e };
    W.sel = [s, e];
    W.over(W.at);
  }
  function endLoop() {
    const L = S && S.loop;
    if (!L) return;
    S.loop = null;
    L.W.sel = null;
    L.W.over(L.W.at);
  }
  function loopTick() {
    const L = S && S.loop;
    if (!L) return;
    if (playSeq !== L.seq) endLoop();
    else if (player.currentTime >= L.end || player.ended) {
      player.currentTime = L.start;
      if (player.paused) player.play().catch(() => {});
    }
  }
  // The moving line on a wave while its sound plays.
  function followHead(W) {
    let at = null;
    if (W.url && !player.paused && player.src === W.url) {
      const t = player.currentTime - W.base;
      if (t >= -0.05 && t <= W.len() + 0.1) at = Math.max(0, Math.min(W.len(), t));
    }
    if (at !== W.at) W.over(at);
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
    const repeatB = keyBtn('● Repeat after it', '⏎', 'Plays the clip, beeps, then records you. Enter again stops.', () => repeatAfter(), 'primary');
    // While you listen or record, the other sounds stay off: they would end up in your take.
    const mineB = keyBtn('▶ You', '⌥M', 'Play your take', () => { if (!S.busy) playMine(); });
    const bothB = keyBtn('▶ Both', '⌥B', 'The original, then you', () => { if (!S.busy) both(); });
    const trimB = keyBtn('✂ Trim', '⌥T', 'Cut the start or end of this clip here. Saves the clip and updates its Anki card.', () => toggleTrim());
    const back = keyBtn('←', '', 'Previous clip (←)', () => go(S.i - 1));
    back.disabled = S.i === 0;
    mineB.disabled = bothB.disabled = true;
    const pbar = el('div', 'pbar');
    pbar.append(
      keyBtn('▶ Original', '⌥P', 'Play the clip', () => { if (!S.busy) play(c); }),
      keyBtn('🐢 0.75×', '⌥L', 'Play it slower', () => { if (!S.busy) play(c, 0.75); }),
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
    function pick(W, kind, s, e) {
      if (!here() || S.busy) return;
      if (kind === 'from' && S.loop && S.loop.W === W) { endLoop(); stopSound(); return; } // a click stops the loop
      if (kind === 'from') { playUrl(W.url, 1, W.base + s); return; }
      startLoop(W, s, e);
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
    // Timed in milliseconds, not frames: a 120 Hz screen draws twice as many frames per second.
    let quietSince = 0, held = 0, last = performance.now();
    (function tick() {
      if (!here()) return;
      const now = performance.now(), dt = Math.min(100, now - last);
      last = now;
      const lv = micLevel();
      held = Math.max(lv, held * Math.pow(0.93, dt / 16.7)); // falls back slowly, so short sounds stay visible
      fill.style.width = Math.min(100, Math.sqrt(held) * 140) + '%';
      fill.classList.toggle('rec', !!S.rec);
      // Two seconds of recording with nothing at all: say so straight away (once).
      if (!S.rec || lv >= 0.003) quietSince = 0;
      else if (!quietSince) quietSince = now;
      else if (quietSince > 0 && now - quietSince >= 2000) {
        quietSince = -1;
        say('● Recording, but the microphone hears nothing. ' + SILENT_HELP);
      }
      // Moving lines on the waves, and the loop.
      followHead(w1);
      followHead(w2);
      loopTick();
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
        if (!(await getMic()) || !here()) return; // ask for the microphone before you listen
        say('Listen…');
        await play(c);
        if (!here()) return;
        await beep();
        if (!here()) return;
        const stream = await getMic(); // again: you may have picked another microphone while listening
        if (!stream || !here()) return;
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
        // The words you missed most, with the small words apart: fast speech nearly swallows them,
        // so they are often what a learner misses, and worth listening for.
        const n = new Map();
        for (const x of done) for (const w of x.missed || []) { const k = strict(w); n.set(k, (n.get(k) || 0) + 1); }
        if (n.size) {
          const lang = roundLang();
          const chips = list => {
            const row = el('div', 'chips');
            for (const [w, k] of list.sort((a, b) => b[1] - a[1]).slice(0, 30)) row.append(el('span', 'chip', k > 1 ? `${w} ×${k}` : w));
            return row;
          };
          const small = [...n].filter(([w]) => isSmall(w, lang)), other = [...n].filter(([w]) => !isSmall(w, lang));
          const count = list => list.reduce((p, [, k]) => p + k, 0);
          d.append(el('h2', '', 'Words you missed'));
          if (small.length) {
            d.append(el('h3', '', SMALL[lang] ? 'Small words: articles, prepositions, pronouns…' : 'Short words'), chips(small),
              el('p', 'muted small', `${count(small)} of your ${count(small) + count(other)} misses. These words are short and unstressed, ` +
                'so fast speech nearly swallows them: listen for them in the next clips.'));
          }
          if (other.length) {
            if (small.length) d.append(el('h3', '', 'Other words'));
            d.append(chips(other));
          }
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
    // An ⌥ key that types a letter of the language you practise (ą on a Polish keyboard) or AltGr
    // on Windows: let it type.
    if (S.mode === 'dictation' && e.altKey &&
      ((e.getModifierState && e.getModifierState('AltGraph')) ||
        (e.key.length === 1 && (ACCENTS[roundLang()] || '').includes(e.key.toLowerCase())))) return;
    const hear = rate => (S.mode === 'dictation' && S.listen ? S.listen(rate) : play(c, rate));
    const busy = S.mode === 'shadowing' && S.busy; // listening or recording: no other sound
    if (e.altKey && e.code === 'KeyP') { e.preventDefault(); if (!busy) hear(1); return; }
    if (e.altKey && e.code === 'KeyL') { e.preventDefault(); if (!busy) hear(0.75); return; }
    if (S.mode === 'dictation') {
      if (e.altKey && e.code === 'KeyH') { e.preventDefault(); if (S.hint) S.hint(); }
      else if (e.altKey && e.code === 'KeyR') { e.preventDefault(); if (S.retry) S.retry(); }
      else if (e.altKey && e.code === 'KeyA') { e.preventDefault(); if (S.again) S.again(); }
      else if (e.key === 'Enter' && !e.isComposing && S.enter && !e.target.matches('textarea, input, select, button')) {
        e.preventDefault(); // the cursor is not in a field (a click elsewhere on the page)
        S.enter();
      }
      return;
    }
    // A ticked box takes no typing, and the microphone list keeps only the keys that choose in it:
    // Enter and the ⌥ keys still work after a click there.
    if (e.target.matches('textarea, input:not([type=checkbox])')) return;
    if (e.target.matches('select') && !e.altKey && e.key !== 'Enter') return;
    if (e.altKey && e.code === 'KeyT') { e.preventDefault(); if (S.toggleTrim) S.toggleTrim(); return; }
    if (S.trimKey && S.trimKey(e)) { e.preventDefault(); return; } // ← / → move a trim edge
    if (e.altKey && e.code === 'KeyM') { e.preventDefault(); if (!busy) playMine(); }
    else if (e.altKey && e.code === 'KeyB') { e.preventDefault(); if (S.both && !busy) S.both(); }
    else if (e.key === 'Enter' && !e.target.matches('button')) { e.preventDefault(); if (S.repeatAfter) S.repeatAfter(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); go(S.i + 1); }
    else if (e.key === 'ArrowLeft' && S.i > 0) { e.preventDefault(); go(S.i - 1); }
  }, true);

  return { open, compare };
})();

$('dictation').onclick = () => Practice.open('dictation');
$('shadowing').onclick = () => Practice.open('shadowing');
