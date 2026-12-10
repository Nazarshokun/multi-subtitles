'use strict';

const DEFAULTS = {
  enabled: true,
  langs: [],
  colors: [],
  fontSize: 4.2,
  bottom: 9,
  bgOpacity: 0.55,
  hideNative: true,
  trMode: 'show'
};
const PALETTE = ['#ffffff', '#ffe066', '#8fd3ff', '#b8f5c4', '#ffb3c7', '#d7b8ff'];
const RANK = { sub: 0, cc: 1, tr: 2, asr: 3 };

const $ = id => document.getElementById(id);
let settings = { ...DEFAULTS };
let tabId = null;
let frames = [];       // [{ frameId, result }] from content scripts that have a video or tracks
let available = [];    // one entry per language
let translations = []; // YouTube auto-translation targets
let pageError = null;
let lastRenderSig = '';

function el(tag, props = {}, text) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k in n) n[k] = v;
    else n.setAttribute(k, v);
  }
  if (text != null) n.textContent = text;
  return n;
}

// ------------------------------------------------------------------ storage
let saveTimer = null;
function save(now) {
  clearTimeout(saveTimer);
  const write = () => chrome.storage.sync.set(settings);
  if (now) write(); else saveTimer = setTimeout(write, 200);
}
function fillColors() {
  const c = settings.colors.slice(0, settings.langs.length);
  while (c.length < settings.langs.length) c.push(PALETTE[c.length % PALETTE.length]);
  settings.colors = c;
}
function addLang(lang) {
  if (settings.langs.includes(lang)) return;
  fillColors();
  settings.langs.push(lang);
  settings.colors.push(PALETTE[(settings.langs.length - 1) % PALETTE.length]);
  save(true);
  render(true);
}
function removeLang(lang) {
  fillColors();
  const i = settings.langs.indexOf(lang);
  if (i < 0) return;
  settings.langs.splice(i, 1);
  settings.colors.splice(i, 1);
  save(true);
  render(true);
}
function moveLang(i, d) {
  fillColors();
  const j = i + d;
  if (j < 0 || j >= settings.langs.length) return;
  for (const arr of [settings.langs, settings.colors]) [arr[i], arr[j]] = [arr[j], arr[i]];
  save(true);
  render(true);
}

// ------------------------------------------------------------------ talking to the page
async function runInFrames(msg, frameIds) {
  const target = frameIds && frameIds.length ? { tabId, frameIds } : { tabId, allFrames: true };
  const res = await chrome.scripting.executeScript({
    target,
    func: m => (window.__multiSub ? window.__multiSub.handle(m) : null),
    args: [msg]
  });
  return res.filter(r => r && r.result).map(r => ({ frameId: r.frameId, result: r.result }));
}

async function refresh() {
  if (tabId == null) return;
  try {
    frames = await runInFrames({ type: 'describe' });
    pageError = null;
  } catch (e) {
    frames = [];
    pageError = "Subtitles can't be added on this page.";
  }
  const byLang = new Map();
  for (const f of frames) {
    for (const t of f.result.tracks) {
      const cur = byLang.get(t.lang);
      const better = !cur || (cur.notLoaded && !t.notLoaded) ||
        (!!cur.notLoaded === !!t.notLoaded && (RANK[t.kind] ?? 9) < (RANK[cur.kind] ?? 9));
      if (better) byLang.set(t.lang, t);
    }
  }
  available = [...byLang.values()].sort((a, b) => a.label.localeCompare(b.label));
  const tl = new Map();
  for (const f of frames) for (const x of f.result.translations || []) tl.set(x.lang, x.label);
  translations = [...tl].map(([lang, label]) => ({ lang, label })).sort((a, b) => a.label.localeCompare(b.label));
  render();
}

// ------------------------------------------------------------------ rendering
function labelFor(lang) {
  const a = available.find(t => t.lang === lang);
  if (a) return a.label;
  const t = translations.find(x => x.lang === lang);
  if (t) return t.label;
  if (lang.startsWith('file:')) return lang.slice(5);
  return lang;
}

function statusEl(status) {
  if (!status || status === 'ready') return null;
  if (status === 'not loaded') {
    return el('span', { class: 'status', title: "Netflix hasn't sent this language yet. Pick it once in Netflix's own subtitle menu, then switch back." }, 'pick once in Netflix menu');
  }
  const isErr = status.startsWith('error');
  return el('span', { class: 'status' + (isErr ? ' error' : ''), title: status }, isErr ? 'failed' : status);
}

