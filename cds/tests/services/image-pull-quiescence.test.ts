import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { IMAGE_PULL_QUIESCENCE } from '../../src/services/image-pull-quiescence.js';

function probe(program: string) {
  return JSON.parse(execFileSync('python3', ['-c', [
    'import re,json,pathlib,os,stat,subprocess,socket,http.client,hashlib,struct',
    'from unittest.mock import patch',
    IMAGE_PULL_QUIESCENCE, program,
  ].join('\n')], { encoding: 'utf8' }));
}

it('requires a complete engine profile and rejects both active and detached transfers', () => {
  expect(probe(String.raw`
def profile(frame):
 return ('goroutine profile: total 2\n1 @ 0x1 0x2 0x3\n'
  '#\t0x123\truntime/pprof.writeGoroutine+0x1\n'
  '#\t0x234\tnet/http/pprof.handler.ServeHTTP+0x2\n'
  '#\t0x345\tgithub.com/moby/moby/v2/daemon/server/router/debug.handlePprof+0x3\n\n'
  '1 @ 0x4\n#\t0x456\t'+frame+'+0x4\n\n')
a=profile('net/http.(*conn).serve')
invalid=[a[:-1],a.replace('total 2','total 3'),a.replace('handlePprof','frames elided'),
         a.replace('github.com/moby','unknown'),a.replace('0x4\n#','0x4 '*100+'\n#')]
busy=['postImagesCreate','daemon.PullImage','distribution/xfer.(*transfer).run',
      'unpackLayer','content.Ingest','remotes/docker.fetch','worker.download']
print(json.dumps([idle_engine_profile(a),any(map(idle_engine_profile,invalid)),
                  any(idle_engine_profile(profile(f)) for f in busy)]))
`)).toEqual([true, false, false]);
});

it('checks the local Docker namespace and requires empty content and lease inventories for snapshotters', () => {
  expect(probe(String.raw`
from types import SimpleNamespace as Row
info={'Driver':'overlayfs','DriverStatus':[['driver-type','io.containerd.snapshotter.v1']]}
results=[idle_containerd()]
info['Containerd']={'Address':'/run/example.sock','Namespaces':{'Containers':'moby'}}
def check():pass
with patch.object(os,'stat',return_value=Row(st_mode=stat.S_IFSOCK)),patch.object(subprocess,'run') as run:
 for active,leases,rc in [(b'REF SIZE AGE\n',b'',0),(b'REF SIZE AGE\nitem',b'',0),
                          (b'REF SIZE AGE\n',b'busy',0),(b'',b'',0),(b'REF SIZE AGE\n',b'',1)]:
  run.side_effect=[Row(stdout=active,returncode=rc),Row(stdout=leases,returncode=0)]
  results.append(idle_containerd())
 assert all(c.args[0][1:5]==['--address','/run/example.sock','--namespace','moby'] for c in run.call_args_list)
print(json.dumps(results))
`)).toEqual([false, true, false, false, false, false]);
});

it('does not release a live original client or a client from an unverified PID namespace', () => {
  expect(probe(String.raw`
def pull_client_birth(pid):return {'start':'45'}
client={'boot':pathlib.Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
        'scope':os.readlink('/proc/self/ns/pid'),'start':'45','pid':os.getpid()}
print(json.dumps([original_client_gone({'clientBirth':{**client,**extra}})
                  for extra in [{},{'scope':'other'},{'start':'23'}]]))
`)).toEqual([false, false, true]);
});
