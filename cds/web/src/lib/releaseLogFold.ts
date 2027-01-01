/**
 * 发布日志的「终端还原」：把逐行追加的原始输出还原成终端里人看到的最后一屏。
 *
 * 为什么需要它：`docker compose pull` 这类命令在终端里靠「光标上移 N 行（ESC[nA）再重画」刷新进度。
 * SSH 把每次重画都按行吐出来，CDS 逐行追加，于是 18 行的进度画面每 0.2 秒变成 18 行新日志：
 * 线上一次发布 2.7 秒追加 500 行，全是同一屏的重画，正好把 500 行上限填满，连接、准备、索引检查这些
 * 真正有用的行被挤掉。
 *
 * 本文件是这件事的唯一判定源。服务端在追加时用同一套规则（交付说明 §3.1：落库前先还原，重画不占上限），
 * 前端对存量记录再还原一次，两边结果一致。
 *
 * 规则只有三条，都来自终端本身的语义，不猜内容：
 *   1. ESC[nA（光标上移 n 行）：上一屏的最后 n 行会被重画 → 从本步骤的已还原行里撤回 n 行；
 *   2. \r（回车不换行）：只留最后一段；
 *   3. 其余控制序列（颜色、光标显隐、ESC[0G）去掉，剩下空白的行丢弃。
 * 行首是转圈字符（⠋⠙⠹…）的是「还在进行」的行，标成 live，界面原地刷新它，不往下追加。
 */

export interface FoldLogInput {
  seq: number;
  at: string;
  level: string;
  message: string;
  phase?: string;
}

export type FoldedTone = 'error' | 'warn' | 'command' | 'ok' | 'plain';

export interface FoldedLine {
  /** 这一行最后一次被写入时的原始 seq（重画后是新帧的 seq） */
  seq: number;
  at: string;
  level: string;
  phase: string;
  text: string;
  tone: FoldedTone;
  /** 关键行：错误、被拦住、告警、证据文件。永远保留，单独列出 */
  key: boolean;
  /** 还在进行（转圈字符开头），下一帧会被替换 */
  live: boolean;
  /** 占着终端一行、但由界面画成进度条的行（`[+] Pulling 15/17`）。重画时要算进行数，展示时不出现 */
  hidden?: boolean;
}

export interface FoldedProgress {
  label: string;
  done: number;
  total: number;
}

export interface FoldedStep {
  id: string;
  lines: FoldedLine[];
  /** 本步骤原始行数（还原前） */
  rawCount: number;
  /** 被撤回的重画行数 */
  redraws: number;
  /** 本步骤最近一次 `[+] Pulling 15/17` 这类进度 */
  progress?: FoldedProgress;
  /** 进度条在正文里的位置：画在第几行之前（终端里最后一帧进度行所在的位置） */
  progressAt?: number;
  firstAt?: string;
  lastAt?: string;
}

export interface FoldedLog {
  steps: FoldedStep[];
  /** 全部关键行，按出现顺序 */
  keyLines: FoldedLine[];
  rawCount: number;
  redraws: number;
  /** 还原后的总行数 */
  lineCount: number;
}

// eslint-disable-next-line no-control-regex
const CURSOR_UP = /\u001b\[(\d*)A/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-Z\\-_]|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const SPINNER = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
const PROGRESS = /^\[\+\]\s*(Pulling|Building|Running|Pushing|Creating)\s+(\d+)\/(\d+)/i;
const KEY = /\[拦住\]|\[告警\]|evidence written|=blocked\b|\bERROR\b|exit=\d+|失败|拒绝|超时/i;
const PROGRESS_LABEL: Record<string, string> = { pulling: '拉取镜像', building: '构建镜像', running: '启动容器', pushing: '推送镜像', creating: '创建容器' };

/** 交给智能体的现场只带最后几行，完整输出另有链接。 */
export const lastLines = (rows: ReadonlyArray<{ message: string }>, count: number): string[] => rows.slice(-count).map((row) => row.message);

