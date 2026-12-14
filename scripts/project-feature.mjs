// 本地单项目试点。只在已信任的 Git 仓库根目录运行，不执行候选代码。
// prepare <需求> <允许修改的文件...> → 保留回执，仅向编辑者提供 edit 目录。
// od-import <目录> <原回执摘要> → 在本机隔离的 OpenDesign 检查导入，不启动模型。
// opendesign <目录> <原回执摘要> → 启动一次改码并通过 verify 后输出补丁，回执目录见 stderr。
// 仅向可信隔离实例配置 OD_BASE_URL、OD_API_TOKEN，TMPDIR 必须位于允许导入的临时区。
// review <目录> <原回执摘要> > feature.patch → 人工审阅后在原分支 git apply。
// verify <目录> <原回执摘要> > feature.patch → 在基线快照中通过 tsc 后才输出同一份补丁。
// 这是限定输入输出的本地工具，进程与网络隔离仍由调用方负责。
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}
function git(args, options = {}) {
  const result = spawnSync('git', args, { maxBuffer: 8 * 1024 * 1024, ...options });
  check(result.status === 0 || (args[0] === 'diff' && result.status === 1),
    result.error?.message || result.stderr?.toString().trim() || 'Git 操作失败');
  return result.stdout;
}
const digest = data => createHash('sha256').update(data).digest('hex');
const head = () => git(['rev-parse', '--verify', 'HEAD']).toString().trim();
function validate(paths) {
  check(paths.length > 0 && paths.length <= 24 && new Set(paths).size === paths.length, '请选择 1 至 24 个不同文件');
  for (const path of paths) {
    check(/^prd-admin\/src\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:tsx?|css)$/.test(path),
      '试点仅支持 prd-admin/src 内的 TypeScript 和 CSS 文件');
    check(!git(['status', '--porcelain', '--untracked-files=all', '--', path]).length, '文件已有改动，请先处理 ' + path);
  }
}
function textFile(data) {
  check(data.length > 0 && data.length <= 512 * 1024 && !data.includes(0)
    && Buffer.from(data.toString('utf8')).equals(data), '只接受非空 UTF-8 源码，单文件最多 512 KiB');
  return data;
}
function put(root, path, data) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data, { flag: 'wx' });
}
function checkout(root, base, paths) {
  mkdirSync(root);
  for (const path of paths) {
    const entry = git(['ls-tree', base, '--', path]).toString();
    if (entry) {
      check(entry.startsWith('100644 blob '), '只支持普通源码文件');
      put(root, path, textFile(git(['show', base + ':' + path])));
    } else {
      check(!existsSync(path), '目标文件已存在');
      mkdirSync(dirname(join(root, path)), { recursive: true });
    }
  }
}
function collect(dir, dest, paths, prefix = '') {
  check(lstatSync(dir).isDirectory(), '工作区必须为真实目录');
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = prefix + entry.name;
    const file = join(dir, entry.name);
    if (entry.isDirectory() && paths.some(p => p.startsWith(path + '/'))) {
      collect(file, dest, paths, path + '/');
    } else {
      check(entry.isFile() && paths.includes(path), '拒绝范围外的文件或链接 ' + path);
      const info = lstatSync(file);
      check(info.nlink === 1 && info.size <= 512 * 1024, '文件过大或存在硬链接');
      put(dest, path, textFile(readFileSync(file)));
    }
  }
}
// 仅使用已安装的项目编译器。基线、补丁和临时文件均与开发目录分开，不运行候选脚本。
function verifyTypes(temp, base, patch) {
  const admin = resolve('prd-admin');
  const compiler = join(admin, 'node_modules/typescript/bin/tsc');
  check(existsSync(compiler), '请先在 prd-admin 安装锁定的依赖');
  const snapshot = join(temp, 'snapshot');
  mkdirSync(snapshot);
  const files = ['prd-admin/package.json', 'prd-admin/tsconfig.json', 'prd-admin/vite.config.ts', 'prd-admin/src'];
  const archive = git(['archive', '--format=tar', base, '--', ...files], { maxBuffer: 128 * 1024 * 1024 });
  const unpack = spawnSync('tar', ['-xf', '-'], { cwd: snapshot, input: archive });
  check(unpack.status === 0, unpack.error?.message || unpack.stderr?.toString().trim() || '基线解包失败');
  // 即使 TMPDIR 位于仓库内，也不能沿父目录找到开发者的 Git 索引。
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: temp };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  git(['apply', '--whitespace=error', '-'], { cwd: snapshot, input: patch, env });
  const cwd = join(snapshot, 'prd-admin');
  symlinkSync(join(admin, 'node_modules'), join(cwd, 'node_modules'), 'junction');
  const result = spawnSync(process.execPath, [compiler, '--noEmit', '--pretty', 'false'], {
    cwd, env, stdio: ['ignore', 2, 2], timeout: 180_000,
  });
  check(result.status === 0, result.error?.message || '候选代码未通过类型检查，未修改项目文件');
}

