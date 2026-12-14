// 本地单项目试点。只在已信任的 Git 仓库根目录运行，不执行候选代码。
// prepare <需求> <允许修改的文件...> → 保留回执，仅向编辑者提供 edit 目录。
// review <目录> <原回执摘要> > feature.patch → 人工审阅后在原分支 git apply。
// 这是限定输入输出的本地工具，进程与网络隔离仍由调用方负责。
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
function review(dir, receipt) {
  const raw = readFileSync(join(dir, 'request.json'));
  check(digest(raw) === receipt, '需求或修改范围已变化，请重新准备');
  const { base, paths } = JSON.parse(raw);
  check(base === head(), '项目版本已变化，请重新准备');
  validate(paths);
  const temp = mkdtempSync(join(tmpdir(), 'map-review-'));
  try {
    checkout(join(temp, 'a'), base, paths);
    mkdirSync(join(temp, 'b'));
    collect(join(dir, 'edit'), join(temp, 'b'), paths);
    check(paths.every(path => existsSync(join(temp, 'b', path))), '请保留原文件并补齐新增文件');
    const patch = git(['diff', '--no-index', '--no-prefix', '--no-ext-diff', '--no-textconv', '--no-color', '--', 'a', 'b'], { cwd: temp });
    check(patch.length, '没有代码变化');
    git(['apply', '--check', '--whitespace=error', '-'], { input: patch });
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
  } else if (command === 'review' && arg && paths.length === 1) {
    review(resolve(arg), paths[0]);
  } else throw new Error('用法见脚本顶部的 prepare 和 review 说明');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
