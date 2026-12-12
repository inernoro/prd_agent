/**
 * Read-only, host-local evidence for the native scheduled reconciler.
 * No raw process arguments or debug responses leave this worker. This can
 * retire transfer capacity, never certify an artifact or grant ownership.
 */
export const IMAGE_PULL_QUIESCENCE = String.raw`
def idle_engine_profile(body):
 # A complete aggregate Go profile includes the request observing it.
 # Reject capped or unrecognised profiles, including unsupported engines.
 match=re.match(r'^goroutine profile: total (\d+)\n',body)
 if not match or not body.endswith('\n\n') or 'frames elided' in body:return False
 groups=re.findall(r'^(\d+) @ (.+)$',body,re.M)
 if not groups or sum(int(n) for n,_ in groups)!=int(match.group(1)):return False
 if any(len(addresses.split())>=100 for _,addresses in groups):return False
 if len(re.findall(r'^\d+ @ .+\n(?:# labels: [^\n]*\n)?#\s+0x',body,re.M))!=len(groups):return False
 if not all(x in body for x in ('runtime/pprof.writeGoroutine','net/http/pprof.handler.ServeHTTP')):return False
 if not re.search(r'github\.com/(?:moby/moby/v2/daemon|docker/docker)/api/server/router/debug|github\.com/moby/moby/v2/daemon/server/router/debug',body):return False
 # Detect both the original handler and work surviving client cancellation.
 return not re.search(r'postImagesCreate|/router/image\.|pull|download|unpack|ingest|/transfer/|distribution/xfer|applyLayer|remotes/docker\.',body,re.I)

containerd_epoch=None
def containerd_ingest_closed(address):
 global containerd_epoch
 # "content active" includes abandoned resumable uploads. Only accept a
 # direct local containerd peer with a complete FD walk and no open ingest.
 with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as connection:
  connection.settimeout(1)
  connection.connect(address)
  pid,_,_=struct.unpack('3i',connection.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize('3i')))
  if pid<=1:return False
  proc=pathlib.Path('/proc',str(pid))
  birth=pull_client_birth(pid)
  if not birth or pathlib.Path(os.readlink(proc/'exe')).name!='containerd':return False
  for fd in (proc/'fd').iterdir():
   check()
   try:target=os.readlink(fd)
   except FileNotFoundError:continue
   if '/ingest/' in target:return False
  if pull_client_birth(pid)!=birth:return False
  containerd_epoch=birth
  return True

def idle_containerd():
 global idle_stage
 idle_stage='containerd-config'
 driver=info.get('Driver')
 status=info.get('DriverStatus')
 if not isinstance(status,list):return False
 if driver in ('overlay2','vfs') and not any('containerd' in str(flag).lower() for flag in status):return True
 cfg=info.get('Containerd') or {}
 address=cfg.get('Address')
 namespace=(cfg.get('Namespaces') or {}).get('Containers')
 if not address or not os.path.isabs(address) or not namespace or not stat.S_ISSOCK(os.stat(address).st_mode):return False
 def query(args):
  check()
  p=subprocess.run(['ctr','--address',address,'--namespace',namespace,*args],
                   capture_output=True,timeout=2)
  return p.stdout.split() if p.returncode==0 else None
 # Docker 28/29 daemon/containerd/leases.go: withLease(true) tags image
 # pulls with moby/prune.images. Container snapshots keep permanent leases
 # named after their container ID. Never delete either kind of lease.
 known=bool(re.match(r'^(28|29)\.',info.get('ServerVersion','')) and
            ['driver-type','io.containerd.snapshotter.v1'] in status)
 idle_stage='containerd-lease-query'
 leases=query(['leases','list','--quiet']+(['labels."moby/prune.images"'] if known else []))
 if leases is None:return False
 if leases:
  idle_stage='containerd-lease-present'
  return False
 idle_stage='containerd-content-query'
 active=query(['content','active'])
 if not active or active[:3]!=[b'REF',b'SIZE',b'AGE']:return False
 if len(active)>3:
  idle_stage='containerd-ingest'
  if not known or not containerd_ingest_closed(address):return False
 return True

def host_pull_clients_idle():
 # Legacy records predate per-client PID receipts. Check the host process
 # table too. Only Docker CLI argument tokens are read, never stored.
 for proc in pathlib.Path('/proc').iterdir():
  if not proc.name.isdecimal():continue
  check()
  try:
   if (proc/'comm').read_text(errors='replace').strip()!='docker':continue
   args=(proc/'cmdline').read_bytes().split(b'\0')
   if b'pull' in args or not args[0]:return False
  except (FileNotFoundError,ProcessLookupError):continue
 return True

def original_client_gone(pull):
 client=pull.get('clientBirth')
 if not client:return True # Also require the host-wide CLI and runtime observations.
 try:
  if client['scope']!=os.readlink('/proc/self/ns/pid') or client['boot']!=pathlib.Path('/proc/sys/kernel/random/boot_id').read_text().strip():return False
  pid=client['pid']
  if type(pid) is not int or pid<=1:return False
  try:os.stat('/proc/'+str(pid))
  except FileNotFoundError:return True
  current=pull_client_birth(pid)
  return bool(current and current['start']!=client['start'])
 except (OSError,KeyError,TypeError):return False

idle_stage='engine-version'
def verified_idle_pull_runtime():
 global idle_stage
 # Called only under the host catalog lock. Never use a remote Docker
 # context, a socket proxy or a successful "docker ps" as evidence.
 try:
  if not re.match(r'^(?:2[6-9])\.',info.get('ServerVersion','')):return None
  idle_stage='local-socket'
  endpoint=matched_local_docker_socket()
  idle_stage='client-inventory'
  if not endpoint or not host_pull_clients_idle():return None
  idle_stage='listener'
  conn=DockerUnixConnection('localhost',timeout=2)
  conn.unix_path=endpoint
  try:
   conn.connect()
   pid,_,_=struct.unpack('3i',conn.sock.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize('3i')))
   if not local_docker_listener(endpoint,pid):return None
   # This same socket serves both the daemon identity and aggregate profile.
   idle_stage='engine-identity'
   conn.request('GET','/info')
   response=conn.getresponse()
   if response.status!=200:return None
   observed=json.loads(response.read(1024*1024))
   if not conn.sock or any(observed.get(k)!=info.get(k) for k in ('ID','DockerRootDir','ServerVersion','Driver','Containerd')):return None
   idle_stage='engine-transfers'
   conn.request('GET','/debug/pprof/goroutine?debug=1')
   response=conn.getresponse()
   if response.status!=200:return None
   body=response.read(4*1024**2+1)
   if len(body)>4*1024**2 or not idle_engine_profile(body.decode()):return None
  finally:conn.close()
  idle_stage='containerd-transfers'
  if not idle_containerd():return None
  # Include the dockerd process start even for socket activation (PID 1).
  idle_stage='engine-process'
  engines=[pull_client_birth(int(p.name)) for p in pathlib.Path('/proc').iterdir() if p.name.isdecimal() and is_dockerd_process(p)]
  if len(engines)!=1 or not engines[0]:return None
  return hashlib.sha256(json.dumps([info['ID'],engines[0],containerd_epoch],sort_keys=True).encode()).hexdigest()
 except (OSError,ValueError,AttributeError,KeyError,TypeError,subprocess.SubprocessError,http.client.HTTPException):return None
`;
