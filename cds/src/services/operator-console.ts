// CDS 运维控制台 — 注册表
//
// 2026-05-28 用户反馈:不希望"前端 agent + SSH agent 之间反复 bounce"。
// 设计原则:任何"运维侧能修的问题",必须能在 CDS Dashboard 上一键自助修复。
// 杜绝"得开终端 SSH 上去改 nginx" 这种链路。
//
// 安全约束:
//   - 每个 op 必须 AI_ACCESS_KEY 或 cookie 鉴权
//   - 不接受任意 shell 字符串,只允许执行已注册 op
//   - 每个 op 标 danger 等级 (safe / sensitive / destructive)
//   - destructive 需要客户端显式 confirm token
//   - 所有 op 执行写 server-event-log,actor / args / result / output 全留痕

import { RESTORE_LOGS, restoreReleaseLogs } from './release-log-repair.js';
import type { IShellExecutor } from '../types.js';
import type { StateService } from './state.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import { PUBLISHED_INDEX, runIndexRequest } from './mongo-index-approval.js';

export type OperatorOpDanger = 'safe' | 'sensitive' | 'destructive';

export interface OperatorOpContext {
  shell: IShellExecutor;
  stateService: StateService;
  repoRoot: string;
  serverEventLogStore?: ServerEventLogSink | null;
  actor: string;
  /** 把日志写到 SSE stream(前端实时显示) */
  log: (level: 'info' | 'warning' | 'error', message: string) => void;
}

export interface OperatorOpDef {
  id: string;
  name: string;
  description: string;
  danger: OperatorOpDanger;
  /** safe 不需要,sensitive 需要 access key,destructive 需要 access key + confirmText */
  confirmText?: string;
  /** 估时秒数,UI 显示进度提示 */
  estimatedSeconds?: number;
  /** 服务端解析并固定审批目标；不得信任调用方携带的目标快照。 */
  prepareArgs?: (args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** 执行函数;throw 视为失败 */
  run: (ctx: OperatorOpContext, args?: Record<string, unknown>) => Promise<{ summary: string; details?: Record<string, unknown> }>;
}

class OperatorOpRegistry {
  private ops = new Map<string, OperatorOpDef>();

  register(op: OperatorOpDef): void {
    if (this.ops.has(op.id)) {
      // eslint-disable-next-line no-console
      console.warn(`[operator-console] op '${op.id}' 已存在,覆盖`);
    }
    this.ops.set(op.id, op);
  }

  get(id: string): OperatorOpDef | undefined {
    return this.ops.get(id);
  }

