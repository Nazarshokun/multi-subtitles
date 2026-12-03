// Multi Subtitles: practice modes on the clips page, for the clips currently shown.
//  - Dictation: hear a clip, type what you heard, then see each word marked right, nearly right
//    (accent, apostrophe or a small slip) or missed.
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
  function compare(target, typed) {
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
        ops.push({ t: A[i], y: B[j], k: 'close' }, { t: A[i + 1], y: B[j], k: strict(A[i + 1]) === loose(A[i + 1]) ? 'ok' : 'close' });
        i += 2; j++;
      } else if (i < n && j < m && a[i] === b[j]) { ops.push({ t: A[i], y: B[j], k: strict(A[i]) === strict(B[j]) ? 'ok' : 'close' }); i++; j++; }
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
    const right = out.filter(o => o.k === 'ok').length;
    const close = out.filter(o => o.k === 'close').length;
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
  function playUrl(url, rate = 1) {
    stopSound();
    playSeq++;
    return new Promise(resolve => {
      const done = () => { player.onended = player.onerror = null; resolve(); };
      player.onended = player.onerror = done;
      player.src = url;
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

  async function getMic() {
    if (mic && mic.active) return mic;
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      return mic;
    } catch (e) {
      say('Chrome did not allow the microphone. Click the microphone or lock icon in the address bar, allow it, then try again.');
      return null;
    }
  }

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
  function speechSpan(x, rate) {
    const s0 = Math.min(x.length - 1, Math.floor(SKIP * rate));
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
    if ($('shuffle').checked) {
      for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    } else {
      order.sort((a, b) => (a.title || '').localeCompare(b.title || '') || a.vtStart - b.vtStart);
    }
    S = { mode, order, i: 0, scores: [], showText: true };
    document.body.classList.add('practicing');
    box.hidden = false;
    show();
  }

  function close() {
    stopRec();
    stopSound();
    forgetMine();
    if (mic) { mic.getTracks().forEach(t => t.stop()); mic = null; }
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
    const f = box.querySelector('textarea');
    if (f) f.focus();
    else { box.tabIndex = -1; box.focus({ preventScroll: true }); }
  }

  // ---------------------------------------------------------------- dictation
  function dictation(c) {
    S.cur = c;
    S.checked = false;
    const body = el('div', 'pbody');
    const ctl = el('div', 'row');
    const hint = el('div', 'hint', words(c.text).map(w => { const ch = [...w]; return ch[0] + '·'.repeat(Math.max(0, ch.length - 1)); }).join(' '));
    hint.hidden = true;
    ctl.append(
      btn('▶ Play', 'Play again (⌥P)', () => play(c)),
      btn('🐢 0.75×', 'Play slower (⌥L)', () => play(c, 0.75)),
      btn('Hint', 'Show the first letter of each word', () => { hint.hidden = false; })
    );
    const ta = el('textarea');
    ta.rows = 3;
    ta.placeholder = 'Type what you hear, then press Enter';
    ta.spellcheck = false;
    ta.setAttribute('autocorrect', 'off');
    ta.setAttribute('autocapitalize', 'off');
    const result = el('div', 'result');
    const acts = el('div', 'row');
    const checkB = btn('Check', 'Enter', () => check(), 'primary');
    const giveUp = btn("I don't know", 'Show the sentence', () => check(true));
    const nextB = btn('Next →', 'Enter', () => go(S.i + 1), 'primary');
    nextB.hidden = true;
    const back = btn('← Previous', '', () => go(S.i - 1));
    back.disabled = S.i === 0;
    acts.append(back, checkB, giveUp, nextB);

    function check(gaveUp) {
      if (S.checked) return;
      S.checked = true;
      const r = compare(c.text, gaveUp ? '' : ta.value);
      ta.readOnly = true;
      checkB.hidden = giveUp.hidden = true;
      nextB.hidden = false;
      result.textContent = '';
      const pct = Math.round(r.score * 100);
      const line = el('p', 'score ' + (pct >= 90 ? 'good' : pct >= 60 ? 'mid' : 'low'),
        `${pct}% · ${r.right} of ${r.total} words right` + (r.close ? `, ${r.close} nearly` : ''));
      result.append(line, diffView(r.ops));
      const tr = (c.translations || []).map(t => t.text).join('\n');
      if (tr) result.append(el('div', 'tr', tr));
      if (c.note) result.append(el('div', 'note', c.note));
      const legend = el('p', 'legend muted');
      legend.append(el('span', 'w ok', 'right'), ' ', el('span', 'w close', 'nearly'), ' ', el('span', 'w miss', 'missed'), ' ', el('s', 'w extra', 'extra'));
      result.append(legend);
      S.scores.push({ c, score: r.score });
      const prev = c.dict || { tries: 0, best: 0 };
      c.dict = { tries: prev.tries + 1, best: Math.max(prev.best || 0, r.score), last: r.score, at: Date.now() };
      MSClips.update(c.id, { dict: c.dict }).catch(() => {});
      nextB.focus();
    }

    ta.onkeydown = e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!S.checked) check(); else go(S.i + 1); }
    };
    nextB.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); go(S.i + 1); } };
    body.append(ctl, hint, ta, acts, result);
    setTimeout(() => { if (S && S.cur === c) play(c); }, 250);
    return body;
  }

  // ---------------------------------------------------------------- shadowing
  function shadowing(c) {
    S.cur = c;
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

    const nav = el('div', 'row');
    const back = btn('← Previous', '←', () => go(S.i - 1));
    back.disabled = S.i === 0;
    nav.append(back, btn('Next →', '→', () => go(S.i + 1)));

    body.append(showT, text, tr, ctl, wl1, cv1, wl2, cv2, cmp, msgEl, nav);

    let orig = null;
    c.audio.arrayBuffer().then(buf => {
      try { orig = msReadWav(buf); } catch (e) { orig = null; }
      redraw();
    });
    function redraw() {
      if (!S || S.cur !== c) return;
      const od = orig ? orig.x.length / orig.rate : c.duration;
      const md = S.mine ? S.mine.b - S.mine.a : 0;
      const secs = Math.max(od, md, 0.5);
      if (orig) drawWave(cv1, orig.x, orig.rate, 0, od, secs, '#e50914');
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
          say(`The recording is silent: “${name}” picked up almost nothing. Check that it is the microphone you speak into (macOS: System Settings → Sound → Input; Chrome: the camera/mic icon in the address bar), then press Again.`);
          return;
        }
        const od = c.duration || (orig ? orig.x.length / orig.rate : 0);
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
        d.append(el('p', 'score', `Done: ${done.length} clips, ${avg}% of the words right on average.`));
        const hard = done.filter(x => x.score < 0.9).sort((a, b) => a.score - b.score);
        if (hard.length) {
          d.append(el('h2', '', 'Hardest'));
          const ul = el('ul', 'hard');
          for (const x of hard.slice(0, 8)) ul.append(el('li', '', `${Math.round(x.score * 100)}% · ${clean(x.c.text)}`));
          d.append(ul);
          d.append(btn(`Practise these ${hard.length} again`, '', () => {
            S = { mode: 'dictation', order: hard.map(x => x.c), i: 0, scores: [], showText: true };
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
    if (e.altKey && e.code === 'KeyP') { e.preventDefault(); play(c); return; }
    if (e.altKey && e.code === 'KeyL') { e.preventDefault(); play(c, 0.75); return; }
    if (S.mode !== 'shadowing' || e.target.matches('textarea, input, select')) return;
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
