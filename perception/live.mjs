#!/usr/bin/env node
// 独立进程。CDS 可随时重启或关闭，不参与采集时钟、判断或处置。
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { emptySnapshot, restoreSnapshot } from './analysis.mjs';
import { evidenceLog, mapReader, target } from './map.mjs';

async function commit(file, data) {
  const temp = file + '.' + randomUUID();
  try {
    const out = await open(temp, 'wx', 0o600);
    try {
      await out.writeFile(JSON.stringify(data));
      await out.sync();
    } finally {
      await out.close();
    }
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

async function run() {
  if (process.argv.length > 2) {
    if (process.argv.length !== 3 || process.argv[2] !== '--help') throw new Error('unsupported argument');
    console.log(`MAP 文学创作实时感知

在仓库根目录完成 pnpm -C cds build，然后独立运行 node perception/live.mjs。
进程只读指定的 MAP 测试分支，不需要 MAP 账号、CDS 密钥或模型凭据。请勿传入这类凭据。

必需的环境变量
  PERCEPTION_MAP_ORIGIN   CDS 核验的 MAP 测试预览 HTTPS 根地址，末尾不加斜杠
  PERCEPTION_MAP_BRANCH   同一条 CDS 分支的 ID，不能填主分支
  PERCEPTION_MAP_SHA      与运行接口、部署记录同时匹配的完整 40 位提交

原线路业务回执
  PERCEPTION_MAP_READ_TOKEN   仅在感知进程设置的单用途随机值，32 字节经小写十六进制编码。
在目标 MAP 测试分支给 MAP_PERCEPTION_READER_SHA256 配置该 64 字符串的 SHA-256 十六进制摘要。
不配置时只读目录汇总，无法确认业务恢复。不要将值写入命令行、仓库、浏览器或审计文件。
上次额度拒绝只提示核对额度。原模型实际生成、保存且同一线路两次复核通过后才能关闭预警。

默认将原子摘要和专项监测队列保存在 .cds/perception。独立部署时设置 PERCEPTION_STATE
指向 CDS 状态目录下的 perception 文件夹。只给感知进程写权限，每个目录只启动一个实例。
用系统所有者身份访问 /perception。没有新采样超过 30 秒会提示断流，历史回放需要单独选择。
本机审计见独立状态目录的 observations.ndjson 和 .1，各 8 MiB。按 requestId 查同一请求，
按 operationId 查重试。仅保留定量结果、格式和指纹，拒绝写入业务正文、凭据、上游任意消息。

常设探针由 CDS 独立读取感知摘要，页面关闭后仍会定向提醒系统所有者。独立部署时在 CDS
设置 CDS_PERCEPTION_TARGET 为同一分支 ID、@、完整提交拼接的值。外发仅复用已明确指定
收件人的 MAP 通知配置。预览自动绑定目标，通知只进该预览系统所有者收件箱，禁止外发。

CDS Self 源码预览可保留常规构建，只在目标分支的启动命令末尾以
node ../perception/self-preview.mjs 替代 node dist/index.js。
只对该分支配置目标和可选的专用读取凭据。预览须启用独立登录、CDS_PREVIEW_INSTANCE=1、CDS_STORAGE_MODE=json。
退出时发送 SIGTERM。回退时恢复原命令并移除相关分支设置和 MAP 端摘要，保留已有回执。`);
    return;
  }
  process.umask(0o077);
  const config = target(process.env);
  const [{ isPerceptionSnapshot }, { watcher }] = await Promise.all([
    import('../cds/dist/shared/perception.js'),
    import('./watch.mjs'),
  ]);
  const directory = process.env.PERCEPTION_STATE || fileURLToPath(new URL('../.cds/perception/', import.meta.url));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await realpath(directory);
  // Linux 抽象套接字仅作互斥锁。退出由内核释放，进程崩溃后不遗留占位文件。
  const lock = createServer((socket) => socket.destroy());
  const key = createHash('sha256').update(root).digest('hex').slice(0, 32);
  lock.listen(process.platform === 'linux' ? '\0map-perception-' + key : path.join(root, 'writer.sock'));
  await once(lock, 'listening');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  let worker;
  try {
    const file = path.join(root, 'live.json');
    const previous = await readFile(file, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    const prior = previous && restoreSnapshot(JSON.parse(previous), isPerceptionSnapshot);
    if (prior && !isPerceptionSnapshot(prior)) throw new Error('invalid state');
    const state =
      prior && prior.branch === config.branch && prior.revision === config.revision
        ? prior
        : emptySnapshot(config, Date.now());
    if (state.asOf > Date.now() + 8_000) throw new Error('clock');
    const save = async () => {
      state.asOf = Date.now();
      if (!isPerceptionSnapshot(state)) throw new Error('invalid snapshot');
      await commit(file, state);
    };
    if (state !== prior) await save();
    const filename = path.join(root, 'healing-' + config.revision + '.json');
    const reader = mapReader(config, { audit: evidenceLog(root), readerToken: process.env.PERCEPTION_MAP_READ_TOKEN });
    worker = watcher({ state, reader, filename, save });
    let last = state.serial;
    while (!controller.signal.aborted) {
      await worker.tick();
      for (const e of state.events.filter((e) => e.id > last).reverse()) {
        console.log(JSON.stringify({ revision: config.revision.slice(0, 8), ...e }));
      }
      last = state.serial;
      await delay(worker.delay(), undefined, { signal: controller.signal }).catch((error) => {
        if (!controller.signal.aborted) throw error;
      });
    }
  } finally {
    lock.close();
    await worker?.close();
  }
}

run().catch((error) => {
  console.error(
    error.code === 'EADDRINUSE'
      ? '此工作区已有感知进程。'
      : '感知进程启动或写入失败，请检查预览版本、运行配置和独立状态目录。',
  );
  process.exitCode = 1;
});
