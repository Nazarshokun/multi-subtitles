#!/usr/bin/env python3
"""Multi Subtitles bridge: lets Claude Code (or you) drive the extension from the terminal.

While it runs, it listens on 127.0.0.1:8767. The extension's recorder asks it for jobs every
couple of seconds, but only while a tab is being recorded (press ⌥S on the video) and
"Allow Claude Code to pick and save phrases" is ticked on the clips page.

    python3 bridge/multisub_bridge.py lines  [-o lines.json]
        Prints the subtitle lines of the recorded episode as JSON:
        { title, key, langs, lines: [{ start, end, text, tr }] }

    python3 bridge/multisub_bridge.py save picks.json [--no-anki]
        Records each phrase in picks.json and, unless --no-anki, adds it to Anki
        (Anki is checked first, so nothing is recorded if it isn't ready).
        picks.json: { key, items: [{ start, end, text, note }] }  (start/end in seconds,
        copied from the lines file; a phrase may span several consecutive lines).

    python3 bridge/multisub_bridge.py prep prep.json
        Gives the extension a warm-up list for the episode (shown under 📚 Prep in the Phrases panel,
        and underlined in the subtitles while watching).
        prep.json: { key, title, items: [{ term, forms, lemma, meaning, why, start, end, example }] }
        (start/end/example copied from one line of the lines file).

Only the Python standard library is used. Nothing listens once the command finishes.
"""
import argparse
import json
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST, PORT = '127.0.0.1', 8767
GROUP_SPAN = 90  # seconds of video recorded in one replay; the extension takes up to about 100


class Bridge:
    def __init__(self):
        self.lock = threading.Condition()
        self.pending = []   # jobs waiting for the extension
        self.results = {}   # job id -> result
        self.next_id = 1
        self.last_poll = 0.0
        self.taken = set()  # ids the extension has picked up (it doesn't poll while it works on one)
        # Goes out with every job and must come back with its result: a late answer from an earlier
        # run (whose ids also start at 1) or from anything else is ignored.
        self.token = secrets.token_urlsafe(16)

    def submit(self, job):
        with self.lock:
            job = dict(job, id=self.next_id, token=self.token)
            self.next_id += 1
            self.pending.append(job)
            self.lock.notify_all()
            return job['id']

    def take(self, wait):
        with self.lock:
            self.last_poll = time.time()
            end = time.time() + wait
            while not self.pending and time.time() < end:
                self.lock.wait(end - time.time())
            if not self.pending:
                return None
            job = self.pending.pop(0)
            self.taken.add(job['id'])
            return job

    def finish(self, job_id, token, result):
        with self.lock:
            if token != self.token or job_id not in self.taken or job_id in self.results:
                return False
            self.taken.discard(job_id)
            self.results[job_id] = result
            self.lock.notify_all()
            return True

    def wait_result(self, job_id, timeout, label):
        start = time.time()
        warned = False
        with self.lock:
            while job_id not in self.results:
                if time.time() - start > timeout:
                    return None
                if (not warned and job_id not in self.taken and time.time() - start > 8
                        and time.time() - self.last_poll > 6):
                    warned = True
                    print(f'[bridge] waiting for the extension ({label})… Is a tab being recorded (⌥S on the video) and '
                          '"Allow Claude Code" ticked on the clips page?', file=sys.stderr, flush=True)
                self.lock.wait(1.0)
            return self.results.pop(job_id)


