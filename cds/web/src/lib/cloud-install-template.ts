/**
 * Optional, once per unprovisioned cloud image. Installation is anonymous.
 * A separate runtime task supplies the project key to cdscli, never to this script.
 */
export function cloudInstallTemplate(site: string): string {
  const { origin, protocol, hostname } = new URL(site);
  if (protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
    throw new Error('请从 HTTPS 站点复制云端安装模板。');
  }
  return `python3 -I - <<'CDS_INSTALL'
import hashlib, io, json, os, pathlib, tarfile, tempfile, urllib.request
site = ${JSON.stringify(origin)}
class SameSite(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None
client = urllib.request.build_opener(SameSite)
# Use the same public request profile as cdscli before it is installed.
client.addheaders = [('User-Agent', 'curl/8.5.0')]
def download(path):
    with client.open(site + path, timeout=60) as response:
        return response.read(32 * 1024 * 1024)
manifest = json.loads(download('/api/agent/setup.json?target=repository'))
pack = download('/api/skills/cds-pack/download')
if not pack or hashlib.sha256(pack).hexdigest() != manifest['skillUpdate']['sha256']:
    raise SystemExit('公共技能包未通过校验，原环境保持不变')
base = pathlib.Path.home() / '.agents' / 'skills'
base.mkdir(mode=0o700, parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(dir=base) as tmp:
    staging = pathlib.Path(tmp)
    total = 0
    with tarfile.open(fileobj=io.BytesIO(pack), mode='r:gz') as bundle:
        for item in bundle:
            if item.isdir():
                continue
            path = pathlib.PurePosixPath(item.name)
            total += item.size
            if (not item.isfile() or total > 128 * 1024 * 1024 or len(path.parts) < 3
                    or path.parts[0] != 'skills' or '..' in path.parts or chr(92) in item.name):
                raise SystemExit('归档结构异常，已停止安装')
            target = staging.joinpath(*path.parts[1:])
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with target.open('xb') as out:
                out.write(bundle.extractfile(item).read())
    names = manifest['installedSkills']
    if (not names or 'cds' not in names or set(names) != {x.name for x in staging.iterdir()}
            or not all((staging/name/'SKILL.md').is_file() for name in names)):
        raise SystemExit('公共技能不完整，已停止安装')
    for file in staging.rglob('*'):
        dest = base/file.relative_to(staging)
        root = base / file.relative_to(staging).parts[0]
        if root.exists() and not dest.exists():
            raise SystemExit('已安装的技能缺少文件，请使用公共技能更新流程，未覆盖')
        if dest.is_symlink() or (dest.exists() and (file.is_dir() != dest.is_dir()
                or (file.is_file() and dest.read_bytes() != file.read_bytes()))):
            raise SystemExit('用户已有不同版本，请使用公共技能更新流程，未覆盖')
    for name in names:
        if not (base/name).exists():
            (staging/name).rename(base/name)
print('公共技能已就绪。新任务中由 Agent 运行 cdscli setup-check。')
CDS_INSTALL`;
}
