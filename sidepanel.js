// Multi Subtitles: Phrases panel (Chrome side panel). Lists every subtitle line of the video in the
// active tab; pick one or several lines, adjust the start and end, preview, and save them as audio clips.
/* global MSClips */
'use strict';

const $ = id => document.getElementById(id);
let tabId = null;
let info = null;            // from the page: { title, key, lines: [{ start, end, text, tr }], error }
let picked = new Set();     // selected lines (indices into info.lines), not necessarily next to each other
let anchor = -1;            // where a Shift-click range starts
let nudge = { s: 0, e: 0 }; // seconds added to the start / end of the selection
let nowIdx = -1;
let busy = false;
let saved = new Set();      // start times (0.1 s) of lines already saved from this video
let recording = false;

const fmt = t => {
  t = Math.max(0, t || 0);
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = Math.floor(t % 60);
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s).padStart(2, '0');
};
const fmtExact = t => fmt(t) + '.' + Math.floor(((t % 1) + 1) % 1 * 10);
const key10 = t => Math.round(t * 10);

// `tid`: a fixed tab, for work that must stay with the tab it started in when you switch tabs.
async function ask(msg, tid = tabId) {
  if (tid == null) return null;
  try { return await chrome.tabs.sendMessage(tid, msg); } catch (e) { return null; }
}

function setMsg(text) { $('msg').textContent = text || ''; }

// ------------------------------------------------------------------ loading
async function loadSaved() {
  saved = new Set();
  if (!info || !info.title) return;
  try {
    for (const c of await MSClips.all()) if (c.title === info.title) saved.add(key10(c.vtStart));
  } catch (e) { /* ignore */ }
}

async function loadLines() {
  const r = await ask({ type: 'lines' });
  const keyChanged = !info || !r || r.key !== info.key;
  info = r;
  if (keyChanged) {
    picked = new Set(); anchor = -1; nudge = { s: 0, e: 0 }; nowIdx = -1;
    // Claude's picks stay, but only count (and are highlighted) on their own video.
    if (agPicks.length) {
      if (picksHere()) for (const p of agPicks) if (p.on) for (let i = p.first; i <= p.last; i++) picked.add(i);
      renderPicks();
    }
  }
  await loadSaved();
  renderLines();
  renderBar();
  if (typeof loadPrep === 'function') loadPrep(); // prep.js: the warm-up list of this episode
}

function notice() {
  if (!info) return 'No video in this tab. Start a video (reload the tab if the extension was just updated), and this panel fills in.';
  if (info.error === 'noLang') return 'Pick a subtitle language in the extension menu first. The first language you show is the one saved with the sound; the others become the translation.';
  if (info.error === 'loading') return 'The subtitles are still loading…';
  if (!recording) return 'Recording is off. Click ● Record (or press ⌥S on the video) before saving.';
  return null;
}

function renderLines() {
  $('title').textContent = (info && info.title) || 'Phrases';
  const n = notice();
  $('notice').hidden = !n;
  $('notice').textContent = n || '';
  const list = $('lines');
  list.textContent = '';
  if (!info || !info.lines) return;
  const q = $('search').value.trim().toLowerCase();
  const frag = document.createDocumentFragment();
  info.lines.forEach((l, i) => {
    if (q && !(l.text + '\n' + (l.tr || '')).toLowerCase().includes(q)) return;
    const li = document.createElement('li');
    li.dataset.i = i;
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = fmt(l.start);
    const b = document.createElement('div');
    b.className = 'b';
    const x = document.createElement('div');
    x.className = 'x';
    x.textContent = l.text;
    b.append(x);
    if (l.tr) {
      const tr = document.createElement('div');
      tr.className = 'tr';
      tr.textContent = l.tr;
      b.append(tr);
    }
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'pick';
    box.title = 'Add this line to the selection';
    li.append(box, t, b);
    if (saved.has(key10(l.start))) {
      const m = document.createElement('span');
      m.className = 'mark';
      m.title = 'Already saved';
      m.textContent = '✓';
      li.append(m);
    }
    const jump = document.createElement('button');
    jump.className = 'jump';
    jump.type = 'button';
    jump.textContent = '▶';
    jump.title = 'Play the video from here';
    jump.onclick = e => { e.stopPropagation(); ask({ type: 'jump', time: l.start - 0.3 }); };
    li.append(jump);
    frag.append(li);
  });
  list.append(frag);
  markRows();
}

