"""Only synthetic credentials are allowed to cross from the drill to child processes."""
import base64
import http.server
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import time
import traceback

# CDS can also provide project-level variables. Never inherit those in the test stack.
config = {k[6:]: v for k, v in os.environ.items() if k.startswith('DRILL_')}
os.environ.clear()
os.environ.update(PATH='/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME='/tmp',
                  LANG='C.UTF-8', PLAYWRIGHT_BROWSERS_PATH='/ms-playwright')
os.umask(0o077)
for key in ('APPEND', 'READ', 'BACKUP'):
    if not re.fullmatch('[0-9a-f]{64}', config[key]):
        raise ValueError('invalid test key')
if len({config[k] for k in ('APPEND', 'READ', 'BACKUP')}) != 3:
    raise ValueError('keys must be distinct')
ca = Path('/tmp/issuer.crt')
ca.write_bytes(base64.b64decode(config['CERT']))
proof = {'run': config['RUN'], 'stage': 'starting'}
assert re.fullmatch('[0-9a-f]{16}', proof['run'])
children = []


def start(*command, directory='/tmp', **env):
    p = subprocess.Popen(command, cwd=directory, env={**os.environ, **env}, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    children.append(p)
    return p


def mark(stage, **values):
    proof.update(stage=stage, **values)
    print('MAP-DRILL', json.dumps(proof, ensure_ascii=True), flush=True)


def until(check, seconds=60):
    end = time.monotonic() + seconds
    while True:
        if any(p.poll() is not None for p in children):
            raise RuntimeError('child exited')
        try:
            if check():
                return
        except Exception:
            if time.monotonic() >= end:
                raise
        if time.monotonic() >= end:
            raise TimeoutError()
        time.sleep(.4)


class Health(http.server.BaseHTTPRequestHandler):
    # No browser, database, evidence, credentials or command interface is exposed.
    def do_GET(self):
        payload = json.dumps({'stage': proof['stage']}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass


def run(action):
    server = http.server.ThreadingHTTPServer(('', 8091), Health)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        action()
    except Exception as exc:
        frames = [x.lineno for x in traceback.extract_tb(exc.__traceback__) if x.filename.startswith('/drill/')]
        stopped = {Path(c.args[0]).name:c.returncode for c in children if c.poll() is not None}
        mark('failed', failedAt=proof['stage'], error=type(exc).__name__, lines=frames, stopped=stopped)
    finally:
        for child in children:
            child.terminate()
    threading.Event().wait()
