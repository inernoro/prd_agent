import { IMAGE_PULL_QUIESCENCE } from './image-pull-quiescence.js';
import { DISK_RESOURCE_NATIVE } from './disk-resource-native.js';
import { REGISTRY_DOCKER_CONFIG } from './registry-docker-config.js';

export const IMAGE_CACHE_PULL_RECEIPT_WINDOW_MS = 9_000;
// The Docker CLI's terminal cause is shared with the direct (non-governed) pull path.
export const DOCKER_NO_BASIC_AUTH_CREDENTIALS = /(?:^|[\r\n]|:[ \t]+)no basic auth credentials$/i;

// Do not make a host's "permission denied: ..." or an image name a terminal registry refusal.
export const DOCKER_REGISTRY_DENIED = /(?:^|[\r\n]|:[ \t]+)(?:unauthorized(?=[:\s]|$)|authentication required(?=[:\s]|$)|denied:[ \t]|requested access[^\r\n]*\bdenied\b|insufficient_scope(?=[:\s]|$))|\b401 Unauthorized\b/i;

/** Host image-ID receipts and cross-master pins. Never accesses Docker layer directories. */
export const IMAGE_CACHE_PROGRAM = DISK_RESOURCE_NATIVE + String.raw`
import datetime,http.client,re,signal,socket,struct,subprocess,tempfile
PULL_OVERDUE_MS=10*60*1000
MAX_UNSETTLED_PULLS=32
DEFAULT_PULL_PEAK_BYTES=4*1024**3
EXACT_MISSING_REUSE_MS=2*60*1000
BATCH_RECEIPT_MAX_AGE_MS=2*60*1000
PULL_BIRTH_LIST_SECONDS=1
PULL_RECEIPT_WRITE_MARGIN_SECONDS=1
PULL_RECEIPT_MAX_WINDOW_SECONDS=${IMAGE_CACHE_PULL_RECEIPT_WINDOW_MS}/1000
pull_wall_deadline=req.get('pullDeadlineMs')
# Turn the same-host caller deadline into a local monotonic budget once. The
# delay before the worker starts, the lock and Docker info all spend from it.
pull_deadline=(time.monotonic()+(pull_wall_deadline/1000-time.time())
               if type(pull_wall_deadline) is int else float('inf'))
action=req['action'];root_fd=None;root=pathlib.Path(req['catalog'])
if req['action']=='cancel':
 root,_=directory(root);identifier=req.get('executionId','')
 if len(identifier)!=32 or any(c not in '0123456789abcdef' for c in identifier):raise ValueError('execution-identity-invalid')
 parent=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
 fd=os.open('cancel-'+identifier,os.O_WRONLY|os.O_CREAT|os.O_NOFOLLOW,0o600,dir_fd=parent);s=os.fstat(fd)
 if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.getuid() or s.st_nlink!=1:raise ValueError('cancel-identity-unconfirmed')
 os.fsync(fd);os.close(fd);os.close(parent);print(json.dumps({'stopRequested':True}));sys.exit(0)
def lock_catalog():
 try:
  fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
 except BlockingIOError:print(json.dumps({'scanStatus':'partial','catalogError':'catalog-busy','usageBytes':None}));sys.exit(3)
try:
 root,root_identity=directory(root,action!='preview')
 if root.stat().st_uid!=os.getuid() or root.stat().st_mode&0o077:raise ValueError('cache-catalog-owner-unconfirmed')
 root_fd=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
 lock=os.open('images.lock',(os.O_RDONLY if action=='preview' else os.O_RDWR|os.O_CREAT)|os.O_NOFOLLOW,0o600,dir_fd=root_fd)
 if action not in ('preview','reconcile','adopt'):lock_catalog()
except FileNotFoundError:
 if action!='preview':raise
 if not root.is_absolute() or root.resolve()!=root:raise ValueError('cache-catalog-alias')
def read_catalog():
 state={'schema':1,'masters':{},'images':{},'pulls':{},'retired':[]}
 try:
  if root_fd is None:raise FileNotFoundError()
  fd=os.open('images.json',os.O_RDONLY|os.O_NOFOLLOW,dir_fd=root_fd)
  with os.fdopen(fd) as f:state=json.load(f)
 except FileNotFoundError:pass
 if state.get('schema')!=1:raise ValueError('cache-schema-unconfirmed')
 return state
state=read_catalog();now=req.get('nowMs',int(time.time()*1000));instance=req['instanceId'];pull_snapshot={}
def save():
 if directory(root)[1]!=root_identity:raise ValueError('catalog-replaced')
 name='image-write-'+secrets.token_hex(8);fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=root_fd)
 with os.fdopen(fd,'w') as f:json.dump(state,f,separators=(',',':'));f.flush();os.fsync(f.fileno())
 os.replace(name,'images.json',src_dir_fd=root_fd,dst_dir_fd=root_fd);os.fsync(root_fd)
def preview_unavailable(reason):
 if action!='preview':raise ValueError(reason)
 print(json.dumps({'scanStatus':'partial','catalogError':reason,'budgetBytes':req.get('budgetBytes',0),'imageBytesEstimate':None,'protectedBytesEstimate':None,'canExecute':False,'counts':{'candidates':None,'held':None,'unknown':None,'pending':None},'unknown':[{'reason':reason}],**pull_snapshot}));sys.exit(0)
def docker(args,seconds=8):
 if time.monotonic()>deadline:preview_unavailable('inspection-budget-exceeded')
 check()
 try:p=subprocess.run(['docker',*args],capture_output=True,text=True,timeout=max(.1,min(seconds,deadline-time.monotonic())))
 except subprocess.TimeoutExpired:preview_unavailable('docker-query-timeout')
 except OSError:preview_unavailable('docker-query-unavailable')
 if p.returncode:preview_unavailable('docker-query-or-operation-unconfirmed')
 return p.stdout
info=json.loads(docker(['info','--format','{{json .}}']))
def bind_daemon():
 if state.get('daemonId') and state['daemonId']!=info['ID']:raise ValueError('daemon-identity-changed')
 state['daemonId']=info['ID']
if action in ('reuse-batch','reuse-deployment-digests') and (not state.get('daemonId') or state['daemonId']!=info.get('ID')):
 print(json.dumps({'images':{}}));sys.exit(0)
bind_daemon()

class DockerUnixConnection(http.client.HTTPConnection):
 def connect(self):
  self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
  self.sock.settimeout(self.timeout)
  self.sock.connect(self.unix_path)

def local_docker_json(socket_path,endpoint,timeout_seconds=20):
 check()
 conn=DockerUnixConnection('localhost',timeout=max(.1,min(timeout_seconds,deadline-time.monotonic())))
 conn.unix_path=socket_path
 try:
  conn.request('GET',endpoint)
  response=conn.getresponse()
  if response.status!=200:raise ValueError('docker-api-response-unconfirmed')
  data=response.read(16*1024**2+1)
  if len(data)>16*1024**2:raise ValueError('docker-api-inventory-too-large')
  return json.loads(data)
 finally:conn.close()

def matched_local_docker_socket():
 target=os.environ.get('DOCKER_HOST') or 'unix:///var/run/docker.sock'
 if not target.startswith('unix:///'):return None
 socket_path=target[len('unix://'):]
 if not os.path.exists(socket_path):return None
 try:
  observed=local_docker_json(socket_path,'/info')
  if observed.get('ID')==info['ID'] and observed.get('DockerRootDir')==info['DockerRootDir']:return socket_path
 except (OSError,ValueError,http.client.HTTPException):pass
 return None

local_socket=matched_local_docker_socket() if action in ('preview','reconcile','adopt') else None
disk_reserve=req.get('diskReserveBytes',0)
if type(disk_reserve) is not int or disk_reserve<0:raise ValueError('image-disk-reserve-invalid')
def docker_filesystem_available(verified_socket):
 if not verified_socket:preview_unavailable('docker-filesystem-identity-unconfirmed')
 point,_=directory(info['DockerRootDir'])
 space=os.statvfs(point)
 return space.f_bavail*space.f_frsize

def reserved_pull_bytes():
 return sum(p.get('reserveBytes',0) for p in state['pulls'].values() if not p.get('confirmed'))

def check_disk_headroom(verified_socket,additional=0):
 if docker_filesystem_available(verified_socket)<disk_reserve+reserved_pull_bytes()+additional:
  raise ValueError('host-image-cache-budget-exceeded')

def is_dockerd_process(process):
 try:
  executable=os.readlink(process/'exe')
  if executable.endswith(' (deleted)'):executable=executable[:-10]
  return pathlib.Path(executable).name=='dockerd'
 except OSError:return False

def local_docker_listener(endpoint,peer_pid,proc=pathlib.Path('/proc')):
 if peer_pid>1 and is_dockerd_process(proc/str(peer_pid)):return True
 # On socket-activated installations the recorded Unix peer is the original
 # listener (systemd). The daemon must hold the exact live listening FD here.
 address=os.path.realpath(endpoint)
 listeners=[]
 with open(proc/'net'/'unix') as devices:
  for line in devices:
   row=line.strip().split(None,7)
   if len(row)!=8 or row[3]!='00010000' or row[4]!='0001' or not row[6].isdecimal():continue
   if row[7].startswith('/') and os.path.realpath(row[7])==address:listeners.append(row[6])
 if len(listeners)!=1:return False
 identity='socket:['+listeners[0]+']'
 for process in proc.iterdir():
  if not process.name.isdecimal() or not is_dockerd_process(process):continue
  check()
  try:
   for fd in (process/'fd').iterdir():
    try:
     if os.readlink(fd)==identity and is_dockerd_process(process):return True
    except FileNotFoundError:continue
  except FileNotFoundError:continue
 return False

def verified_docker_host_boot_ms():
 # A CLI response alone can come from a proxy or remote daemon. A kernel
 # reboot proves a write ended only when the Docker daemon is on this kernel.
 try:
  endpoint=matched_local_docker_socket()
  if not endpoint:return None
  with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as connection:
   connection.settimeout(1)
   connection.connect(endpoint)
   peer=connection.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize('3i'))
   pid,_,_=struct.unpack('3i',peer)
   if not local_docker_listener(endpoint,pid):return None
  with open('/proc/stat') as source:
   return next(int(line.split()[1])*1000 for line in source if line.startswith('btime '))
 except (OSError,AttributeError,ValueError,StopIteration):return None

def pull_client_birth(pid):
 try:
  proc=pathlib.Path('/proc',str(pid))
  fields=(proc/'stat').read_text().rsplit(') ',1)[1].split()
  scope=str(pathlib.Path('/proc/self/ns/pid').readlink())
  boot=pathlib.Path('/proc/sys/kernel/random/boot_id').read_text().strip()
  return {'pid':pid,'start':fields[19],'boot':boot,'scope':scope,'uid':proc.stat().st_uid}
 except (OSError,AttributeError,IndexError,ValueError):return None

def stop_expired_pull_client(pull):
 identity=pull.get('clientBirth')
 expires=pull.get('clientStopAt')
 if not identity or type(expires) is not int or now<=expires or pull.get('clientStopRequestedAt'):return False
 try:
  fd=os.pidfd_open(identity['pid'])
  try:
   current=pull_client_birth(identity['pid'])
   if identity!=current or current['uid']!=os.getuid():return False
   signal.pidfd_send_signal(fd,signal.SIGKILL)
  finally:os.close(fd)
 except (OSError,AttributeError,KeyError,TypeError,ValueError):return False
 pull['clientStopRequestedAt']=now
 return True

def docker_summary(endpoint):
 try:
  rows=local_docker_json(local_socket,endpoint,5)
  if not isinstance(rows,list) or len(rows)>5000 or any(not isinstance(row,dict) for row in rows):
   raise ValueError('docker-api-inventory-unconfirmed')
  if len({row.get('Id') for row in rows})!=len(rows):raise ValueError('docker-api-duplicate-id')
  return rows
 except (OSError,ValueError,http.client.HTTPException):return None

def created_second(value):
 if isinstance(value,int):return value
 if isinstance(value,str):
  # Docker emits RFC 3339 with UTC Z and up to nanosecond precision.
  if value.endswith('Z'):value=value[:-1]+'+00:00'
  value=re.sub(r'(\.\d+)(?=[+-]\d{2}:\d{2}$)',lambda match:match.group(1)[:7].ljust(7,'0'),value)
 try:
  stamp=datetime.datetime.fromisoformat(value)
  return int(stamp.timestamp()) if stamp.tzinfo else None
 except (ValueError,TypeError,OverflowError):return None

def same_created(left,right):
 a,b=created_second(left),created_second(right)
 return a is not None and a==b

def image_content_size(row):
 # Containerd's summary Size includes unpacked snapshots. The existing
 # admission budget uses image inspect Size (compressed content).
 manifests=[item for item in row.get('Manifests') or [] if item.get('Kind')=='image' and item.get('Available')]
 if len(manifests)==1:
  content=(manifests[0].get('Size') or {}).get('Content')
  if type(content) is int and content>=0:return content
 containerd_store=any(flag==['driver-type','io.containerd.snapshotter.v1'] for flag in info.get('DriverStatus') or [])
 if containerd_store:
  inspected=json.loads(docker(['image','inspect',row['Id']]))
  if len(inspected)!=1 or inspected[0].get('Id')!=row['Id'] or type(inspected[0].get('Size')) is not int or inspected[0]['Size']<0:
   preview_unavailable('docker-api-content-size-unconfirmed')
  return inspected[0]['Size']
 return row['Size']

def images(include_content_sizes=True):
 endpoint='/images/json?all=1&digests=1'
 rows=docker_summary(endpoint+'&manifests=1' if include_content_sizes else endpoint) if local_socket else None
 if rows is not None:
  for row in rows:
   if not isinstance(row.get('Id'),str) or not row['Id'].startswith('sha256:') or type(row.get('Size')) is not int or row['Size']<0 or type(row.get('Created')) is not int:
    preview_unavailable('docker-api-image-summary-unconfirmed')
   row['Created']=datetime.datetime.fromtimestamp(row['Created'],datetime.timezone.utc).isoformat().replace('+00:00','Z')
   if include_content_sizes:row['Size']=image_content_size(row)
   row['RepoTags']=[tag for tag in row.get('RepoTags') or [] if tag!='<none>:<none>']
   row['RepoDigests']=[ref for ref in row.get('RepoDigests') or [] if ref!='<none>@<none>']
   row['Config']={'Labels':row.get('Labels') or {}}
  return rows
 # If the daemon cannot return one bulk response, use its CLI to read the
 # same inventory in bounded batches and verify identities before using it.
 ids=sorted(set(docker(['image','ls','-aq','--no-trunc']).splitlines()))
 if len(ids)>5000:raise ValueError('image-inventory-budget')
 rows=[]
 for offset in range(0,len(ids),100):rows+=json.loads(docker(['image','inspect',*ids[offset:offset+100]]))
 if len(rows)!=len(ids) or sorted(r['Id'] for r in rows)!=ids or ids!=sorted(set(docker(['image','ls','-aq','--no-trunc']).splitlines())):raise ValueError('image-inventory-incomplete-or-changed')
 return rows
def refs(row):return [row['Id'],*(row.get('RepoTags') or []),*(row.get('RepoDigests') or [])]
def repository(reference):
 value=reference.split('@',1)[0]
 return value[:value.rfind(':')] if value.rfind(':')>value.rfind('/') else value
def reference_key(reference):
 # Docker resolves name:tag@digest by the digest; its inventory lists name@digest.
 if not isinstance(reference,str) or '@sha256:' not in reference:return reference
 name,digest=reference.rsplit('@',1)
 return repository(name)+'@'+digest
def matches_pull_digest(receipt,image,digests):
 digest=receipt.get('registryDigest')
 return isinstance(digest,str) and re.fullmatch(r'sha256:[a-f0-9]{64}',digest) and repository(image)+'@'+digest in digests
def inspect_image(reference,timeout_seconds=8):
 reference=reference_key(reference)
 if not isinstance(reference,str) or not reference or reference.startswith('-'):raise ValueError('image-reference-invalid')
 check()
 try:p=subprocess.run(['docker','image','inspect',reference],capture_output=True,text=True,timeout=max(.1,min(timeout_seconds,deadline-time.monotonic())))
 except (subprocess.TimeoutExpired,OSError):raise ValueError('docker-image-inspect-unconfirmed')
 if p.returncode:
  if p.stderr.strip().endswith('No such image: '+reference):return None
  raise ValueError('docker-image-inspect-unconfirmed')
 rows=json.loads(p.stdout)
 if not isinstance(rows,list) or len(rows)!=1 or not isinstance(rows[0],dict):raise ValueError('docker-image-inspect-unconfirmed')
 row=rows[0]
 if not isinstance(row.get('Id'),str) or not row['Id'].startswith('sha256:') or created_second(row.get('Created')) is None:
  raise ValueError('docker-image-inspect-identity-unconfirmed')
 if reference not in [reference_key(value) for value in refs(row)]:raise ValueError('docker-image-inspect-identity-unconfirmed')
 return row
def cache_token(token):
 if not isinstance(token,str) or len(token)!=32 or any(c not in '0123456789abcdef' for c in token):
  raise ValueError('pull-token-invalid')
 return token

def pull_receipt_identity(token,pull):
 return {'schema':1,'reservation':hashlib.sha256(token.encode()).hexdigest(),
         'instanceId':pull['instanceId'],'daemonId':state['daemonId'],'image':pull['image'],
         'beforeId':pull.get('beforeId'),'startedAt':pull['startedAt']}

def write_pull_receipt(token,receipt):
 if directory(root)[1]!=root_identity:raise ValueError('catalog-replaced')
 name='pull-write-'+secrets.token_hex(16)
 fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=root_fd)
 try:
  with os.fdopen(fd,'w') as f:
   json.dump(receipt,f,separators=(',',':'));f.flush();os.fsync(f.fileno())
  os.link(name,'pull-receipt-'+token,src_dir_fd=root_fd,dst_dir_fd=root_fd,follow_symlinks=False)
 finally:os.unlink(name,dir_fd=root_fd)
 os.fsync(root_fd)

def read_pull_receipt(token,pull):
 try:fd=os.open('pull-receipt-'+token,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=root_fd)
 except FileNotFoundError:return None
 with os.fdopen(fd) as f:
  s=os.fstat(f.fileno())
  if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.getuid() or s.st_nlink!=1 or s.st_mode&0o077 or s.st_size>16384:
   raise ValueError('pull-receipt-file-unconfirmed')
  decoded=json.load(f)
 if not isinstance(decoded,dict) or any(decoded.get(key)!=value for key,value in pull_receipt_identity(token,pull).items()):
  raise ValueError('pull-receipt-identity-mismatch')
 if type(decoded.get('completedAt')) is not int or decoded['completedAt']<pull['startedAt']:
  raise ValueError('pull-receipt-completion-unconfirmed')
 if 'exitCode' not in decoded or type(decoded['exitCode']) is not int and not (
  decoded.get('exitCode') is None and decoded.get('executionState') in ('timeout','unavailable','interrupted')
  and decoded.get('outcome')=='verification-unavailable' and decoded.get('observation')=='unconfirmed'
 ):
  raise ValueError('pull-receipt-completion-unconfirmed')
 return decoded

def pull_diagnostic(out,err,image):
 text=err+'\n'+out
 if re.search(r'${DOCKER_REGISTRY_DENIED.source}',text,re.I):return 'access-denied'
 if re.search(r'manifest unknown|manifest not found|name unknown|not found: manifest',text,re.I):return 'missing'
 if text.strip().endswith('failed to resolve reference "'+image+'": '+image+': not found'):return 'missing'
 return 'verification-unavailable'

def pull_output(stream):
 stream.seek(max(0,stream.tell()-8192))
 return stream.read()

PULL_DIAGNOSTIC_SIGNALS=(
 ('tls','镜像仓库证书或加密连接校验失败',r'x509:|tls:|tls handshake timeout|certificate verify failed'),
 ('dns','镜像仓库域名解析失败',r'no such host|temporary failure in name resolution|server misbehaving'),
 ('connection','连接镜像仓库时中断或被拒绝',r'connection refused|connection reset|network is unreachable|unexpected eof|broken pipe'),
 ('upstream-timeout','镜像仓库响应超时',r'i/o timeout|context deadline exceeded|client\.timeout|timed out'),
 ('rate-limit','镜像仓库限制了拉取频率',r'toomanyrequests|too many requests|rate limit'),
)

def pull_evidence(stdout,stderr,execution_state,outcome,no_credentials):
 # A registry can include arbitrary user text in an error. Retain only known
 # diagnostics and actual output channel/size observations, never raw lines.
 observed=stderr+'\n'+stdout
 signals=[{'code':code,'summary':summary} for code,summary,pattern in PULL_DIAGNOSTIC_SIGNALS if re.search(pattern,observed,re.I)]
 if no_credentials:signals.append({'code':'registry-no-credentials','summary':'拉取镜像时缺少仓库认证凭据'})
 summary={
  'timeout':'拉取等待超时，完成结果未知',
  'unavailable':'拉取程序未能启动，没有收到响应',
  'interrupted':'拉取程序被中断，完成结果未知',
 }.get(execution_state)
 if not summary:
  summary={
   'success':'拉取程序已确认完成',
   'missing':'镜像仓库未找到指定镜像',
   'access-denied':'镜像仓库拒绝了本次拉取',
  }.get(outcome) or (signals[0]['summary'] if signals else
      '拉取程序返回了未分类的错误' if stdout or stderr else '拉取程序未返回诊断内容')
 return {'executionState':execution_state,'summary':summary,'signals':signals}

def pull_has_been_overdue(pull):
 created=pull.get('createdAt')
 started=pull.get('startedAt',created)
 return type(created) is int and type(started) is int and now-max(created,started)>PULL_OVERDUE_MS

${REGISTRY_DOCKER_CONFIG}

if action=='execute-pull':
 token=cache_token(req['token']);pull=state['pulls'].get(token)
 if not pull or pull['instanceId']!=instance or not pull.get('nativePull') or pull['image']!=req['image'] or pull.get('confirmed') or 'startedAt' in pull or pull_has_been_overdue(pull):
  raise ValueError('pull-authorization-unconfirmed')
 image=pull['image']
 if not isinstance(image,str) or not image or image.startswith('-') or len(image)>512 or any(c.isspace() for c in image):
  raise ValueError('image-reference-invalid')
 pull_now=time.monotonic()
 receipt_window=min(PULL_RECEIPT_MAX_WINDOW_SECONDS,max(PULL_RECEIPT_WRITE_MARGIN_SECONDS+.25,(pull_deadline-pull_now)/3))
 pull_stop=min(pull_now+min(90,req['pullTimeoutMs']/1000),pull_deadline-receipt_window)
 if pull_stop<=pull_now:
  print(json.dumps({'outcome':'verification-unavailable','recorded':False}));sys.exit(0)
 if disk_reserve and pull['reserveBytes']:
  check_disk_headroom(matched_local_docker_socket())
  if time.monotonic()>=pull_stop:
   print(json.dumps({'outcome':'verification-unavailable','recorded':False}));sys.exit(0)
 execution_state='exited';exit_code=None
 auth=req.get('registryAuth');managed='registryAuth' in req
 config=registry_docker_config(image,auth,info,pull_stop) if managed else contextlib.nullcontext({})
 output_file=private_registry_file if managed else tempfile.TemporaryFile
 with config as docker_options,output_file() as out,output_file() as err:
  # The subprocess cannot enter Docker before its birth and deadline are durable.
  launch='import os,sys\nif sys.stdin.buffer.read(1)==b"1":os.execvp("docker",["docker","pull",sys.argv[1]])'
  child=subprocess.Popen([sys.executable,'-c',launch,image],stdin=subprocess.PIPE,stdout=out,stderr=err,**docker_options)
  try:
   pull['startedAt']=max(pull['createdAt'],int(time.time()*1000))
   birth=pull_client_birth(child.pid)
   if birth:pull['clientBirth']=birth
   pull['clientStopAt']=int((time.time()+pull_stop-time.monotonic())*1000)
   save();os.close(lock)
   seconds=pull_stop-time.monotonic()
   if seconds<=0:raise subprocess.TimeoutExpired(['docker','pull'],0)
   child.communicate(b'1',timeout=seconds)
   if child.returncode>=0:exit_code=child.returncode
   else:execution_state='interrupted'
  except subprocess.TimeoutExpired:execution_state='timeout'
  finally:
   if child.poll() is None:child.kill()
   child.wait()
  stdout_bytes,stderr_bytes=pull_output(out),pull_output(err)
 stdout,stderr=(output.decode('utf8',errors='replace') for output in (stdout_bytes,stderr_bytes))
 completed=execution_state=='exited'
 outcome='verification-unavailable'
 no_credentials=completed and exit_code>0 and bool(re.search(r'${DOCKER_NO_BASIC_AUTH_CREDENTIALS.source}',stderr.rstrip() or stdout.rstrip(),re.I))
 if no_credentials:outcome='access-denied'
 elif completed:outcome='success' if exit_code==0 else pull_diagnostic(stdout,stderr,image)
 # Persist the transfer result before any post-pull Docker read. A later
 # process can re-observe the artifact by digest if this caller disappears.
 digest=re.search(r'^Digest:\s+(sha256:[a-f0-9]{64})\s*$',stdout,re.M)
 # A registry error can echo a credential that itself looks like a SHA-256.
 if auth and digest and any(value in (digest.group(1),digest.group(1).split(':')[1]) for value in (auth['username'],auth['token'])):digest=None
 receipt={**pull_receipt_identity(token,pull),'completedAt':max(pull['startedAt'],int(time.time()*1000)),
          'exitCode':exit_code,'executionState':execution_state,'outcome':outcome,'observation':'unconfirmed','observedId':None,
          'registryDigest':digest.group(1) if digest else None,
          'diagnostic':{**pull_evidence(stdout,stderr,execution_state,outcome,no_credentials),
                       'stdoutTailBytes':len(stdout_bytes),'stderrTailBytes':len(stderr_bytes)},
          'diagnosticSha256':hashlib.sha256(stdout_bytes+b'\n'+stderr_bytes).hexdigest()}
 # Docker CLI distinguishes a daemon rejection from a client transport error.
 # Store only the presence of this terminal response, never the error body.
 if completed and exit_code>0 and stderr.lstrip().startswith('Error response from daemon: '):
  receipt['daemonRejected']=True
 result={'outcome':outcome,'recorded':completed}
 if no_credentials:result['signal']='registry-no-credentials'
 write_pull_receipt(token,receipt)
 print(json.dumps(result));sys.exit(0)

def remove_image_reference(reference):
 try:docker(['image','rm','--no-prune',reference])
 except ValueError as e:
  # Docker can finish removing the reference even when the CLI times out.
  # Only an exact not-found result proves that the mutation took effect.
  if str(e)!='docker-query-timeout' or inspect_image(reference) is not None:raise
def containers():
 rows=docker_summary('/containers/json?all=1') if local_socket else None
 if rows is not None:
  for row in rows:
   if not isinstance(row.get('Id'),str) or not isinstance(row.get('ImageID'),str) or not row['ImageID'].startswith('sha256:'):
    preview_unavailable('docker-api-container-reference-unconfirmed')
   row['Image']=row['ImageID'];row['Name']=(row.get('Names') or [None])[0]
   row['Config']={'Labels':row.get('Labels') or {}}
   row['State']={'Running':row.get('State') in ('running','restarting','paused')}
  return rows
 ids=sorted(set(docker(['ps','-aq','--no-trunc']).splitlines()));rows=[]
 for offset in range(0,len(ids),100):rows+=json.loads(docker(['inspect',*ids[offset:offset+100]]))
 if len(rows)!=len(ids) or ids!=sorted(set(docker(['ps','-aq','--no-trunc']).splitlines())):raise ValueError('container-reference-inventory-incomplete')
 return rows
def publish_references(references):
 # Offline masters keep their last pins. A timeout is never proof their rollback anchors are disposable.
 state['masters'][instance]={'references':list(set(references)),'updatedAt':now}
 # Clear only this master's acknowledged pulls after its current + persisted in-flight pins were published.
 for token,pull in list(state['pulls'].items()):
  if pull['instanceId']==instance and pull.get('confirmed') and now>max(pull['createdAt']+PULL_OVERDUE_MS,pull.get('reuseUntil',0)):del state['pulls'][token]
 save()

if action=='publish':
 publish_references(req['references']);print(json.dumps({'published':True}));sys.exit(0)
def pull_slot_state(pull):
 if pull.get('confirmed') or pull.get('capacitySettledAt') or pull.get('reserveBytes')==0 and not pull.get('nativePull'):
  return 'reference-only'
 # An expired reservation belongs to reconciliation. Its bytes and references
 # are still reserved. Without a byte budget, keep the original count guard.
 if req.get('budgetBytes',0)>0 and pull_has_been_overdue(pull):
  return 'awaiting-reconciliation'
 return 'active'

def check_pull_slots():
 if sum(pull_slot_state(p)=='active' for p in state['pulls'].values())>=MAX_UNSETTLED_PULLS:
  raise ValueError('unsettled-image-pull-budget-reached')

def reserve_pull(image,present,peak,birth_unproven=False):
 token=secrets.token_hex(16)
 state['pulls'][token]={'image':image,'instanceId':instance,'createdAt':now,'beforeId':present['Id'] if present else None,'reserveBytes':peak}
 if req.get('nativePull'):state['pulls'][token]['nativePull']=True
 if birth_unproven:state['pulls'][token]['birthUnproven']=True
 save();print(json.dumps({'token':token,'alreadyPresent':bool(present)}));sys.exit(0)

def observe_pull_birth_baseline():
 # This best-effort ID list is solely for future ownership, never for transfer admission.
 # A slow or incomplete list retains an unowned image rather than delaying the deployment.
 try:ids=set(docker(['image','ls','--all','--quiet','--no-trunc'],PULL_BIRTH_LIST_SECONDS).splitlines())
 except ValueError:return False
 if len(ids)>5000 or any(not re.fullmatch(r'sha256:[0-9a-f]{64}',identity) for identity in ids):return False
 foreign=set(state.get('seenForeignIds',[]))&ids
 state['seenForeignIds']=sorted(foreign|(ids-set(state['images'])))
 return True

def pin_local_digest(digest,identity,checked):
 pin=next((p for p in state['pulls'].values() if p.get('localFallback') and p.get('confirmed') and
           p['instanceId']==instance and p['image']==digest and p['identity']==identity),None)
 if not pin:
  pin={'image':digest,'identity':identity,'instanceId':instance,'createdAt':checked,'reserveBytes':0,
       'beforeId':identity,'localFallback':True,'confirmed':True}
  state['pulls'][secrets.token_hex(16)]=pin
 pin['reuseUntil']=max(pin.get('reuseUntil',0),checked+PULL_OVERDUE_MS)

def pending_fallback(image):
 # The old pull remains charged. A local tag is only a lookup hint. Reopen
 # the exact digest and pin the content ID, without claiming cache ownership.
 tagged=inspect_image(image)
 if not tagged:return None
 identity=tagged['Id']
 if not re.fullmatch(r'sha256:[0-9a-f]{64}',identity):return None
 digests={d for d in tagged.get('RepoDigests') or [] if isinstance(d,str) and
          repository(d)==repository(image) and re.fullmatch(r'.+@sha256:[0-9a-f]{64}',d)}
 if len(digests)!=1:return None
 digest=next(iter(digests))
 pinned=inspect_image(digest)
 if not pinned or pinned['Id']!=identity or digest not in (pinned.get('RepoDigests') or []):return None
 def revision(row):return ((row.get('Config') or {}).get('Labels') or {}).get('org.opencontainers.image.revision')
 rev=revision(pinned)
 if not isinstance(rev,str) or not re.fullmatch('[a-f0-9]{40}',rev) or revision(tagged)!=rev:return None
 arch={'x86_64':'amd64','aarch64':'arm64'}.get(info.get('Architecture'),info.get('Architecture'))
 if pinned.get('Os')!=info.get('OSType') or pinned.get('Architecture')!=arch:return None
 if any(not pinned.get(k) or pinned[k]!=tagged.get(k) for k in ('Os','Architecture')):return None
 pin_local_digest(digest,identity,now)
 save()
 return {'Id':identity,'RepoDigests':[digest],'Os':pinned['Os'],'Architecture':pinned['Architecture'],
         'Config':{'Labels':{'org.opencontainers.image.revision':rev}}}

def batch_pull_evidence(image,digest,fixed):
 # The ledger is append-ordered. A later settlement of any kind supersedes
 # an earlier success, even if it came from another master on this daemon.
 ledger=state.get('settledPulls',{})
 if fixed:
  # Docker strips the tag in tag@digest. A first deployment may have pulled
  # a SHA tag alone. Include later failures and pending pulls of that alias.
  aliases={digest}
  for r in ledger.values():
   if reference_key(r['image'])==digest or matches_pull_digest(r,r['image'],[digest]):
    aliases.add(r['image'].split('@')[0])
  def matches(ref):return reference_key(ref) in aliases
 else:
  def matches(ref):return ref==image
 history=[(token,r) for token,r in ledger.items() if matches(r['image'])]
 if not history:return None
 token,last=history[-1]
 started=last.get('startedAt')
 if type(started) is not int or started>now or (not fixed and now-started>=BATCH_RECEIPT_MAX_AGE_MS):return None
 for _,other in history[:-1]:
  times=[other[k] for k in ('startedAt','completedAt','reconciledAt') if k in other]
  if not times or any(type(at) is not int or at>=started for at in times):return None
 pin=state['pulls'].get(cache_token(token))
 source=last['image']
 if fixed:
  if reference_key(source)!=digest and not re.fullmatch(re.escape(repository(digest))+':sha-[0-9a-f]{40}',source):return None
  if (last.get('instanceId')!=instance or type(last.get('reconciledAt')) is not int
      or not 0<started<=last['completedAt']<=last['reconciledAt']<=now):return None
 if pin is None and not fixed:return None
 if pin is not None and (pin.get('nativePull') is not True or pin.get('confirmed') is not True or pin.get('image')!=source
                         or pin.get('instanceId')!=instance or last.get('observedId')!=pin.get('identity')):return None
 # The original pin expires before the durable receipt. In that case verify
 # its token binding, daemon and instance before rechecking the live ID.
 binding=pull_receipt_identity(token,pin if pin is not None else last)
 if any(last.get(k)!=v for k,v in binding.items()):return None
 if (last.get('outcome')!='success' or last.get('executionState')!='exited' or
     type(last.get('exitCode')) is not int or last['exitCode']!=0 or last.get('observation')!='present' or
     type(last.get('completedAt')) is not int or not started<=last['completedAt']<=now or
     not matches_pull_digest(last,source,[digest]) or
     not re.fullmatch(r'sha256:[a-f0-9]{64}',last.get('observedId') or '')):return None
 for other in state['pulls'].values():
  if other is pin or not matches(other.get('image')):continue
  if fixed and other.get('confirmed') and not other.get('nativePull'):continue
  if not other.get('confirmed') and not other.get('capacitySettledAt'):return None
  if other.get('capacitySettledAt',0)>=started or other.get('startedAt',other['createdAt'])>=started:return None
 return {'identity':last['observedId']} if fixed else pin

def reuse_batch():
 fixed=action=='reuse-deployment-digests'
 if fixed:
  images=req.get('images')
  if not isinstance(images,list) or not 1<=len(images)<=16 or len(set(images))!=len(images) or 'references' not in req:return {}
  requested={image:image for image in images}
 else:requested=req.get('imageDigests')
 if not isinstance(requested,dict) or not 1<=len(requested)<=16 or not instance:return {}
 references=req.get('references',[])
 if not isinstance(references,list) or any(not isinstance(ref,str) for ref in references):return {}
 candidates={}
 suffix=r'@sha256:[a-f0-9]{64}' if fixed else r':sha-[a-f0-9]{40}'
 for image,digest in requested.items():
  if fixed and image.split('/')[0].split(':')[0].rstrip('.')=='docker.cnb.cool':return {}
  if (len(image)>512 or not re.fullmatch(r'[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?/(?:[a-z0-9][a-z0-9._-]*/)*[a-z0-9][a-z0-9._-]*'+suffix,image)
      or not isinstance(digest,str) or not digest.startswith(repository(image)+'@') or not re.fullmatch(r'[^@]+@sha256:[a-f0-9]{64}',digest)):return {}
  pin=batch_pull_evidence(image,digest,fixed)
  if pin:candidates[image]=pin
 if not candidates or not matched_local_docker_socket():return {}
 arch={'x86_64':'amd64','aarch64':'arm64'}.get(info['Architecture'],info['Architecture'])
 if not arch or not info.get('OSType'):return {}
 rows=json.loads(docker(['image','inspect',*candidates]))
 if not isinstance(rows,list) or len(rows)!=len(candidates):return {}
 # Docker may reorder output or list several aliases per ID. Require an
 # unambiguous bijection by exact reference, never match by argument position.
 result={}
 for row in rows:
  tags=row['RepoDigests' if fixed else 'RepoTags']
  if not isinstance(tags,list) or not all(isinstance(tag,str) for tag in tags):return {}
  names=[tag for tag in tags if tag in candidates]
  if len(names)!=1 or names[0] in result:return {}
  image=names[0];digest=requested[image]
  revision=row['Config']['Labels']['org.opencontainers.image.revision'] if fixed else image[-40:]
  if fixed and not re.fullmatch(r'[a-f0-9]{40}',revision):return {}
  digests=row['RepoDigests']
  if (row['Id']!=candidates[image]['identity'] or created_second(row['Created']) is None or
      row['Architecture']!=arch or row['Os']!=info['OSType'] or
      row['Config']['Labels']['org.opencontainers.image.revision']!=revision or
      not isinstance(digests,list) or not all(isinstance(d,str) for d in digests) or
      [d for d in digests if repository(d)==repository(image)]!=[digest]):return {}
  result[image]={'Id':row['Id'],'RepoDigests':[digest],'Os':row['Os'],'Architecture':arch,
                 'Config':{'Labels':{'org.opencontainers.image.revision':revision}}}
 # Protect the exact observed IDs in the same atomic publication as the
 # caller's current references. Mutable tags require the original fresh pin.
 checked=req.get('nowMs',int(time.time()*1000))
 if fixed:
  for digest,row in result.items():pin_local_digest(digest,row['Id'],checked)
 else:
  if any(not 0<=checked-p['startedAt']<BATCH_RECEIPT_MAX_AGE_MS for p in candidates.values()):return {}
  for pin in candidates.values():pin['reuseUntil']=max(pin.get('reuseUntil',0),checked+PULL_OVERDUE_MS)
 if 'references' in req:publish_references(req['references'])
 else:save()
 return result

if action in ('reuse-batch','reuse-deployment-digests'):
 try:result=reuse_batch()
 except (OSError,ValueError,KeyError,TypeError,AttributeError):result={}
 print(json.dumps({'images':result}));sys.exit(0)

if action=='prepare':
 if 'references' in req:publish_references(req['references'])
 image=req['image'];force_new=req.get('forceNew')
 revision=req.get('reuseVerifiedRevision')
 exact_retry=bool(req.get('nativePull') and isinstance(revision,str) and re.fullmatch(r'[a-f0-9]{40}',revision) and image.endswith(':sha-'+revision))
 if exact_retry:
  confirmed=[p for p in state['pulls'].values() if p['instanceId']==instance and p['image']==image and p.get('nativePull') and p.get('confirmed')]
  history=[r for r in state.get('settledPulls',{}).values() if r.get('instanceId')==instance and r.get('daemonId')==state['daemonId'] and r.get('image')==image]
  settled=[r for r in history if r.get('outcome')=='success' and r.get('exitCode')==0 and r.get('observation')=='present']
  last=max(history,key=lambda r:r.get('startedAt',0),default={})
  recent_missing=(last.get('outcome')=='missing' and (last.get('exitCode') or 0)>0 and last.get('observation')=='absent'
                  and type(last.get('startedAt')) is int and 0<=now-last['startedAt']<EXACT_MISSING_REUSE_MS)
  if confirmed or settled or recent_missing:
   present=inspect_image(image)
   if not present and recent_missing:print(json.dumps({'knownMissing':True}));sys.exit(0)
   if present:
    pin=next((p for p in confirmed if p.get('identity')==present['Id']),None)
    labels=(present.get('Config') or {}).get('Labels') or {}
    arch={'x86_64':'amd64','aarch64':'arm64'}.get(info.get('Architecture'),info.get('Architecture'))
    digests=[ref for ref in present.get('RepoDigests') or [] if re.fullmatch(r'.+@sha256:[a-f0-9]{64}',ref) and repository(ref)==repository(image)]
    settled_match=any(r.get('observedId')==present['Id'] and matches_pull_digest(r,image,digests) for r in settled)
    if (pin or settled_match) and digests and labels.get('org.opencontainers.image.revision')==revision and present.get('Os')==info.get('OSType') and present.get('Architecture')==arch:
     # A retained receipt can outlive its temporary pin. Renew the pin without reserving a new transfer.
     if not pin:
      pin={'image':image,'instanceId':instance,'createdAt':now,'beforeId':present['Id'],'reserveBytes':0,
           'nativePull':True,'confirmed':True,'identity':present['Id']}
      state['pulls'][secrets.token_hex(16)]=pin
     pin['reuseUntil']=now+PULL_OVERDUE_MS
     evidence={'Id':present['Id'],'RepoDigests':digests,'Os':present['Os'],'Architecture':arch,
               'Config':{'Labels':{'org.opencontainers.image.revision':revision}}}
     save();print(json.dumps({'confirmedImage':evidence}));sys.exit(0)
 pending=[p for p in state['pulls'].values() if p.get('nativePull') and not p.get('confirmed')
          and not p.get('capacitySettledAt') and reference_key(p['image'])==reference_key(image)]
 if req.get('nativePull') and pending:
  if req.get('allowPendingFallback') is True and '@' not in image and all(pull_has_been_overdue(p) for p in pending):
   try:evidence=pending_fallback(image)
   except (OSError,ValueError,KeyError,TypeError,AttributeError):evidence=None
   if evidence:
    print(json.dumps({'confirmedImage':evidence}));sys.exit(0)
  print(json.dumps({'awaitingPullResult':True}));sys.exit(0)
 if req.get('requirePresent') or not force_new and '@sha256:' in image:
  # A present immutable reference cannot create a new image. Pin its exact identity without scanning unrelated images.
  present=inspect_image(image)
  if not present and req.get('requirePresent'):print(json.dumps({'absent':True}));sys.exit(0)
  if present and not force_new:
   if req.get('nativePull'):check_pull_slots()
   reserve_pull(image,present,0)
 budget=req.get('budgetBytes',0)
 peak_limit=req.get('peakBytes',DEFAULT_PULL_PEAK_BYTES)
 # No transfer can be admitted without a slot. Check under the same lock before scanning the whole Docker daemon.
 check_pull_slots()
 local_socket=matched_local_docker_socket()
 if disk_reserve and req.get('nativePull'):
  # Dynamic disk protection only needs this reference and the verified filesystem.
  present=inspect_image(image)
  peak=peak_limit if not present or force_new else 0
  if peak:check_disk_headroom(local_socket,peak)
  reserve_pull(image,present,peak,birth_unproven=not observe_pull_birth_baseline())
 # The dynamic budget uses statvfs. Ownership still needs IDs and aliases,
 # but walking manifests and issuing per-image content-size queries adds no evidence here.
 rows=images(include_content_sizes=not disk_reserve);by_ref={reference_key(value):row for row in rows for value in refs(row)}
 present=by_ref.get(reference_key(image))
 if req.get('requirePresent') and not present:print(json.dumps({'absent':True}));sys.exit(0)
 foreign=set(state.get('seenForeignIds',[]))&{r['Id'] for r in rows}
 starting={reference_key(p['image']) for p in state['pulls'].values() if not p.get('beforeId')}
 for row in rows:
  if row['Id'] not in state['images'] and not any(reference_key(value) in starting for value in refs(row)):foreign.add(row['Id'])
 state['seenForeignIds']=sorted(foreign)
 peak=peak_limit if not present or force_new else 0
 if peak and disk_reserve:check_disk_headroom(local_socket,peak)
 elif peak and budget and sum(r['Size'] for r in rows)+reserved_pull_bytes()+peak>budget:raise ValueError('host-image-cache-budget-exceeded')
 reserve_pull(image,present,peak)
def confirm_pull(pull,row):
 if not pull.get('birthUnproven') and row['Id']!=pull['beforeId'] and row['Id'] not in state.get('seenForeignIds',[]):
  previous=state['images'].get(row['Id'])
  if not previous:state['images'][row['Id']]={'id':row['Id'],'created':row['Created'],'instanceId':instance,'digests':[d for d in row.get('RepoDigests') or [] if repository(d)==repository(pull['image'])],'aliases':[tag for tag in row.get('RepoTags') or [] if tag==pull['image']],'bornAt':now}
 receipt=state['images'].get(row['Id'])
 if receipt and same_created(receipt['created'],row['Created']) and set(row.get('RepoTags') or [])-set(receipt.get('aliases',[]))<={pull['image']}:
  # A confirmed native pull can claim its own added alias, never an unrelated tag.
  receipt['aliases']=sorted(set(receipt.get('aliases',[]))|set(row.get('RepoTags') or []))
  receipt['digests']=sorted(set(receipt.get('digests',[]))|{d for d in row.get('RepoDigests') or [] if repository(d)==repository(pull['image'])})
 pull['confirmed']=True;pull['identity']=row['Id']
if action=='confirm':
 pull=state['pulls'].get(req['token'])
 if not pull or pull['instanceId']!=instance or pull.get('nativePull'):raise ValueError('pull-owner-unconfirmed')
 row=inspect_image(pull['image'])
 if not row:raise ValueError('pulled-identity-unconfirmed')
 confirm_pull(pull,row);save();print(json.dumps({'confirmed':True}));sys.exit(0)
if action=='abort':
 pull=state['pulls'].get(req['token'])
 if not pull or pull['instanceId']!=instance or pull.get('nativePull'):raise ValueError('pull-owner-unconfirmed')
 row=inspect_image(pull['image'])
 if row and (row['Id']!=pull.get('beforeId') or not req.get('completedNativeOperation')):raise ValueError('failed-pull-created-an-image-needs-confirmation')
 del state['pulls'][req['token']];save();print(json.dumps({'settled':True}));sys.exit(0)

def pull_public_id(token):return 'pull:'+hashlib.sha256(token.encode()).hexdigest()[:16]

${IMAGE_PULL_QUIESCENCE}

def settle_preboot_capacity(pull,boot):
 created=pull.get('createdAt')
 started=pull.get('startedAt',created)
 if not boot or not (pull.get('reserveBytes') or pull.get('nativePull')) or type(created) is not int or type(started) is not int:return None
 # Kernel boot evidence has second-level precision. Entries from the same
 # second stay unresolved, while the normal overdue window is applied once.
 if max(created,started)>=boot or not pull_has_been_overdue(pull):return None
 return {'outcome':'host-reboot-ended-write','completedAt':boot,'referenceRetained':True}

def settle_pull(token,pull,release_unstarted=False,fresh=None):
 if not pull or pull['instanceId']!=instance or not pull.get('nativePull') or pull.get('confirmed'):
  return None
 if 'startedAt' not in pull:
  # This token cannot start after it is removed under the same host lock.
  if not release_unstarted and now-pull['createdAt']<=PULL_OVERDUE_MS:return None
  return {'outcome':'never-started','completedAt':now}
 receipt=read_pull_receipt(token,pull)
 if not receipt or receipt['exitCode'] is None:return None
 failed=receipt['exitCode']>0 and (receipt['outcome'] in ('missing','access-denied') or (
  receipt.get('executionState')=='exited' and receipt.get('daemonRejected') is True))
 if failed:
  # The transfer ended. A missing post-pull observation does not hold its
  # peak indefinitely. Keep its reference protected if identity is uncertain.
  try:row=inspect_image(pull['image'])
  except (OSError,ValueError,KeyError):return {**receipt,'referenceRetained':True}
  current_id=row['Id'] if row else None
  return {**receipt,'observation':'present' if row else 'absent','observedId':current_id,
          'referenceRetained':bool(row and current_id!=pull.get('beforeId'))}
 if receipt['outcome']!='success' or receipt['exitCode']!=0:return None
 capacity_only={**receipt,'outcome':'completed-without-artifact','referenceRetained':True}
 try:row=inspect_image(pull['image'])
 except (OSError,ValueError,KeyError):return capacity_only
 current_id=row['Id'] if row else None
 if receipt['observation']!=('present' if row else 'absent') or receipt['observedId']!=current_id:
  if not (receipt['observation']=='unconfirmed' and row and matches_pull_digest(receipt,pull['image'],row.get('RepoDigests') or [])):
   return capacity_only
  receipt={**receipt,'observation':'present','observedId':current_id,'reobserved':True}
 if not row:return capacity_only
 confirm_pull(pull,row)
 if fresh is not None:
  # Expose only the fields used for admission. Never persist this observation:
  # a caller replaying an existing receipt must inspect its current Docker image.
  revision=((row.get('Config') or {}).get('Labels') or {}).get('org.opencontainers.image.revision')
  labels={'org.opencontainers.image.revision':revision.strip()} if isinstance(revision,str) and re.fullmatch(r'[0-9a-fA-F]{40}',revision.strip()) else {}
  digests=[ref for ref in row.get('RepoDigests') or [] if isinstance(ref,str) and repository(ref)==repository(pull['image'])]
  fresh['freshImage']={'Id':row['Id'],'RepoDigests':digests,'Os':row.get('Os'),'Architecture':row.get('Architecture'),'Config':{'Labels':labels}}
 return receipt

if action=='settle-pulls':
 specific=cache_token(req['token']) if 'token' in req else None
 settled=[];written=[];pending=[];client_stops=[]
 candidates=[(specific,state['pulls'].get(specific))] if specific else list(state['pulls'].items())
 history=state.setdefault('settledPulls',{})
 def overdue(p):
  return p and p['instanceId']==instance and not p.get('confirmed') and not p.get('capacitySettledAt') and (
   p.get('reserveBytes') or p.get('nativePull')) and pull_has_been_overdue(p)
 need_boot_proof=not specific and any(overdue(p) for _,p in candidates)
 boot=verified_docker_host_boot_ms() if need_boot_proof else None
 # Two independent scheduled observations bound to the same process and
 # reservation. No sleeping under the lock. Missing evidence resets the pair.
 inspect_idle=bool(boot and any(overdue(p) and not settle_preboot_capacity(p,boot) for _,p in candidates))
 idle=verified_idle_pull_runtime() if inspect_idle else None
 changed=False
 for token,pull in candidates:
  if specific:
   prior=history.get(token)
   if prior and prior['instanceId']==instance:
    settled.append(prior);continue
  if not pull or pull['instanceId']!=instance or pull.get('confirmed') or pull.get('capacitySettledAt'):continue
  if time.monotonic()>deadline-4:break
  fresh={} if specific else None
  try:
   cache_token(token)
   receipt=settle_preboot_capacity(pull,boot) or settle_pull(token,pull,bool(specific) and req.get('releaseUnstarted') is True,fresh)
  except (OSError,ValueError,KeyError,TypeError):
   pending.append(pull_public_id(token));continue
  if not receipt and not specific and overdue(pull):
   previous=pull.get('idleObservation') or {}
   at=previous.get('at')
   if not idle or not original_client_gone(pull):
    if 'idleObservation' in pull:
     del pull['idleObservation'];changed=True
   elif previous.get('runtime')==idle and type(at) is int and 30000<=now-at<=180000:
    # A quiet runtime proves the peak is no longer needed, not that the
    # tag, digest, revision, pull result or ownership can be trusted.
    receipt={'outcome':'host-idle-ended-write','completedAt':now,'referenceRetained':True,
             'firstIdleAt':at,'lastIdleAt':now}
    del pull['idleObservation']
   elif previous.get('runtime')!=idle or type(at) is not int or not 0<=now-at<30000:
    pull['idleObservation']={'at':now,'runtime':idle};changed=True
  if not receipt:
   if not specific and stop_expired_pull_client(pull):client_stops.append(pull_public_id(token))
   continue
  entry={**receipt,'identity':pull_public_id(token),'instanceId':instance,'image':pull['image'],
         'reservedBytesEstimate':pull['reserveBytes'],'reconciledAt':now,'source':'caller' if specific else 'scheduled'}
  if pull.get('recovery'):entry['recovery']=True
  history[token]=entry
  if receipt.get('referenceRetained'):
   pull['capacitySettledAt']=now
   pull['reserveBytes']=0
  elif not pull.get('confirmed'):del state['pulls'][token]
  settled.append({**entry,**(fresh or {})});written.append(token)
 if written or client_stops or changed:
  while len(history)>64:del history[next(iter(history))]
  save()
  # The receipt now lives in the atomic ledger. A crash before unlink leaves
  # a copy which cannot reopen the already-settled reservation.
  for token in written:
   try:os.unlink('pull-receipt-'+token,dir_fd=root_fd)
   except FileNotFoundError:pass
  os.fsync(root_fd)
 print(json.dumps({'settled':settled,'unreadable':pending,'clientStops':client_stops,'idleEvidence':('observed' if idle else idle_stage) if inspect_idle else None,'localBootProof':bool(boot) if need_boot_proof else None}));sys.exit(0)

def pull_reservation_report(token,pull):
 confirmed=bool(pull.get('confirmed'))
 report={'identity':pull_public_id(token),'image':pull['image'],'instanceId':pull['instanceId'],'createdAt':pull['createdAt'],
         'confirmed':confirmed,'reservedBytesEstimate':pull.get('reserveBytes',0),'slotState':pull_slot_state(pull),
         'overdue':not confirmed and not pull.get('capacitySettledAt') and pull_has_been_overdue(pull),
         'reason':'awaiting-current-and-inflight-reference-publication' if confirmed or pull.get('capacitySettledAt') else 'native-pull-result-unconfirmed'}
 if pull.get('recovery'):report['recovery']=True
 if pull.get('clientStopRequestedAt'):report['clientStopRequestedAt']=pull['clientStopRequestedAt']
 if not confirmed and pull.get('nativePull') and 'startedAt' in pull:
  try:
   receipt=read_pull_receipt(cache_token(token),pull)
   if receipt and receipt.get('diagnostic'):report['diagnostic']=receipt['diagnostic']
  except (OSError,ValueError,TypeError):pass
 return report

def pull_budget_report(filesystem_available=None,image_bytes=None):
 reservations=[pull_reservation_report(token,pull) for token,pull in state['pulls'].items()]
 unconfirmed=[pull for pull in reservations if not pull['confirmed']]
 reserved=sum(pull['reservedBytesEstimate'] for pull in unconfirmed)
 overdue=[pull for pull in unconfirmed if pull['overdue']]
 budget_bytes=req.get('budgetBytes',0)
 available=None
 if filesystem_available is not None:
  available=max(0,filesystem_available-disk_reserve-reserved)
 elif budget_bytes and image_bytes is not None:
  available=budget_bytes-image_bytes-reserved
 peak=req.get('peakBytes',DEFAULT_PULL_PEAK_BYTES)
 headroom=None if available is None else 'blocked' if available<peak else 'low' if available<2*peak else 'normal'
 budget={'reservedBytes':reserved,'overdueCount':len(overdue),'overdueReservedBytes':sum(pull['reservedBytesEstimate'] for pull in overdue),
         'availableBytes':available,'headroom':headroom,'peakBytes':peak,'overdueAfterMs':PULL_OVERDUE_MS,
         'activeSlotCount':sum(pull['slotState']=='active' for pull in unconfirmed),'slotLimit':MAX_UNSETTLED_PULLS,
         'reconciliationCount':sum(pull['slotState']=='awaiting-reconciliation' for pull in unconfirmed)}
 if filesystem_available is not None:
  budget.update({'diskReserveBytes':disk_reserve,'filesystemAvailableBytes':filesystem_available})
 return {'pullBudget':budget,'pullReservations':reservations,'recentPullSettlements':list(state.get('settledPulls',{}).values())[-16:][::-1]}

if action not in ['preview','reconcile','adopt']:raise ValueError('cache-action-unsupported')
if action=='preview' and disk_reserve and local_socket and 'adoptionIdentities' not in req and 'adoptionSources' not in req:
 # Capacity uses the ledger and statvfs even when full inventory cannot finish.
 pull_snapshot=pull_budget_report(filesystem_available=docker_filesystem_available(local_socket))
known_batch=req.get('knownBatch') is True and bool(disk_reserve) and action in ('preview','reconcile')
observed_receipts=state['images'] if action=='reconcile' and not known_batch else {}
scan_cursor=None;scanned_ids=[]
# Review only the requested image IDs or immutable sources of one project.
# The latter are read from retained versions, never arbitrary browser input.
# Neither kind of preview can write receipts or feed a partial list to cleanup.
adoption_ids=[req.get('identity')] if action=='adopt' else req.get('adoptionIdentities')
adoption_sources=req.get('adoptionSources')
adoption_errors={};lookups=[]
if adoption_ids is not None or adoption_sources is not None:
 by_source=adoption_sources is not None
 if by_source and (action!='preview' or adoption_ids is not None):raise ValueError('invalid-adoption-source')
 targets=adoption_sources if by_source else adoption_ids
 pattern=r'[a-z0-9][a-z0-9._:/-]{0,438}@sha256:[a-f0-9]{64}' if by_source else 'sha256:[0-9a-f]{64}'
 if action not in ('preview','adopt') or known_batch or not isinstance(targets,list) or not 1<=len(targets)<=8 or not all(isinstance(v,str) and re.fullmatch(pattern,v) for v in targets) or len(set(targets))!=len(targets):
  raise ValueError('invalid-adoption-identities')
 rows=[];seen_ids=set()
 for target in targets:
  lookup={'source':target,'reason':'image-inspection-unconfirmed'}
  if by_source:lookups.append(lookup)
  else:adoption_errors[target]=lookup
  if time.monotonic()>=deadline-9:continue
  try:
   row=inspect_image(target,2)
   if row is None:
    lookup['reason']='image-not-found'
    continue
   identity=row['Id']
   if not re.fullmatch('sha256:[0-9a-f]{64}',identity) or (not by_source and identity!=target):continue
   if type(row.get('Size'))!=int or row['Size']<0 or not isinstance(row.get('Config'),dict) or not isinstance(row['Config'].get('Labels') or {},dict):continue
   if not all(isinstance(group,list) and len(group)<=100 and all(isinstance(s,str) and 0<len(s)<=512 for s in group) for group in (row.get('RepoTags') or [],row.get('RepoDigests') or [])):continue
   if by_source and target not in (row.get('RepoDigests') or []):continue
   lookup.update(reason='resolved',identity=identity)
   if identity not in seen_ids:
    seen_ids.add(identity);rows.append(row)
  except (OSError,ValueError,KeyError,TypeError):continue
 if by_source:adoption_ids=[row['Id'] for row in rows]
elif known_batch:
 # Only already-owned IDs are eligible. Container inventory and registry
 # proof are still required by the same deletion path below.
 ids=sorted(state['images'])
 if action=='preview':
  cursor=next((index for index,identity in enumerate(ids) if identity>state.get('scanAfterImage','')),0)
  ids=(ids[cursor:]+ids[:cursor])[:4]
 else:
  ids=[identity for identity in req.get('targetIdentities',[]) if identity in state['images']][:2]
 rows=[]
 for identity in ids:
  # Leave time for the mandatory container inventory and the scan cursor.
  if time.monotonic()>=deadline-12:break
  scan_cursor=identity;scanned_ids.append(identity)
  try:row=inspect_image(identity,2)
  except (OSError,ValueError,KeyError):continue
  if row:rows.append(row)
else:rows=images()
by_ref={reference_key(value):row for row in rows for value in refs(row)}
refs_now=containers()
if action in ('reconcile','adopt'):
 # A slow inventory must not hold the catalog gate used by deployments. Read
 # every current receipt and pin again after the scan, then recheck each delete.
 lock_catalog()
 if directory(root)[1]!=root_identity:raise ValueError('catalog-replaced')
 state=read_catalog();bind_daemon()
in_use={r['Image'] for r in refs_now};protected={reference_key(ref) for ref in req.get('references',[])}
reference_sources={}
for master,pins in state['masters'].items():
 for ref in pins['references']:
  reference_sources.setdefault(reference_key(ref),[]).append({'kind':'master-ledger-current-rollback-or-inflight','instanceId':master,'reference':ref})
for pull in state['pulls'].values():
 ref=reference_key(pull['image']);keys={ref,pull.get('identity') or ref}
 for key in keys:
  reference_sources.setdefault(key,[]).append({'kind':'pending-artifact','instanceId':pull['instanceId'],'reference':pull['image']})
protected.update(reference_sources)
def masters_without_pins(rows):
 return {((r.get('Config') or {}).get('Labels') or {}).get('cds.instance') for r in rows}-set(state['masters'])-{None,'',instance}
foreign_masters=masters_without_pins(refs_now)
out={'scanStatus':'complete','daemonId':state['daemonId'],'platform':{'os':info.get('OSType'),'architecture':{'x86_64':'amd64','aarch64':'arm64'}.get(info.get('Architecture'),info.get('Architecture'))},'budgetBytes':req.get('budgetBytes',0),'imageBytesEstimate':sum(r['Size'] for r in rows),'protectedBytesEstimate':0,'candidates':[],'held':[],'removed':[],'failed':[],'pending':[],'unknown':[],'measurement':'unique-image-logical-size-is-a-conservative-budget-not-released-bytes'}
if adoption_ids is None:
 filesystem_available=docker_filesystem_available(local_socket) if disk_reserve else None
 out.update(pull_budget_report(filesystem_available,out['imageBytesEstimate']))
 out['unknown'].extend({'identity':pull['identity'],'reason':pull['reason']} for pull in out['pullReservations'] if not pull['confirmed'])
for row in rows:
 identity=row['Id'];receipt=state['images'].get(identity);reason=None
 keys=list(dict.fromkeys(reference_key(value) for value in refs(row)))
 sources=[{'kind':'running-container' if (v.get('State') or {}).get('Running') else 'stopped-container','identity':v['Id'],'name':v.get('Name')} for v in refs_now if v.get('Image')==identity]
 for key in keys:
  for source in reference_sources.get(key,[]):
   if source not in sources:sources.append(source)
 ownership={'instanceId':receipt.get('instanceId'),'projectId':receipt.get('ownerProject'),'source':'explicit-owner-adoption' if receipt.get('adoptedAt') else 'platform-native-birth'} if receipt else None
 if identity in in_use:reason='running-or-stopped-container-reference'
 elif any(value in protected for value in keys):reason='current-rollback-or-inflight-reference'
 elif ((row.get('Config') or {}).get('Labels') or {}).get('cds.protected')=='true':reason='explicit-protection'
 elif foreign_masters:reason='other-master-has-not-published-rollback-pins'
 elif not receipt:reason='legacy-image-ownership-needs-review'
 elif not same_created(receipt['created'],row['Created']):reason='image-birth-identity-changed'
 elif not receipt['digests'] or (not receipt.get('retiring') and not set(receipt['digests'])&set(row.get('RepoDigests') or [])):reason='registry-recovery-reference-unconfirmed'
 elif any(tag not in receipt.get('aliases',[]) for tag in row.get('RepoTags') or []):reason='foreign-alias-needs-review'
 elif any(digest not in receipt.get('digests',[]) for digest in row.get('RepoDigests') or []):reason='foreign-alias-needs-review'
 if reason:
  out['held'].append({'identity':identity,'reason':reason,'aliases':row.get('RepoTags') or [],'created':row['Created'],'digests':row.get('RepoDigests') or [],'ownership':ownership,'referenceSources':sources[:100],'referenceSourceCount':len(sources)});out['protectedBytesEstimate']+=row['Size']
  if reason in ['legacy-image-ownership-needs-review','other-master-has-not-published-rollback-pins','image-birth-identity-changed','foreign-alias-needs-review']:out['unknown'].append({'identity':identity,'reason':reason})
 else:out['candidates'].append({'identity':identity,'aliases':row.get('RepoTags') or [],'digests':row.get('RepoDigests') or [],'recoveryDigests':receipt['digests'],'sizeBytesEstimate':row['Size'],'ownership':ownership,'referenceSources':sources[:100],'referenceSourceCount':len(sources)})
if adoption_ids is not None:
 def adoption_row(identity):
  row=by_ref.get(identity)
  if not row or row['Id']!=identity:return {'identity':identity,'reason':adoption_errors[identity]['reason']}
  held=next((v for v in out['held'] if v['identity']==identity),None)
  reason=held['reason'] if held else 'already-registered'
  if reason=='legacy-image-ownership-needs-review' and not row.get('RepoDigests'):reason='registry-recovery-reference-unconfirmed'
  return {'identity':identity,'reason':reason,'created':row['Created'],'aliases':row.get('RepoTags') or [],'digests':row.get('RepoDigests') or [],'sizeBytesEstimate':row['Size']}
 items=[adoption_row(identity) for identity in adoption_ids]
 if action=='preview':
  print(json.dumps({'platform':out['platform'],'items':items,'lookups':lookups}));sys.exit(0)
 if items[0]['reason']!='legacy-image-ownership-needs-review':raise ValueError('adoption-no-longer-eligible')
point,_=directory(info['DockerRootDir']);before=os.statvfs(point);out['filesystem']={'path':str(point),'availableBefore':before.f_bavail*before.f_frsize}
maximum=max(0,min(8,int(req.get('maxRemovals',2))))
ordered=sorted(out['candidates'],key=lambda v:v['identity']);cursor=next((i for i,v in enumerate(ordered) if v['identity']>state.get('scanAfterImage','')),0)
ordered=ordered[cursor:]+ordered[:cursor];out['nextBatch']=ordered[:maximum]
if known_batch and action=='preview':
 # Inspect up to four IDs, but only two can be attempted. If those two
 # cannot be verified, advancing past the whole window can skip the other
 # candidates on every lap. Resume after the last actual offer instead.
 if len(ordered)>maximum and maximum:scan_cursor=out['nextBatch'][-1]['identity']
 out['batchCoverage']={'catalog':len(state['images']),'attempted':len(scanned_ids),'inspected':len(rows),
                       'unresolved':len(scanned_ids)-len(rows),'unoffered':len(ordered)-len(out['nextBatch'])}

def registry_manifest(reference):
 evidence=req.get('registryProofs',{}).get(reference)
 if not evidence or not 0<=int(time.time()*1000)-evidence.get('verifiedAt',0)<=60000:raise ValueError('registry-proof-missing-or-stale')
 return evidence['manifest']
def verify_registry(row,digest):
 requested_digest=digest.rsplit('@',1)[-1]
 manifest_digest=requested_digest
 manifest=registry_manifest(digest)
 index_types={'application/vnd.oci.image.index.v1+json','application/vnd.docker.distribution.manifest.list.v2+json'}
 manifest_types={'application/vnd.oci.image.manifest.v1+json','application/vnd.docker.distribution.manifest.v2+json'}
 root_type=manifest.get('mediaType')
 if isinstance(manifest.get('manifests'),list):
  architecture={'x86_64':'amd64','aarch64':'arm64'}.get(info.get('Architecture'),info.get('Architecture'))
  choices=[v for v in manifest['manifests'] if (v.get('platform') or {}).get('os')==row.get('Os') and (v.get('platform') or {}).get('architecture')==architecture and ((v.get('platform') or {}).get('variant') or '')==(row.get('Variant') or '')]
  if len(choices)!=1:raise ValueError('registry-platform-recovery-unconfirmed')
  manifest_digest=choices[0]['digest']
  manifest=registry_manifest(digest.split('@',1)[0]+'@'+manifest_digest)
 if (manifest.get('config') or {}).get('digest')==row['Id']:return
 # The containerd image store can expose the manifest or index digest as
 # Id. Bind it to Docker's local descriptor and immutable repository digest.
 descriptor=row.get('Descriptor') or {}
 media_type=descriptor.get('mediaType')
 identity=descriptor.get('digest')
 if digest in (row.get('RepoDigests') or []) and identity==row['Id'] and manifest.get('schemaVersion')==2 and isinstance(manifest.get('layers'),list) and manifest['layers']:
  if media_type in manifest_types and media_type==manifest.get('mediaType') and identity==manifest_digest:return
  if media_type in index_types and media_type==root_type and identity==requested_digest and manifest_digest!=requested_digest:return
 raise ValueError('registry-rehydration-identity-unconfirmed')

def assert_unref_for_retirement(identity):
 current=containers()
 if any(v['Image']==identity for v in current):raise ValueError('latest-running-or-stopped-reference')
 if masters_without_pins(current):raise ValueError('other-master-has-not-published-rollback-pins')

if action=='adopt':
 identity=req.get('identity','');row=by_ref.get(identity)
 if not row or row['Id']!=identity:raise ValueError('adoption-image-identity-unconfirmed')
 if req.get('dataDisposition')!='reproducible-artifact' or not req.get('attestedBy') or not req.get('projectId') or not req.get('ownershipEvidence'):raise ValueError('explicit-build-artifact-ownership-required')
 if not same_created(row['Created'],req.get('created')) or sorted(row.get('RepoTags') or [])!=sorted(req.get('aliases',[])) or sorted(row.get('RepoDigests') or [])!=sorted(req.get('digests',[])):raise ValueError('adoption-plan-identity-or-alias-changed')
 digests=row.get('RepoDigests') or []
 if not digests:raise ValueError('immutable-registry-recovery-reference-unconfirmed')
 # Use the current per-ID inspection for platform descriptors not present
 # in the list response, with an exact check against the planned aliases.
 full=json.loads(docker(['image','inspect',identity]))[0]
 if full.get('Id')!=identity or full.get('Created')!=row['Created'] or set(refs(full))!=set(refs(row)) or ((full.get('Config') or {}).get('Labels') or {}).get('cds.protected')=='true':
  raise ValueError('adoption-plan-identity-or-alias-changed')
 verify_registry(full,digests[0])
 assert_unref_for_retirement(identity)
 state['images'][identity]={'id':identity,'created':row['Created'],'instanceId':instance,'digests':digests,'aliases':row.get('RepoTags') or [],'bornAt':now,'adoptedAt':now,'ownerProject':req['projectId'],'attestedBy':req['attestedBy'],'ownershipEvidence':req['ownershipEvidence'],'dataDisposition':'reproducible-artifact','registryAuditId':req.get('registryAuditId')}
 state['seenForeignIds']=[value for value in state.get('seenForeignIds',[]) if value!=identity]
 save();print(json.dumps({'registered':True,'identity':identity,'deletionAuthorized':False}));sys.exit(0)

if action=='reconcile':
 selected=[v for v in ordered if v['identity'] in req.get('targetIdentities',[])][:maximum]
 if known_batch and req.get('scanCursor') in state['images']:
  state['scanAfterImage']=req['scanCursor'];save()
 elif req.get('attemptedIdentities'):state['scanAfterImage']=req['attemptedIdentities'][-1];save()
 for index,item in enumerate(selected):
  if not req.get('attemptedIdentities'):state['scanAfterImage']=item['identity'];save()
  try:
   check();identity=item['identity'];row=json.loads(docker(['image','inspect',identity]))[0]
   if row['Id']!=identity or set(row.get('RepoTags') or [])!=set(item['aliases']) or set(row.get('RepoDigests') or [])!=set(item['digests']):raise ValueError('image-alias-or-identity-changed')
   if ((row.get('Config') or {}).get('Labels') or {}).get('cds.protected')=='true':raise ValueError('explicit-protection')
   # Verify the exact registry config digest, never merely that a tag exists. Multi-platform ambiguity is held.
   verify_registry(row,item['recoveryDigests'][0])
   state['images'][identity]['retiring']=True;save()
   for alias in item['aliases']:
    assert_unref_for_retirement(identity)
    latest=json.loads(docker(['image','inspect',alias]))[0]
    if latest['Id']!=identity:raise ValueError('alias-was-retargeted')
    remove_image_reference(alias)
   if not item['aliases']:
    assert_unref_for_retirement(identity)
    remove_image_reference(identity)
   if inspect_image(identity) is not None:raise ValueError('image-retirement-still-pending')
   del state['images'][identity];state['retired'].append({'id':identity,'at':now,'registryAuditId':req.get('registryAuditId')});state['retired']=state['retired'][-1000:];save();out['removed'].append(identity)
  except Exception as e:
   if str(e) in ['cancelled','inspection-budget-exceeded']:
    out['pending'].extend(v['identity'] for v in selected[index:]);out['stopReason']=str(e);out['scanStatus']='partial';break
   out['failed'].append({'identity':item['identity'],'reason':str(e)});out['scanStatus']='partial'
 out['pending'].extend(v['identity'] for v in ordered if v['identity'] not in {item['identity'] for item in selected})
after=os.statvfs(point);out['filesystem'].update({'availableAfter':after.f_bavail*after.f_frsize,'netAvailableBytesDelta':(after.f_bavail-before.f_bavail)*after.f_frsize})
if action=='reconcile':
 observed_ids={r['Id'] for r in rows}
 current_pull_ids={p.get(key) for p in state['pulls'].values() for key in ('beforeId','identity')}
 for identity,receipt in observed_receipts.items():
  # A receipt written while inventory was running is not evidence of a stale entry.
  if identity not in observed_ids and identity not in current_pull_ids and state['images'].get(identity)==receipt:del state['images'][identity]
 save()
if action=='reconcile' and req.get('executionId'):
 try:os.unlink('cancel-'+req['executionId'],dir_fd=root_fd)
 except FileNotFoundError:pass
if out['unknown'] or out['pending']:out['scanStatus']='partial'
out['capacityGapEstimate']=max(0,out['protectedBytesEstimate']-req['budgetBytes']) if req.get('budgetBytes') and not disk_reserve else None
if known_batch:
 out.update({'scanStatus':'partial','imageBytesEstimate':None,'protectedBytesEstimate':None,'knownBatch':True,'scanCursor':scan_cursor})
out['counts']={key:len(out[key]) for key in ['candidates','held','removed','failed','pending','unknown']}
print(json.dumps(out,separators=(',',':')))
`;