  list(): Array<Omit<OperatorOpDef, 'run' | 'prepareArgs'>> {
    return [...this.ops.values()].map(({ run: _r, prepareArgs: _p, ...rest }) => rest);
  }
}

export const operatorOpRegistry = new OperatorOpRegistry();

operatorOpRegistry.register({
  id: PUBLISHED_INDEX,
  name: 'MongoDB · 建立一条已发布的查询索引',
  description: '仅限系统所有者逐笔批准。会扫描目标集合，不更新业务文档，不设 TTL。',
  danger: 'destructive',
  run: (ctx, args) => runIndexRequest(ctx, ctx.actor, args),
});

operatorOpRegistry.register({
  id: RESTORE_LOGS,
  name: '从备份补回发布日志',
  danger: 'sensitive',
  description: '仅补齐终态发布记录丢失的日志前缀。请核对备份来源和摘要，不能覆盖现有内容或更改发布状态。',
  run: (ctx, args) => restoreReleaseLogs(ctx.stateService, args),
});

// ── 内置 ops ──────────────────────────────────────────────────────────

// Clip after execution: a trailing head/tail hides the actual command's exit status.
const hostProbes = {
  uptime: 'uptime',
  memory: 'free -h',
  disk: 'df -h /',
  load: 'cat /proc/loadavg',
  topProc: 'ps -eo pid,user,%cpu,%mem,comm --sort=-%cpu --no-headers',
  docker: 'docker ps --no-trunc --format "{{.Names}} | {{.Status}}"',
};
export const hostProbeNames = Object.keys(hostProbes) as (keyof typeof hostProbes)[];
export class HostStatsIncomplete extends Error {
  constructor(readonly samples: Record<string, string>) { super('主机资源采集不完整，请核实缺失的采样项。'); }
}

operatorOpRegistry.register({
  id: 'host.stats',
  name: '查看主机资源状态',
  description: '读取负载、内存、磁盘、进程和容器状态。只读，无副作用。',
  danger: 'safe',
  estimatedSeconds: 1,
  run: async ({ shell, log }) => {
    log('info', '采集主机资源...');
    const samples: Record<string, string> = {};
    const remaining = hostProbeNames.values();
    async function collect() {
      for (const name of remaining) {
        const cmd = hostProbes[name];
        try {
          // A foreground operator request on a legacy executor can still use its
          // regular operation lane. An isolated executor's rejection is final.
          const options = { timeout: 8000, executionLane: 'operation' as const };
          const r = shell.execBackgroundObservation
            ? await shell.execBackgroundObservation(cmd, options)
            : await shell.exec(cmd, options);
          const text = r.stdout.trim();
          if (r.exitCode !== 0 || (!text && (name !== 'docker' || r.stderr.trim()))) {
            log('warning', name + ': 采集失败');
            continue;
          }
          const lines = text.split('\n');
          samples[name] = name === 'disk' ? lines.at(-1)! :
            lines.slice(0, name === 'docker' ? 20 : name === 'topProc' ? 8 : 3).join('\n');
          log('info', name + ': 已采集');
        } catch {
          log('warning', name + ': 采集不可用');
        }
      }
    }
    await Promise.all([collect(), collect()]);
    if (Object.keys(samples).length !== hostProbeNames.length) throw new HostStatsIncomplete(samples);
    log('info', '采集完成');
    return { summary: '主机资源采集完成', details: samples };
  },
});

operatorOpRegistry.register({
  id: 'nginx.dump-config',
  name: '导出 nginx 完整运行配置',
  description: '在 cds_nginx 容器内运行 `nginx -T`,导出最终生效的所有 server / upstream / location 块。',
  danger: 'safe',
  estimatedSeconds: 2,
  run: async ({ shell, log }) => {
    log('info', '运行 docker exec cds_nginx nginx -T ...');
    const r = await shell.exec('docker exec cds_nginx nginx -T 2>&1', { timeout: 15_000 });
    const out = r.stdout || r.stderr || '';
    log('info', `配置长度: ${out.length} 字符,${out.split('\n').length} 行`);
    return { summary: `nginx 配置 dump 成功(${out.length} 字符)`, details: { config: out } };
  },
});

operatorOpRegistry.register({
  id: 'nginx.tail-error-log',
  name: '查看 nginx 最近 100 行 error log',
  description: '从 cds_nginx docker container 拉最近 100 行 stderr。用于诊断 50% 400 / upstream 错误。',
  danger: 'safe',
  estimatedSeconds: 2,
  run: async ({ shell, log }) => {
    log('info', '抓取 docker logs cds_nginx --tail 100 2>&1 | grep error ...');
    const r = await shell.exec(
      'docker logs cds_nginx --tail 200 2>&1 | grep -iE "error|warn|reset|prematurely|recv\\(\\)" | tail -100',
      { timeout: 10_000 },
    );
    const lines = (r.stdout || '').split('\n').filter(Boolean);
    log('info', `拿到 ${lines.length} 行错误`);
    return { summary: `nginx error log ${lines.length} 行`, details: { lines } };
  },
});

operatorOpRegistry.register({
  id: 'nginx.reload',
  name: '重载 nginx 配置(docker exec nginx -s reload)',
  description: '在 cds_nginx 容器里执行 nginx -t 校验后 nginx -s reload。不重启容器,不断连接,适合配置改后生效。',
  danger: 'sensitive',
  estimatedSeconds: 3,
  run: async ({ shell, log }) => {
    log('info', '先 nginx -t 校验配置...');
    const t = await shell.exec('docker exec cds_nginx nginx -t 2>&1', { timeout: 10_000 });
    if (t.exitCode !== 0) {
      const errOut = (t.stderr || t.stdout || '').trim();
      log('error', `nginx -t 校验失败,拒绝 reload: ${errOut.slice(0, 200)}`);
      throw new Error(`nginx -t 校验失败: ${errOut.slice(0, 500)}`);
    }
    log('info', 'nginx -t 通过,执行 nginx -s reload...');
    const r = await shell.exec('docker exec cds_nginx nginx -s reload 2>&1', { timeout: 15_000 });
    if (r.exitCode !== 0) {
      const errOut = (r.stderr || r.stdout || '').trim();
      log('error', `reload 失败: ${errOut.slice(0, 200)}`);
      throw new Error(`reload 失败: ${errOut.slice(0, 500)}`);
    }
    log('info', '✓ nginx -s reload 完成,在线连接不受影响');
    return { summary: 'nginx 配置已重载', details: { reloadOutput: r.stdout, validateOutput: t.stdout } };
  },
});

operatorOpRegistry.register({
  id: 'nginx.disable-upstream-keepalive',
  name: '禁用 cds_master upstream keepalive 池(根治 SSE 50% 400)',
  description: '从 nginx 配置里的 `upstream cds_master { ... keepalive N; ... }` 移除 keepalive 指令。' +
    '修复"nginx pool 复用 stale Node socket"问题。改完会调用 nginx -t + reload。',
  danger: 'sensitive',
  estimatedSeconds: 5,
  run: async ({ shell, log, repoRoot }) => {
    const path = `${repoRoot}/cds/nginx/cds-site.conf`;
    log('info', `读取 ${path}`);
    const read = await shell.exec(`cat ${path}`, { timeout: 5000 });
    if (read.exitCode !== 0) {
      throw new Error(`读不到 ${path}: ${(read.stderr || '').slice(0, 200)}`);
    }
    const content = read.stdout || '';
    if (!/upstream\s+cds_master\s*\{/.test(content)) {
      log('warning', 'cds-site.conf 没找到 upstream cds_master 块,无操作');
      return { summary: '无操作(配置里没有 cds_master upstream)', details: { content: content.slice(0, 500) } };
    }
    // 在 upstream cds_master { ... } 块里把 keepalive N; 行删掉
    const newContent = content.replace(
      /(upstream\s+cds_master\s*\{[^}]*?)\s*keepalive\s+\d+\s*;\s*\n/,
      '$1\n',
    );
    if (newContent === content) {
      log('info', 'upstream cds_master 里没有 keepalive 指令,无需改');
      return { summary: '无操作(没有 keepalive 指令需要删)', details: {} };
    }
    log('info', '写回 cds-site.conf(已去掉 keepalive 指令)');
    // 用 here-doc 安全写入(避免 shell escape 问题)
    const tmpPath = `/tmp/cds-site.conf.${Date.now()}`;
    // base64 编码再写,避免 special char
    const b64 = Buffer.from(newContent, 'utf-8').toString('base64');
    const w = await shell.exec(`echo '${b64}' | base64 -d > ${tmpPath} && mv ${tmpPath} ${path}`, { timeout: 5000 });
    if (w.exitCode !== 0) throw new Error(`写文件失败: ${(w.stderr || '').slice(0, 200)}`);
    log('info', '写入完成,执行 nginx -t + reload');
    const t = await shell.exec('docker exec cds_nginx nginx -t 2>&1', { timeout: 10_000 });
    if (t.exitCode !== 0) {
      // 回滚
      log('error', `nginx -t 失败,回滚配置`);
      const b64old = Buffer.from(content, 'utf-8').toString('base64');
      await shell.exec(`echo '${b64old}' | base64 -d > ${path}`, { timeout: 5000 });
      throw new Error(`nginx -t 失败,已回滚: ${(t.stdout || '').slice(0, 300)}`);
    }
    const r = await shell.exec('docker exec cds_nginx nginx -s reload 2>&1', { timeout: 15_000 });
    if (r.exitCode !== 0) throw new Error(`reload 失败: ${(r.stderr || '').slice(0, 200)}`);
    log('info', '✓ keepalive 已禁用 + nginx 已重载');
    return { summary: '已禁用 cds_master upstream keepalive 池 + nginx reload 成功', details: {} };
  },
});

operatorOpRegistry.register({
  id: 'cds.migrate-to-supervisor',
  name: '把 CDS 从 systemd 迁移到后台 supervisor 模式',
  description: '彻底脱离 systemd 服务:停 systemd 服务 + 关 enable + 启 cds-supervisor.sh 后台进程 + 写 crontab @reboot 让重启后自动起。' +
    '不再受任何 systemd 资源限制约束。运行时无需重启,迁移完成后下次 self-update 走 supervisor 自动重启路径。',
  danger: 'destructive',
  confirmText: '我确认这条 shell 命令会以 root 身份运行,我对后果负责',
  estimatedSeconds: 15,
  run: async ({ shell, log, repoRoot }) => {
    const supervisor = `${repoRoot}/cds/scripts/cds-supervisor.sh`;
    const marker = `${repoRoot}/cds/.cds-supervisor-mode`;
    log('info', `准备迁移 — supervisor 脚本: ${supervisor}`);

    // Codex review(PR #684, C1/P1 + C2/P2):本 handler 自己就跑在 cds-master 进程里。
    // 原实现第 1 步就 `systemctl stop cds-master.service` —— 那会在第 2 步启动 supervisor
    // 之前就把执行本 handler 的进程杀掉,留下"systemd 已停 + supervisor 没起"的死局。
    // 而且 supervisor 与 systemd master 抢同一端口,无法"先验证 supervisor 再停 systemd"。
    // 正确顺序:
    //   1. 写 .cds-supervisor-mode marker(让 exec_cds.sh 此后永不再走 systemd —— C2)
    //   2. 注册 crontab @reboot(无端口竞争,安全)
    //   3. 启动 supervisor(它会 crash-loop 重试绑定,systemd master 还占着端口时绑不上,
    //      待 systemd 停掉、端口释放后自动绑上 —— 利用 supervisor 自身的重启循环)
    //   4. **detached** 停 + disable systemd(setsid + 延迟,脱离本 handler 生命周期):
    //      停 cds-master 会杀掉本进程,所以必须放到后台、等 SSE 响应 flush 后再执行。
    // 完成后本 handler 立即返回(无法在停掉自己之后再验证,改由日志 + 后续访问验收)。

    // 1) marker —— 一旦写下,exec_cds.sh should_manage_with_systemd() 返回 false
    await shell.exec(`touch ${marker} 2>&1 || true`, { timeout: 3000 });
    log('info', `1/4 已写 supervisor-mode marker: ${marker}`);

    // 2) crontab @reboot(无竞争,先做)
    log('info', '2/4 注册 crontab @reboot 让机器重启后自动起...');
    const cronLine1 = `@reboot ${supervisor} master < /dev/null > /dev/null 2>&1 &`;
    const cronLine2 = `@reboot ${supervisor} forwarder < /dev/null > /dev/null 2>&1 &`;
    const cronExisting = await shell.exec('crontab -l 2>/dev/null || true', { timeout: 3000 });
    const cur = cronExisting.stdout || '';
    let next = cur;
    if (!cur.includes('cds-supervisor.sh master')) next += `\n${cronLine1}\n`;
    if (!cur.includes('cds-supervisor.sh forwarder')) next += `${cronLine2}\n`;
    if (next !== cur) {
      const tmp = `/tmp/cds-crontab.${Date.now()}`;
      const b64 = Buffer.from(next, 'utf-8').toString('base64');
      await shell.exec(`echo '${b64}' | base64 -d > ${tmp} && crontab ${tmp} && rm ${tmp}`, { timeout: 5000 });
      log('info', 'crontab 已更新');
    } else {
      log('info', 'crontab 已含 @reboot 行,跳过');
    }

    // 3) 启动 supervisor(setsid 脱离当前 shell)。此刻 systemd master 还占着端口,
    //    supervisor 的 node child 会 EADDRINUSE 退出 → 2s 后重试,待端口释放即绑上。
    log('info', '3/4 启动 supervisor master + forwarder(systemd 停掉前会先重试绑定)...');
    await shell.exec(
      `setsid ${supervisor} master < /dev/null > /dev/null 2>&1 &
       echo started_master`,
      { timeout: 5000 },
    );
    await shell.exec(
      `setsid ${supervisor} forwarder < /dev/null > /dev/null 2>&1 &
       echo started_forwarder`,
      { timeout: 5000 },
    );

    // 4) detached 停 + disable systemd —— 关键:停 cds-master 会杀掉本进程,所以放后台,
    //    sleep 2s 等本次 SSE 响应 flush 完,再停。停掉后端口释放,supervisor 立即接管。
    log('info', '4/4 已派发后台任务:2s 后停用 systemd 单元,supervisor 随即接管端口。');
    const detachedStop =
      'sleep 2; ' +
      'systemctl stop cds-master.service cds-forwarder.service; ' +
      'systemctl disable cds-master.service cds-forwarder.service';
    await shell.exec(
      `setsid sh -c ${JSON.stringify(detachedStop)} < /dev/null > /dev/null 2>&1 &
       echo dispatched_stop`,
      { timeout: 5000 },
    );

    return {
      summary: 'CDS 迁移到 supervisor 已派发:marker + crontab + supervisor 已就绪,' +
        'systemd 单元将在 2s 后后台停用,supervisor 随即接管。请稍后访问预览域名并查看 /var/log/cds/*.log 验收。',
      details: {
        supervisor,
        marker,
        cronInstalled: next !== cur,
        note: '本 handler 运行在 cds-master 内,停 systemd 会终止本进程,故停用动作走 detached 后台,无法在响应里回报最终状态。',
      },
    };
  },
});

operatorOpRegistry.register({
  id: 'shell.run',
  name: '执行任意 shell 命令(高危,需要二次确认)',
  description: '在 CDS host 上以 root 身份执行任意 shell 命令。**仅在已知具体目的时使用**。' +
    '完整 stdout/stderr/exitCode 流回客户端,全部写审计日志。',
  danger: 'destructive',
  confirmText: '我确认这条 shell 命令会以 root 身份运行,我对后果负责',
  estimatedSeconds: 5,
  run: async () => {
    // 占位:实际 run 由 router 层接管(需要拿 body.command),这里不会被调用
    throw new Error('shell.run 必须由 router 层 dispatch,不应直接走 op.run');
  },
});
