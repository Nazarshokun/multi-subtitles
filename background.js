// Multi Subtitles: background worker.
//  - Backup downloader for Netflix subtitle files (when the page itself can't fetch them).
//  - Audio clips: starts and stops recording a tab's sound, handles the save-line shortcut,
//    and passes saved clips on to Anki when that is switched on.
/* global MSClips, MSAnki, MS_CLIP_DEFAULTS */
importScripts('clips-db.js', 'anki.js');
// Extra seconds before and after lines Claude chose, so a word at the edge isn't cut off.
const CLAUDE_PAD = 0.2;

// Only Netflix subtitle servers are allowed, so a web page cannot use the extension to fetch other addresses.
const ALLOWED_HOST = /(^|\.)nflxvideo\.net$/i;

function fetchSubtitle(msg, sender, sendResponse) {
  let url;
  try { url = new URL(msg.url); } catch (e) { return false; }
  let fromNetflix = false;
  try { fromNetflix = /(^|\.)netflix\.com$/i.test(new URL(sender.url || (sender.tab && sender.tab.url)).hostname); } catch (e) { /* ignore */ }
  if (url.protocol !== 'https:' || !ALLOWED_HOST.test(url.hostname) || !fromNetflix) {
    sendResponse({ error: 'Address not allowed' });
    return false;
  }
  fetch(url.href, { credentials: 'omit' })
    .then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    })
    .then(text => sendResponse({ text }), err => sendResponse({ error: String((err && err.message) || err) }));
  return true;
}

// ------------------------------------------------------------------ recording (offscreen document)
const OFFSCREEN = 'offscreen.html';
let creating = null;

async function hasOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return ctx.length > 0;
}
async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creating) {
    creating = chrome.offscreen.createDocument({
      url: OFFSCREEN,
      reasons: ['USER_MEDIA'],
      justification: 'Records the tab sound so subtitle lines can be saved as audio clips.'
    }).finally(() => { creating = null; });
  }
  await creating;
}
const toOffscreen = msg => chrome.runtime.sendMessage({ target: 'offscreen', ...msg });

async function recStatus() {
  if (!(await hasOffscreen())) return { tabId: null };
  try { return (await toOffscreen({ type: 'status' })) || { tabId: null }; } catch (e) { return { tabId: null }; }
}

function badge(tabId, on) {
  if (tabId == null) return;
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#e50914' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: on ? 'REC' : '' }).catch(() => {});
}

// streamId comes from the popup; for the keyboard shortcut it is made here.
async function startRecording(tabId, streamId) {
  const st = await recStatus();
  if (st.tabId === tabId) return { ok: true, already: true };
  // Start the new capture first: if this tab can't be recorded (a chrome:// page, say), the
  // recording of the other tab keeps going. The recorder drops the old one once the new one runs.
  if (!streamId) streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  await ensureOffscreen();
  const r = await toOffscreen({ type: 'start', streamId, tabId });
  if (!r || r.error) throw new Error((r && r.error) || 'The recorder did not start.');
  if (st.tabId != null) badge(st.tabId, false);
  badge(tabId, true);
  const { bridgeOn } = await chrome.storage.sync.get({ bridgeOn: false });
  toOffscreen({ type: 'bridge', on: bridgeOn }).catch(() => {});
  return { ok: true, already: false };
}

async function stopRecording() {
  const st = await recStatus();
  if (await hasOffscreen()) {
    try { await toOffscreen({ type: 'stop' }); } catch (e) { /* ignore */ }
    await chrome.offscreen.closeDocument().catch(() => {});
  }
  badge(st.tabId, false);
  return { ok: true };
}

async function sendToAnki(id, settings) {
  const clip = await MSClips.get(id);
  if (!clip) throw new Error('Clip not found');
  const noteId = await MSAnki.addClip(clip, settings);
  await MSClips.update(id, { anki: noteId });
  return noteId;
}

async function saveClip(clip, sender) {
  const tabId = sender.tab && sender.tab.id;
  const st = await recStatus();
  if (tabId == null || st.tabId !== tabId) return { error: 'notRecording' };
  const r = await toOffscreen({ type: 'cut', clip });
  if (!r || !r.ok) return r || { error: 'The recorder did not answer.' };
  const s = await chrome.storage.sync.get(MS_CLIP_DEFAULTS);
  if (s.ankiAuto && !clip.noAnki) {
    try { await sendToAnki(r.id, s); r.anki = 'ok'; } catch (e) { r.anki = String((e && e.message) || e); }
  }
  return r;
}