function markRows() {
  for (const li of $('lines').children) {
    const i = Number(li.dataset.i);
    const on = picked.has(i);
    li.classList.toggle('sel', on);
    li.classList.toggle('now', i === nowIdx);
    const box = li.querySelector('.pick');
    if (box) box.checked = on;
  }
}

// ------------------------------------------------------------------ selection
const order = () => [...picked].sort((x, y) => x - y);
const contiguous = idx => idx.length > 0 && idx[idx.length - 1] - idx[0] + 1 === idx.length;

// each = one clip per line; otherwise the lines (next to each other) become one clip.
function selectedItems(each) {
  const idx = order();
  if (!idx.length || !info || !info.lines) return [];
  const ls = idx.map(i => info.lines[i]);
  if (each) return ls.map(l => ({ start: l.start + nudge.s, end: l.end + nudge.e, text: l.text }));
  return [{ start: ls[0].start + nudge.s, end: ls[ls.length - 1].end + nudge.e, text: ls.map(l => l.text).join('\n') }];
}

function renderBar() {
  if (!info || !info.lines) { $('bar').hidden = true; return; }
  const idx = order();
  const n = idx.length;
  $('bar').hidden = n === 0;
  if (!n) return;
  const together = contiguous(idx);
  if (together) {
    const it = selectedItems(false)[0];
    $('selInfo').textContent = `${n === 1 ? '1 line' : n + ' lines'} · ${fmtExact(it.start)} → ${fmtExact(it.end)} (${(it.end - it.start).toFixed(1)} s)`;
  } else {
    $('selInfo').textContent = `${n} separate lines · ${fmt(info.lines[idx[0]].start)} … ${fmt(info.lines[idx[n - 1]].start)}`;
  }
  $('nS').textContent = (nudge.s > 0 ? '+' : '') + nudge.s.toFixed(1);
  $('nE').textContent = (nudge.e > 0 ? '+' : '') + nudge.e.toFixed(1);
  // Lines that aren't next to each other can only be saved one clip per line.
  $('saveOne').hidden = !together;
  $('saveOne').textContent = n < 2 ? 'Save clip' : 'Save as one clip';
  $('saveEach').hidden = n < 2;
  $('saveEach').textContent = together ? 'Save each line' : `Save ${n} clips`;
  $('saveEach').className = together ? '' : 'primary';
  $('previewBtn').hidden = !together;
  $('hint').hidden = n > 1;
  for (const id of ['saveOne', 'saveEach', 'previewBtn']) $(id).disabled = busy;
}

// mode: 'one' = only this line, 'toggle' = add or remove it, 'range' = everything from the last clicked line to here
function select(i, mode) {
  if (mode === 'toggle') {
    if (picked.has(i)) picked.delete(i); else picked.add(i);
    anchor = i;
  } else if (mode === 'range' && anchor >= 0) {
    for (let k = Math.min(anchor, i); k <= Math.max(anchor, i); k++) picked.add(k);
  } else {
    picked = new Set([i]);
    anchor = i;
    nudge = { s: 0, e: 0 };
  }
  setMsg('');
  markRows();
  renderBar();
}

$('lines').addEventListener('click', e => {
  const li = e.target.closest('li');
  if (!li) return;
  const i = Number(li.dataset.i);
  if (e.target.classList.contains('pick')) select(i, e.shiftKey ? 'range' : 'toggle');
  else select(i, e.shiftKey ? 'range' : e.metaKey || e.ctrlKey ? 'toggle' : 'one');
});
$('lines').addEventListener('dblclick', e => {
  const li = e.target.closest('li');
  if (li) ask({ type: 'jump', time: info.lines[Number(li.dataset.i)].start - 0.3 });
});
$('clearSel').onclick = () => { picked = new Set(); anchor = -1; markRows(); renderBar(); };
for (const b of document.querySelectorAll('.nudges button')) {
  b.onclick = () => {
    const k = b.dataset.n;
    nudge[k] = Math.round((nudge[k] + Number(b.dataset.d)) * 10) / 10;
    renderBar();
  };
}

document.addEventListener('keydown', e => {
  // Keys on buttons, menus and fields do their own thing (Enter presses the button, arrows change the menu).
  if (e.target.closest('input, button, select, textarea, a, [contenteditable]') || !info || !info.lines) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const d = e.key === 'ArrowDown' ? 1 : -1;
    const idx = order();
    const from = !idx.length ? (nowIdx >= 0 ? nowIdx - d : -d) : d > 0 ? idx[idx.length - 1] : idx[0];
    const i = Math.max(0, Math.min(info.lines.length - 1, from + d));
    select(i, e.shiftKey ? 'range' : 'one');
    const li = $('lines').querySelector(`li[data-i="${i}"]`);
    if (li) li.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && picked.size) {
    e.preventDefault();
    save(!contiguous(order()));
  }
});

