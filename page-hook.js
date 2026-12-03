// Multi Subtitles: runs inside the page's own JavaScript (MAIN world) at document_start.
// It finds the subtitle tracks the site's player knows about and downloads them on request.
//  - Netflix: reads the subtitle list from the player's data (it already contains WebVTT links).
//  - YouTube: reads the caption list and reuses the player's own caption request.
//  - Other sites: notices .vtt / .srt / .ttml files the player downloads.
(() => {
  'use strict';
  if (window.__multiSubHook) return;
  window.__multiSubHook = true;

  const TAG = '__multiSub';
  const host = location.hostname;
  const IS_NETFLIX = /(^|\.)netflix\.com$/.test(host);
  const IS_YOUTUBE = /(^|\.)(youtube\.com|youtube-nocookie\.com)$/.test(host);
  const SNIFF = !IS_NETFLIX && !IS_YOUTUBE;

  const nativeFetch = window.fetch;
  const post = msg => {
    try { window.postMessage({ [TAG]: 'toContent', ...msg }, '*'); } catch (e) { /* ignore */ }
  };
  async function fetchText(url, opts) {
    const r = await nativeFetch.call(window, url, opts);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.text();
  }

  // ---------------------------------------------------------------- Netflix
  const nfCache = new Map(); // movieId -> 'tracks' message
  // What the hook has seen, shown in the popup when no subtitles are found.
  const diag = { subtitleLists: 0, tracks: 0, skipped: 0, profiles: [], errors: [] };
  const postDiag = () => post({ type: 'diag', diag });
  const noteError = e => { if (diag.errors.length < 5) diag.errors.push(String((e && e.message) || e).slice(0, 120)); };

  // Netflix has renamed and moved the subtitle list over time (timedtexttracks -> textTracks),
  // so look for it anywhere in the response.
  const isTextTrackList = a => Array.isArray(a) && a.length > 0 &&
    a.some(t => t && typeof t === 'object' && 'language' in t && (t.downloadables || t.ttDownloadables || t.type === 'timedtext'));
  function findTimedText(o, depth) {
    if (!o || typeof o !== 'object' || depth > 5) return null;
    for (const k of ['textTracks', 'timedtexttracks', 'timedTextTracks']) {
      if (isTextTrackList(o[k])) return { owner: o, list: o[k] };
    }
    const keys = Object.keys(o);
    if (keys.length > 400) return null;
    for (const k of keys) {
      const v = o[k];
      if (v && typeof v === 'object') {
        const r = findTimedText(v, depth + 1);
        if (r) return r;
      }
    }
    return null;
  }

  const KNOWN_PROFILES = [['webvtt-lssdh-ios8', 'vtt'], ['dfxp-ls-sdh', 'ttml'], ['imsc1.1', 'ttml'], ['simplesdh', 'ttml']];
  function profileFormat(name) {
    if (/webvtt|vtt/i.test(name)) return 'vtt';
    if (/dfxp|ttml|imsc|simplesdh|sdh/i.test(name) && !/cmisc|image|png/i.test(name)) return 'ttml';
    return null;
  }
  const dlUrl = d => {
    if (!d || typeof d !== 'object' || d.isImage) return null;
    if (Array.isArray(d.urls) && d.urls.length) return d.urls[0].url || (typeof d.urls[0] === 'string' ? d.urls[0] : null);
    if (d.downloadUrls && typeof d.downloadUrls === 'object') return Object.values(d.downloadUrls)[0];
    if (typeof d.url === 'string') return d.url;
    return null;
  };

  // movieId -> Map("lang|kind" -> track). Netflix first sends links for only some languages and
  // sends the rest when one is picked in its own menu, so merge every list that arrives.
  const nfTracks = new Map();

  function inspectNetflix(value) {
    const found = findTimedText(value, 0);
    if (!found) return;
    const { owner, list } = found;
    const movieId = owner.movieId || owner.viewableId || (value.result && value.result.movieId) ||
      (location.pathname.match(/\/watch\/(\d+)/) || [])[1];
    if (!movieId) return;
    diag.subtitleLists++;
    if (!nfTracks.has(String(movieId))) nfTracks.set(String(movieId), new Map());
    const merged = nfTracks.get(String(movieId));
    list.forEach((t, i) => {
      if (!t || t.isNoneTrack || t.isForcedNarrative || !t.language) return;
      const dl = t.downloadables || t.ttDownloadables || {};
      for (const p of Object.keys(dl)) if (!diag.profiles.includes(p) && diag.profiles.length < 12) diag.profiles.push(p);
      let url = null, format = null;
      for (const [profile, fmt] of KNOWN_PROFILES) {
        url = dlUrl(dl[profile]);
        if (url) { format = fmt; break; }
      }
      if (!url) {
        for (const [profile, d] of Object.entries(dl)) {
          const fmt = profileFormat(profile);
          const u = fmt && dlUrl(d);
          if (u) { url = u; format = fmt; break; }
        }
      }
      const cc = t.rawTrackType === 'closedcaptions' || t.trackType === 'ASSISTIVE';
      const slot = t.language + '|' + (cc ? 'cc' : 'sub');
      const old = merged.get(slot);
      if (!url && old) return; // keep the copy that has a link
      if (!url) diag.skipped++;
      merged.set(slot, {
        id: `nf:${movieId}:${slot}`,
        lang: t.language,
        label: (t.languageDescription || t.language) + (cc && !/\[CC\]|\(CC\)/i.test(t.languageDescription || '') ? ' [CC]' : ''),
        kind: cc ? 'cc' : 'sub',
        src: 'netflix',
        url,
        format,
        notLoaded: !url
      });
    });
    const tracks = [...merged.values()];
    diag.tracks = tracks.filter(t => t.url).length;
    const msg = { type: 'tracks', key: String(movieId), tracks, translations: [] };
    nfCache.set(String(movieId), msg);
    post(msg);
    postDiag();
  }

  // Episode names, from Netflix's metadata ({ video: { title, type, seasons: [{ seq, episodes: [{ id, seq, title }] }] } }).
  // Sent to the content script so clips are named "Show S2:E9 Episode" instead of "Netflix".
  function inspectNetflixMeta(value) {
    const video = value && value.video;
    if (!video || typeof video.title !== 'string' || !video.title) return;
    const titles = {};
    const id = video.id || video.videoId;
    if (id) titles[String(id)] = video.title;
    for (const season of Array.isArray(video.seasons) ? video.seasons : []) {
      for (const ep of Array.isArray(season && season.episodes) ? season.episodes : []) {
        const eid = ep && (ep.id || ep.episodeId);
        if (!eid) continue;
        const code = season.seq != null && ep.seq != null ? ` S${season.seq}:E${ep.seq}` : '';
        titles[String(eid)] = `${video.title}${code}${ep.title ? ' ' + ep.title : ''}`;
      }
    }
    if (Object.keys(titles).length) post({ type: 'nfTitles', titles });
  }

  if (IS_NETFLIX) {
    const _parse = JSON.parse;
    const safeInspect = v => {
      if (!v || typeof v !== 'object') return;
      try { inspectNetflix(v); } catch (e) { noteError(e); }
      try { inspectNetflixMeta(v); } catch (e) { noteError(e); }
    };
    JSON.parse = function () {
      const value = _parse.apply(this, arguments);
      safeInspect(value);
      return value;
    };
    const origJson = Response.prototype.json;
    Response.prototype.json = function () {
      return origJson.call(this).then(v => { safeInspect(v); return v; });
    };
    // XHR with responseType "json" never goes through JSON.parse.
    const XP = XMLHttpRequest.prototype;
    const xSend = XP.send;
    XP.send = function () {
      this.addEventListener('load', () => {
        try { if (this.responseType === 'json') safeInspect(this.response); } catch (e) { noteError(e); }
      });
      return xSend.apply(this, arguments);
    };
  }

  // ---------------------------------------------------------------- YouTube
  let ytTemplate = null; // the player's own /api/timedtext request (carries the tokens YouTube requires)

  function captureYtTemplate(url) {
    try {
      const u = new URL(url, location.href);
      if (!u.searchParams.get('v')) return;
      ytTemplate = u.href;
      setTimeout(postYt, 0);
    } catch (e) { /* ignore */ }
  }
  function templateFor(vid) {
    if (!ytTemplate) return null;
    try { return new URL(ytTemplate).searchParams.get('v') === vid ? ytTemplate : null; } catch (e) { return null; }
  }
  function ytPlayerResponse() {
    let pr = null;
    try {
      const p = document.getElementById('movie_player');
      pr = p && p.getPlayerResponse && p.getPlayerResponse();
    } catch (e) { /* ignore */ }
    return pr || window.ytInitialPlayerResponse || null;
  }
  const ytName = n => (n ? n.simpleText || (n.runs || []).map(x => x.text).join('') : '');

  function postYt() {
    const pr = ytPlayerResponse();
    const vid = pr && pr.videoDetails && pr.videoDetails.videoId;
    if (!vid) return;
    const r = pr.captions && pr.captions.playerCaptionsTracklistRenderer;
    const tracks = ((r && r.captionTracks) || []).map(c => ({
      id: `yt:${vid}:${c.vssId || c.languageCode}`,
      lang: c.languageCode,
      label: ytName(c.name) || c.languageCode,
      kind: c.kind === 'asr' ? 'asr' : 'sub',
      src: 'youtube',
      baseUrl: c.baseUrl,
      format: 'json3'
    }));
    const translations = ((r && r.translationLanguages) || []).map(t => ({ lang: t.languageCode, label: ytName(t.languageName) || t.languageCode }));
    post({ type: 'tracks', key: vid, tracks, translations, needsTemplate: !templateFor(vid) });
  }

  // YouTube only answers caption requests that carry its player's tokens, so the extension copies
  // the player's own request. If the player hasn't made one yet (captions off, or loaded before the
  // extension was there), switch captions on for a moment: the player asks within about 0.2 s,
  // then they go back to how they were.
  const priming = new Map(); // video id -> promise, so a new video never gets the previous one's tokens
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function primeYt(vid) {
    if (priming.has(vid)) return priming.get(vid);
    const p0 = (async () => {
      const p = document.getElementById('movie_player');
      if (!p || typeof p.toggleSubtitles !== 'function' || typeof p.isSubtitlesOn !== 'function') return null;
      const was = p.isSubtitlesOn();
      p.toggleSubtitles();
      if (was) { await sleep(300); p.toggleSubtitles(); } // off and on again makes the player ask again
      for (let i = 0; i < 40 && !templateFor(vid); i++) await sleep(100);
      if (p.isSubtitlesOn() !== was) p.toggleSubtitles();
      return templateFor(vid);
    })().finally(() => { priming.delete(vid); });
    priming.set(vid, p0);
    return p0;
  }

  async function loadYt(t) {
    const vid = t.id.split(':')[1];
    if (!templateFor(vid)) await primeYt(vid);
    const tpl = templateFor(vid); // checked again: only ever this video's own request
    if (!tpl) throw new Error('Turn on YouTube captions (CC) once for this video.');
    const from = new URL(tpl);
    const u = new URL(t.baseUrl, location.href);
    for (const [k, v] of from.searchParams) {
      if (!u.searchParams.has(k) && !['lang', 'tlang', 'kind', 'name', 'fmt'].includes(k)) u.searchParams.set(k, v);
    }
    u.searchParams.set('fmt', 'json3');
    if (t.tlang) u.searchParams.set('tlang', t.tlang); else u.searchParams.delete('tlang');
    const text = await fetchText(u.href, { credentials: 'include' });
    if (!text.trim()) throw new Error('YouTube returned no captions.');
    return { text, format: 'json3' };
  }

  if (IS_YOUTUBE) {
    document.addEventListener('yt-navigate-finish', () => setTimeout(postYt, 500));
    window.addEventListener('load', () => setTimeout(postYt, 1000));
  }

  // ---------------------------------------------------------------- other sites: notice subtitle downloads
  const sniffed = new Map(); // url -> track
  const SUB_URL = /\.(vtt|webvtt|srt|ttml|dfxp)(\?|#|$)|[?&](fmt|format)=(vtt|webvtt|srt|ttml)\b/i;
  const SUB_CT = /text\/vtt|x-subrip|ttml\+xml/i;

  function sniff(url, text) {
    if (typeof text !== 'string' || !text || text.length > 8e6 || sniffed.has(url)) return;
    const head = text.replace(/^﻿/, '').trimStart().slice(0, 3000);
    let format = null;
    if (/^WEBVTT/.test(head)) {
      if (/X-TIMESTAMP-MAP/.test(head)) return; // a streaming segment, not a whole file
      format = 'vtt';
    } else if (/^\d+\s*\r?\n\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(head)) format = 'srt';
    else if (/<tt[\s>]/.test(head)) format = 'ttml';
    if (!format) return;
    let name = 'subtitles';
    try { name = decodeURIComponent(new URL(url, location.href).pathname.split('/').pop() || name); } catch (e) { /* ignore */ }
    const m = name.match(/(?:^|[._\-\s])([a-z]{2,3}(?:-[A-Za-z]{2,4})?)\.(?:vtt|webvtt|srt|ttml|dfxp)$/i);
    const track = { id: 'sn:' + url, lang: m ? m[1] : 'file:' + name, label: name, kind: 'sub', src: 'sniff', format, text };
    sniffed.set(url, track);
    post({ type: 'sniffed', track });
  }

  function urlOf(input) {
    try {
      if (typeof input === 'string') return input;
      if (input instanceof URL) return input.href;
      if (input && input.url) return input.url;
    } catch (e) { /* ignore */ }
    return '';
  }
  function onRequest(url) {
    if (IS_YOUTUBE && url.includes('/api/timedtext')) captureYtTemplate(url);
  }

  if (IS_YOUTUBE || SNIFF) {
    window.fetch = function (input) {
      const url = urlOf(input);
      if (url) onRequest(url);
      const p = nativeFetch.apply(window, arguments);
      if (SNIFF && url) {
        p.then(r => {
          try {
            const ct = r.headers.get('content-type') || '';
            if (SUB_URL.test(url) || SUB_CT.test(ct)) r.clone().text().then(t => sniff(r.url || url, t), () => {});
          } catch (e) { /* ignore */ }
        }, () => {});
      }
      return p;
    };

    const XP = XMLHttpRequest.prototype;
    const xOpen = XP.open;
    const xSend = XP.send;
    XP.open = function (method, url) {
      try { this.__msUrl = String(url); } catch (e) { /* ignore */ }
      return xOpen.apply(this, arguments);
    };
    XP.send = function () {
      const url = this.__msUrl;
      if (url) {
        onRequest(url);
        if (SNIFF) {
          this.addEventListener('load', () => {
            try {
              if (this.responseType && this.responseType !== 'text') return;
              const ct = this.getResponseHeader('content-type') || '';
              if (SUB_URL.test(url) || SUB_CT.test(ct)) sniff(this.responseURL || url, this.responseText);
            } catch (e) { /* ignore */ }
          });
        }
      }
      return xSend.apply(this, arguments);
    };
  }

  // ---------------------------------------------------------------- messages from the content script
  async function load(t) {
    if (t.src === 'youtube') return loadYt(t);
    if (t.url) return { text: await fetchText(t.url), format: t.format };
    throw new Error('Nothing to download.');
  }

  window.addEventListener('message', e => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d[TAG] !== 'toPage') return;
    if (d.type === 'hello') {
      for (const m of nfCache.values()) post(m);
      for (const t of sniffed.values()) post({ type: 'sniffed', track: t });
      if (IS_YOUTUBE) postYt();
      if (IS_NETFLIX) postDiag();
    } else if (d.type === 'load' && d.track) {
      load(d.track).then(
        r => post({ type: 'loaded', id: d.track.id, text: r.text, format: r.format }),
        err => post({ type: 'loadError', id: d.track.id, error: String((err && err.message) || err) })
      );
    } else if (d.type === 'player' && IS_NETFLIX) {
      post({ type: 'playerDone', id: d.id, ok: nfControl(d.action, d.time) });
    }
  });

  // Netflix stops playback with an error if the page changes video.currentTime itself,
  // so jumps and play/pause go through Netflix's own player.
  function nfControl(action, time) {
    try {
      const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
      const ids = vp.getAllPlayerSessionIds();
      const id = ids.find(x => /watch/i.test(x)) || ids[ids.length - 1];
      const p = vp.getVideoPlayerBySessionId(id);
      if (!p) return false;
      if (action === 'seek') p.seek(Math.round(time * 1000));
      else if (action === 'play') p.play();
      else if (action === 'pause') p.pause();
      else return false;
      return true;
    } catch (e) {
      return false;
    }
  }
})();
