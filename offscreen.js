// Multi Subtitles: tab sound recorder (offscreen document).
// While recording is on it keeps the last two minutes of the tab's sound in memory and plays it on
// to the speakers, so the video stays audible. When a subtitle line is saved, the background worker
// asks for a stretch of wall-clock time; this cuts it out, encodes a WAV file and stores the clip.
/* global MSClips, msWav */
'use strict';

const KEEP_SECONDS = 120;
const OUT_RATE = 24000; // speech stays clear and files stay small (about 48 KB per second)

let rec = null; // { tabId, stream, ctx, node, sr, ring, startFrame, endFrame }

// ---- Claude Code bridge: while recording is on and "Allow Claude Code" is ticked, ask the local helper
// (bridge/multisub_bridge.py, only while it runs) for jobs and pass them to the background worker.
const BRIDGE = 'http://127.0.0.1:8767';
let bridgeOn = false;
let bridgeRunning = false;
async function bridgeLoop() {
  if (bridgeRunning) return;
  bridgeRunning = true;
  try {
    while (rec && bridgeOn) {
      let job = null;
      try {
        // The header marks the request as the extension's: web pages can't send it to the helper
        // without a CORS preflight, which the helper refuses.
        const r = await fetch(BRIDGE + '/ext/poll', { cache: 'no-store', headers: { 'x-multisub': '1' } });
        if (r.status === 200) job = await r.json();
      } catch (e) { /* helper not running: check again shortly */ }
      if (!job) { await sleep(2000); continue; }
      let result;
      try { result = await chrome.runtime.sendMessage({ type: 'bridgeJob', job }); } catch (e) { result = { error: String((e && e.message) || e) }; }
      try {
        await fetch(BRIDGE + '/ext/result', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-multisub': '1' },
          body: JSON.stringify({ id: job.id, token: job.token, result: result || { error: 'no answer' } })
        });
      } catch (e) { /* helper went away */ }
    }
  } finally {
    bridgeRunning = false;
  }
}

// The old recording is stopped only once the new one is running, so a tab that can't be
// captured doesn't cost the recording you already have.
async function start(streamId, tabId) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false
  });
  let ctx = null;
  try {
    ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule('recorder-worklet.js');
  } catch (e) {
    // Give the tab back: a capture left open mutes it and blocks every later attempt.
    for (const t of stream.getTracks()) t.stop();
    if (ctx) ctx.close().catch(() => {});
    throw e;
  }
  const src = ctx.createMediaStreamSource(stream);
  src.connect(ctx.destination); // capturing mutes the tab; play it on so you still hear the video
  const node = new AudioWorkletNode(ctx, 'multisub-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  src.connect(node);
  node.connect(ctx.destination); // the tap outputs silence; the connection keeps it running
  const sr = ctx.sampleRate;
  const r = { tabId, stream, ctx, node, sr, ring: new Float32Array(sr * KEEP_SECONDS), startFrame: -1, endFrame: -1 };
  node.port.onmessage = e => {
    const { frame, data } = e.data;
    const size = r.ring.length;
    for (let i = 0; i < data.length; i++) r.ring[(frame + i) % size] = data[i];
    if (r.startFrame < 0) r.startFrame = frame;
    r.endFrame = frame + data.length;
  };
  for (const t of stream.getAudioTracks()) {
    t.addEventListener('ended', () => {
      if (rec !== r) return;
      stop();
      chrome.runtime.sendMessage({ type: 'recEnded', tabId }).catch(() => {});
    });
  }
  const prev = rec;
  rec = r;
  if (prev) stop(prev);
  if (bridgeOn) bridgeLoop();
  return { ok: true };
}

function stop(r = rec) {
  if (!r) return;
  if (rec === r) rec = null;
  for (const t of r.stream.getTracks()) t.stop();
  r.node.port.onmessage = null;
  r.ctx.close().catch(() => {});
}

// Frame number (in the recorder's audio clock) of the sound that reached the recorder at wall time w (ms).
function frameAtWall(r, w) {
  const ts = r.ctx.getOutputTimestamp();
  // On the Date.now() clock, which the pages use too (each document's timeOrigin drifts after sleep).
  const wallNow = Date.now() - performance.now() + ts.performanceTime;
  // contextTime is the frame being heard right now; the recorder saw that frame a little earlier.
  const ahead = (r.ctx.baseLatency || 0) + (r.ctx.outputLatency || 0);
  return Math.round((ts.contextTime + ahead + (w - wallNow) / 1000) * r.sr);
}

