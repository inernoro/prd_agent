"""Opt-in local Mandarin dictation for an event host. Only loopback and raw 16 kHz mono s16le.
Pass a provisioned Whisper checkpoint path. No automatic downloads or disk copies of speech.
"""
import argparse
import hmac
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

def serve(model_file, port, key):
    import numpy as np
    import torch
    import whisper
    if len(key) < 32 or not model_file.is_file():
        raise ValueError("Missing local dictation configuration")
    torch.set_num_threads(min(8,os.cpu_count() or 1))
    device = "cuda" if torch.cuda.is_available() and torch.cuda.get_device_capability()[0] <= max(int(x.split('_')[1].rstrip('a'))//10 for x in torch.cuda.get_arch_list() if x.startswith('sm_')) else "cpu"
    model = whisper.load_model(str(model_file), device=device)
    ready = threading.BoundedSemaphore(6)
    lock = threading.Lock()
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            self.connection.settimeout(8)
            if self.path != '/dictate' or not hmac.compare_digest(self.headers.get('X-Live-Dictation','').encode(), key.encode()):
                return self.send_error(403)
            size = self.headers.get('Content-Length','')
            if not size.isdecimal() or len(size)>7 or not 6400<=int(size)<=704000 or int(size)%2:
                return self.send_error(400)
            if not ready.acquire(blocking=False):
                return self.send_error(503)
            try:
                raw = self.rfile.read(int(size))
                if len(raw)!=int(size):return self.send_error(400)
                audio = np.frombuffer(raw, dtype='<i2').astype('float32')/32768
                text = ''
                if np.max(np.abs(audio)) > .009:
                    with lock:
                        result = model.transcribe(audio,language='zh',task='transcribe',fp16=device=='cuda',
                            initial_prompt='以下是同事用普通话讲述的工作想法，请用简体中文记录。',temperature=0,condition_on_previous_text=False)
                        text = ''.join(x['text'] for x in result['segments'] if x['no_speech_prob'] < .65).strip()
                encoded = text.encode('utf8')
                self.send_response(200)
                self.send_header('Content-Type','text/plain; charset=utf-8')
                self.send_header('Content-Length',str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)
            finally:
                ready.release()
    with ThreadingHTTPServer(('127.0.0.1',port), Handler) as server:
        print('READY',device,flush=True)
        server.serve_forever()

if __name__ == '__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('checkpoint', type=Path)
    parser.add_argument('--port',type=int,required=True)
    args=parser.parse_args()
    serve(args.checkpoint,args.port,os.environ['LIVE_DICTATION_KEY'])
