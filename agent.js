// Multi Subtitles: Auto-pick. Sends the episode's subtitle lines to Claude, which chooses the phrases
// most worth learning at your level; the Phrases panel then records them and sends them to Anki.
// One request per run, with a structured (JSON) answer. Your Anthropic API key stays in this
// extension's local storage and goes only to api.anthropic.com.
import { Anthropic, jsonSchemaOutputFormat } from './vendor/anthropic-sdk.js';

const MODEL = 'claude-opus-5-5';

const SCHEMA = {
  type: 'object',
  properties: {
    picks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          first: { type: 'integer', description: 'Number of the first line of the phrase' },
          last: { type: 'integer', description: 'Number of the last line (same as first for a single line)' },
          why: { type: 'string', description: 'Why this phrase is worth learning, in a few words' },
          note: { type: 'string', description: 'Short study note: meaning of the key word, idiom or grammar point' }
        },
        required: ['first', 'last', 'why', 'note'],
        additionalProperties: false
      }
    }
  },
  required: ['picks'],
  additionalProperties: false
};

const LANG_NAMES = { it: 'Italian', en: 'English', es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', uk: 'Ukrainian', ru: 'Russian', pl: 'Polish', ja: 'Japanese', ko: 'Korean', zh: 'Chinese' };
const langName = code => LANG_NAMES[String(code || '').toLowerCase().split(/[-_]/)[0]] || code || 'the target language';

const clock = t => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

function prompt({ lines, langs, level, count, focus, title }) {
  const target = langName(langs[0]);
  const support = langs.length > 1 ? langName(langs[1]) : 'English';
  const listing = lines
    .map((l, i) => `#${i} [${clock(l.start)}, ${(l.end - l.start).toFixed(1)}s] ${l.text.replace(/\n/g, ' / ')}` +
      (l.tr ? `  =>  ${l.tr.replace(/\n/g, ' / ')}` : ''))
    .join('\n');
  const system = `You help a language learner build Anki cards from what characters say in a TV episode.
The learner is studying ${target} at CEFR level ${level} and wants to reach the next level. They know ${support}.
Each subtitle line is numbered and shows its start time, length, the ${target} text and, after "=>", a ${support} translation.

Choose the phrases most worth turning into listening cards:
- Natural, reusable things people really say: everyday expressions, idioms, useful verb forms, common reactions.
- A little above the learner's level, so they learn something, but understandable with the translation.
- A phrase is one line, or 2-3 consecutive lines that together form one complete utterance by one speaker (an exchange of two short lines is fine). Keep each phrase under about 12 seconds.
- Skip song lyrics, names-only lines, sound descriptions like [laughs], on-screen text, lines that just repeat an earlier pick, and anything too long or too dense to hear clearly.
- Spread the picks across the episode, and never let two picks share a line.
Write "why" and "note" in ${support}, briefly (note: at most about 20 words).`;
  const user = `Episode: ${title || 'unknown'}
Choose ${count} phrases.${focus ? `\nThe learner especially wants: ${focus}` : ''}

${listing}`;
  return { system, user };
}

function friendly(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'The API key was not accepted. Check it on the clips page.';
  if (err instanceof Anthropic.PermissionDeniedError) return 'This API key may not use this model.';
  if (err instanceof Anthropic.RateLimitError) return 'Too many requests right now. Wait a minute and try again.';
  if (err instanceof Anthropic.APIConnectionError) return "Couldn't reach Anthropic. Check your internet connection.";
  if (err instanceof Anthropic.APIUserAbortError) return 'Cancelled.';
  if (err instanceof Anthropic.APIError) return `Claude API error (${err.status || 'unknown'}): ${err.message}`;
  return String((err && err.message) || err);
}

// lines: [{ start, end, text, tr }] from the page. Returns { picks: [{ first, last, why, note }] } with picks checked
// against the lines (valid numbers, no overlaps, not too long), or { error }.
async function autoPick({ apiKey, lines, langs, level, count, focus, title, signal }) {
  if (!apiKey) return { error: 'noKey' };
  if (!lines || !lines.length) return { error: 'No subtitle lines to choose from.' };
  const { system, user } = prompt({ lines, langs, level, count, focus, title });
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  let res;
  try {
    res = await client.beta.messages.parse({
      model: MODEL,
      max_tokens: 16000,
      // If Claude declines on safety grounds, the API retries on a fallback model within the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: jsonSchemaOutputFormat(SCHEMA) },
      system,
      messages: [{ role: 'user', content: user }]
    }, { signal });
  } catch (err) {
    return { error: friendly(err) };
  }
  if (res.stop_reason === 'refusal') return { error: 'Claude declined to pick phrases from this episode.' };
  if (res.stop_reason === 'max_tokens') return { error: 'The answer was cut off. Ask for fewer phrases.' };
  const out = res.parsed_output;
  if (!out || !Array.isArray(out.picks)) return { error: 'Claude did not return a list of phrases. Try again.' };

  const used = new Set();
  const picks = [];
  for (const p of out.picks) {
    let first = Math.round(p.first), last = Math.round(p.last);
    if (last < first) [first, last] = [last, first];
    if (!(first >= 0 && last < lines.length)) continue; // a line number that doesn't exist
    if (last - first > 3 || lines[last].end - lines[first].start > 20) last = first;
    let clash = false;
    for (let i = first; i <= last; i++) if (used.has(i)) clash = true;
    if (clash) continue;
    for (let i = first; i <= last; i++) used.add(i);
    picks.push({ first, last, why: String(p.why || ''), note: String(p.note || '') });
  }
  picks.sort((a, b) => a.first - b.first);
  return { picks, usage: res.usage };
}

window.MSAgent = { autoPick, MODEL };