def serve(bridge):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        # CORS headers go only to the extension's own origin: a web page can neither read answers
        # nor send the x-multisub header.
        def _send(self, code, body=None):
            data = b'' if body is None else json.dumps(body).encode()
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            origin = self.headers.get('Origin') or ''
            if origin.startswith('chrome-extension://'):  # only ever the extension, never '*'
                self.send_header('Access-Control-Allow-Origin', origin)
                self.send_header('Access-Control-Allow-Headers', 'content-type, x-multisub')
                self.send_header('Access-Control-Allow-Private-Network', 'true')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _from_extension(self):
            # Host: a web page whose name was pointed at 127.0.0.1 (DNS rebinding) still sends its own
            # name here, so only requests addressed to this computer by number or 'localhost' count.
            host = (self.headers.get('Host') or '').lower()
            if host not in (f'127.0.0.1:{PORT}', f'localhost:{PORT}'):
                return False
            origin = self.headers.get('Origin')
            return self.headers.get('x-multisub') == '1' and (not origin or origin.startswith('chrome-extension://'))

        def do_OPTIONS(self):
            # Chrome may check first before the extension's request; web pages get no.
            ok = (self.headers.get('Origin') or '').startswith('chrome-extension://')
            self._send(204 if ok else 403, None if ok else {'error': 'forbidden'})

        def do_GET(self):
            if not self._from_extension():
                return self._send(403, {'error': 'forbidden'})
            if self.path.startswith('/ext/poll'):
                job = bridge.take(wait=20)
                return self._send(200, job) if job else self._send(204)
            self._send(404, {'error': 'not found'})

        def do_POST(self):
            if not self._from_extension():
                return self._send(403, {'error': 'forbidden'})
            if self.path.startswith('/ext/result'):
                n = min(int(self.headers.get('Content-Length') or 0), 50_000_000)
                try:
                    msg = json.loads(self.rfile.read(n) or b'{}')
                except ValueError:
                    return self._send(400, {'error': 'bad json'})
                if not isinstance(msg, dict) or not bridge.finish(msg.get('id'), msg.get('token'), msg.get('result')):
                    return self._send(409, {'error': 'unknown job'})
                return self._send(200, {'ok': True})
            self._send(404, {'error': 'not found'})

    try:
        httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError as e:
        sys.exit(f'[bridge] cannot listen on {HOST}:{PORT} ({e}). Is another bridge already running?')
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def fail(msg):
    print(json.dumps({'error': msg}))
    sys.exit(1)


def cmd_lines(bridge, args):
    job = bridge.submit({'type': 'lines'})
    r = bridge.wait_result(job, timeout=args.timeout, label='reading lines')
    if r is None:
        fail('The extension did not answer. Press ⌥S on the video to start recording, tick "Allow Claude Code" on the clips page, then try again.')
    if r.get('error'):
        fail(r['error'])
    out = json.dumps(r, ensure_ascii=False, indent=1)
    if args.output:
        with open(args.output, 'w', encoding='utf-8') as f:
            f.write(out)
        print(json.dumps({'ok': True, 'file': args.output, 'title': r.get('title'), 'langs': r.get('langs'),
                          'lines': len(r.get('lines') or [])}, ensure_ascii=False))
    else:
        print(out)


def groups(items):
    out = []
    for it in sorted(items, key=lambda x: x['start']):
        if out and it['end'] - out[-1][0]['start'] <= GROUP_SPAN:
            out[-1].append(it)
        else:
            out.append([it])
    return out


