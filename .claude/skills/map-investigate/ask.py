"""Read the fixed, synthetic case inside CDS. No remote URL or credential inputs."""
import http.client
import json
from pathlib import Path
import sys


def ask():
    root = Path('/drill')
    if len(sys.argv) != 1 or (root / 'pull').read_text().strip() != 'investigate':
        raise ValueError()
    revision = (root / 'commit').read_text().strip()
    if revision != (root / 'lab-commit').read_text().strip():
        raise ValueError()
    conn = http.client.HTTPConnection('127.0.0.1', 8091, timeout=25)
    try:
        conn.request('POST', '/account-drill/investigate',
                     json.dumps({'question': '合成乙怎么不见了'}),
                     {'Content-Type': 'application/json', 'X-Practice': 'map'})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError()
        result = json.loads(response.read(65536))
        if result['revision'] != revision or result['mode'] != 'synthetic-readonly':
            raise ValueError()
        return result
    finally:
        conn.close()


if __name__ == '__main__':
    try:
        print(json.dumps(ask(), ensure_ascii=False))
    except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException):
        sys.exit('没有取得本轮 CDS 合成回执，请核对隔离服务的版本与有效期。')
