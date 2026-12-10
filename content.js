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
    hideNative: true,
    trMode: 'show',     // the lines after the first: 'show', 'peek' (blurred until you hold Shift or point at them) or 'hide'
    clipPadBefore: 250, // audio clips: ms kept before / after the line, and a shift for out-of-step sound
    clipPadAfter: 400,
    clipShift: 0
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
    if (changes.trMode) endPeek();
  });

  const toPage = msg => window.postMessage({ [TAG]: 'toPage', ...msg }, '*');

  // ------------------------------------------------------------------ track bookkeeping
  const tracksByKey = new Map(); // video key -> { tracks, translations, needsTemplate }
  let lastKey = null;
  const nfTitles = new Map();    // Netflix video id -> "Show S1:E2 Episode", from the page hook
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
    } else if (d.type === 'nfTitles' && d.titles && typeof d.titles === 'object') {
      for (const [k, t] of Object.entries(d.titles)) if (typeof t === 'string') nfTitles.set(String(k), t);
    } else if (d.type === 'diag') {
      pageDiag = d.diag || null;
    } else if (d.type === 'sniffed' && d.track && !pageTracks.has(d.track.id)) {
      pageTracks.set(d.track.id, d.track);
      dirty = true;
    } else if (d.type === 'loaded') {
      const st = cueStore.get(d.id);
      pending.delete(d.id);
      if (st) setCues(st, d.text, d.format);
    } else if (d.type === 'playerDone') {
      const res = ctlWait.get(d.id);
      if (res) { ctlWait.delete(d.id); res(!!d.ok); }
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
                     -webkit-box-decoration-break: clone; box-decoration-break: clone; }
        .line mark { background:none; color:inherit; text-decoration: underline .12em #4fa3ff; text-underline-offset:.18em; }
        .line.veil span { filter: blur(.3em); transition: filter .12s; }
        .box.peek .line.veil span { filter: none; }`;
      box = document.createElement('div');
      box.className = 'box';
      root.append(style, box);
    }
    if (hostEl.parentNode !== parent) parent.appendChild(hostEl);
  }

  // ---- episode prep: the warm-up words (see prep.js) are underlined in the first language's line
  let prepRe = null, prepFor = null;
  async function loadPrepWords() {
    const key = String(currentKey() || location.href);
    prepFor = key;
    let re = null;
    try {
      const v = (await chrome.storage.local.get('prep:' + key))['prep:' + key];
      const forms = v && Array.isArray(v.items)
        ? v.items.filter(it => !it.known).flatMap(it => (it.forms && it.forms.length ? it.forms : [it.term])).filter(Boolean)
        : [];
      if (forms.length) {
        const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        re = new RegExp(`(?<![\\p{L}\\p{N}])(${forms.sort((a, b) => b.length - a.length).map(esc).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
      }
    } catch (e) { re = null; }
    if (prepFor !== key) return;
    prepRe = re;
    lastSig = '';
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && prepFor && changes['prep:' + prepFor]) loadPrepWords();
  });
  function withPrepMarks(span, txt) {
    if (!prepRe) { span.textContent = txt; return; }
    let pos = 0;
    for (const m of txt.matchAll(prepRe)) {
      span.append(txt.slice(pos, m.index));
      const mk = document.createElement('mark');
      mk.textContent = m[0];
      span.append(mk);
      pos = m.index + m[0].length;
    }
    span.append(txt.slice(pos));
  }

  function hide() {
    if (hostEl && visible) hostEl.setAttribute('style', 'display:none!important');
    visible = false;
    lastSig = '';
    peekLines([]);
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

    if (String(currentKey() || location.href) !== prepFor) loadPrepWords();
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
    const mode = settings.trMode, veiled = [];
    texts.forEach((txt, i) => {
      if (!txt) return;
      const idx = chosen[i].idx;
      if (i > 0 && mode === 'hide') return; // the translation stays loaded (clips and Auto-pick use it), just not shown
      const line = document.createElement('div');
      line.className = 'line';
      line.style.color = settings.colors[idx] || PALETTE[idx % PALETTE.length];
      const span = document.createElement('span');
      if (idx === 0) withPrepMarks(span, txt); else span.textContent = txt;
      line.appendChild(span);
      box.appendChild(line);
      if (i > 0 && mode === 'peek') { line.classList.add('veil'); veiled.push(span); }
    });
    peekLines(veiled);
    visible = true;
  }

  // ---- peek: with "Translation: Peek" the lines after the first are blurred. Holding Shift, or moving
  // the pointer onto them, shows them. Each peek that lasts more than a moment is counted, per episode.
  const TR_NOTE = {
    show: 'Translation: shown  (⌥T: peek, hide)',
    peek: 'Translation: blurred. Hold Shift or point at it to peek.  (⌥T: hide)',
    hide: 'Translation: hidden. Clips still keep it.  (⌥T: show)'
  };
  const pk = { key: false, keyAt: 0, hover: false, on: false, t0: 0, combo: false, saw: false, spans: [], text: '', ptr: null };
  function setPeek() {
    const on = settings.trMode === 'peek' && (pk.key || pk.hover);
    const now = performance.now();
    if (on && !pk.on) { pk.t0 = now; pk.combo = false; pk.saw = pk.spans.length > 0; }
    if (!on && pk.on && pk.saw && !pk.combo && now - pk.t0 >= 200) countPeek();
    pk.on = on;
    if (box) box.classList.toggle('peek', on);
  }
  function endPeek() { if (pk.key || pk.hover) { pk.key = pk.hover = false; setPeek(); } }
  const overVeil = () => !!pk.ptr && pk.spans.some(s => {
    const r = s.getBoundingClientRect();
    return r.width > 0 && pk.ptr.x >= r.left - 8 && pk.ptr.x <= r.right + 8 && pk.ptr.y >= r.top - 8 && pk.ptr.y <= r.bottom + 8;
  });
  // Called after each redraw with the blurred lines now on screen.
  function peekLines(spans) {
    pk.spans = spans;
    const text = spans.map(s => s.textContent).join('\n');
    if (pk.on && spans.length) pk.saw = true;
    // A new line comes blurred even if the pointer rests where the last one was: move it to peek again.
    if (pk.hover && (text !== pk.text || !overVeil())) { pk.hover = false; setPeek(); }
    pk.text = text;
    if (box) box.classList.toggle('peek', pk.on);
  }
  // The element that really has the focus, also inside a web component (its shadow root).
  const editable = e => {
    const t = (e.composedPath && e.composedPath()[0]) || e.target;
    return !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''));
  };
  window.addEventListener('keydown', e => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyT' && !editable(e)) {
      if (!settings.enabled || settings.langs.length < 2 || !visible || chosen.length < 2) return; // only where the lines are drawn
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return; // holding ⌥T changes it once
      settings.trMode = { show: 'peek', peek: 'hide', hide: 'show' }[settings.trMode] || 'show';
      endPeek();
      lastSig = '';
      chrome.storage.sync.set({ trMode: settings.trMode }).catch(() => {});
      toast(TR_NOTE[settings.trMode], 2500);
      return;
    }
    if (settings.trMode !== 'peek') return;
    if (e.key === 'Shift') {
      if (!e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && !editable(e)) { pk.key = true; pk.keyAt = performance.now(); setPeek(); }
    } else if (pk.key && performance.now() - pk.keyAt < 400) {
      pk.combo = true; // Shift then a key straight away is a shortcut (Shift+N, Shift+>…), not a peek
      pk.key = false;
      setPeek();
    } // after a longer hold, Space or ← (pause, rewind) don't end the peek
  }, true);
  window.addEventListener('keyup', e => { if (e.key === 'Shift' && pk.key) { pk.key = false; setPeek(); } }, true);
  window.addEventListener('pointermove', e => {
    pk.ptr = { x: e.clientX, y: e.clientY };
    if (settings.trMode !== 'peek') return;
    const over = overVeil();
    if (over !== pk.hover) { pk.hover = over; setPeek(); }
  }, { capture: true, passive: true });
  const unpeek = () => { pk.ptr = null; endPeek(); };
  window.addEventListener('blur', unpeek);
  document.addEventListener('visibilitychange', () => { if (document.hidden) unpeek(); });
  window.addEventListener('pointerout', e => { // the pointer left the page
    if (e.relatedTarget) return;
    pk.ptr = null;
    if (pk.hover) { pk.hover = false; setPeek(); }
  }, true);

  // How often you looked at the translation, per episode (the extension menu shows it).
  let peekWrite = Promise.resolve();
  async function peekCount() {
    try {
      await peekWrite;
      const all = (await chrome.storage.local.get('peeks')).peeks || {};
      return (all[episodeKey()] || {}).n || 0;
    } catch (e) { return 0; }
  }
  const episodeKey = () => String(currentKey() || location.href);
  function countPeek() {
    const k = episodeKey();
    peekWrite = peekWrite.then(async () => {
      const all = (await chrome.storage.local.get('peeks')).peeks || {};
      all[k] = { n: ((all[k] && all[k].n) || 0) + 1, at: Date.now() };
      const keys = Object.keys(all);
      if (keys.length > 100) keys.sort((a, b) => all[a].at - all[b].at).slice(0, keys.length - 100).forEach(x => delete all[x]);
      await chrome.storage.local.set({ peeks: all });
    }).catch(() => {});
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
      peeks: await peekCount(),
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
    if (IS_NETFLIX) t = nfTitles.get(currentKey()) || '';
    if (IS_NETFLIX && !t) {
      const el = document.querySelector('[data-uia="video-title"]');
      if (el) t = [...el.querySelectorAll('h4, span')].map(n => n.textContent.trim()).filter(Boolean).join(' ') || el.textContent;
      if (t && currentKey()) nfTitles.set(currentKey(), t.trim()); // the player hides it later; remember it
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

  // ------------------------------------------------------------------ audio clips
  // The recorder stamps the tab's sound with wall-clock time. To cut out one subtitle line we need the
  // wall-clock moment its start and end were playing, so keep a log of stretches of steady playback.
  // Date.now() is the clock both this page and the recorder share: each document's own
  // performance.timeOrigin drifts apart from the others' after the Mac sleeps.
  const wallNow = () => Date.now();
  const timeline = []; // { video, src, rate, vt0, vt1, w1, offSum, n }: wall = offset + vt * 1000 / rate
  const curSeg = new WeakMap(); // video -> the stretch it is playing now
  // A video element can play something else at the same times (a YouTube ad, the next video):
  // every new source starts a new period, and only stretches of the current one count.
  const period = new WeakMap();
  const periodOf = v => `${period.get(v) || 0}|${currentKey() || ''}`;
  for (const ev of ['loadstart', 'emptied']) {
    document.addEventListener(ev, e => {
      if (!(e.target instanceof HTMLVideoElement)) return;
      period.set(e.target, (period.get(e.target) || 0) + 1);
      curSeg.delete(e.target);
    }, true);
  }

  function sample(v) {
    if (!v) return;
    if (v.paused || v.seeking || v.ended) { curSeg.delete(v); return; }
    const w = wallNow(), vt = v.currentTime, rate = v.playbackRate || 1;
    const off = w - (vt * 1000) / rate;
    const src = periodOf(v);
    const seg = curSeg.get(v);
    if (seg && seg.src === src && seg.rate === rate && vt >= seg.vt1 && Math.abs(off - seg.offSum / seg.n) < 250) {
      seg.vt1 = vt; seg.w1 = w; seg.offSum += off; seg.n++;
      return;
    }
    const g = { video: v, src, rate, vt0: vt, vt1: vt, w1: w, offSum: off, n: 1 };
    curSeg.set(v, g);
    timeline.push(g);
    while (timeline.length > 300 || (timeline.length > 1 && w - timeline[0].w1 > 180000)) timeline.shift();
  }
  for (const ev of ['timeupdate', 'playing', 'pause', 'seeking', 'seeked', 'ratechange', 'waiting']) {
    document.addEventListener(ev, e => { if (e.target instanceof HTMLVideoElement) sample(e.target); }, true);
  }

  // The latest stretch of steady playback of the current source that covers the video time span [s, e].
  function segmentFor(v, s, e) {
    const src = periodOf(v);
    for (let i = timeline.length - 1; i >= 0; i--) {
      const g = timeline[i];
      if (g.video === v && g.src === src && g.vt0 <= e && g.vt1 >= e) return g.vt0 < s + 0.5 * (e - s) ? g : null;
    }
    return null;
  }

  function cuesOf(sel) {
    const tr = sel.track;
    if (tr.src === 'texttrack') {
      const tt = tr.tt;
      if (tt.mode === 'disabled') tt.mode = 'hidden';
      return [...(tt.cues || [])].map(q => ({ start: q.startTime, end: q.endTime, text: cleanText(q.text || '') })).filter(q => q.text);
    }
    const st = cueStore.get(tr.id);
    return (st && st.cues) || [];
  }

  // The line on screen now, or else the last one that finished.
  function pickLine(cues, t) {
    let cur = null, last = null;
    for (const c of cues) {
      if (c.start > t) break;
      if (c.end > t) { if (!cur || c.start >= cur.start) cur = c; } else if (!last || c.end >= last.end) last = c;
    }
    const c = cur || last;
    if (!c) return null;
    // Two speakers' lines are sometimes separate cues shown together: keep them in one clip.
    const together = cues.filter(x => x.start < c.end && x.end > c.start && Math.abs(x.start - c.start) < 0.3);
    return {
      start: Math.min(...together.map(x => x.start)),
      end: Math.max(...together.map(x => x.end)),
      text: together.map(x => x.text).join('\n')
    };
  }

  // Text of another language for the same moment: the cues that overlap most of the line.
  function overlapText(cues, s, e) {
    const out = [];
    for (const c of cues) {
      if (c.start >= e) break;
      const ov = Math.min(e, c.end) - Math.max(s, c.start);
      if (ov > 0 && ov >= 0.4 * Math.min(e - s, c.end - c.start) && !out.includes(c.text)) out.push(c.text);
    }
    return out.join('\n');
  }

  // ---- small message box over the video
  let toastEl = null, toastBox = null, toastTimer = null;
  function toast(text, ms) {
    const v = getVideo(true);
    if (!toastEl) {
      toastEl = document.createElement('multisub-toast');
      const root = toastEl.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = `.t { position:absolute; left:50%; top:14px; transform:translateX(-50%); max-width:80%;
        background:rgba(20,20,24,.88); color:#fff; padding:8px 14px; border-radius:8px; white-space:pre-line; text-align:center;
        font:600 15px/1.35 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; box-shadow:0 2px 10px rgba(0,0,0,.4); }`;
      toastBox = document.createElement('div');
      toastBox.className = 't';
      root.append(style, toastBox);
    }
    const fs = document.fullscreenElement || document.webkitFullscreenElement || null;
    const parent = fs && v && fs !== v && fs.contains(v) ? fs : document.documentElement;
    if (toastEl.parentNode !== parent) parent.appendChild(toastEl);
    const r = v ? v.getBoundingClientRect() : { left: 0, top: 0, width: innerWidth, height: innerHeight };
    toastEl.setAttribute('style',
      'all:initial!important;display:block!important;position:fixed!important;pointer-events:none!important;z-index:2147483647!important;' +
      `left:${r.left}px!important;top:${r.top}px!important;width:${r.width}px!important;height:${r.height}px!important;`);
    toastBox.textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl && toastEl.setAttribute('style', 'display:none!important'), ms || 3000);
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const short = s => (s.length > 70 ? s.slice(0, 67) + '…' : s).replace(/\n/g, ' / ');
  let saving = false;

  // ---- player control: jump, play, pause (Netflix needs its own player for this, see page-hook.js)
  let ctlId = 0;
  const ctlWait = new Map();
  function control(action, time) {
    if (IS_NETFLIX) {
      return new Promise(res => {
        const id = ++ctlId;
        ctlWait.set(id, res);
        toPage({ type: 'player', id, action, time });
        setTimeout(() => { if (ctlWait.delete(id)) res(false); }, 1500);
      });
    }
    const v = getVideo(true);
    if (!v) return Promise.resolve(false);
    if (action === 'seek') v.currentTime = time;
    else if (action === 'play') v.play().catch(() => {});
    else if (action === 'pause') v.pause();
    return Promise.resolve(true);
  }
  async function seekTo(v, t) {
    if (!(await control('seek', t))) throw new Error("couldn't jump in this player.");
    const until = Date.now() + 8000;
    await sleep(60);
    while ((v.seeking || Math.abs(v.currentTime - t) > 1) && Date.now() < until) await sleep(50);
  }
  let cancelSave = false; // the Phrases panel's Stop
  async function playUntil(v, t, maxMs) {
    if (v.paused) await control('play');
    const limit = Date.now() + maxMs;
    let started = false, lastT = v.currentTime, moved = Date.now(), nudged = false;
    while (v.currentTime < t && Date.now() < limit) {
      if (cancelSave) return false;
      sample(v);
      if (!v.paused) started = true;
      else if (started) return false; // paused by the viewer
      if (Math.abs(v.currentTime - lastT) > 0.01) { lastT = v.currentTime; moved = Date.now(); }
      else if (Date.now() - moved > 5000 && !nudged) { nudged = true; await control('play'); } // stuck buffering: ask once more
      else if (Date.now() - moved > 12000) return false; // still stuck: give up on this part
      await sleep(80);
    }
    sample(v);
    return v.currentTime >= t;
  }

  // Steady playback that covers [s, e] and is still inside the recorder's 2 minutes.
  function covered(v, s, e) {
    const g = segmentFor(v, s, e);
    if (!g || g.vt0 > s + 0.05) return null;
    return wallNow() - (g.offSum / g.n + (s * 1000) / g.rate) < 110000 ? g : null;
  }

  function otherLangs(sels, s, e) {
    return sels.slice(1)
      .map(sel => ({ lang: sel.track.lang, text: overlapText(cuesOf(sel), s, e) }))
      .filter(x => x.text);
  }

  // extra: seconds added on both sides for lines Claude chose (its times can clip a word).
  async function sendCut(g, item, sels, noAnki, extra) {
    const padB = settings.clipPadBefore / 1000 + (extra || 0), padA = settings.clipPadAfter / 1000 + (extra || 0);
    const off = g.offSum / g.n + settings.clipShift;
    const s = Math.max(item.start - padB, g.vt0), e = Math.min(item.end + padA, g.vt1);
    const clip = {
      wallStart: off + (s * 1000) / g.rate,
      wallEnd: off + (e * 1000) / g.rate,
      vtStart: item.start,
      vtEnd: item.end,
      text: item.text,
      note: item.note || '',
      translations: otherLangs(sels, item.start, item.end),
      lang: sels[0].track.lang,
      title: videoTitle(),
      site: SITE,
      url: location.href,
      noAnki: !!noAnki
    };
    try { return (await chrome.runtime.sendMessage({ type: 'clip', clip })) || { error: 'no answer from the extension' }; } catch (err) { return { error: String((err && err.message) || err) }; }
  }

  const whyNot = err => err === 'notRecording' ? 'recording is off. Press the shortcut once (or Record in the menu) to start it.'
    : err === 'tooEarly' ? 'recording started after this line.' : err;

  // Saves each item ({ start, end, text }) as one clip. Uses the recorded sound if those lines played
  // through recently; otherwise jumps back, plays them once to record them, and returns to where you were.
  async function saveItems(items, opts) {
    opts = opts || {};
    const extra = Math.max(0, Math.min(1, Number(opts.pad) || 0));
    const v = getVideo(true);
    if (!v) return { error: 'No video on this page.' };
    if (saving) return { error: 'Still saving the previous clip.' };
    const sels = chooseTracks(availableTracks(v));
    if (!sels.length) return { error: 'Pick a subtitle language in the extension menu first.' };
    if (!items.length) return { error: 'Nothing to save.' };
    // The span to record, padded but kept inside the video (else its first and last lines could never be covered).
    const span = list => {
      const padB = settings.clipPadBefore / 1000 + extra, padA = settings.clipPadAfter / 1000 + extra;
      const end = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : Infinity;
      return [Math.max(0, Math.min(...list.map(i => i.start)) - padB), Math.min(end, Math.max(...list.map(i => i.end)) + padA)];
    };
    const [s, e] = span(items);
    if (e - s > 100) return { error: 'That is more than 100 seconds of video. Pick fewer lines.' };
    const label = (items.length === 1 ? short(items[0].text) : `${items.length} lines`) + (opts.part ? ` · part ${opts.part}` : '');

    saving = true;
    cancelSave = false;
    let back = null;
    try {
      sample(v);
      let g = covered(v, s, e);
      // The lines are playing right now: wait for them to finish.
      if (!g && !v.paused && v.currentTime >= s - 0.2 && v.currentTime < e) {
        const segNow = curSeg.get(v);
        if (segNow && segNow.src === periodOf(v) && segNow.vt0 <= s + 0.05) {
          toast('⏺ Saving when the line ends…\n' + label, 8000);
          await playUntil(v, e, ((e - v.currentTime) / (v.playbackRate || 1)) * 1000 + 5000);
          g = covered(v, s, e);
        }
      }
      // One result per item, in order. Items whose sound is not in the recording yet are replayed;
      // the others are kept as they are, so nothing is stored twice.
      const results = items.map(() => null);
      if (g) {
        for (let i = 0; i < items.length; i++) {
          const r = await sendCut(g, items[i], sels, opts.noAnki, extra);
          if (r.error !== 'tooEarly') results[i] = r;
        }
      }
      const need = items.map((_, i) => i).filter(i => !results[i]);
      if (need.length && opts.replay !== false) {
        const [rs, re] = span(need.map(i => items[i]));
        back = { t: v.currentTime, paused: v.paused };
        toast('⏪ Replaying to record…\n' + label, ((re - rs) + 4) * 1000);
        await seekTo(v, Math.max(0, rs - 0.5));
        const ok = await playUntil(v, re, ((re - rs) / (v.playbackRate || 1)) * 1000 + 15000);
        const g2 = ok ? covered(v, rs, re) : null;
        await seekTo(v, back.t).catch(() => {});
        if (back.paused) await control('pause');
        back = null;
        const why = !ok ? (cancelSave ? 'stopped.' : 'Replay stopped before the end (paused or stuck loading), so nothing was saved.') : !g2 ? 'The video stalled while replaying. Try again.' : null;
        if (why && need.length === items.length) return { error: why };
        for (const i of need) results[i] = g2 ? await sendCut(g2, items[i], sels, opts.noAnki, extra) : { error: why };
      } else if (need.length === items.length) {
        return { error: 'The line has to play through without pausing or skipping. Play it again, then save.' };
      } else {
        for (const i of need) results[i] = { error: 'tooEarly' };
      }
      const good = results.filter(r => r.ok);
      const bad = results.find(r => !r.ok);
      let msg = good.length === 1 && items.length === 1
        ? `✓ Saved (${good[0].duration.toFixed(1)} s): ${label}`
        : `✓ Saved ${good.length} of ${items.length} clips`;
      if (!good.length) msg = 'Not saved: ' + whyNot(bad.error);
      else if (bad) msg += '\nOne failed: ' + whyNot(bad.error);
      if (good.some(r => r.silent)) msg += '\n⚠︎ A clip is silent. This site may block recording its sound.';
      const ankiErr = good.find(r => r.anki && r.anki !== 'ok');
      if (good.some(r => r.anki === 'ok')) msg += '\n→ added to Anki';
      if (ankiErr) msg += '\nAnki: ' + ankiErr.anki;
      toast(msg, bad || ankiErr ? 6000 : 3000);
      return { ok: good.length > 0, saved: good.length, results, message: msg };
    } catch (err) {
      return { error: String((err && err.message) || err) };
    } finally {
      if (back) { await seekTo(v, back.t).catch(() => {}); if (back.paused) await control('pause'); }
      saving = false;
    }
  }

  async function saveLine(started) {
    const v = getVideo(true);
    if (!v) return false; // another frame has the video
    if (started) {
      toast('🎙 Recording the sound of this tab.\nPress the shortcut again after a line to save it.', 4500);
      return true;
    }
    const sels = chooseTracks(availableTracks(v));
    if (!sels.length) { toast('Pick a subtitle language in the extension menu first.'); return true; }
    const cues = cuesOf(sels[0]);
    if (!cues.length) { toast('The subtitles are still loading. Try again in a moment.'); return true; }
    const line = pickLine(cues, v.currentTime);
    if (!line) { toast('No subtitle line yet.'); return true; }
    const r = await saveItems([line]);
    if (r.error) toast('Not saved: ' + whyNot(r.error), 4500);
    return true;
  }

  // ---- for the Phrases panel
  function linesInfo() {
    const v = getVideo(true);
    if (!v) return null;
    const sels = chooseTracks(availableTracks(v));
    const base = { title: videoTitle(), key: currentKey() || location.href, time: v.currentTime, paused: v.paused };
    if (!sels.length) return { ...base, error: 'noLang' };
    const cues = cuesOf(sels[0]);
    if (!cues.length) return { ...base, error: 'loading' };
    const lines = [];
    for (const c of cues) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(c.start - last.start) < 0.3 && c.start < last.end) {
        last.end = Math.max(last.end, c.end);
        if (!last.text.includes(c.text)) last.text += '\n' + c.text;
      } else lines.push({ start: c.start, end: c.end, text: c.text });
    }
    const others = sels.slice(1).map(sel => cuesOf(sel));
    for (const l of lines) l.tr = others.map(cs => overlapText(cs, l.start, l.end)).filter(Boolean).join('\n');
    return { ...base, langs: sels.map(x => x.track.lang), lines, recurring: recurring(lines) };
  }

  // Words and two-word expressions heard in 3 or more lines of the episode, as [text, lines]:
  // Auto-pick and Episode prep favour what comes back, since meeting a word again helps it stick.
  function recurring(lines) {
    const words = new Map(), pairs = new Map();
    const add = (m, k) => m.set(k, (m.get(k) || 0) + 1);
    for (const l of lines) {
      if (/[♪♫]/.test(l.text)) continue; // song lyrics
      const t = l.text.toLowerCase().replace(/\[[^\]]*\]|\([^)]*\)/g, ' '); // [laughs], (sighs)
      const seenW = new Set(), seenP = new Set();
      for (const part of t.split(/[.!?…;:\n]+/)) { // an expression doesn't run across sentences
        const toks = part.match(/[\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*['’]?/gu) || []; // keeps c'è, l'ho, po'
        toks.forEach((tok, i) => {
          const bits = tok.split(/['’]/);
          // dell'anno → "anno"; but don't, c'è, po' stay whole (the part after the apostrophe is tiny)
          const ws = bits.length > 1 && [...bits[bits.length - 1]].length <= 2 ? [tok] : bits;
          for (const w of ws) if ([...w].length >= 3) seenW.add(w);
          if (i) seenP.add(toks[i - 1] + ' ' + tok);
        });
      }
      seenW.forEach(w => add(words, w));
      seenP.forEach(p => add(pairs, p));
    }
    const top = (m, n) => [...m].filter(([, k]) => k >= 3).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n);
    return top(words, 250).concat(top(pairs, 60)).sort((a, b) => b[1] - a[1]);
  }

  async function preview(start, end) {
    const v = getVideo(true);
    if (!v) return { error: 'No video on this page.' };
    if (saving) return { error: 'Busy saving a clip.' };
    const s = start - settings.clipPadBefore / 1000, e = end + settings.clipPadAfter / 1000;
    await seekTo(v, Math.max(0, s));
    await playUntil(v, e, ((e - s) / (v.playbackRate || 1)) * 1000 + 15000);
    await control('pause');
    return { ok: true };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'saveLine') { saveLine(!!msg.started).catch(e => console.debug('[Multi Subtitles]', e)); return; }
    if (msg.type === 'toast') { if (getVideo(true)) toast(msg.text, 5000); return; }
    if (!getVideo(true)) return; // let the frame that has the video answer
    let p;
    if (msg.type === 'lines') p = Promise.resolve(linesInfo());
    else if (msg.type === 'now') { const v = getVideo(); p = Promise.resolve({ time: v.currentTime, paused: v.paused, key: currentKey() || location.href, saving }); }
    else if (msg.type === 'saveItems') p = saveItems(msg.items || [], { noAnki: !!msg.noAnki, part: msg.part ? String(msg.part) : '', pad: msg.pad });
    else if (msg.type === 'cancelSave') { if (!saving) return; cancelSave = true; p = Promise.resolve({ ok: true }); }
    else if (msg.type === 'preview') p = preview(msg.start, msg.end);
    else if (msg.type === 'jump') p = seekTo(getVideo(), Math.max(0, msg.time)).then(() => control('play')).then(() => ({ ok: true }));
    else return;
    p.then(sendResponse, e => sendResponse({ error: String((e && e.message) || e) }));
    return true;
  });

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