// ------------------------------------------------------------------ recording, preview, save
async function recRefresh() {
  let st = { tabId: null };
  try { st = (await chrome.runtime.sendMessage({ type: 'recStatus' })) || st; } catch (e) { /* ignore */ }
  const was = recording;
  recording = st.tabId != null && st.tabId === tabId;
  $('recBtn').textContent = recording ? '■ Stop' : '● Record';
  $('recBtn').classList.toggle('on', recording);
  if (was !== recording) renderLines();
}

async function startRecording() {
  // Chrome only allows this right after you open the extension on the tab. If it refuses, the menu or ⌥S work.
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  const r = await chrome.runtime.sendMessage({ type: 'recStart', tabId, streamId });
  if (!r || r.error) throw new Error((r && r.error) || 'no answer');
}

$('recBtn').onclick = async () => {
  try {
    if (recording) await chrome.runtime.sendMessage({ type: 'recStop' });
    else await startRecording();
  } catch (e) {
    $('notice').hidden = false;
    $('notice').textContent = "Chrome didn't allow recording from this panel. Click the extension icon → Record this tab, or press ⌥S on the video.";
  }
  recRefresh();
};

$('previewBtn').onclick = async () => {
  const it = selectedItems(false)[0];
  if (!it) return;
  setMsg('Playing the selection…');
  const r = await ask({ type: 'preview', start: it.start, end: it.end });
  setMsg(r && r.error ? r.error : '');
};

// Lines close together are recorded in one replay; the page can take up to about 100 s of video at once.
function groups(items) {
  const out = [];
  for (const it of items.slice().sort((x, y) => x.start - y.start)) {
    const g = out[out.length - 1];
    // Together only when they nearly touch: the replay plays everything between them.
    const prevEnd = g ? Math.max(...g.map(x => x.end)) : -Infinity;
    if (g && it.start - prevEnd <= 4 && it.end - g[0].start <= 90) g.push(it); else out.push([it]);
  }
  return out;
}

let saveStopped = false, saveTab = null;
// Stops a running save after the line being recorded (the video returns to where it was).
function stopSaving() {
  if (!busy) return;
  saveStopped = true;
  if (saveTab != null) ask({ type: 'cancelSave' }, saveTab);
}

// Saves the items (one clip each) in groups. Returns the ids of the saved clips.
// pad: extra seconds on both sides (CLAUDE_PAD for lines Claude chose).
const CLAUDE_PAD = 0.2;
async function runSave(items, setText, pad) {
  if (!items.length || busy) return [];
  if (!recording) {
    try { await startRecording(); await recRefresh(); } catch (e) {
      setText('Recording is off. Click the extension icon → Record this tab (or press ⌥S on the video), then save again.');
      return [];
    }
  }
  busy = true;
  saveStopped = false;
  renderBar();
  const tid = tabId; // every part goes to this tab, even if you switch tabs meanwhile
  saveTab = tid;
  const gs = groups(items);
  const ids = [];
  let last = null, failed = null;
  for (let k = 0; k < gs.length; k++) {
    if (saveStopped) { failed = 'stopped.'; break; }
    const part = gs.length > 1 ? `${k + 1} of ${gs.length}` : '';
    setText(`Saving ${items.length > 1 ? items.length + ' clips' : ''}${part ? ` (part ${part})` : ''}…\nThe video jumps to each line to record it, then returns.`);
    const r = await ask({ type: 'saveItems', items: gs[k], part, pad: pad || 0 }, tid);
    if (saveStopped) { for (const x of (r && r.results) || []) if (x.ok) ids.push(x.id); failed = 'stopped.'; break; }
    if (!r) { failed = 'No answer from the page. Reload the tab and try again.'; break; }
    if (r.error) { failed = r.error; break; }
    const ok = (r.results || []).filter(x => x.ok);
    for (const x of ok) ids.push(x.id);
    last = r;
    if (!ok.length) { failed = String(r.message || 'nothing was recorded.').replace(/^Not saved:\s*/, ''); break; }
  }
  busy = false;
  saveTab = null;
  if (failed === 'stopped.') setText(`Stopped. Saved ${ids.length} of ${items.length} clips.`);
  else if (failed) setText((ids.length ? `Saved ${ids.length} of ${items.length}. ` : '') + 'Not saved: ' + failed);
  else setText(gs.length === 1 && last && last.message ? last.message : `✓ Saved ${ids.length} of ${items.length} clips.`);
  if (ids.length) { await loadSaved(); renderLines(); }
  renderBar();
  return ids;
}