export function toneOf(level: string, text: string): FoldedTone {
  if (level === 'error') return 'error';
  if (level === 'warn' || /^\s*\[(拦住|告警)\]/.test(text)) return /\[拦住\]/.test(text) ? 'error' : 'warn';
  const t = text.trimStart();
  if (t.startsWith('$ ') || t.startsWith('# ')) return 'command';
  if (/^(\u2714|\u2713|OK\b|ok\b)/.test(t) || /(Started|Recreated|Pulled|200 OK|发布完成|健康检查通过|已生效|与登记一致|=pass\b)/.test(t)) return 'ok';
  return 'plain';
}

function cleanSegment(raw: string): string {
  const afterReturn = raw.includes('\r') ? raw.slice(raw.lastIndexOf('\r') + 1) : raw;
  return afterReturn.replace(CONTROL, '').replace(/\s+$/, '');
}

/**
 * 还原整份日志。`stepOrder` 给出步骤的展示顺序（来自 run.progress.steps），
 * 不在里面的 phase（例如 `error`）归到最后出现过的步骤之后。
 */
export function foldReleaseLogs(logs: ReadonlyArray<FoldLogInput>, stepOrder: ReadonlyArray<string> = []): FoldedLog {
  const byStep = new Map<string, FoldedStep>();
  const ensure = (id: string): FoldedStep => {
    let step = byStep.get(id);
    if (!step) { step = { id, lines: [], rawCount: 0, redraws: 0 }; byStep.set(id, step); }
    return step;
  };
  let lastPhase = stepOrder[0] ?? 'output';
  for (const log of logs) {
    const phase = log.phase && log.phase !== 'error' ? log.phase : (log.phase === 'error' ? lastPhase : lastPhase);
    lastPhase = phase;
    const step = ensure(phase);
    step.rawCount += 1;
    step.firstAt ??= log.at;
    step.lastAt = log.at;
    const message = String(log.message ?? '');
    let ups = 0;
    for (const match of message.matchAll(CURSOR_UP)) ups += Number(match[1] || 1);
    if (ups > 0) {
      const take = Math.min(ups, step.lines.length);
      // 只撤回非关键行：关键行一旦出现就留下（交付说明 §3.1「关键行永不丢」）
      let removed = 0;
      for (let i = step.lines.length - 1; i >= 0 && removed < take; i -= 1) {
        if (step.lines[i].key) continue;
        step.lines.splice(i, 1); removed += 1;
      }
      step.redraws += removed;
    }
    // 一条消息可能带多行（例如 stdout tail）：逐行还原
    const parts = message.split('\n');
    /* 失败时服务端把前面已经打印过的标准输出再拼进这条错误里（--- stdout(tail) ---）。那一段是过程，不是错误：
       按普通输出定颜色和关键行，只有脚本自己写了「[拦住]」之类的才算，否则满屏都是红字 */
    let level = log.level;
    for (const part of parts) {
      const text = cleanSegment(part);
      if (!text.trim()) continue;
      if (/^---\s*stdout\b/.test(text.trim())) level = 'info'; else if (/^---\s*stderr\b/.test(text.trim())) level = log.level;
      const progress = text.trim().match(PROGRESS);
      if (progress) {
        step.progress = { label: PROGRESS_LABEL[progress[1].toLowerCase()] ?? progress[1], done: Number(progress[2]), total: Number(progress[3]) };
        // 进度行由界面单独画成进度条，不进正文；但它在终端里占一行，下一帧的「上移 N 行」把它算在内
        step.lines.push({ seq: log.seq, at: log.at, level: log.level, phase, text: text.trim(), tone: 'plain', key: false, live: true, hidden: true });
        continue;
      }
      const trimmed = text.trimStart();
      const live = SPINNER.test(trimmed);
      const tone = toneOf(level, text);
      step.lines.push({ seq: log.seq, at: log.at, level, phase, text: live ? trimmed.slice(1).trimStart() : text, tone, key: level === 'error' || level === 'warn' || KEY.test(text), live });
    }
  }
  for (const step of byStep.values()) {
    const lastMarker = step.lines.map((line) => line.hidden).lastIndexOf(true);
    if (step.progress) step.progressAt = lastMarker < 0 ? undefined : step.lines.slice(0, lastMarker).filter((line) => !line.hidden).length;
    step.lines = step.lines.filter((line) => !line.hidden);
  }
  const order = [...stepOrder.filter((id) => byStep.has(id)), ...[...byStep.keys()].filter((id) => !stepOrder.includes(id))];
  const steps = order.map((id) => byStep.get(id)!);
  // 进度行在终端里最后会停在完成态：步骤结束后不再显示「还在进行」
  for (const step of steps) if (step !== steps.at(-1)) for (const line of step.lines) line.live = false;
  // 关键行按正文去重：失败时 stderr 的尾巴会把前面的 [拦住] 再吐一遍
  const seen = new Set<string>();
  const keyLines = steps.flatMap((step) => step.lines.filter((line) => line.key)).filter((line) => {
    const id = line.text.trim();
    if (seen.has(id)) return false;
    seen.add(id); return true;
  });
  return {
    steps,
    keyLines,
    rawCount: steps.reduce((sum, s) => sum + s.rawCount, 0),
    redraws: steps.reduce((sum, s) => sum + s.redraws, 0),
    lineCount: steps.reduce((sum, s) => sum + s.lines.length, 0),
  };
}

