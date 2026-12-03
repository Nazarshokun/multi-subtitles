// Multi Subtitles: sends clips to Anki through the AnkiConnect add-on (https://ankiweb.net/shared/info/2055492159).
// Used by the background worker and the clips page.
/* exported MSAnki */
'use strict';

var MSAnki = (() => {
  const MODEL = 'Multi Subtitles Clip';
  const FIELDS = ['Sentence', 'Translation', 'Audio', 'Source', 'Notes'];
  const CSS = `.card { font-family: system-ui, -apple-system, sans-serif; font-size: 24px; text-align: center; color: #222; background: #fafafa; }
.s { font-size: 28px; font-weight: 600; margin-top: 12px; }
.t { color: #555; margin-top: 10px; font-size: 22px; }
.src { color: #999; font-size: 13px; margin-top: 18px; }
.hint { color: #999; font-size: 16px; margin-top: 8px; }
.n { color: #7a5cc4; font-size: 17px; margin-top: 10px; }
.nightMode .card, .night_mode .card { color: #eee; background: #222; }
.nightMode .t, .night_mode .t { color: #bbb; }`;
  // One card per clip: hear the line, then see what was said and what it means.
  const TEMPLATES = [{
    Name: 'Listen',
    Front: '{{Audio}}<div class="hint">Listen</div>',
    Back: '{{Audio}}<hr id="answer"><div class="s">{{Sentence}}</div><div class="t">{{Translation}}</div>{{#Notes}}<div class="n">{{Notes}}</div>{{/Notes}}<div class="src">{{Source}}</div>'
  }];

  async function call(url, action, params) {
    let res;
    try {
      res = await fetch(url, { method: 'POST', body: JSON.stringify({ action, version: 6, params: params || {} }) });
    } catch (e) {
      throw connErr(`Anki isn't answering at ${url}. Open Anki and check that AnkiConnect is installed.`);
    }
    let j;
    try { j = await res.json(); } catch (e) { throw connErr(`Something else answers at ${url}, not AnkiConnect. Check the address.`); }
    if (!j || typeof j !== 'object' || !('result' in j)) throw connErr(`Something else answers at ${url}, not AnkiConnect. Check the address.`);
    if (j.error) throw new Error('Anki: ' + j.error);
    return j.result;
  }

  // Anki not reachable at that address (as opposed to Anki refusing one request).
  function connErr(msg) { const e = new Error(msg); e.conn = true; return e; }

  // AnkiConnect listens on 8765 unless its webBindPort was changed (8766 is the usual second choice).
  // If the saved address doesn't answer as AnkiConnect, try those and remember the one that works.
  const CANDIDATES = ['http://127.0.0.1:8765', 'http://127.0.0.1:8766'];
  async function findUrl(url) {
    let firstErr = null;
    for (const u of [url, ...CANDIDATES.filter(c => c !== url)]) {
      try {
        const v = await call(u, 'version');
        if (typeof v === 'number') {
          if (u !== url && typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
            chrome.storage.sync.set({ ankiUrl: u }).catch(() => {});
          }
          return u;
        }
      } catch (e) { if (!firstErr) firstErr = e; }
    }
    throw firstErr || new Error(`Anki isn't answering at ${url}.`);
  }

  const ready = new Map(); // saved url -> promise of the working url, so the model is checked once per session
  function prepare(saved) {
    const url0 = saved;
    if (!ready.has(url0)) {
      const p = (async () => {
        const url = await findUrl(url0);
        const perm = await call(url, 'requestPermission');
        if (!perm || perm.permission !== 'granted') throw new Error('Anki said no. Allow Multi Subtitles in the AnkiConnect window, then try again.');
        const models = await call(url, 'modelNames');
        if (!models.includes(MODEL)) {
          await call(url, 'createModel', { modelName: MODEL, inOrderFields: FIELDS, css: CSS, cardTemplates: TEMPLATES });
        } else {
          // Note types made by older versions lack the Notes field (study notes from Auto-pick).
          const have = await call(url, 'modelFieldNames', { modelName: MODEL });
          if (!have.includes('Notes')) {
            await call(url, 'modelFieldAdd', { modelName: MODEL, fieldName: 'Notes', index: have.length });
            await call(url, 'updateModelTemplates', { model: { name: MODEL, templates: { [TEMPLATES[0].Name]: { Front: TEMPLATES[0].Front, Back: TEMPLATES[0].Back } } } });
            await call(url, 'updateModelStyling', { model: { name: MODEL, css: CSS } });
          }
        }
        return url;
      })();
      p.catch(() => ready.delete(url0));
      ready.set(url0, p);
    }
    return ready.get(url0);
  }

  const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');

  async function toBase64(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function sourceOf(clip) {
    const t = Math.floor(clip.vtStart || 0);
    const at = `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
    return `${clip.title || ''} · ${at}`;
  }

  // Adds one clip as a note. Returns the new note id.
  // Runs fn with the working address. If Anki stopped answering (closed, or moved port), the
  // address is looked up again next time instead of trusting the one found earlier.
  async function withAnki(settings, fn) {
    const saved = settings.ankiUrl || 'http://127.0.0.1:8765';
    const url = await prepare(saved);
    try { return await fn(url); } catch (e) { if (e && e.conn) ready.delete(saved); throw e; }
  }

  function addClip(clip, settings) { return withAnki(settings, url => addAt(url, clip, settings)); }
  async function addAt(url, clip, settings) {
    const deck = (settings.ankiDeck || 'Multi Subtitles').trim();
    await call(url, 'createDeck', { deck });
    const filename = `multisub-${clip.created}-${clip.id}.wav`;
    return call(url, 'addNote', {
      note: {
        deckName: deck,
        modelName: MODEL,
        fields: {
          Sentence: esc(clip.text),
          Translation: esc((clip.translations || []).map(t => t.text).join('\n')),
          Audio: '',
          Source: esc(sourceOf(clip)),
          Notes: esc(clip.note)
        },
        options: { allowDuplicate: true },
        tags: ['multi-subtitles'],
        audio: [{ data: await toBase64(clip.audio), filename, fields: ['Audio'] }]
      }
    });
  }

  // Replaces the sound and text of a note made earlier from this clip (after a trim or edit).
  function updateClip(clip, settings) { return withAnki(settings, url => updateAt(url, clip)); }
  async function updateAt(url, clip) {
    const filename = `multisub-${clip.created}-${clip.id}-${Date.now()}.wav`;
    await call(url, 'updateNoteFields', {
      note: {
        id: clip.anki,
        fields: {
          Sentence: esc(clip.text),
          Translation: esc((clip.translations || []).map(t => t.text).join('\n')),
          Audio: '',
          Notes: esc(clip.note)
        },
        audio: [{ data: await toBase64(clip.audio), filename, fields: ['Audio'] }]
      }
    });
  }

  // Checks that Anki is reachable and ready now (it asks Anki every time); returns the address that works.
  async function check(settings) {
    const saved = settings.ankiUrl || 'http://127.0.0.1:8765';
    try {
      return await withAnki(settings, async url => { await call(url, 'version'); return url; });
    } catch (e) {
      if (!e || !e.conn) throw e;
      return prepare(saved); // look for it again (another port, or Anki just opened)
    }
  }

  return { addClip, updateClip, check, sourceOf, MODEL };
})();