const VERSION = chrome.runtime.getManifest().version;
const isStale = () => frames.some(f => f.result.version !== VERSION);

function notice() {
  if (pageError) return pageError;
  if (isStale()) return 'The extension was updated. Reload this tab (Cmd+R) so the page uses the new version.';
  if (!frames.length) return 'No video found on this page yet. Start the video, then open this menu again.';
  const site = (frames.find(f => f.result.isTop) || frames[0]).result.site;
  const hasSiteTracks = available.some(t => !t.lang.startsWith('file:'));
  if (frames.some(f => f.result.needsTemplate)) {
    return "YouTube: if the subtitles don't appear in a few seconds, switch the CC button on once for this video (and reload the tab if that doesn't help).";
  }
  if (site === 'netflix' && !hasSiteTracks) {
    const top = (frames.find(f => f.result.site === 'netflix') || frames[0]).result;
    const d = top.diag;
    const report = d
      ? `Report: subtitle lists ${d.subtitleLists}, tracks ${d.tracks}, skipped ${d.skipped}` +
        `, formats [${d.profiles.join(', ')}], video id ${top.key}, ids seen [${top.keys.join(', ')}]` +
        (d.errors.length ? `, errors: ${d.errors.join(' | ')}` : '')
      : 'Report: the page hook did not answer.';
    return 'No subtitle list yet. Reload the Netflix tab (Cmd+R), then start the video.\n' + report;
  }
  if (!hasSiteTracks) return 'No subtitle tracks found on this page. You can still load a subtitle file below.';
  if (site === 'netflix' && available.some(t => t.notLoaded)) {
    return 'Netflix sends some languages only after you pick them once in its own subtitle menu (marked below).';
  }
  return null;
}

function render(force) {
  const sig = JSON.stringify([settings, available, translations, frames.length, frames.map(f => f.result.peeks || 0).join(), pageError, $('filter').value]);
  if (!force && sig === lastRenderSig) return;
  lastRenderSig = sig;

  $('enabled').checked = settings.enabled;
  $('fontSize').value = settings.fontSize;
  $('bottom').value = settings.bottom;
  $('bgOpacity').value = settings.bgOpacity;
  $('hideNative').checked = settings.hideNative;
  renderTr();

  const n = notice();
  $('notice').hidden = !n;
  $('notice').textContent = n || '';

  // Showing (ordered)
  const showing = $('showing');
  showing.textContent = '';
  settings.langs.forEach((lang, i) => {
    const track = available.find(t => t.lang === lang);
    const li = el('li', { class: track ? '' : 'missing', title: track ? lang : 'Not available on this video' });
    const color = el('input', { type: 'color', value: settings.colors[i] || PALETTE[i % PALETTE.length], title: 'Text colour' });
    color.addEventListener('change', () => { fillColors(); settings.colors[i] = color.value; save(true); });
    li.append(color, el('span', { class: 'name' }, labelFor(lang)));
    const st = track && statusEl(track.status);
    if (st) li.append(st);
    const up = el('button', { type: 'button', class: 'icon', title: 'Move up' }, '↑');
    const down = el('button', { type: 'button', class: 'icon', title: 'Move down' }, '↓');
    const rm = el('button', { type: 'button', class: 'icon', title: 'Remove' }, '×');
    up.disabled = i === 0;
    down.disabled = i === settings.langs.length - 1;
    up.onclick = () => moveLang(i, -1);
    down.onclick = () => moveLang(i, 1);
    rm.onclick = () => removeLang(lang);
    li.append(up, down, rm);
    showing.append(li);
  });
  $('showingEmpty').hidden = settings.langs.length > 0;

  // Available
  const q = $('filter').value.trim().toLowerCase();
  const list = $('available');
  list.textContent = '';
  const shown = available.filter(t => !q || t.label.toLowerCase().includes(q) || t.lang.toLowerCase().includes(q));
  for (const t of shown) {
    const id = 'cb-' + t.lang;
    const cb = el('input', { type: 'checkbox', id, checked: settings.langs.includes(t.lang) });
    cb.addEventListener('change', () => (cb.checked ? addLang(t.lang) : removeLang(t.lang)));
    const li = el('li');
    const lab = el('label', { class: 'name', htmlFor: id }, t.label);
    li.append(cb, lab);
    const st = t.notLoaded ? statusEl('not loaded') : null;
    if (st) li.append(st);
    li.append(el('span', { class: 'code' }, t.lang.startsWith('file:') ? 'file' : t.lang));
    const dl = el('button', { type: 'button', class: 'dl', title: 'Download ' + t.label + ' as a subtitle file' }, '⬇');
    dl.disabled = !!t.notLoaded;
    dl.onclick = () => downloadLang(t);
    li.append(dl);
    list.append(li);
  }
  $('availableEmpty').hidden = shown.length > 0 || !available.length;
  $('availableEmpty').textContent = 'No language matches the filter.';

  // YouTube auto-translation
  const options = translations.filter(t => !settings.langs.includes(t.lang) && !available.some(a => a.lang === t.lang));
  $('translateRow').hidden = !options.length;
  const sel = $('translateSelect');
  const prev = sel.value;
  sel.textContent = '';
  for (const o of options) sel.append(el('option', { value: o.lang }, o.label));
  if (options.some(o => o.lang === prev)) sel.value = prev;
}