function save(each) { return runSave(selectedItems(each), setMsg); }
$('saveOne').onclick = () => save(false);
$('saveEach').onclick = () => save(true);

$('search').addEventListener('input', renderLines);

// ------------------------------------------------------------------ Auto-pick (Claude chooses the phrases)
let agPicks = [];     // [{ first, last, why, note, on }]
let agFor = null;     // { tabId, key }: the video the picks belong to
let agAbort = null;
let agSaving = false; // the save button is "Stop" meanwhile
const agMsg = t => { $('agMsg').textContent = t || ''; };

async function agentSettings() {
  const sync = await chrome.storage.sync.get({ agentLevel: 'A2', agentCount: 10, agentFocus: '' });
  $('agLevel').value = sync.agentLevel;
  $('agCount').value = String(sync.agentCount);
  $('agFocus').value = sync.agentFocus;
}
for (const [id, key, num] of [['agLevel', 'agentLevel'], ['agCount', 'agentCount', true], ['agFocus', 'agentFocus']]) {
  $(id).addEventListener('change', () => chrome.storage.sync.set({ [key]: num ? Number($(id).value) : $(id).value.trim() }));
}

$('agentBtn').onclick = () => {
  const open = $('agent').hidden;
  $('agent').hidden = !open;
  $('agentBtn').classList.toggle('on', open);
};

function pickText(p) { return info.lines.slice(p.first, p.last + 1).map(l => l.text).join('\n'); }
// The picks belong to one video in one tab.
// Line numbers only match while the panel shows the same lines Claude read.
const linesSig = ls => `${ls.length}:${ls.length ? ls[0].start + ':' + ls[ls.length - 1].end : ''}`;
const picksHere = () => !!(agFor && info && info.lines && tabId === agFor.tabId && info.key === agFor.key && linesSig(info.lines) === agFor.sig);