const reply = (p, sendResponse) => {
  p.then(sendResponse, e => sendResponse({ error: String((e && e.message) || e) }));
  return true;
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;
  switch (msg.type) {
    case 'fetch': return fetchSubtitle(msg, sender, sendResponse);
    case 'clip': return reply(saveClip(msg.clip, sender), sendResponse);
    case 'recStart': return reply(startRecording(msg.tabId, msg.streamId), sendResponse);
    case 'recStop': return reply(stopRecording(), sendResponse);
    case 'recStatus': return reply(recStatus(), sendResponse);
    case 'recEnded':
      badge(msg.tabId, false);
      chrome.offscreen.closeDocument().catch(() => {});
      return false;
    case 'bridgeJob': return reply(bridgeJob(msg.job || {}), sendResponse);
    case 'ankiSend': return reply(chrome.storage.sync.get(MS_CLIP_DEFAULTS).then(s => sendToAnki(msg.id, s)), sendResponse);
    default: return false;
  }
});

// ------------------------------------------------------------------ Claude Code bridge
// Jobs from bridge/multisub_bridge.py, relayed by the recorder: read the episode's lines, or save a group of phrases.
async function bridgeJob(job) {
  const st = await recStatus();
  if (st.tabId == null) return { error: 'Recording is off. Press ⌥S on the video first.' };
  const tab = await chrome.tabs.get(st.tabId).catch(() => null);
  if (!tab) return { error: 'The recorded tab is gone.' };
  const ask = m => chrome.tabs.sendMessage(st.tabId, m).catch(e => ({ error: String((e && e.message) || e) }));
  if (job.type === 'lines') {
    const r = await ask({ type: 'lines' });
    if (!r) return { error: 'The page did not answer. Reload the tab.' };
    if (r.error === 'noLang') return { error: 'Pick a subtitle language in the extension menu first (the language you learn on top).' };
    if (r.error === 'loading') return { error: 'The subtitles are still loading. Try again in a moment.' };
    return r;
  }
  if (job.type === 'prep') {
    // Claude Code's warm-up list for an episode: stored like the panel's own, shown in the Phrases panel.
    try { return { ok: true, count: await msSavePrep(String(job.key || ''), job.title, job.items) }; } catch (e) { return { error: String((e && e.message) || e) }; }
  }
  if (job.type === 'ankiCheck') {
    const s = await chrome.storage.sync.get(MS_CLIP_DEFAULTS);
    try { return { ok: true, url: await MSAnki.check(s), deck: s.ankiDeck }; } catch (e) { return { error: String((e && e.message) || e) }; }
  }
  if (job.type === 'save') {
    const now = await ask({ type: 'now' });
    if (!now || now.error) return { error: (now && now.error) || 'The page did not answer.' };
    if (job.key && now.key !== job.key) return { error: 'A different video is playing now than the one the phrases were picked from.' };
    const r = await ask({ type: 'saveItems', items: job.items || [], noAnki: !job.anki, pad: CLAUDE_PAD });
    if (!r || r.error) return r || { error: 'The page did not answer.' };
    const s = await chrome.storage.sync.get(MS_CLIP_DEFAULTS);
    if (job.anki) {
      for (const x of r.results || []) {
        if (!x.ok || x.anki === 'ok') continue;
        try { await sendToAnki(x.id, s); x.anki = 'ok'; } catch (e) { x.anki = String((e && e.message) || e); }
      }
    }
    return r;
  }
  return { error: 'Unknown job: ' + job.type };
}

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'sync' || !changes.bridgeOn) return;
  if (await hasOffscreen()) toOffscreen({ type: 'bridge', on: !!changes.bridgeOn.newValue }).catch(() => {});
});

// Keyboard shortcut (Alt+S / ⌥S): the first press starts recording the tab, later presses save the line.
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'save-line' || !tab || tab.id == null) return;
  let started = false;
  try {
    started = !(await startRecording(tab.id)).already;
  } catch (e) {
    chrome.tabs.sendMessage(tab.id, { type: 'toast', text: "Couldn't record this tab: " + ((e && e.message) || e) }).catch(() => {});
    return;
  }
  chrome.tabs.sendMessage(tab.id, { type: 'saveLine', started }).catch(() => {});
});

chrome.tabs.onRemoved.addListener(async tabId => {
  const st = await recStatus();
  if (st.tabId === tabId) stopRecording();
});