// Translation: show / peek / hide the lines after the first (content.js draws them).
function renderTr() {
  const two = settings.langs.length > 1;
  $('trRow').hidden = $('trNote').hidden = !two;
  if (!two) return;
  for (const r of document.querySelectorAll('input[name=trMode]')) r.checked = r.value === settings.trMode;
  const top = frames.length ? (frames.find(f => f.result.hasVideo) || frames[0]).result : null;
  const n = top && top.peeks;
  $('trNote').textContent = {
    show: 'Every line is shown. ⌥T on the video switches to Peek or Hide.',
    peek: 'The lines after the first are blurred: hold Shift or point at one to read it. ' +
      (n ? `You peeked ${n} time${n === 1 ? '' : 's'} in this video.` : 'No peeks yet in this video.'),
    hide: 'Only the first line is shown. Clips and Auto-pick still get the translation.'
  }[settings.trMode] || '';
}

// ------------------------------------------------------------------ controls
function bindControls() {
  $('enabled').addEventListener('change', e => { settings.enabled = e.target.checked; save(true); });
  $('hideNative').addEventListener('change', e => { settings.hideNative = e.target.checked; save(true); });
  for (const r of document.querySelectorAll('input[name=trMode]')) {
    r.addEventListener('change', () => { if (r.checked) { settings.trMode = r.value; save(true); renderTr(); } });
  }
  // ⌥T on the video changes it too: keep this menu (and what it saves) in step.
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'sync' && ch.trMode && ch.trMode.newValue && ch.trMode.newValue !== settings.trMode) { settings.trMode = ch.trMode.newValue; renderTr(); }
  });
  for (const k of ['fontSize', 'bottom', 'bgOpacity']) {
    $(k).addEventListener('input', e => { settings[k] = Number(e.target.value); save(); });
  }
  $('filter').addEventListener('input', () => render(true));
  $('translateAdd').addEventListener('click', () => { const v = $('translateSelect').value; if (v) addLang(v); });

  $('file').addEventListener('change', async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    const msg = $('fileMsg');
    try {
      const text = await f.text();
      const withVideo = frames.filter(x => x.result.hasVideo).map(x => x.frameId);
      const res = await runInFrames({ type: 'addFile', name: f.name, text }, withVideo.length ? withVideo : [0]);
      const r = res[0] && res[0].result;
      if (r && r.ok) {
        msg.textContent = `Loaded ${r.count} lines from ${f.name}. It stays until the page is reloaded.`;
        addLang('file:' + f.name);
        refresh();
      } else {
        msg.textContent = 'Could not use this file: ' + ((r && r.error) || 'no video on this page');
      }
    } catch (err) {
      msg.textContent = 'Could not use this file: ' + (err && err.message || err);
    }
  });
}

