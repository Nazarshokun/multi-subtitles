// Multi Subtitles: content script (extension's isolated world).
// Keeps the list of subtitle tracks for the current video and draws the chosen languages over it.
(() => {
  'use strict';
  if (window.__multiSub) return;

  const TAG = '__multiSub';
  const host = location.hostname;
  const IS_NETFLIX = /(^|\.)netflix\.com$/.test(host);
  const IS_YOUTUBE = /(^|\.)(youtube\.com|youtube-nocookie\.com)$/.test(host);
  const SITE = IS_NETFLIX ? 'netflix' : IS_YOUTUBE ? 'youtube' : 'other';

  const DEFAULTS = {
    enabled: true,
    langs: [],
    colors: [],
    fontSize: 4.2,  // % of video height
    bottom: 9,      // % of video height
    bgOpacity: 0.55,
    hideNative: true
  };
  const PALETTE = ['#ffffff', '#ffe066', '#8fd3ff', '#b8f5c4', '#ffb3c7', '#d7b8ff'];
  const RANK = { sub: 0, cc: 1, tr: 2, asr: 3 };
  const VERSION = chrome.runtime.getManifest().version;

  let settings = { ...DEFAULTS };
  let dirty = true;
  let lastSig = '';

  chrome.storage.sync.get(DEFAULTS).then(s => {
    settings = { ...DEFAULTS, ...s };
    dirty = true;
    lastSig = '';
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const [k, { newValue }] of Object.entries(changes)) settings[k] = newValue === undefined ? DEFAULTS[k] : newValue;
    dirty = true;
    lastSig = '';
  });

  const toPage = msg => window.postMessage({ [TAG]: 'toPage', ...msg }, '*');

  // ------------------------------------------------------------------ track bookkeeping
  const tracksByKey = new Map(); // video key -> { tracks, translations, needsTemplate }
  let lastKey = null;
  const pageTracks = new Map();  // id -> track (subtitle files seen on the page or loaded by the user)
  const cueStore = new Map();    // id -> { loading, cues, starts, error }
  const pending = new Map();     // id -> track being downloaded
  let pageDiag = null;           // Netflix: what the page hook has seen

  function currentKey() {
    if (IS_NETFLIX) {
      const m = location.pathname.match(/\/watch\/(\d+)/);
      return m ? m[1] : null;
    }
    if (IS_YOUTUBE) {
      const v = new URLSearchParams(location.search).get('v');
      if (v) return v;
      const m = location.pathname.match(/\/(?:shorts|embed|live)\/([\w-]{6,})/);
      return m ? m[1] : null;
    }
    return null;
  }

  function siteEntry() {
    const k = currentKey();
    if (k && tracksByKey.has(k)) return tracksByKey.get(k);
    if (IS_NETFLIX && lastKey) return tracksByKey.get(lastKey);
    return null;
  }

  function videoTextTracks(v) {
    const out = [];
    if (!v || !v.textTracks) return out;
    for (let i = 0; i < v.textTracks.length; i++) {
      const tt = v.textTracks[i];
      if (tt.kind !== 'subtitles' && tt.kind !== 'captions') continue;
      const lang = tt.language || 'track:' + (tt.label || i + 1);
      out.push({ id: `tt:${i}:${lang}`, lang, label: tt.label || tt.language || 'Track ' + (i + 1), kind: tt.kind === 'captions' ? 'cc' : 'sub', src: 'texttrack', tt });
    }
    return out;
  }

  function availableTracks(v) {
    const out = [];
    const e = siteEntry();
    if (e) {
      out.push(...e.tracks);
      // YouTube can translate any caption track: offer translations for chosen languages it lacks.
      if (e.translations.length && e.tracks.length) {
        const have = new Set(e.tracks.map(t => t.lang));
        const src = e.tracks.find(t => t.kind !== 'asr') || e.tracks[0];
        for (const lang of settings.langs) {
          if (have.has(lang)) continue;
          const tl = e.translations.find(x => x.lang === lang);
          if (tl) out.push({ ...src, id: `${src.id}>${lang}`, lang, label: tl.label + ' (auto-translated)', kind: 'tr', tlang: lang });
        }
      }
    }
    out.push(...videoTextTracks(v));
    for (const t of pageTracks.values()) out.push(t);
    return out;
  }

  // One track per chosen language, in the user's order (top to bottom).
  function chooseTracks(avail) {
    const chosen = [];
    settings.langs.forEach((lang, idx) => {
      const c = avail.filter(t => t.lang === lang)
        .sort((a, b) => (a.notLoaded ? 1 : 0) - (b.notLoaded ? 1 : 0) || (RANK[a.kind] ?? 9) - (RANK[b.kind] ?? 9));
      if (!c.length) return;
      ensureCues(c[0]);
      chosen.push({ track: c[0], idx });
    });
    return chosen;
  }

  function ensureCues(tr) {
    if (tr.src === 'texttrack' || tr.notLoaded || cueStore.has(tr.id)) return;
    const st = { loading: true, cues: null, starts: null, error: null };
    cueStore.set(tr.id, st);
    if (tr.text != null) return setCues(st, tr.text, tr.format);
    pending.set(tr.id, tr);
    toPage({
      type: 'load',
      track: { id: tr.id, src: tr.src, url: tr.url, format: tr.format, baseUrl: tr.baseUrl, tlang: tr.tlang, lang: tr.lang, kind: tr.kind }
    });
  }

  function setCues(st, text, format) {
    try {
      const cues = parseAny(text, format);
      st.cues = cues;
      st.starts = cues.map(c => c.start);
      st.error = cues.length ? null : 'No subtitle lines found';
    } catch (e) {
      st.error = 'Could not read subtitles: ' + (e && e.message || e);
    }
    st.loading = false;
    dirty = true;
    lastSig = '';
  }
  function fail(st, error) {
    st.loading = false;
    st.error = error || 'Download failed';
  }

  window.addEventListener('message', e => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d[TAG] !== 'toContent') return;
    if (d.type === 'tracks') {
      const key = String(d.key);
      tracksByKey.set(key, { tracks: d.tracks || [], translations: d.translations || [], needsTemplate: !!d.needsTemplate });
      lastKey = key;
      if (!d.needsTemplate) {
        // YouTube captions may have failed before CC was switched on: try again.
        for (const [id, st] of cueStore) if (st.error && id.startsWith('yt:')) cueStore.delete(id);
      }
      dirty = true;
    } else if (d.type === 'diag') {
      pageDiag = d.diag || null;
    } else if (d.type === 'sniffed' && d.track && !pageTracks.has(d.track.id)) {
      pageTracks.set(d.track.id, d.track);
      dirty = true;
    } else if (d.type === 'loaded') {
      const st = cueStore.get(d.id);
      pending.delete(d.id);
      if (st) setCues(st, d.text, d.format);
    } else if (d.type === 'loadError') {
      const st = cueStore.get(d.id);
      const tr = pending.get(d.id);
      pending.delete(d.id);
      if (!st) return;
      if (tr && tr.url && tr.src === 'netflix') {
        // Try again from the extension itself (no CORS limits there). Only for Netflix's subtitle servers.
        chrome.runtime.sendMessage({ type: 'fetch', url: tr.url }).then(
          res => (res && res.text != null ? setCues(st, res.text, tr.format) : fail(st, (res && res.error) || d.error)),
          err => fail(st, String(err))
        );
      } else fail(st, d.error);
    }
  });

  // ------------------------------------------------------------------ parsers
  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '', rlm: '' };
  function cleanText(s) {
    return String(s)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]*>/g, '')
      .replace(/\{\\[^}]*\}/g, '')
      .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, c) => {
        if (c[0] === '#') {
          const n = c[1] === 'x' || c[1] === 'X' ? parseInt(c.slice(2), 16) : parseInt(c.slice(1), 10);
          return Number.isFinite(n) ? String.fromCodePoint(n) : m;
        }
        const k = c.toLowerCase();
        return k in ENT ? ENT[k] : m;
      })
      .replace(/[ \t]+\n/g, '\n')
      .trim();
  }

  function clock(s) {
    let v = 0;
    for (const x of s.replace(',', '.').split(':')) v = v * 60 + Number(x);
    return v;
  }

  function parseVttSrt(text) {
    const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
    const TIME = /((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)/;
    const cues = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(TIME);
      if (!m) continue;
      const buf = [];
      while (i + 1 < lines.length && lines[i + 1].trim() !== '') buf.push(lines[++i]);
      const txt = cleanText(buf.join('\n'));
      if (txt) cues.push({ start: clock(m[1]), end: clock(m[2]), text: txt });
    }
    return cues;
  }

  function parseTtml(text) {
    const doc = new DOMParser().parseFromString(text, 'text/xml');
    const root = doc.documentElement;
    if (!root || root.localName === 'parsererror') throw new Error('bad TTML');
    const tickRate = Number(root.getAttribute('ttp:tickRate')) || 10000000;
    const frameRate = Number(root.getAttribute('ttp:frameRate')) || 30;
    const time = s => {
      if (!s) return NaN;
      s = s.trim();
      let m = s.match(/^([\d.]+)(h|m|s|ms|f|t)$/);
      if (m) {
        const n = parseFloat(m[1]);
        return { h: n * 3600, m: n * 60, s: n, ms: n / 1000, f: n / frameRate, t: n / tickRate }[m[2]];
      }
      m = s.match(/^(\d+):(\d{2}):(\d{2})(?:([.:])(\d+))?$/);
      if (m) {
        let v = +m[1] * 3600 + +m[2] * 60 + +m[3];
        if (m[5]) v += m[4] === '.' ? parseFloat('0.' + m[5]) : +m[5] / frameRate;
        return v;
      }
      return NaN;
    };
    const textOf = node => {
      let s = '';
      for (const c of node.childNodes) {
        if (c.nodeType === 3) s += c.nodeValue.replace(/\s+/g, ' ');
        else if (c.nodeType === 1) s += c.localName === 'br' ? '\n' : textOf(c);
      }
      return s;
    };
    const cues = [];
    for (const p of doc.getElementsByTagNameNS('*', 'p')) {
      const b = time(p.getAttribute('begin'));
      let e = time(p.getAttribute('end'));
      if (Number.isNaN(e)) e = b + time(p.getAttribute('dur'));
      if (Number.isNaN(b) || Number.isNaN(e)) continue;
      const txt = textOf(p).split('\n').map(l => l.trim()).filter(Boolean).join('\n');
      if (txt) cues.push({ start: b, end: e, text: txt });
    }
    return cues;
  }

  function parseJson3(text) {
    const j = JSON.parse(text);
    const cues = [];
    for (const ev of j.events || []) {
      if (!ev.segs) continue;
      const txt = ev.segs.map(s => s.utf8 || '').join('').trim();
      if (!txt) continue;
      const start = (ev.tStartMs || 0) / 1000;
      cues.push({ start, end: start + (ev.dDurationMs || 0) / 1000, text: txt });
    }
    return cues;
  }

  function parseAny(text, format) {
    const head = String(text).replace(/^﻿/, '').trimStart().slice(0, 200);
    let cues;
    if (format === 'json3' || head.startsWith('{')) cues = parseJson3(text);
    else if (format === 'ttml' || head.startsWith('<')) cues = parseTtml(text);
    else cues = parseVttSrt(text);
    return cues.filter(c => Number.isFinite(c.start) && Number.isFinite(c.end)).sort((a, b) => a.start - b.start);
  }

  // ------------------------------------------------------------------ rendering
  let vCache = null;
  let vTime = -1e9;
  function getVideo(force) {
    const now = performance.now();
    if (!force && now - vTime < 1000 && (!vCache || vCache.isConnected)) return vCache;
    vTime = now;
    let best = null, area = 0;
    for (const v of document.getElementsByTagName('video')) {
      const r = v.getBoundingClientRect();
      const a = r.width * r.height;
      if (r.width > 120 && r.height > 60 && a > area) { best = v; area = a; }
    }
    vCache = best;
    return best;
  }

  function activeText(sel, t) {
    const tr = sel.track;
    const out = [];
    if (tr.src === 'texttrack') {
      const tt = tr.tt;
      if (tt.mode === 'disabled') tt.mode = 'hidden'; // makes the browser load and time the cues
      const ac = tt.activeCues;
      if (ac) for (let i = 0; i < ac.length; i++) {
        const x = cleanText(ac[i].text || '');
        if (x && !out.includes(x)) out.push(x);
      }
      return out.join('\n');
    }
    const st = cueStore.get(tr.id);
    if (!st || !st.cues) return '';
    const { cues, starts } = st;
    let lo = 0, hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= t) lo = mid + 1; else hi = mid;
    }
    for (let i = lo - 1; i >= 0 && i >= lo - 40; i--) {
      const c = cues[i];
      if (c.end > t && !out.includes(c.text)) out.unshift(c.text);
    }
    return out.join('\n');
  }

  let hostEl = null, box = null, visible = false, nativeStyle = null, chosen = [], chosenAt = 0;

  function ensureHost(parent) {
    if (!hostEl) {
      hostEl = document.createElement('multisub-overlay');
      const root = hostEl.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = `
        .box { position:absolute; inset:0; display:flex; flex-direction:column; justify-content:flex-end; align-items:center; gap:.15em;
               font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
        .line { max-width: 92%; text-align:center; line-height:1.25; font-weight:600; white-space:pre-line;
                text-shadow: 0 0 3px #000, 0 0 2px #000, 0 1px 2px #000; }
        .line span { background: rgba(0,0,0,var(--bg,.55)); padding:.04em .35em; border-radius:.18em;
                     -webkit-box-decoration-break: clone; box-decoration-break: clone; }`;
      box = document.createElement('div');
      box.className = 'box';
      root.append(style, box);
    }
    if (hostEl.parentNode !== parent) parent.appendChild(hostEl);
  }

  function hide() {
    if (hostEl && visible) hostEl.setAttribute('style', 'display:none!important');
    visible = false;
    lastSig = '';
  }

  function updateNativeStyle() {
    const on = settings.enabled && settings.hideNative && chosen.length > 0;
    if (on) {
      if (!nativeStyle) {
        nativeStyle = document.createElement('style');
        nativeStyle.textContent = IS_NETFLIX
          ? '.player-timedtext{visibility:hidden!important}'
          : IS_YOUTUBE
            ? '.ytp-caption-window-container,.caption-window{display:none!important}'
            : 'video::cue{color:transparent!important;background:transparent!important;text-shadow:none!important}';
      }
      if (!nativeStyle.isConnected) (document.head || document.documentElement).appendChild(nativeStyle);
    } else if (nativeStyle && nativeStyle.isConnected) nativeStyle.remove();
  }

  function update() {
    if (!settings.enabled || !settings.langs.length) { chosen = []; updateNativeStyle(); return hide(); }
    const v = getVideo();
    if (!v) return hide();
    const now = performance.now();
    if (dirty || now - chosenAt > 1000) {
      chosen = chooseTracks(availableTracks(v));
      chosenAt = now;
      dirty = false;
      updateNativeStyle();
    }
    if (!chosen.length) return hide();

    const texts = chosen.map(sel => activeText(sel, v.currentTime));
    const r = v.getBoundingClientRect();
    const fs = document.fullscreenElement || document.webkitFullscreenElement || null;
    const sig = texts.join('\u0001') + '|' + [r.left, r.top, r.width, r.height].map(Math.round).join(',') + '|' + (fs ? 1 : 0);
    if (sig === lastSig && visible) return;
    lastSig = sig;

    const parent = fs && fs !== v && fs.contains(v) ? fs : document.documentElement;
    ensureHost(parent);
    const bottom = (r.height * settings.bottom) / 100;
    hostEl.setAttribute('style',
      'all:initial!important;display:block!important;position:fixed!important;pointer-events:none!important;' +
      `z-index:2147483647!important;left:${r.left}px!important;top:${r.top}px!important;` +
      `width:${r.width}px!important;height:${Math.max(0, r.height - bottom)}px!important;`);
    box.style.fontSize = Math.max(12, (r.height * settings.fontSize) / 100) + 'px';
    box.style.setProperty('--bg', String(settings.bgOpacity));
    box.textContent = '';
    texts.forEach((txt, i) => {
      if (!txt) return;
      const idx = chosen[i].idx;
      const line = document.createElement('div');
      line.className = 'line';
      line.style.color = settings.colors[idx] || PALETTE[idx % PALETTE.length];
      const span = document.createElement('span');
      span.textContent = txt;
      line.appendChild(span);
      box.appendChild(line);
    });
    visible = true;
  }

  function frame() {
    try { update(); } catch (e) { console.debug('[Multi Subtitles]', e); }
    if (visible || (settings.enabled && settings.langs.length && vCache)) requestAnimationFrame(frame);
    else setTimeout(frame, 500);
  }
  setTimeout(frame, 300);
  toPage({ type: 'hello' });

  // ------------------------------------------------------------------ API for the popup (via chrome.scripting)
  function statusOf(t) {
    if (t.src === 'texttrack') return 'ready';
    if (t.notLoaded) return 'not loaded';
    const st = cueStore.get(t.id);
    if (!st) return '';
    if (st.loading) return 'loading';
    if (st.error) return 'error: ' + st.error;
    return 'ready';
  }

  async function describe() {
    toPage({ type: 'hello' });
    await new Promise(r => setTimeout(r, 300));
    const v = getVideo(true);
    const avail = availableTracks(v);
    if (!v && !avail.length) return null;
    const e = siteEntry();
    return {
      isTop: window === window.top,
      version: VERSION,
      hasVideo: !!v,
      site: SITE,
      tracks: avail.map(t => ({ id: t.id, lang: t.lang, label: t.label, kind: t.kind, notLoaded: !!t.notLoaded, status: statusOf(t) })),
      translations: (e && e.translations) || [],
      needsTemplate: !!(e && e.needsTemplate && e.tracks.length),
      key: currentKey(),
      keys: [...tracksByKey.keys()],
      diag: pageDiag
    };
  }

  function addFile(name, text) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    const format = ext === 'srt' ? 'srt' : ['ttml', 'dfxp', 'xml'].includes(ext) ? 'ttml' : 'vtt';
    const id = 'file:' + name;
    cueStore.delete(id);
    pageTracks.set(id, { id, lang: id, label: name, kind: 'sub', src: 'file', format, text });
    ensureCues(pageTracks.get(id));
    dirty = true;
    const st = cueStore.get(id);
    return { ok: !st.error, count: st.cues ? st.cues.length : 0, error: st.error };
  }


  // ------------------------------------------------------------------ download (export) a language as a file
  function stamp(sec, sep) {
    const ms = Math.max(0, Math.round(sec * 1000));
    const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)}${sep}${pad(ms % 1000, 3)}`;
  }
  function toSrt(cues) {
    return cues.map((c, i) => `${i + 1}\n${stamp(c.start, ',')} --> ${stamp(c.end, ',')}\n${c.text}\n`).join('\n');
  }
  function toVtt(cues) {
    return 'WEBVTT\n\n' + cues.map(c => `${stamp(c.start, '.')} --> ${stamp(c.end, '.')}\n${c.text}\n`).join('\n');
  }
  function videoTitle() {
    let t = '';
    if (IS_NETFLIX) {
      const el = document.querySelector('[data-uia="video-title"]');
      if (el) t = [...el.querySelectorAll('h4, span')].map(n => n.textContent.trim()).filter(Boolean).join(' ') || el.textContent;
    }
    if (!t) t = document.title.replace(/\s*[-|–]\s*(YouTube|Netflix)\s*$/i, '');
    t = t.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
    return t || 'subtitles';
  }

  async function exportLang(lang, format) {
    const v = getVideo(true);
    const c = availableTracks(v).filter(t => t.lang === lang)
      .sort((a, b) => (a.notLoaded ? 1 : 0) - (b.notLoaded ? 1 : 0) || (RANK[a.kind] ?? 9) - (RANK[b.kind] ?? 9));
    const tr = c[0];
    if (!tr) return { error: 'This language is not on this video.' };
    if (tr.notLoaded) return { error: "Netflix hasn't sent this language yet. Pick it once in Netflix's subtitle menu." };
    let cues;
    if (tr.src === 'texttrack') {
      const tt = tr.tt;
      if (tt.mode === 'disabled') tt.mode = 'hidden';
      for (let i = 0; i < 50 && (!tt.cues || !tt.cues.length); i++) await new Promise(r => setTimeout(r, 100));
      cues = [...(tt.cues || [])].map(q => ({ start: q.startTime, end: q.endTime, text: cleanText(q.text || '') })).filter(q => q.text);
    } else {
      ensureCues(tr);
      const st = cueStore.get(tr.id);
      for (let i = 0; i < 150 && st.loading; i++) await new Promise(r => setTimeout(r, 100));
      if (st.loading) return { error: 'Download timed out.' };
      if (st.error) return { error: st.error };
      cues = st.cues;
    }
    if (!cues || !cues.length) return { error: 'No subtitle lines found.' };
    const safeLang = lang.replace(/^file:/, '').replace(/[^\w.-]+/g, '_');
    return {
      name: `${videoTitle()}.${safeLang}.${format === 'vtt' ? 'vtt' : 'srt'}`,
      text: format === 'vtt' ? toVtt(cues) : toSrt(cues),
      count: cues.length
    };
  }

  window.__multiSub = {
    handle: async msg => {
      if (!msg) return null;
      if (msg.type === 'describe') return describe();
      if (msg.type === 'addFile') return addFile(msg.name, msg.text);
      if (msg.type === 'export') return exportLang(msg.lang, msg.format);
      return null;
    }
  };
})();
