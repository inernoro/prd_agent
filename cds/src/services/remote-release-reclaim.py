# Embedded by the existing release retention command; no credentials or app data are read into output.
import base64,fcntl,json,os,pathlib,re,stat,subprocess,sys,time
repo,wt,public,spec=sys.argv[1:]
repo=pathlib.Path(repo);wt=pathlib.Path(wt);public=pathlib.Path(public) if public else None
spec=json.loads(base64.b64decode(spec));names=spec['worktrees'];versions=spec['versions']
def emit(key,value):print(key+'='+value,flush=True)
def held(name,reason):emit('CDS_RELEASE_HELD_WORKTREE',name+'\t'+reason)
def query(args):return subprocess.check_output(args,stderr=subprocess.PIPE,timeout=15).decode()
def valid(name):return re.fullmatch(r'rel_[0-9a-f]{16}(?:-auto-restore)?',name) is not None
def ordinary(path):
 s=path.lstat()
 if not stat.S_ISDIR(s.st_mode) or path.resolve()!=path.absolute():raise ValueError('directory-identity-unconfirmed')
 return str(s.st_dev)+':'+str(s.st_ino)
def anchors():
 root=public if public else wt.parent
 result=[]
 for name in ['current','previous']:
  p=root/name
  if not os.path.lexists(p):
   if name=='current':raise ValueError('current-reference-unconfirmed')
   continue
  if not p.is_symlink():raise ValueError('reference-is-not-a-link')
  value=p.resolve(strict=True)
  if not value.is_dir():raise ValueError('reference-target-unconfirmed')
  result.append(value)
 return result
def bind_source(source):
 if not source or not os.path.isabs(source):raise ValueError('mount-source-unconfirmed')
 path=pathlib.Path(source)
 # A container may outlive its bind source. The missing path still protects every
 # existing ancestor/descendant, but must not block unrelated artifacts forever.
 try:return path.resolve(strict=True)
 except FileNotFoundError:return path.resolve()
 except PermissionError:raise ValueError('mount-source-unconfirmed')
def volume_sources(source,options):
 # Docker owns the volume directory and an unprivileged release user cannot traverse it, so
 # its reported location is final. A volume can still alias a host directory through "device".
 try:paths=[bind_source(source)]
 except ValueError:
  if not source or not os.path.isabs(source):raise
  paths=[pathlib.Path(os.path.normpath(source))]
 device=(options or {}).get('device')
 return paths+([bind_source(device)] if device and os.path.isabs(device) else [])
def inspect_rows(command,template,names):
 # Docker exits non-zero when any one object is gone, yet still prints the others.
 # Only rows that name their own object count; the caller settles the missing ones.
 result=subprocess.run(command+['--format',template]+sorted(names),stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=15)
 output=result.stdout.decode()
 if len(output)>16*1024*1024:raise ValueError('container-query-budget-exceeded')
 rows={}
 for line in output.splitlines():
  if not line.strip():continue
  row=json.loads(line)
  if row.get('id') not in names:raise ValueError('mount-query-invalid')
  rows[row['id']]=row['value']
 return rows
def inspect_mounts(ids):
 containers=inspect_rows(['docker','inspect'],'{"id":{{json .Id}},"value":{{json .Mounts}}}',set(ids))
 if any(not isinstance(v,list) for v in containers.values()):raise ValueError('mount-query-invalid')
 names={m.get('Name') for mounts in containers.values() for m in mounts if m.get('Type')=='volume'}
 if any(not isinstance(v,str) or not v for v in names):raise ValueError('mount-query-invalid')
 options=inspect_rows(['docker','volume','inspect'],'{"id":{{json .Name}},"value":{{json .Options}}}',names) if names else {}
 found={}
 for id,mounts in containers.items():
  # The volume left together with its container: stay unread and let the next listing decide.
  if any(m.get('Type')=='volume' and m['Name'] not in options for m in mounts):continue
  found[id]=[]
  for m in mounts:
   if m.get('Type')=='volume':found[id]+=volume_sources(m.get('Source'),options[m['Name']])
   elif m.get('Type')!='tmpfs':found[id].append(bind_source(m.get('Source')))
 return found
def list_containers():
 ids=query(['docker','ps','-aq','--no-trunc']).splitlines()
 if len(ids)>5000 or any(not re.fullmatch('[a-f0-9]{64}',v) for v in ids):raise ValueError('container-query-unconfirmed')
 return set(ids)
def confirmed_mounts():
 # Containers come and go between the two Docker calls, so every container of the first listing
 # and of the one taken after its inspection must be settled: mounts confirmed, or gone from a
 # later listing. Later arrivals are not chased, otherwise a host that keeps starting short-lived
 # containers would never finish. One that stays listed but unreadable is unknown.
 deadline=time.monotonic()+15;required=list_containers();known={};failures={};arrivals=True
 while True:
  pending=required-set(known)
  if pending:
   known.update(inspect_mounts(sorted(pending)))
   for v in pending-set(known):failures[v]=failures.get(v,0)+1
  live=list_containers()
  if arrivals:required|=live;arrivals=False
  required&=live|set(known);pending=required-set(known)
  if not pending:return [m for v in required for m in known[v]]
  if any(failures.get(v,0)>=3 for v in pending) or time.monotonic()>=deadline:raise ValueError('container-query-incomplete')
def container_mounts():
 # Docker itself can stall under extreme load. That is an unfinished inventory, not a broken query.
 try:return confirmed_mounts()
 except subprocess.TimeoutExpired:raise ValueError('container-query-incomplete')
