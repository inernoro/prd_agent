import { CNB_IMAGE, CNB_REPOSITORY_SEGMENT, CNB_TOKEN, CNB_USERNAME, CNB_VERSION } from '../shared/registry-credentials.js';

/** Shared by the native pull worker and direct CLI probes. Only the intended Docker child inherits the anonymous file. */
export const REGISTRY_DOCKER_CONFIG = String.raw`
import base64,contextlib,json,os,re,signal,subprocess,tempfile,time

def validate_registry_auth(image,auth):
 match=re.fullmatch(r'${CNB_IMAGE.source}',image) if isinstance(image,str) else None
 if not match:raise ValueError('registry-scope-invalid')
 repo=match.group(1);parts=repo.split('/')
 if len(repo)>255 or parts[0]!='docker.cnb.cool' or len(parts)<3 or any(not re.fullmatch(r'${CNB_REPOSITORY_SEGMENT.source}',p) for p in parts[1:]):
  raise ValueError('registry-scope-invalid')
 if auth is None:return
 if not isinstance(auth,dict) or auth.get('repository')!=repo:raise ValueError('registry-scope-invalid')
 for key,pattern in (('username',r'${CNB_USERNAME.source}'),('token',r'${CNB_TOKEN.source}'),('version',r'${CNB_VERSION.source}')):
  if not isinstance(auth.get(key),str) or not re.fullmatch(pattern,auth[key]):
   raise ValueError('registry-credentials-invalid')

def private_registry_file():
 # No named credential file survives even an uncatchable worker termination.
 try:stream=os.fdopen(os.memfd_create('cds-docker'),'w+b')
 except (AttributeError,OSError):stream=tempfile.TemporaryFile(dir=registry_temp_dir())
 os.fchmod(stream.fileno(),0o600)
 return stream

def registry_temp_dir():
 return '/dev/shm' if os.path.isdir('/dev/shm') and os.access('/dev/shm',os.W_OK|os.X_OK) else None

@contextlib.contextmanager
def registry_docker_config(image,auth,daemon_info=None,stop_at=None):
 validate_registry_auth(image,auth)
 def interrupt(signum,frame):raise SystemExit(128+signum)
 with contextlib.ExitStack() as stack:
  for sig in (signal.SIGTERM,signal.SIGHUP):
   stack.callback(signal.signal,sig,signal.signal(sig,interrupt))
  folder=stack.enter_context(tempfile.TemporaryDirectory(prefix='cds-docker-',dir=registry_temp_dir()))
  os.chmod(folder,0o700)
  env={**os.environ,'DOCKER_CONFIG':folder}
  env.pop('DOCKER_AUTH_CONFIG',None)
  if daemon_info is not None:
   # An isolated config can change the default Docker context. Check the
   # actual daemon again before making any credential available to Docker.
   timeout=8 if stop_at is None else min(8,stop_at-time.monotonic())
   if timeout<=0:raise ValueError('registry-daemon-check-expired')
   probe=subprocess.run(['docker','info','--format','{{json .}}'],env=env,stdin=subprocess.DEVNULL,capture_output=True,timeout=timeout)
   observed=json.loads(probe.stdout) if probe.returncode==0 else None
   if not isinstance(observed,dict) or not daemon_info.get('ID') or any(observed.get(k)!=daemon_info.get(k) for k in ('ID','DockerRootDir')):
    raise ValueError('registry-daemon-identity-unconfirmed')
  config=stack.enter_context(private_registry_file())
  fd=config.fileno()
  # Even anonymous reads need a nonempty auths map to suppress automatic
  # discovery of the host's default Docker credential helper.
  entry={}
  if auth is not None:entry['auth']=base64.b64encode((auth['username']+':'+auth['token']).encode()).decode()
  config.write(json.dumps({'auths':{'docker.cnb.cool':entry}}).encode())
  config.flush();config.seek(0)
  filename=os.path.join(folder,'config.json')
  os.symlink('/proc/self/fd/'+str(fd),filename)
  if not os.path.samefile(filename,fd):raise ValueError('registry-config-unavailable')
  if stop_at is not None and time.monotonic()>=stop_at:raise ValueError('registry-check-expired')
  yield {'env':env,'pass_fds':(fd,)}
`;