function renderPicks() {
  const list = $('agList');
  list.textContent = '';
  for (const p of agPicks) {
    const li = document.createElement('li');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = p.on;
    cb.onchange = () => { p.on = cb.checked; syncPicked(); };
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = fmt(p.start);
    t.title = 'Show this line in the list';
    const b = document.createElement('div');
    const x = document.createElement('div');
    x.className = 'x';
    x.textContent = p.text;
    x.title = 'Show this line in the list';
    const why = document.createElement('div');
    why.className = 'why';
    why.textContent = p.why;
    const note = document.createElement('div');
    note.className = 'note';
    note.textContent = p.note;
    b.append(x, why, note);
    const show = () => {
      const row = $('lines').querySelector(`li[data-i="${p.first}"]`);
      if (row) { $('follow').checked = false; row.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
    };
    t.onclick = show;
    x.onclick = show;
    li.append(cb, t, b);
    list.append(li);
  }
  const n = agPicks.filter(p => p.on).length;
  $('agActs').hidden = !agPicks.length;
  $('agSave').textContent = agSaving ? '■ Stop' : `Save ${n} picked clip${n === 1 ? '' : 's'}`;
  $('agSave').disabled = agSaving ? false : !n || busy || !picksHere();
  $('agSave').title = picksHere() ? '' : `These picks are for “${agFor && agFor.title}”. Go back to that video to save them.`;
}

// Highlight the picked lines in the main list too.
function syncPicked() {
  picked = new Set();
  if (picksHere()) for (const p of agPicks) if (p.on) for (let i = p.first; i <= p.last; i++) picked.add(i);
  anchor = -1;
  markRows();
  renderBar();
  renderPicks();
}

$('agGo').onclick = async () => {
  if (!window.MSAgent) { agMsg('Auto-pick is still loading. Try again in a second.'); return; }
  if (!info || !info.lines || !info.lines.length) { agMsg('No subtitle lines yet. Start the video and pick a subtitle language first.'); return; }
  const { anthropicKey } = await chrome.storage.local.get({ anthropicKey: '' });
  if (!anthropicKey) {
    agMsg('Auto-pick needs your Anthropic API key. Open the clips page (menu → Clips…) and paste it under “Claude (Auto-pick)”.');
    return;
  }
  // Claude's line numbers refer to exactly these lines: keep them, since the panel refreshes `info`
  // while Claude works (and the lines can change, e.g. when the subtitle language is switched).
  const lines = info.lines, recurring = info.recurring;
  const askedFor = { tabId, key: info.key, title: info.title, sig: linesSig(lines) };
  agAbort = new AbortController();
  $('agGo').disabled = true;
  $('agCancel').hidden = false;
  agPicks = [];
  renderPicks();
  agMsg(`Claude is reading ${info.lines.length} lines and choosing phrases… (usually under a minute)`);
  const r = await window.MSAgent.autoPick({
    apiKey: anthropicKey,
    lines,
    langs: info.langs || [],
    level: $('agLevel').value,
    count: Number($('agCount').value),
    focus: $('agFocus').value.trim(),
    title: info.title,
    recurring,
    signal: agAbort.signal
  });
  agAbort = null;
  $('agGo').disabled = false;
  $('agCancel').hidden = true;
  if (r.error) { agMsg(r.error); return; }
  if (tabId !== askedFor.tabId || !info || !info.lines || info.key !== askedFor.key) {
    agMsg('The video or tab changed while Claude was choosing, so its picks were dropped. Go back to that video and run Auto-pick again.');
    return;
  }
  agFor = askedFor;
  const textOf = p => lines.slice(p.first, p.last + 1).map(l => l.text).join('\n');
  agPicks = r.picks.filter(p => lines[p.first] && lines[p.last])
    .map(p => ({ ...p, on: true, start: lines[p.first].start, end: lines[p.last].end, text: textOf(p) }));
  agMsg(agPicks.length
    ? `Claude picked ${agPicks.length} phrases. Untick any you don't want, check them with ▶ Preview below, then save.`
    : 'Claude found nothing worth picking. Try another focus or level.');
  syncPicked();
};
$('agCancel').onclick = () => { if (agAbort) agAbort.abort(); };

// Sends saved clips to Anki (skipping those "Send each new clip to Anki" already sent) and adds
// the outcome to the message line with this id.
async function sendIdsToAnki(ids, msgId) {
  let sent = 0, err = null;
  for (const id of ids) {
    const c = await MSClips.get(id).catch(() => null);
    if (c && c.anki) { sent++; continue; }
    try {
      const r = await chrome.runtime.sendMessage({ type: 'ankiSend', id });
      if (r && r.error) throw new Error(r.error);
      sent++;
    } catch (e) { err = (e && e.message) || String(e); break; }
  }
  $(msgId).textContent += err ? `\nAnki: ${err}` : `\n→ ${sent} added to Anki.`;
}

$('agSave').onclick = async () => {
  if (!picksHere()) {
    agMsg('These picks are for another video. Go back to it, or run Auto-pick again here.');
    return;
  }
  const chosen = agPicks.filter(p => p.on);
  const items = chosen.map(p => ({ start: p.start, end: p.end, text: p.text, note: p.note }));
  if (busy) { if (agSaving) stopSaving(); return; } // the button is "Stop" while saving
  agSaving = true;
  renderPicks();
  const ids = await runSave(items, agMsg, CLAUDE_PAD);
  agSaving = false;
  renderPicks();
  if (ids.length && $('agAnki').checked) await sendIdsToAnki(ids, 'agMsg');
  renderPicks();
};

agentSettings();

// ------------------------------------------------------------------ follow the video
function lineAt(t) {
  const ls = (info && info.lines) || [];
  let lo = 0, hi = ls.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (ls[m].start <= t) lo = m + 1; else hi = m; }
  return lo - 1 >= 0 && ls[lo - 1].end + 0.6 > t ? lo - 1 : -1;
}

async function tick() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const id = tab ? tab.id : null;
  if (id !== tabId) { tabId = id; info = null; await loadLines(); recRefresh(); return; }
  const now = await ask({ type: 'now' });
  if (!now) { if (info) { info = null; renderLines(); renderBar(); } return; }
  if (!info || info.error || now.key !== info.key) { await loadLines(); return; }
  const i = lineAt(now.time);
  if (i !== nowIdx) {
    nowIdx = i;
    markRows();
    if ($('follow').checked && i >= 0 && !busy) {
      const li = $('lines').querySelector(`li[data-i="${i}"]`);
      if (li) li.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }
}

async function main() {
  await tick();
  setInterval(tick, 400);
  setInterval(recRefresh, 1500);
  setInterval(() => { if (info && !info.error && !busy) loadLines(); }, 15000); // new languages or lines loaded later
}

main();