function readRequest(dir, receipt) {
  const raw = readFileSync(join(dir, 'request.json'));
  check(digest(raw) === receipt, '需求或修改范围已变化，请重新准备');
  const { base, paths, request } = JSON.parse(raw);
  check(base === head(), '项目版本已变化，请重新准备');
  validate(paths);
  return { raw, base, paths, request };
}

async function withOpenDesign(source, receipt, importOnly) {
  const { raw, base, paths, request } = readRequest(source, receipt);
  const { editWithOpenDesign } = await import('./project-opendesign.mjs');
  const attempt = join(source, 'opendesign-attempt.json');
  check(importOnly || !existsSync(attempt), '本次需求已提交，请核对原回执，不要重复启动');
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'map-od-'));
  console.error('OpenDesign 回执目录 ' + dir);
  // 始终从 Git 重新导出白名单，不向守护进程提供原仓库、未审阅的 edit 内容或依赖。
  checkout(join(dir, 'edit'), base, paths);
  put(dir, 'request.json', raw);
  const result = await editWithOpenDesign({
    dir, base, paths, request, importOnly,
    beforeSubmit: () => put(source, 'opendesign-attempt.json', JSON.stringify({ dir, base })),
  });
  if (importOnly) console.log(JSON.stringify({ ...result, dir, base, receipt }));
  else review(dir, receipt, true);
}

function review(dir, receipt, verify) {
  const { base, paths } = readRequest(dir, receipt);
  const temp = mkdtempSync(join(tmpdir(), 'map-review-'));
  try {
    checkout(join(temp, 'a'), base, paths);
    mkdirSync(join(temp, 'b'));
    collect(join(dir, 'edit'), join(temp, 'b'), paths);
    check(paths.every(path => existsSync(join(temp, 'b', path))), '请保留原文件并补齐新增文件');
    const patch = git(['diff', '--no-index', '--no-prefix', '--no-ext-diff', '--no-textconv', '--no-color', '--', 'a', 'b'], { cwd: temp });
    check(patch.length, '没有代码变化');
    git(['apply', '--check', '--whitespace=error', '-'], { input: patch });
    if (verify) {
      verifyTypes(temp, base, patch);
      check(head() === base, '校验期间项目版本已变化，请重新准备');
      validate(paths);
      console.error('类型检查通过，补丁 SHA-256 ' + digest(patch));
    }
    process.stdout.write(patch);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

try {
  const [command, arg, ...paths] = process.argv.slice(2);
  check(git(['rev-parse', '--show-prefix']).toString().trim() === '', '请在仓库根目录运行');
  if (command === 'prepare' && arg?.trim()) {
    validate(paths);
    const base = head();
    const dir = mkdtempSync(join(tmpdir(), 'map-feature-'));
    const raw = JSON.stringify({ base, request: arg, paths }, null, 2);
    try {
      checkout(join(dir, 'edit'), base, paths);
      put(dir, 'request.json', raw);
      console.log(JSON.stringify({ dir, base, receipt: digest(raw) }));
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  } else if ((command === 'opendesign' || command === 'od-import') && arg && paths.length === 1) {
    await withOpenDesign(resolve(arg), paths[0], command === 'od-import');
  } else if ((command === 'review' || command === 'verify') && arg && paths.length === 1) {
    review(resolve(arg), paths[0], command === 'verify');
  } else throw new Error('用法见脚本顶部说明');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