def cmd_save(bridge, args):
    with open(args.picks, encoding='utf-8') as f:
        picks = json.load(f)
    items, skipped = [], []
    for it in picks.get('items') or []:
        try:
            start, end = float(it['start']), float(it['end'])
        except (KeyError, TypeError, ValueError):
            skipped.append({'text': str(it.get('text', ''))[:40] if isinstance(it, dict) else str(it)[:40], 'error': 'no usable start/end'})
            continue
        if end <= start or end - start > 20:
            skipped.append({'text': str(it.get('text', ''))[:40], 'error': 'longer than 20 s or ends before it starts'})
            continue
        items.append({'start': start, 'end': end, 'text': str(it.get('text', '')), 'note': str(it.get('note', ''))})
    if not items:
        fail('No usable phrases in ' + args.picks)
    if not args.no_anki:
        job = bridge.submit({'type': 'ankiCheck'})
        r = bridge.wait_result(job, timeout=args.timeout, label='checking Anki')
        if r is None:
            fail('The extension did not answer. Press ⌥S on the video to start recording, tick "Allow Claude Code" on the clips page, then try again.')
        if r.get('error'):
            fail('Anki is not ready, so nothing was recorded: ' + r['error'] +
                 ' Fix that and run again, or add --no-anki to save the clips only.')
        print(f"[bridge] Anki is ready at {r.get('url')} (deck “{r.get('deck')}”).", file=sys.stderr, flush=True)
    gs = groups(items)
    saved, failed = 0, list(skipped)
    for k, g in enumerate(gs, 1):
        print(f'[bridge] part {k} of {len(gs)}: recording {len(g)} phrase(s)…', file=sys.stderr, flush=True)
        job = bridge.submit({'type': 'save', 'key': picks.get('key'), 'items': g, 'anki': not args.no_anki})
        # Replaying up to ~100 s of video plus the jumps; generous limit.
        r = bridge.wait_result(job, timeout=args.timeout + 300, label=f'part {k}')
        if r is None:
            failed.append({'part': k, 'error': 'no answer from the extension'})
            break
        if r.get('error'):
            failed.append({'part': k, 'error': r['error']})
            break
        for item, res in zip(g, r.get('results') or []):
            if res.get('ok'):
                saved += 1
                if res.get('anki') and res['anki'] != 'ok':
                    failed.append({'text': item['text'][:40], 'anki': res['anki']})
            else:
                failed.append({'text': item['text'][:40], 'error': res.get('error')})
    # The same Anki error for every clip is one problem, not dozens.
    merged = {}
    for f in failed:
        if 'anki' in f:
            merged.setdefault(f['anki'], []).append(f['text'])
    failed = [f for f in failed if 'anki' not in f] + [
        {'anki': err, 'clips': len(texts), 'first': texts[0]} for err, texts in merged.items()]
    print(json.dumps({'saved': saved, 'of': len(items) + len(skipped), 'problems': failed}, ensure_ascii=False))
    if not saved:
        sys.exit(1)


def cmd_prep(bridge, args):
    with open(args.prep, encoding='utf-8') as f:
        prep = json.load(f)
    items = [it for it in (prep.get('items') or []) if isinstance(it, dict)]
    if not prep.get('key') or not items:
        fail('prep.json needs a key (copied from the lines file) and at least one item.')
    job = bridge.submit({'type': 'prep', 'key': prep['key'], 'title': prep.get('title', ''), 'items': items})
    r = bridge.wait_result(job, timeout=args.timeout, label='sending the warm-up list')
    if r is None:
        fail('The extension did not answer. Press ⌥S on the video to start recording, tick "Allow Claude Code" on the clips page, then try again.')
    if r.get('error'):
        fail(r['error'])
    print(json.dumps({'ok': True, 'items': r.get('count'), 'of': len(items)}, ensure_ascii=False))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    a = sub.add_parser('lines', help='print the recorded episode\'s subtitle lines')
    a.add_argument('-o', '--output', help='write the lines to this file instead of printing them')
    a.add_argument('--timeout', type=float, default=60)
    b = sub.add_parser('save', help='record the phrases in a picks file and add them to Anki')
    b.add_argument('picks')
    b.add_argument('--no-anki', action='store_true', help="save the clips but don't send them to Anki")
    b.add_argument('--timeout', type=float, default=60)
    c = sub.add_parser('prep', help='give the extension a warm-up word list for the episode')
    c.add_argument('prep')
    c.add_argument('--timeout', type=float, default=60)
    args = ap.parse_args()

    bridge = Bridge()
    httpd = serve(bridge)
    try:
        {'lines': cmd_lines, 'save': cmd_save, 'prep': cmd_prep}[args.cmd](bridge, args)
    finally:
        httpd.shutdown()


if __name__ == '__main__':
    main()