/** 一步的一句话总结：失败取最后一条关键行，否则取最后一条非 live 的正文 */
/** CDS 和执行器自己打的标记行：原文里照留，但不拿来当「这一步说了什么」 */
const MARKER = /^(cds-release-connect-ok|release_id=\S*|commit=\S*|mode=\S*|\{"mode":.*)$/;

export function summarizeStep(step: FoldedStep | undefined, failed: boolean): string {
  if (!step) return '';
  const pick = failed
    ? [...step.lines].reverse().find((l) => l.tone === 'error') ?? [...step.lines].reverse().find((l) => l.key)
    : [...step.lines].reverse().find((l) => !l.live && l.tone !== 'command' && !MARKER.test(l.text.trim())) ?? step.lines.find((l) => !MARKER.test(l.text.trim())) ?? step.lines.at(-1);
  return pick?.text.trim() ?? '';
}

/** 原文视图用：去掉控制字符，保留每一行（含重画），给复制、下载和搜索用 */
export function plainLine(message: string): string {
  return message.split('\n').map(cleanSegment).join('\n');
}

export function isRedrawLine(message: string): boolean {
  CURSOR_UP.lastIndex = 0;
  return CURSOR_UP.test(message);
}

/**
 * 原文视图用：每一行是否「被后面的重画盖掉了」。与 foldReleaseLogs 同一套规则（按步骤记屏幕行，
 * 遇到光标上移 n 行就把最近 n 行标成已覆盖）。没被盖掉的行连起来就是终端最后一屏。
 */
export function markSuperseded(logs: ReadonlyArray<FoldLogInput>): boolean[] {
  const out = logs.map(() => false);
  const screens = new Map<string, number[]>();
  let lastPhase = 'output';
  logs.forEach((log, index) => {
    const phase = log.phase && log.phase !== 'error' ? log.phase : lastPhase;
    lastPhase = phase;
    const screen = screens.get(phase) ?? [];
    screens.set(phase, screen);
    let ups = 0;
    for (const match of String(log.message ?? '').matchAll(CURSOR_UP)) ups += Number(match[1] || 1);
    for (let i = 0; i < ups && screen.length; i += 1) out[screen.pop()!] = true;
    const visibleRows = String(log.message ?? '').split('\n').filter((part) => cleanSegment(part).trim()).length;
    for (let i = 0; i < visibleRows; i += 1) screen.push(index);
  });
  return out;
}
