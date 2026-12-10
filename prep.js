// Multi Subtitles: Episode prep (in the Phrases panel). Before watching, Claude lists the 10-20 words
// and phrases most likely to stop you in this episode, with their meaning and the line where they are
// heard. Learn them first (▶ plays the line, "Hide meanings" tests you), then recognise them while
// watching: the extension underlines them in the subtitles.
// The list comes from Claude with your API key (button below) or from Claude Code (/episode-prep, via
// the bridge); both are stored per episode in chrome.storage.local as "prep:<key>" (see clips-db.js).
// Uses sidepanel.js: $, ask, info, tabId, runSave, fmt, sendIdsToAnki.
/* global $, ask, info, tabId, runSave, fmt, sendIdsToAnki, msSavePrep, busy, stopSaving, CLAUDE_PAD */
'use strict';

let prep = null;      // { key, title, at, items } of the episode in the panel
let prepKey = null;
let prepAbort = null;
let prepSaving = false; // "Save as clips" is "Stop" meanwhile
const prepMsg = t => { $('prMsg').textContent = t || ''; };
const prepStoreKey = k => 'prep:' + k;

async function loadPrep() {
  const key = info && info.key ? String(info.key) : null;
  if (key !== prepKey) prepMsg('');
  prepKey = key;
  prep = null;
  if (key) {
    try { prep = (await chrome.storage.local.get(prepStoreKey(key)))[prepStoreKey(key)] || null; } catch (e) { prep = null; }
  }
  if (key !== prepKey) return; // another episode arrived meanwhile
  renderPrep();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && prepKey && changes[prepStoreKey(prepKey)]) loadPrep();
});

function savePrepState() {
  if (prep && prepKey) chrome.storage.local.set({ [prepStoreKey(prepKey)]: prep }).catch(() => {});
}