// ------------------------------------------------------------------ download a language as a file
async function downloadLang(t) {
  const msg = $('dlMsg');
  msg.hidden = false;
  msg.textContent = 'Preparing ' + t.label + '…';
  const format = $('dlFormat').value;
  try {
    const ids = frames.filter(f => f.result.tracks.some(x => x.lang === t.lang)).map(f => f.frameId);
    const res = await runInFrames({ type: 'export', lang: t.lang, format }, ids);
    const r = res.map(x => x.result).find(x => x && x.text) || (res[0] && res[0].result);
    if (!r || !r.text) {
      if (r && r.error) throw new Error(r.error);
      throw new Error(isStale() ? 'reload this tab (Cmd+R) first. It still runs the older version of the extension.' : 'nothing came back from the page.');
    }
    const url = URL.createObjectURL(new Blob([r.text], { type: 'text/plain;charset=utf-8' }));
    const a = el('a', { href: url, download: r.name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    msg.textContent = `Saved ${r.name} (${r.count} lines) to your Downloads folder.`;
  } catch (e) {
    msg.textContent = 'Could not download: ' + ((e && e.message) || e);
  }
}

// ------------------------------------------------------------------ audio clips
let recording = false;
let shortcut = '';

async function recRefresh() {
  let st = { tabId: null };
  try { st = (await chrome.runtime.sendMessage({ type: 'recStatus' })) || st; } catch (e) { /* ignore */ }
  recording = st.tabId != null && st.tabId === tabId;
  const btn = $('recBtn');
  btn.textContent = recording ? '■ Stop recording' : '● Record this tab';
  btn.classList.toggle('on', recording);
  btn.disabled = tabId == null;
  const msg = $('recMsg');
  if (!msg.dataset.sticky) {
    const keys = shortcut ? ` or press ${shortcut}` : '';
    msg.textContent = recording
      ? `Recording this tab. Click Save line${keys} after a line you like.`
      : st.tabId != null
        ? 'Another tab is being recorded. Record this tab to switch.'
        : `Record keeps the last 2 minutes of this tab's sound so you can save lines as audio.${shortcut ? ` ${shortcut} starts it too.` : ''}`;
  }
  try { $('clipCount').textContent = '· ' + (await MSClips.count()) + ' saved'; } catch (e) { /* ignore */ }
}

function recNote(text) {
  const msg = $('recMsg');
  msg.textContent = text;
  msg.dataset.sticky = '1';
  setTimeout(() => { delete msg.dataset.sticky; }, 6000);
}

async function recStart() {
  // The stream id has to be made here, while the menu is open on this tab.
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  const r = await chrome.runtime.sendMessage({ type: 'recStart', tabId, streamId });
  if (!r || r.error) throw new Error((r && r.error) || 'no answer');
}

function bindClips() {
  $('recBtn').addEventListener('click', async () => {
    try {
      if (recording) await chrome.runtime.sendMessage({ type: 'recStop' });
      else await recStart();
    } catch (e) {
      recNote("Couldn't record this tab: " + ((e && e.message) || e));
    }
    recRefresh();
  });
  $('saveBtn').addEventListener('click', async () => {
    try {
      let started = false;
      if (!recording) { await recStart(); started = true; }
      await chrome.tabs.sendMessage(tabId, { type: 'saveLine', started }).catch(() => {});
      recNote(started
        ? 'Recording started. Lines that played before now have no sound yet: save the next one.'
        : 'Saving. The result shows on the video.');
    } catch (e) {
      recNote("Couldn't record this tab: " + ((e && e.message) || e));
    }
    recRefresh();
  });
  $('clipsBtn').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('clips.html') }));
  $('phrasesBtn').addEventListener('click', async () => {
    try {
      await chrome.sidePanel.open({ tabId });
      window.close();
    } catch (e) {
      recNote("Couldn't open the Phrases panel: " + ((e && e.message) || e));
    }
  });
}

async function main() {
  try {
    const cmd = (await chrome.commands.getAll()).find(c => c.name === 'save-line');
    shortcut = (cmd && cmd.shortcut) || '';
  } catch (e) { /* ignore */ }
  bindClips();
  try { const f = localStorage.getItem('dlFormat'); if (f) $('dlFormat').value = f; } catch (e) { /* ignore */ }
  $('dlFormat').addEventListener('change', e => { try { localStorage.setItem('dlFormat', e.target.value); } catch (err) { /* ignore */ } });
  settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab ? tab.id : null;
  bindControls();
  render(true);
  recRefresh();
  await refresh();
  setInterval(() => { refresh(); recRefresh(); }, 1500);
}

main();