before=None
try:
 ordinary(wt);ordinary(wt.parent)
 before=os.statvfs(wt)
 lock_path=wt.parent/'.retention.lock';lock=None
 if not spec.get('dryRun') or os.path.lexists(lock_path):
  lock=os.open(lock_path,(os.O_RDONLY if spec.get('dryRun') else os.O_RDWR|os.O_CREAT)|os.O_NOFOLLOW,0o600)
  try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
  except BlockingIOError:raise ValueError('release-or-reclaim-in-progress')
 mounts=container_mounts()
 current=anchors()
 common=pathlib.Path(query(['git','-C',str(repo),'rev-parse','--git-common-dir']).strip())
 common=(common if common.is_absolute() else repo/common).resolve(strict=True)
 for name in names:
  if not valid(name):continue
  p=wt/name
  try:
   identity=ordinary(p)
   if identity!=spec.get('identities',{}).get(name):held(name,'identity-changed-or-unconfirmed');continue
   commit=spec.get('commits',{}).get(name)
   if not isinstance(commit,str) or not re.fullmatch('[a-f0-9]{40}',commit):held(name,'ledger-owner-unconfirmed');continue
   if any(p==q or p in q.parents or q in p.parents or (public and q.name==name) for q in anchors()):held(name,'current-or-previous');continue
   if any(p==q or p in q.parents or q in p.parents for q in mounts):held(name,'running-or-stopped-container');continue
   gitroot=pathlib.Path(query(['git','-C',str(p),'rev-parse','--show-toplevel']).strip()).resolve(strict=True)
   shared=pathlib.Path(query(['git','-C',str(p),'rev-parse','--git-common-dir']).strip())
   shared=(shared if shared.is_absolute() else p/shared).resolve(strict=True)
   if gitroot!=p or shared!=common or query(['git','-C',str(p),'rev-parse','HEAD']).strip()!=commit:held(name,'git-owner-or-commit-unconfirmed');continue
   if any(os.path.lexists(p/x) for x in ['.cds-data','.cds-run-data']):held(name,'persistent-data');continue
   if query(['git','-C',str(p),'status','--porcelain','--untracked-files=normal','--ignored=matching']).strip():held(name,'modified-or-unknown-files');continue
   if ordinary(p)!=identity or anchors()!=current:held(name,'identity-or-references-changed');continue
   if spec.get('dryRun'):
    emit('CDS_RELEASE_RECLAIMABLE_WORKTREE',name);continue
   # Only supported Git removal. No --force, recursive fallback, global prune or data-volume operation.
   try:subprocess.run(['git','-C',str(repo),'worktree','remove',str(p)],check=True,timeout=30,stdout=subprocess.PIPE,stderr=subprocess.PIPE,pass_fds=(lock,))
   except Exception:
    emit('CDS_RELEASE_RECLAIM_FAILED_WORKTREE',name);continue
   emit('CDS_RELEASE_RECLAIMED_WORKTREE' if not os.path.lexists(p) else 'CDS_RELEASE_RECLAIM_FAILED_WORKTREE',name)
  except Exception:
   held(name,'native-query-or-removal-unconfirmed')
 for name in versions:
  if not valid(name):continue
  p=public/'.releases'/name
  journal=wt.parent/'static-proofs'/(name+'.deleting')
  try:
   commit=spec.get('commits',{}).get(name)
   identity=spec.get('versionIdentities',{}).get(name)
   if not isinstance(commit,str) or not re.fullmatch('[a-f0-9]{40}',commit) or not identity or (not os.path.lexists(wt.parent/'static-proofs'/(name+'.json')) and os.path.lexists(p)):
    raise ValueError('static-object-content-proof-unconfirmed')
   def check_static_live():
    ordinary(public);ordinary(public/'.releases')
    live=anchors()
    if live!=current:raise ValueError('static-references-changed')
    if any(p==q or p in q.parents or q in p.parents for q in live):raise ValueError('static-current-or-previous')
    if any(p==q or p in q.parents or q in p.parents for q in container_mounts()):raise ValueError('static-running-or-stopped-container')
   reclaim_static_artifact(p,wt.parent,spec.get('targetId'),name,commit,identity,spec.get('dryRun'),check_static_live,
    lambda stage:emit('CDS_RELEASE_STATIC_RECLAIM_STARTED' if stage=='started' else 'CDS_RELEASE_STATIC_DIRECTORY_REMOVED',name+'\t'+str(os.getpid())))
   emit('CDS_RELEASE_RECLAIMABLE_VERSION' if spec.get('dryRun') else 'CDS_RELEASE_RECLAIMED_VERSION',name)
  except Exception as error:
   reason=str(error) if isinstance(error,ValueError) else 'static-native-proof-or-removal-unconfirmed'
   emit('CDS_RELEASE_HELD_VERSION',name+'\t'+reason)
   if os.path.lexists(journal):emit('CDS_RELEASE_RECLAIM_FAILED_VERSION',name)

except Exception as error:
 reason=str(error) if isinstance(error,ValueError) else 'native-reference-query-failed'
 emit('CDS_RELEASE_QUERY_ERROR',reason)
 for name in names:
  if valid(name):held(name,reason)
 for name in versions:
  if valid(name):emit('CDS_RELEASE_HELD_VERSION',name+'\t'+reason)
finally:
 if before is not None:
  try:
   after=os.statvfs(wt)
   emit('CDS_RELEASE_FILESYSTEM_NET_AVAILABLE_CHANGE',str(after.f_bavail*after.f_frsize-before.f_bavail*before.f_frsize))
  except Exception:emit('CDS_RELEASE_QUERY_ERROR','filesystem-observation-unconfirmed')