const sleep = ms => new Promise(res => setTimeout(res, ms));

async function resample(samples, from, to) {
  if (from === to) return samples;
  const oc = new OfflineAudioContext(1, Math.max(1, Math.ceil(samples.length * to / from)), to);
  const buf = oc.createBuffer(1, samples.length, from);
  buf.copyToChannel(samples, 0);
  const s = oc.createBufferSource();
  s.buffer = buf;
  s.connect(oc.destination);
  s.start();
  return (await oc.startRendering()).getChannelData(0);
}

// Short fades stop clicks at the cut points; quiet dialogue is raised (up to 4x) so clips play at a similar level.
function polish(x, rate) {
  let peak = 0;
  for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
  const gain = peak > 0 ? Math.min(4, 0.9 / peak) : 1;
  const fade = Math.min(Math.floor(rate * 0.012), x.length >> 1);
  for (let i = 0; i < x.length; i++) {
    let g = gain;
    if (i < fade) g *= i / fade;
    else if (i >= x.length - fade) g *= (x.length - 1 - i) / fade;
    x[i] *= g;
  }
  return peak;
}

async function cut(clip) {
  const r = rec;
  if (!r) return { error: 'notRecording' };
  let f0 = frameAtWall(r, clip.wallStart);
  const f1 = frameAtWall(r, clip.wallEnd);
  // The end of the line may still be on its way through the audio pipeline.
  for (let i = 0; i < 40 && rec === r && r.endFrame < f1; i++) await sleep(100);
  if (rec !== r) return { error: 'notRecording' };
  if (r.endFrame < f1) return { error: 'The sound for this line has not arrived. Is the video still playing?' };
  if (f1 <= f0) return { error: 'This line has no length, so it was not saved.' };
  // The start must be in the recording too: a line that was already playing when recording began
  // is replayed rather than saved with its beginning cut off.
  const oldest = Math.max(r.startFrame, r.endFrame - r.ring.length);
  if (f0 < oldest - r.sr * 0.03) return { error: 'tooEarly' };
  f0 = Math.max(f0, oldest);
  if (f1 - f0 > r.sr * 60) return { error: 'This line is longer than a minute, so it was not saved.' };

  const size = r.ring.length;
  const raw = new Float32Array(f1 - f0);
  for (let i = 0; i < raw.length; i++) raw[i] = r.ring[(f0 + i) % size];
  const pcm = new Float32Array(await resample(raw, r.sr, OUT_RATE));
  const peak = polish(pcm, OUT_RATE);

  const record = {
    created: Date.now(),
    title: clip.title,
    site: clip.site,
    url: clip.url,
    lang: clip.lang,
    text: clip.text,
    note: clip.note || '',
    translations: clip.translations || [],
    vtStart: clip.vtStart,
    vtEnd: clip.vtEnd,
    duration: pcm.length / OUT_RATE,
    audio: msWav(pcm, OUT_RATE),
    anki: null
  };
  const id = await MSClips.add(record);
  return { ok: true, id, duration: record.duration, silent: peak < 0.003 };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  let p;
  if (msg.type === 'start') p = start(msg.streamId, msg.tabId);
  else if (msg.type === 'stop') { stop(); p = Promise.resolve({ ok: true }); }
  else if (msg.type === 'bridge') {
    bridgeOn = !!msg.on;
    if (bridgeOn) bridgeLoop();
    p = Promise.resolve({ ok: true });
  } else if (msg.type === 'status') {
    p = Promise.resolve(rec ? { tabId: rec.tabId, seconds: rec.startFrame < 0 ? 0 : Math.min(KEEP_SECONDS, (rec.endFrame - rec.startFrame) / rec.sr) } : { tabId: null });
  } else if (msg.type === 'cut') p = cut(msg.clip);
  else return false;
  p.then(sendResponse, e => sendResponse({ error: String((e && e.message) || e) }));
  return true;
});