// The example line, with the word's spellings marked.
function markForms(text, forms) {
  const frag = document.createDocumentFragment();
  const list = (forms || []).filter(Boolean).sort((a, b) => b.length - a.length);
  if (!list.length) { frag.append(text); return frag; }
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(${list.map(esc).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
  let pos = 0;
  for (const m of text.matchAll(re)) {
    frag.append(text.slice(pos, m.index));
    const mk = document.createElement('mark');
    mk.textContent = m[0];
    frag.append(mk);
    pos = m.index + m[0].length;
  }
  frag.append(text.slice(pos));
  return frag;
}

function renderPrep() {
  const list = $('prList');
  list.textContent = '';
  const items = (prep && prep.items) || [];
  $('prHead').hidden = $('prActs').hidden = !items.length;
  $('prGo').textContent = items.length ? 'Make a new list' : 'Make warm-up list';
  if (!items.length) return;
  const known = items.filter(it => it.known).length;
  $('prCountInfo').textContent = `${items.length} words · ${known} known`;
  list.classList.toggle('hide', $('prHide').checked);
  for (const it of items) {
    const li = document.createElement('li');
    li.classList.toggle('known', !!it.known);
    const head = document.createElement('div');
    head.className = 'head';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!it.known;
    cb.title = 'I know this one';
    cb.onchange = () => { it.known = cb.checked; savePrepState(); renderPrep(); };
    const term = document.createElement('span');
    term.className = 'term';
    term.textContent = it.term;
    head.append(cb, term);
    if (it.lemma && it.lemma.toLowerCase() !== it.term.toLowerCase()) {
      const lem = document.createElement('span');
      lem.className = 'lemma';
      lem.textContent = '← ' + it.lemma;
      head.append(lem);
    }
    const meaning = document.createElement('div');
    meaning.className = 'meaning';
    meaning.textContent = it.meaning;
    const why = document.createElement('div');
    why.className = 'why';
    why.textContent = it.why;
    const ex = document.createElement('div');
    ex.className = 'ex';
    const play = document.createElement('button');
    play.type = 'button';
    play.textContent = '▶';
    play.title = 'Play this line in the video';
    play.onclick = e => { e.stopPropagation(); ask({ type: 'preview', start: it.start, end: it.end }); };
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = fmt(it.start);
    t.title = 'Jump to this line';
    t.style.cursor = 'pointer';
    t.onclick = e => { e.stopPropagation(); ask({ type: 'jump', time: Math.max(0, it.start - 0.3) }); };
    const x = document.createElement('span');
    x.append(markForms(it.example.replace(/\n/g, ' '), it.forms.length ? it.forms : [it.term]));
    ex.append(play, t, x);
    li.append(head, meaning, why, ex);
    li.onclick = () => li.classList.toggle('show'); // with "Hide meanings": reveal this one
    list.append(li);
  }
}

$('prepBtn').onclick = () => {
  const open = $('prep').hidden;
  $('prep').hidden = !open;
  $('prepBtn').classList.toggle('on', open);
  if (open) loadPrep();
};
$('prHide').onchange = () => renderPrep();

$('prGo').onclick = async () => {
  if (!window.MSAgent) { prepMsg('Still loading. Try again in a second.'); return; }
  if (!info || !info.lines || !info.lines.length) { prepMsg('No subtitle lines yet. Start the video and pick a subtitle language first.'); return; }
  const { anthropicKey } = await chrome.storage.local.get({ anthropicKey: '' });
  if (!anthropicKey) {
    prepMsg('This needs your Anthropic API key (clips page → “Claude (Auto-pick)”).\nOr, without a key: record this tab and type /episode-prep in Claude Code.');
    return;
  }
  const lines = info.lines, recurring = info.recurring, key = String(info.key), title = info.title, tab = tabId;
  prepAbort = new AbortController();
  $('prGo').disabled = true;
  $('prCancel').hidden = false;
  prepMsg(`Claude is reading ${lines.length} lines and choosing the words to learn first… (usually under a minute)`);
  const r = await window.MSAgent.episodePrep({
    apiKey: anthropicKey,
    lines,
    langs: info.langs || [],
    level: $('agLevel').value,
    count: Number($('prCount').value),
    title,
    recurring,
    signal: prepAbort.signal
  });
  prepAbort = null;
  $('prGo').disabled = false;
  $('prCancel').hidden = true;
  if (r.error) { prepMsg(r.error); return; }
  if (!r.items.length) { prepMsg('Claude found nothing that needs a warm-up here. Try a higher level.'); return; }
  try {
    const n = await msSavePrep(key, title, r.items); // shown through storage.onChanged
    prepMsg(tab === tabId && info && String(info.key) === key
      ? `${n} words to learn before watching. ▶ plays each line; tick the ones you know. They are underlined in the subtitles while you watch.`
      : `The list for “${title}” is ready; go back to that video to see it.`);
  } catch (e) {
    prepMsg('Could not keep the list: ' + ((e && e.message) || e));
  }
};
$('prCancel').onclick = () => { if (prepAbort) prepAbort.abort(); };

$('prSave').onclick = async () => {
  if (!prep || !prepKey || !info || String(info.key) !== prepKey) { prepMsg('Go back to the video this list is for, then save.'); return; }
  const todo = prep.items.filter(it => !it.known);
  if (!todo.length) { prepMsg('You know all of them already.'); return; }
  const items = todo.map(it => ({
    start: it.start,
    end: it.end,
    text: it.example,
    note: `${it.term}${it.lemma && it.lemma.toLowerCase() !== it.term.toLowerCase() ? ` (${it.lemma})` : ''} — ${it.meaning}`
  }));
  if (busy) { if (prepSaving) stopSaving(); return; } // the button is "Stop" while saving
  prepSaving = true;
  $('prSave').textContent = '■ Stop';
  $('prMsg').scrollIntoView({ block: 'nearest' });
  const ids = await runSave(items, prepMsg, CLAUDE_PAD);
  $('prSave').textContent = 'Save as clips';
  prepSaving = false;
  if (ids.length && $('prAnki').checked) await sendIdsToAnki(ids, 'prMsg');
};

// Two clicks, like Delete… on the clips page.
let prClearArm = null;
$('prClear').onclick = async () => {
  if (!prClearArm) {
    $('prClear').textContent = 'Click again to delete the list';
    prClearArm = setTimeout(() => { prClearArm = null; $('prClear').textContent = 'Delete list'; }, 4000);
    return;
  }
  clearTimeout(prClearArm);
  prClearArm = null;
  $('prClear').textContent = 'Delete list';
  if (prepKey) await chrome.storage.local.remove(prepStoreKey(prepKey));
  prepMsg('');
};
