// Multi Subtitles: saved audio clips, kept in the extension's own IndexedDB.
// Shared by the recorder (offscreen.js), the background worker and the clips page.
/* exported MSClips, MS_CLIP_DEFAULTS, msClipFileName, msWav, msReadWav, msFade */
'use strict';

var MSClips = (() => {
  const DB = 'multisub-clips';
  const STORE = 'clips';
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        const s = req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
        s.createIndex('created', 'created');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbp = null; reject(req.error); };
    });
    return dbp;
  }

  async function run(mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      let out;
      const r = fn(tx.objectStore(STORE));
      if (r) r.onsuccess = () => { out = r.result; };
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  return {
    add: clip => run('readwrite', s => s.add(clip)),
    get: id => run('readonly', s => s.get(id)),
    all: () => run('readonly', s => s.getAll()),
    count: () => run('readonly', s => s.count()),
    remove: id => run('readwrite', s => s.delete(id)),
    async update(id, changes) {
      const clip = await run('readonly', s => s.get(id));
      if (!clip) return null;
      Object.assign(clip, changes);
      await run('readwrite', s => s.put(clip));
      return clip;
    }
  };
})();

// Settings for clips (chrome.storage.sync). The offscreen recorder can't read storage, so callers pass values in.
var MS_CLIP_DEFAULTS = {
  clipPadBefore: 250,   // ms of sound kept before the line starts
  clipPadAfter: 400,    // ms kept after it ends
  clipShift: 0,         // ms; moves the whole clip later (+) or earlier (-) if the sound is out of step
  ankiAuto: false,      // send each new clip to Anki straight away
  ankiUrl: 'http://127.0.0.1:8765',
  ankiDeck: 'Multi Subtitles',
  bridgeOn: false       // let Claude Code (bridge/multisub_bridge.py on this computer) pick and save phrases
};

function msClipFileName(clip) {
  // Chrome refuses download names with emoji, zero-width or direction marks, so those go too.
  const title = String(clip.title || 'clip').replace(/[\\/:*?"<>|\u0000-\u001f\p{Cf}\p{Extended_Pictographic}\uFE0F]+/gu, ' ')
    .replace(/\s+/g, ' ').trim().replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 60) || 'clip';
  const t = Math.floor(clip.vtStart || 0);
  const at = `${Math.floor(t / 3600)}h${String(Math.floor(t / 60) % 60).padStart(2, '0')}m${String(t % 60).padStart(2, '0')}s`;
  return `${title} ${at} #${clip.id}.wav`;
}

// 16-bit mono WAV, the format every clip is stored in.
function msWav(x, rate) {
  const buf = new ArrayBuffer(44 + x.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + x.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, x.length * 2, true);
  for (let i = 0; i < x.length; i++) {
    const s = Math.max(-1, Math.min(1, x[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// Reads a 16-bit PCM WAV back into samples (first channel). Returns { x: Float32Array, rate }.
function msReadWav(buf) {
  const v = new DataView(buf);
  const tag = o => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (v.byteLength < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a WAV file');
  let rate = 24000, ch = 1;
  for (let o = 12; o + 8 <= v.byteLength;) {
    const id = tag(o), len = v.getUint32(o + 4, true);
    if (id === 'fmt ') { ch = v.getUint16(o + 10, true); rate = v.getUint32(o + 12, true); }
    if (id === 'data') {
      const n = Math.floor(Math.min(len, v.byteLength - o - 8) / 2 / ch);
      const x = new Float32Array(n);
      for (let i = 0; i < n; i++) x[i] = v.getInt16(o + 8 + i * 2 * ch, true) / 32768;
      return { x, rate };
    }
    o += 8 + len + (len & 1);
  }
  throw new Error('No sound data in this file');
}

// Short fade in and out (12 ms) so a cut doesn't click.
function msFade(x, rate) {
  const n = Math.min(Math.floor(rate * 0.012), x.length >> 1);
  for (let i = 0; i < n; i++) { const g = i / n; x[i] *= g; x[x.length - 1 - i] *= g; }
  return x;
}

// ---------------------------------------------------------------- episode prep lists
// One warm-up list per episode (key = the page's video key), in chrome.storage.local as "prep:<key>".
// Written by the Phrases panel (Claude via your API key) or by Claude Code through the bridge.
const MS_PREP_KEEP = 40; // episodes kept; the oldest lists are dropped

function msPrepItems(items) {
  const str = v => String(v == null ? '' : v).trim();
  return (Array.isArray(items) ? items : []).map(it => ({
    term: str(it.term).slice(0, 120),
    forms: (Array.isArray(it.forms) ? it.forms : []).map(str).filter(Boolean).slice(0, 6),
    lemma: str(it.lemma || it.term).slice(0, 120),
    meaning: str(it.meaning).slice(0, 300),
    why: str(it.why).slice(0, 300),
    start: Number(it.start),
    end: Number(it.end),
    example: str(it.example).slice(0, 500),
    known: !!it.known
  })).filter(it => it.term && Number.isFinite(it.start) && Number.isFinite(it.end) && it.end > it.start && it.end - it.start < 30);
}

async function msSavePrep(key, title, items) {
  const clean = msPrepItems(items);
  if (!key || !clean.length) throw new Error('Nothing usable in the list.');
  const all = await chrome.storage.local.get(null);
  const old = Object.entries(all).filter(([k]) => k.startsWith('prep:') && k !== 'prep:' + key)
    .sort((a, b) => ((a[1] && a[1].at) || 0) - ((b[1] && b[1].at) || 0));
  const drop = old.slice(0, Math.max(0, old.length - (MS_PREP_KEEP - 1))).map(([k]) => k);
  if (drop.length) await chrome.storage.local.remove(drop);
  await chrome.storage.local.set({ ['prep:' + key]: { key, title: String(title || ''), at: Date.now(), items: clean } });
  return clean.length;
}
