// Multi Subtitles: clips page. Lists the saved audio clips, plays them for listening practice,
// sends them to Anki and saves them to the Downloads folder.
/* global MSClips, MSAnki, MS_CLIP_DEFAULTS, msClipFileName, msWav, msReadWav, msFade */
'use strict';

const $ = id => document.getElementById(id);
const audio = $('audio');
let clips = [];      // all clips, newest first (audio blobs included)
let settings = { ...MS_CLIP_DEFAULTS };
let urls = new Map(); // id -> object URL
let playing = null;   // { order, i, rep, stop }

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
const clock = t => {
  t = Math.floor(t || 0);
  return `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
};
const sendingAnki = new Set(); // clip ids on their way to Anki: never send one twice at once
let sendingAll = false;
const urlOf = c => {
  if (!urls.has(c.id)) urls.set(c.id, URL.createObjectURL(c.audio));
  return urls.get(c.id);
};

async function load() {
  clips = (await MSClips.all()).sort((a, b) => b.created - a.created);
  const titles = [...new Set(clips.map(c => c.title || 'Untitled'))].sort();
  const sel = $('show');
  const prev = sel.value;
  sel.textContent = '';
  sel.append(new Option('All videos', ''));
  for (const t of titles) sel.append(new Option(t, t));
  if (titles.includes(prev)) sel.value = prev;
  render();
}

function shown() {
  const q = $('search').value.trim().toLowerCase();
  const title = $('show').value;
  return clips.filter(c => (!title || (c.title || 'Untitled') === title) &&
    (!q || [c.text, c.title, ...(c.translations || []).map(t => t.text)].join('\n').toLowerCase().includes(q)));
}

function render() {
  const list = $('list');
  list.textContent = '';
  const items = shown();
  for (const c of items) {
    const li = el('li', 'clip');
    li.dataset.id = c.id;
    const play = el('button', 'play', '▶');
    play.title = 'Play';
    play.onclick = () => playOne(c);
    const body = el('div', 'body');
    body.append(el('div', 'text', c.text));
    const tr = (c.translations || []).map(t => t.text).join('\n');
    if (tr) body.append(el('div', 'tr', tr));
    if (c.note) body.append(el('div', 'note', c.note));
    body.append(el('div', 'src', `${c.title || 'Untitled'} · ${clock(c.vtStart)} · ${c.duration.toFixed(1)} s` +
      (c.dict ? ` · dictation best ${Math.round(c.dict.best * 100)}%` : '') + (c.shadow ? ` · repeated ${c.shadow.tries}×` + (() => {
      const b = [c.shadow.bestWords != null ? `words ${Math.round(c.shadow.bestWords * 100)}%` : '', c.shadow.bestMelody != null ? `melody ${Math.round(c.shadow.bestMelody * 100)}%` : ''].filter(Boolean);
      return b.length ? ` (best: ${b.join(', ')})` : '';
    })() : '')));
    body.onclick = () => li.classList.add('revealed');
    const acts = el('div', 'acts');
    const anki = el('button', c.anki ? 'sent' : '', c.anki ? '✓ Anki' : '→ Anki');
    anki.title = c.anki ? 'Already in Anki. Click to add it again.' : 'Add to Anki';
    anki.onclick = () => sendOne(c, anki);
    const dl = el('button', '', '⬇');
    dl.title = 'Save the sound file to Downloads';
    dl.onclick = () => download([c]);
    const del = el('button', 'danger', '×');
    del.title = 'Delete this clip';
    del.onclick = async () => { await MSClips.remove(c.id); clips = clips.filter(x => x !== c); render(); };
    const trim = el('button', ed && ed.id === c.id ? 'on' : '', '✂ Trim');
    trim.title = 'Trim the sound or edit the text';
    trim.onclick = () => (ed && ed.id === c.id ? closeEditor() : openEditor(c));
    acts.append(trim, anki, dl, del);
    li.append(play, body, acts);
    if (ed && ed.id === c.id) li.append(editorFor(c));
    list.append(li);
  }
  $('empty').hidden = clips.length > 0;
  $('count').textContent = clips.length ? `${items.length === clips.length ? '' : items.length + ' of '}${clips.length} clips` : '';
  for (const id of ['playAll', 'dictation', 'shadowing', 'ankiAll', 'dlAll', 'delAll']) $(id).disabled = !items.length || (id === 'ankiAll' && sendingAll);
  document.body.classList.toggle('hide', $('hideText').checked);
  markPlaying();
}

// ------------------------------------------------------------------ playback
function markPlaying() {
  const id = playing && playing.order[playing.i] && playing.order[playing.i].id;
  for (const li of document.querySelectorAll('.clip')) li.classList.toggle('playing', String(id) === li.dataset.id);
}

function stopPlaying() {
  if (playing) playing.stopped = true;
  playing = null;
  audio.pause();
  if (finishCurrent) finishCurrent();
  $('playAll').textContent = '▶ Play all';
  markPlaying();
}

const wait = ms => new Promise(r => setTimeout(r, ms));
let finishCurrent = null; // ends the clip that is playing now (used by Stop)
function playClip(c) {
  return new Promise(resolve => {
    const done = () => { if (finishCurrent === done) finishCurrent = null; resolve(); };
    finishCurrent = done;
    audio.onended = audio.onerror = done;
    audio.src = urlOf(c);
    audio.play().catch(done);
  });
}

async function playList(order, repeat, gapMs, loop) {
  stopPlaying();
  const p = { order, i: 0, stopped: false };
  playing = p;
  $('playAll').textContent = '■ Stop';
  do {
    for (p.i = 0; p.i < order.length && !p.stopped; p.i++) {
      markPlaying();
      const li = document.querySelector(`.clip[data-id="${order[p.i].id}"]`);
      if (li) li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      for (let r = 0; r < repeat && !p.stopped; r++) {
        await playClip(order[p.i]);
        if (!p.stopped) await wait(gapMs);
      }
      if (li && !p.stopped) li.classList.add('revealed');
    }
  } while (loop() && !p.stopped && order.length);
  if (playing === p) stopPlaying();
}

function playOne(c) {
  playList([c], 1, 0, () => false);
}

$('playAll').onclick = () => {
  if (playing) return stopPlaying();
  let order = shown();
  if ($('shuffle').checked) {
    order = order.slice();
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  } else {
    order = order.slice().sort((a, b) => (a.title || '').localeCompare(b.title || '') || a.vtStart - b.vtStart);
  }
  playList(order, Number($('repeat').value), Number($('gap').value) * 1000, () => $('loop').checked);
};

document.addEventListener('keydown', e => {
  if (document.body.classList.contains('practicing')) return; // practice.js has its own keys
  if (e.target.matches('input, select, textarea')) return;
  if (e.code === 'Space') { e.preventDefault(); if (playing) stopPlaying(); else $('playAll').click(); }
});

// ------------------------------------------------------------------ trim editor
let ed = null; // { id, x: Float32Array, rate, a, b (seconds kept), text, tr, msg, node, ctx, t0 }
const dur = () => ed.x.length / ed.rate;
const fmtS = t => t.toFixed(2) + ' s';

async function openEditor(c) {
  stopPlaying();
  closeEditor(true);
  try {
    const { x, rate } = msReadWav(await c.audio.arrayBuffer());
    ed = { id: c.id, x, rate, a: 0, b: x.length / rate, text: c.text || '', tr: (c.translations || []).map(t => t.text).join('\n'), msg: '' };
  } catch (e) {
    $('bulkMsg').textContent = "Can't trim this clip: " + ((e && e.message) || e);
    return;
  }
  render();
  const li = document.querySelector(`.clip[data-id="${c.id}"]`);
  if (li) li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function closeEditor(silent) {
  stopSelection();
  ed = null;
  if (!silent) render();
}

function editorFor(c) {
  const box = el('div', 'editor');
  const canvas = el('canvas', 'wave');
  const times = el('div', 'row times');
  const nud = (label, k, d) => {
    const b = el('button', 'nudge', label);
    b.type = 'button';
    b.title = `${k === 'a' ? 'Start' : 'End'} ${d < 0 ? 'earlier' : 'later'} by ${Math.abs(d)} s (Shift: 0.01 s)`;
    b.onclick = e => { setEdge(k, ed[k] + (e.shiftKey ? d / 10 : d)); };
    return b;
  };
  const aOut = el('output'), bOut = el('output'), lenOut = el('span', 'muted');
  const startGrp = el('span', 'grp'); startGrp.append('Start ', nud('−', 'a', -0.1), aOut, nud('+', 'a', 0.1));
  const endGrp = el('span', 'grp'); endGrp.append('End ', nud('−', 'b', -0.1), bOut, nud('+', 'b', 0.1));
  times.append(startGrp, endGrp, lenOut);

  const btns = el('div', 'row');
  const playSel = el('button', '', '▶ Play kept part');
  playSel.onclick = () => playSelection(ed.a, ed.b);
  const playEnd = el('button', '', '▶ Last 1.5 s');
  playEnd.title = 'Check the end without hearing the whole clip';
  playEnd.onclick = () => playSelection(Math.max(ed.a, ed.b - 1.5), ed.b);
  const reset = el('button', '', 'Reset');
  reset.title = 'Keep the whole clip again';
  reset.onclick = () => { ed.a = 0; ed.b = dur(); update(); };
  btns.append(playSel, playEnd, reset);

  const sentence = el('textarea');
  sentence.rows = 2;
  sentence.value = ed.text;
  sentence.oninput = () => { ed.text = sentence.value; };
  const transl = el('textarea');
  transl.rows = 2;
  transl.value = ed.tr;
  transl.oninput = () => { ed.tr = transl.value; };
  const l1 = el('label', 'tfield'); l1.append(el('span', '', 'Sentence'), sentence);
  const l2 = el('label', 'tfield'); l2.append(el('span', '', 'Translation'), transl);
  const swap = el('button', 'link', '⇅ Swap');
  swap.title = 'Swap sentence and translation';
  swap.onclick = () => { [ed.text, ed.tr] = [ed.tr, ed.text]; sentence.value = ed.text; transl.value = ed.tr; };

  const save = el('div', 'row');
  const ok = el('button', 'primary', c.anki ? 'Save (and update Anki)' : 'Save');
  ok.onclick = () => saveEdit(c);
  const cancel = el('button', '', 'Cancel');
  cancel.onclick = () => closeEditor();
  save.append(ok, cancel);
  if (c.audioOriginal && !ed.restored) {
    const orig = el('button', 'link', 'Restore the original sound');
    orig.onclick = () => restoreOriginal(c);
    save.append(orig);
  }
  const msg = el('p', 'muted emsg', ed.msg);
  box.append(canvas, times, btns, l1, l2, swap, save, msg);

  // ---- waveform with draggable start / end
  let peaks = null;
  function draw(playAt) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w) return;
    const dpr = devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); peaks = null; }
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!peaks) {
      peaks = new Float32Array(Math.ceil(w));
      const per = ed.x.length / peaks.length;
      for (let i = 0; i < peaks.length; i++) {
        let m = 0;
        for (let j = Math.floor(i * per), e = Math.floor((i + 1) * per); j < e; j++) m = Math.max(m, Math.abs(ed.x[j]));
        peaks[i] = m;
      }
    }
    const css = getComputedStyle(document.documentElement);
    const fg = css.getPropertyValue('--text').trim(), mute = css.getPropertyValue('--muted').trim(), acc = css.getPropertyValue('--accent').trim();
    g.clearRect(0, 0, w, h);
    const xa = ed.a / dur() * w, xb = ed.b / dur() * w;
    for (let i = 0; i < peaks.length; i++) {
      const ph = Math.max(1, peaks[i] * (h - 6));
      g.fillStyle = i >= xa && i <= xb ? fg : mute;
      g.globalAlpha = i >= xa && i <= xb ? 0.9 : 0.35;
      g.fillRect(i, (h - ph) / 2, 1, ph);
    }
    g.globalAlpha = 1;
    g.fillStyle = acc;
    for (const x of [xa, xb]) { g.fillRect(Math.round(x) - 1, 0, 3, h); g.fillRect(Math.round(x) - 5, 0, 11, 6); }
    if (playAt != null) { g.fillStyle = fg; g.fillRect(Math.round(playAt / dur() * w), 0, 1, h); }
  }
  function update() {
    aOut.textContent = fmtS(ed.a);
    bOut.textContent = fmtS(ed.b);
    lenOut.textContent = `keeps ${(ed.b - ed.a).toFixed(2)} of ${dur().toFixed(2)} s`;
    draw();
  }
  function setEdge(k, t) {
    const gap = 0.1;
    ed[k] = k === 'a' ? Math.max(0, Math.min(t, ed.b - gap)) : Math.min(dur(), Math.max(t, ed.a + gap));
    update();
  }
  ed.draw = draw;
  ed.update = update;

  let drag = null;
  const timeAt = e => { const r = canvas.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * dur(); };
  canvas.addEventListener('pointerdown', e => {
    const t = timeAt(e);
    drag = Math.abs(t - ed.a) <= Math.abs(t - ed.b) ? 'a' : 'b';
    canvas.setPointerCapture(e.pointerId);
    setEdge(drag, t);
  });
  canvas.addEventListener('pointermove', e => {
    if (drag) setEdge(drag, timeAt(e));
    else { const t = timeAt(e), r = canvas.getBoundingClientRect(); canvas.style.cursor = Math.min(Math.abs(t - ed.a), Math.abs(t - ed.b)) / dur() * r.width < 10 ? 'ew-resize' : 'pointer'; }
  });
  canvas.addEventListener('pointercancel', () => { drag = null; });
  canvas.addEventListener('pointerup', () => {
    if (!drag) return;
    const k = drag;
    drag = null;
    // Hear the edge you just moved.
    if (k === 'a') playSelection(ed.a, Math.min(ed.b, ed.a + 1.5)); else playSelection(Math.max(ed.a, ed.b - 1.5), ed.b);
  });
  requestAnimationFrame(update);
  return box;
}

let selCtx = null;
function stopSelection() {
  if (ed && ed.node) { try { ed.node.stop(); } catch (e) { /* ignore */ } ed.node = null; }
}
function playSelection(a, b) {
  if (!ed) return;
  stopPlaying();
  stopSelection();
  selCtx = selCtx || new AudioContext();
  const buf = selCtx.createBuffer(1, ed.x.length, ed.rate);
  buf.copyToChannel(ed.x, 0);
  const node = selCtx.createBufferSource();
  node.buffer = buf;
  node.connect(selCtx.destination);
  const t0 = selCtx.currentTime;
  node.start(t0, a, Math.max(0.05, b - a));
  ed.node = node;
  const mine = ed;
  const tickDraw = () => {
    if (ed !== mine || mine.node !== node) return;
    const at = a + (selCtx.currentTime - t0);
    if (at >= b) { mine.draw(); return; }
    mine.draw(at);
    requestAnimationFrame(tickDraw);
  };
  node.onended = () => { if (mine.node === node) { mine.node = null; mine.draw(); } };
  requestAnimationFrame(tickDraw);
}

// The changes that keep only a..b (seconds) of the sound x, with short fades. The first untrimmed
// sound is kept once, so it can be restored later. Shared with Shadowing (practice.js).
function trimChanges(c, x, rate, a, b) {
  const i0 = Math.max(0, Math.round(a * rate)), i1 = Math.min(x.length, Math.round(b * rate));
  const y = msFade(x.slice(i0, i1), rate);
  const ch = { audio: msWav(y, rate), duration: y.length / rate };
  if (!c.audioOriginal) ch.audioOriginal = c.audio;
  return ch;
}
// Stores the changes, drops the cached sound and updates the Anki card. Returns a note about Anki.
async function storeClip(c, changes) {
  const clip = await MSClips.update(c.id, changes);
  if (!clip) throw new Error('this clip was deleted.');
  Object.assign(c, clip);
  const listed = clips.find(x => x.id === c.id); // the page may have reloaded its list meanwhile
  if (listed && listed !== c) Object.assign(listed, clip);
  if (urls.has(c.id)) { URL.revokeObjectURL(urls.get(c.id)); urls.delete(c.id); }
  if (!c.anki || !changes.audio && !('text' in changes)) return '';
  try { await MSAnki.updateClip(c, settings); return ' The Anki card was updated too.'; } catch (e) { return ' Anki not updated: ' + ((e && e.message) || e); }
}

async function saveEdit(c) {
  stopSelection();
  const i0 = Math.round(ed.a * ed.rate), i1 = Math.round(ed.b * ed.rate);
  const trimmed = i0 > 0 || i1 < ed.x.length;
  const restored = !!ed.restored && !!c.audioOriginal;
  const changes = {
    text: ed.text.trim(),
    translations: ed.tr.trim() ? [{ lang: ((c.translations || [])[0] || {}).lang || '', text: ed.tr.trim() }] : []
  };
  if (trimmed) {
    Object.assign(changes, trimChanges(c, ed.x, ed.rate, ed.a, ed.b));
  } else if (restored) {
    changes.audio = c.audioOriginal;
    changes.audioOriginal = null;
    changes.duration = ed.x.length / ed.rate;
  }
  let ankiNote;
  try { ankiNote = await storeClip(c, changes); } catch (e) {
    ed.msg = 'Not saved: ' + ((e && e.message) || e);
    render();
    return;
  }
  const note = (trimmed ? `Trimmed to ${c.duration.toFixed(2)} s.` : restored ? 'The original sound is back.' : 'Text saved.') + ankiNote;
  ed = null;
  render();
  $('bulkMsg').textContent = note;
}

// Loads the untrimmed sound into the editor only: nothing changes until Save, Cancel keeps the trim,
// and your text edits stay.
async function restoreOriginal(c) {
  stopSelection();
  if (!ed || ed.id !== c.id) return;
  const { x, rate } = msReadWav(await c.audioOriginal.arrayBuffer());
  Object.assign(ed, { x, rate, a: 0, b: x.length / rate, restored: true });
  ed.msg = 'This is the original sound. Save to keep it' + (c.anki ? ' (and update Anki)' : '') + ', or Cancel to keep the trimmed one.';
  render();
}

window.addEventListener('resize', () => { if (ed && ed.draw) ed.draw(); });

// ------------------------------------------------------------------ Anki
async function sendOne(c, btn) {
  if (c.anki || sendingAnki.has(c.id)) return;
  sendingAnki.add(c.id);
  btn.disabled = true;
  btn.textContent = '…';
  try {
    const noteId = await MSAnki.addClip(c, settings);
    c.anki = noteId;
    await MSClips.update(c.id, { anki: noteId });
    btn.textContent = '✓ Anki';
    btn.className = 'sent';
  } catch (e) {
    btn.textContent = '→ Anki';
    $('ankiMsg').textContent = (e && e.message) || String(e);
    $('ankiMsg').scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  sendingAnki.delete(c.id);
  btn.disabled = false;
}

$('ankiAll').onclick = async () => {
  if (sendingAll) return;
  const todo = shown().filter(c => !c.anki && !sendingAnki.has(c.id));
  const msg = $('bulkMsg');
  if (!todo.length) { msg.textContent = 'All of these are already in Anki.'; return; }
  sendingAll = true;
  $('ankiAll').disabled = true;
  let done = 0, stopped = null;
  for (const c of todo) {
    if (c.anki || sendingAnki.has(c.id)) continue;
    msg.textContent = `Sending ${done + 1} of ${todo.length} to Anki…`;
    sendingAnki.add(c.id);
    try {
      c.anki = await MSAnki.addClip(c, settings);
      await MSClips.update(c.id, { anki: c.anki }); // at once, so a later error can't lead to a second copy
      done++;
      if (done === 1) {
        // Show the address that worked (it may have been found on another port).
        try { const u = await MSAnki.check(settings); if (u !== settings.ankiUrl) { settings.ankiUrl = u; $('ankiUrl').value = u; } } catch (e) { /* the send itself worked */ }
      }
    } catch (e) {
      stopped = (e && e.message) || String(e);
    } finally {
      sendingAnki.delete(c.id);
    }
    if (stopped) break;
  }
  sendingAll = false;
  $('ankiAll').disabled = false;
  msg.textContent = stopped ? `Sent ${done} of ${todo.length}. Stopped: ${stopped}` : `Sent ${done} clips to the “${settings.ankiDeck}” deck.`;
  render();
};

$('ankiTest').onclick = async () => {
  const msg = $('ankiMsg');
  msg.textContent = 'Asking Anki… (if a window opens in Anki, click Yes)';
  try {
    const url = await MSAnki.check(settings);
    if (url !== settings.ankiUrl) { settings.ankiUrl = url; $('ankiUrl').value = url; }
    msg.textContent = `Connected to AnkiConnect at ${url}. Cards go to the “${settings.ankiDeck}” deck.`;
  } catch (e) {
    msg.textContent = `${(e && e.message) || e} Open Anki, check that AnkiConnect is installed and that the address matches its webBindPort.`;
  }
};

// ------------------------------------------------------------------ downloads
async function download(list) {
  const msg = $('bulkMsg');
  const folder = 'Multi Subtitles clips';
  const rows = [['Audio', 'Sentence', 'Translation', 'Source'].join('\t')];
  const cell = s => String(s || '').replace(/[\t\r\n]+/g, ' ').trim();
  for (const c of list) {
    const name = msClipFileName(c);
    await chrome.downloads.download({ url: urlOf(c), filename: `${folder}/${name}`, conflictAction: 'overwrite', saveAs: false });
    rows.push([`[sound:${name}]`, cell(c.text), cell((c.translations || []).map(t => t.text).join(' / ')), cell(MSAnki.sourceOf(c))].join('\t'));
  }
  if (list.length > 1) {
    const tsv = URL.createObjectURL(new Blob([rows.join('\n') + '\n'], { type: 'text/tab-separated-values;charset=utf-8' }));
    await chrome.downloads.download({ url: tsv, filename: `${folder}/clips.tsv`, conflictAction: 'overwrite', saveAs: false });
    setTimeout(() => URL.revokeObjectURL(tsv), 60000);
    msg.textContent = `Saved ${list.length} sound files and clips.tsv (a list with the text) to Downloads/${folder}.`;
  } else {
    msg.textContent = `Saved ${msClipFileName(list[0])} to Downloads/${folder}.`;
  }
}
$('dlAll').onclick = () => download(shown()).catch(e => { $('bulkMsg').textContent = 'Could not save: ' + ((e && e.message) || e); });

// The first click remembers exactly which clips it asked about; the second deletes those, even if
// the filter changed in between.
let delArm = null; // { ids, timer }
$('delAll').onclick = async () => {
  const btn = $('delAll');
  if (!delArm) {
    const ids = shown().map(c => c.id);
    if (!ids.length) return;
    btn.textContent = `Click again to delete ${ids.length}`;
    delArm = { ids, timer: setTimeout(() => { delArm = null; btn.textContent = 'Delete…'; }, 4000) };
    return;
  }
  const { ids, timer } = delArm;
  clearTimeout(timer);
  delArm = null;
  btn.textContent = 'Delete…';
  stopPlaying();
  for (const id of ids) await MSClips.remove(id);
  $('bulkMsg').textContent = `Deleted ${ids.length} clips.`;
  await load();
};

// ------------------------------------------------------------------ settings
function bindSettings() {
  for (const k of ['ankiUrl', 'ankiDeck', 'clipPadBefore', 'clipPadAfter', 'clipShift']) {
    const input = $(k);
    input.value = settings[k];
    input.addEventListener('change', () => {
      let v = input.type === 'number' ? Number(input.value) : input.value.trim();
      if (input.type === 'number' && !Number.isFinite(v)) v = MS_CLIP_DEFAULTS[k];
      if (k === 'ankiUrl' && !v) v = MS_CLIP_DEFAULTS.ankiUrl;
      if (k === 'ankiDeck' && !v) v = MS_CLIP_DEFAULTS.ankiDeck;
      input.value = v;
      settings[k] = v;
      chrome.storage.sync.set({ [k]: v });
    });
  }
  // The API key lives in local storage (this browser only), not in synced settings.
  const key = $('anthropicKey');
  chrome.storage.local.get({ anthropicKey: '' }).then(v => {
    key.value = v.anthropicKey;
    $('keyMsg').textContent = v.anthropicKey ? 'A key is saved.' : '';
  });
  key.addEventListener('change', async () => {
    const v = key.value.trim();
    await chrome.storage.local.set({ anthropicKey: v });
    $('keyMsg').textContent = v ? 'Key saved. Auto-pick is ready in the Phrases panel.' : 'Key removed.';
  });
  const bridge = $('bridgeOn');
  bridge.checked = settings.bridgeOn;
  bridge.addEventListener('change', () => { settings.bridgeOn = bridge.checked; chrome.storage.sync.set({ bridgeOn: bridge.checked }); });
  const auto = $('ankiAuto');
  auto.checked = settings.ankiAuto;
  auto.addEventListener('change', () => { settings.ankiAuto = auto.checked; chrome.storage.sync.set({ ankiAuto: auto.checked }); });
}

function bindView() {
  try {
    const v = JSON.parse(localStorage.getItem('clipsView') || '{}');
    for (const k of ['repeat', 'gap']) if (v[k]) $(k).value = v[k];
    for (const k of ['shuffle', 'hideText', 'loop']) $(k).checked = !!v[k];
  } catch (e) { /* ignore */ }
  const remember = () => {
    try {
      localStorage.setItem('clipsView', JSON.stringify({
        repeat: $('repeat').value, gap: $('gap').value, shuffle: $('shuffle').checked, hideText: $('hideText').checked, loop: $('loop').checked
      }));
    } catch (e) { /* ignore */ }
  };
  for (const k of ['repeat', 'gap', 'shuffle', 'loop']) $(k).addEventListener('change', remember);
  $('hideText').addEventListener('change', () => { remember(); for (const li of document.querySelectorAll('.revealed')) li.classList.remove('revealed'); render(); });
  $('search').addEventListener('input', render);
  $('show').addEventListener('change', render);
}

async function main() {
  settings = { ...MS_CLIP_DEFAULTS, ...(await chrome.storage.sync.get(MS_CLIP_DEFAULTS)) };
  bindSettings();
  bindView();
  await load();
  // New clips saved while this page is open show up when you come back to it.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !playing && !document.body.classList.contains('practicing')) load(); });
}

main();
