import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, Copy, ExternalLink, RefreshCw, Rocket, Server, Settings, TerminalSquare, Wrench } from 'lucide-react';
import { copyTextToClipboard } from '@/lib/clipboard';
import { isTransitioning, overviewCopy } from '@/lib/overview-state';

/**
 * 分支总览（2026-09-01 重排）。
 *
 * 上一版是八个等重方块 + 每个服务一张大卡重复同一组数字：一屏里四个方块显示 0，
 * 下面五张卡把那四个数再铺一遍，用户得自己读完再算出结论。用户的原话是
 * 「可视化太小，不是字就是线，既不好看，也不够直观」。
 *
 * 这一版的判断顺序是「先结论、再证据、最后原始数字」，每块指标都做成真图形：
 *   - 分段健康环：唯一有真实上限的量（几个服务就绪），每段是一个服务，红一段就知道是谁
 *   - CPU / 内存堆叠面积图：一张图同时回答「总共多少」和「谁占的」，图例即当前值表
 *   - 网络双向面积图：收在上、发在下，共用一根基线
 *   - 部署耗时柱状图：柱高=耗时，虚线=中位，红柱=失败，趋势由柱子自己说
 *
 * 配色走 --series-1..5（见 index.css），不复用语义四色 ok/warn/bad/info——
 * 那四档是保留的状态色，拿来当「第 4 个服务」会跟「警告」撞成同一个红。
 */

/**
 * per service+metric 的序列。长度与窗口都由服务端 series 端点决定。
 *
 * 2026-09-02 起前端不再自己往尾巴上追加实时点：铺底用的是服务端的桶（每桶数十秒），
 * 而实时点是 5 秒一个，两种粒度混进同一个按下标等距绘制的数组，X 轴就开始说谎，
 * 且抽屉开得越久越离谱。现在整条数组每次由服务端重算，一条轴只有一个口径。
 */
export interface MetricSeries {
  cpu: number[];        // %
  mem: number[];        // % of limit
  /** 绝对占用字节。百分比在没配 mem_limit 的机器上恒等于 0（除数是宿主机总量），读不出信息。 */
  memBytes: number[];
  rxRate: number[];     // bytes/sec
  txRate: number[];     // bytes/sec
  /** 块设备读写速率。docker stats 一直在返回，采集器此前丢弃（2026-09-02 补采）。 */
  readRate: number[];
  writeRate: number[];
  /**
   * 真有样本的桶数（服务端给 null 的不算）。
   *
   * 值里的 null 被映射成 0 才能参与堆叠，映射之后就分不出「没数据」和「用量为 0」了。
   * 骨架屏要如实说「已经攒了几帧」，所以在丢失这个信息之前先数一遍。
   */
  filled: number;
  /**
   * 每个桶「有没有真样本」。**几何只在这些桶上画**，其余留空。
   *
   * 2026-09-02 真人验收：图上出现「掉到 0 又冲上去」的深谷，而那一刻没有任何服务
   * 空闲过——谷底是一个没采到样本的桶被映射成 0 画出来的。Netdata 从不画自己没有的
   * 值：缺口就是缺口，线在那里断开。这个数组就是断点的依据；`filled` 是它的计数。
   */
  present: boolean[];
  /**
   * 每个桶「速率算不算得出来」。**与 present 是两回事**：一个桶可以有 CPU 样本
   * （present 为真）却没有速率——首帧、同名重建后的第一帧、断档后的第一帧都没有
   * 可减的前一点。用 present 去画吞吐图，那几帧会被当成「测到了 0」，图上多出一次
   * 凭空的掉零（Codex P2，核对属实）。
   */
  ratePresent: boolean[];
}

/**
 * 把服务端序列转成组件用的形状。
 *
 * 抽屉一打开就有完整曲线，不必干等攒点；关掉再打开也接得上，因为点存在服务端。
 * 速率已由服务端算好（累计差 / 间隔），前端不再从累计字节自己算。
 */
export function seedMetricSeries(points: Array<{
  cpuPercent: number | null; memUsedBytes: number | null; rxRate: number | null; txRate: number | null;
  readRate?: number | null; writeRate?: number | null;
}>): MetricSeries {
  // 服务端已按 points 上限分桶，这里不再二次截断——截断会让不同容器的数组长度
  // 在边界上错开，正是「黑色缺口」那个缺陷的成因。
  const tail = points;
  // null = 那一段这个容器没有样本（没起来 / 已停 / 断档）。堆叠图里它的贡献就是 0，
  // 于是那一段的色带自然收没——这正是「服务挂了」在图上该有的样子。
  const v = (x: number | null): number => (x == null ? 0 : x);
  return {
    cpu: tail.map((p) => v(p.cpuPercent)),
    mem: tail.map(() => 0),
    memBytes: tail.map((p) => v(p.memUsedBytes)),
    rxRate: tail.map((p) => v(p.rxRate)),
    txRate: tail.map((p) => v(p.txRate)),
    readRate: tail.map((p) => v(p.readRate ?? null)),
    writeRate: tail.map((p) => v(p.writeRate ?? null)),
    filled: tail.filter((p) => p.cpuPercent != null).length,
    // 服务端整桶给 null（同一个桶里各字段要么全有要么全无），所以一个掩码够用。
    present: tail.map((p) => p.cpuPercent != null),
    // 速率单独一份掩码：有样本 ≠ 算得出速率。
    ratePresent: tail.map((p) => p.rxRate != null || p.txRate != null
      || (p.readRate ?? null) != null || (p.writeRate ?? null) != null),
  };
}

/**
 * 系列色按固定次序赋值，**不循环**（dataviz 硬约束：第 9 个系列不许生成新色）。
 * 超过 5 个服务时，占用最小的那些合并成一条「其他」，用中性色。
 */
const SERIES_SLOTS = 5;
const seriesColor = (i: number): string => `hsl(var(--series-${i + 1}))`;
/**
 * 「其他 N 个」的颜色。
 *
 * 原来用 --hairline-strong，那是描边色，在深色底上明度够高、面积一大就成了图里
 * 最抢眼的一块死灰，读起来像阴影不像数据。它是尾部聚合、天然是背景，必须退下去：
 * 用去饱和的 muted-foreground 低透明度，明确比任何一个具名服务弱一档。
 */
const OTHER_COLOR = 'hsl(var(--muted-foreground) / 0.3)';

/** 堆叠段之间的留白（px）。dataviz：分隔靠表面色的缝，不靠给每段描边。 */
const STACK_GAP = 1.2;

export interface OverviewService {
  profileId: string;
  containerName: string;
  status: string;
}

export interface OverviewEntry {
  name: string;
  url: string;
  subdomain?: string;
  primary?: boolean;
}

export interface OverviewDeployment {
  key: string;
  kind: string;
  status: 'running' | 'success' | 'error';
  commitSha?: string;
  startedAt: number;
  finishedAt?: number;
}

// ── 几何小工具 ────────────────────────────────────────────────────────────

const VB_W = 1000;

export function presentRuns(present: boolean[]): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let start = -1;
  for (let i = 0; i < present.length; i += 1) {
    if (present[i]) { if (start < 0) start = i; }
    else if (start >= 0) { runs.push([start, i - 1]); start = -1; }
  }
  if (start >= 0) runs.push([start, present.length - 1]);
  return runs;
}

/**
 * Fritsch–Carlson 保形三次贝塞尔曲线（与 D3 curveMonotoneX / Grafana 同款）：
 * 保证任意单调区间绝不过冲、绝不跌破 0 或穿过相邻堆叠层，彻底消除折纸尖角。
 * 返回不含起点 M 的后续 C 指令串（调用方自行拼 M 或 L 起点）。
 */
function monotoneTangents(xs: number[], ys: number[]): number[] {
  const n = xs.length;
  if (n < 2) return new Array<number>(n).fill(0);
  const dx: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const dxi = xs[i + 1] - xs[i];
    dx.push(dxi);
    m.push(Math.abs(dxi) < 1e-6 ? 0 : (ys[i + 1] - ys[i]) / dxi);
  }
  const c1: number[] = new Array<number>(n).fill(0);
  c1[0] = m[0];
  c1[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i += 1) {
    const m0 = m[i - 1];
    const m1 = m[i];
    if (m0 * m1 <= 0) {
      c1[i] = 0;
    } else {
      const d0 = dx[i - 1];
      const d1 = dx[i];
      const common = d0 + d1;
      c1[i] = (3 * common) / ((common + d1) / m0 + (common + d0) / m1);
    }
  }
  // Fritsch–Carlson 半径约束（alpha^2 + beta^2 <= 9），防止陡峰附近轻微回摆
  for (let i = 0; i < n - 1; i += 1) {
    if (Math.abs(m[i]) < 1e-9) {
      c1[i] = 0;
      c1[i + 1] = 0;
    } else {
      const a = c1[i] / m[i];
      const b = c1[i + 1] / m[i];
      const h2 = a * a + b * b;
      if (h2 > 9) {
        const t = 3 / Math.sqrt(h2);
        c1[i] = t * a * m[i];
        c1[i + 1] = t * b * m[i];
      }
    }
  }
  return c1;
}

function monotoneCubicCommands(xs: number[], ys: number[]): string {
  const n = xs.length;
  if (n < 2) return '';
  const c1 = monotoneTangents(xs, ys);
  const segs: string[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const step = (xs[i + 1] - xs[i]) / 3;
    const cx1 = xs[i] + step;
    const cy1 = ys[i] + c1[i] * step;
    const cx2 = xs[i + 1] - step;
    const cy2 = ys[i + 1] - c1[i + 1] * step;
    segs.push(`C${cx1.toFixed(1)},${cy1.toFixed(1)} ${cx2.toFixed(1)},${cy2.toFixed(1)} ${xs[i + 1].toFixed(1)},${ys[i + 1].toFixed(1)}`);
  }
  return segs.join(' ');
}

interface StackedBezierSeg {
  x0: number;
  cx1: number;
  cx2: number;
  x3: number;
  yt: [number, number, number, number];
  yb: [number, number, number, number];
}

/**
 * 逐层单调三次插值并在 Bernstein 控制点空间累加堆叠。
 *
 * 直接对累加后的上沿/下沿各自独立做单调插值时，若上层跌至 0 而下层上升（如 [[10,17,30],[7,0,0]]），
 * 上下边界切线不同会导致三次曲线交叉、画出倒置伪色带（Codex P2）。
 * 对每层的非负厚度序列单独求 Fritsch–Carlson 控制点（4 个控制点均 >= 0）后再逐层累加，
 * 并让回程底边严格复用反转控制点 (P3, P2, P1, P0)，由 Bernstein 基函数非负性可保证
 * 任意 t in [0,1] 恒有 yTop(t) <= yBottom(t)，厚度为 0 的区间严格退化为零面积重合曲线。
 */
function buildStackedRunSegments(
  values: number[][],
  s: number,
  e: number,
  x: (i: number) => number,
  y: (v: number) => number,
  last: number,
): StackedBezierSeg[][] {
  const len = e - s + 1;
  const xs = Array.from({ length: len }, (_, k) => x(s + k));
  const cumCtrl: Array<[number, number, number, number]> = Array.from(
    { length: len - 1 },
    () => [0, 0, 0, 0],
  );
  return values.map((row, band) => {
    const deltas = Array.from({ length: len }, (_, k) => Math.max(0, row[s + k] ?? 0));
    const slopes = monotoneTangents(xs, deltas);
    const segs: StackedBezierSeg[] = [];
    for (let k = 0; k < len - 1; k += 1) {
      const step = (xs[k + 1] - xs[k]) / 3;
      const d: [number, number, number, number] = [
        deltas[k],
        Math.max(0, deltas[k] + slopes[k] * step),
        Math.max(0, deltas[k + 1] - slopes[k + 1] * step),
        deltas[k + 1],
      ];
      const prev = cumCtrl[k];
      const next: [number, number, number, number] = [
        prev[0] + d[0],
        prev[1] + d[1],
        prev[2] + d[2],
        prev[3] + d[3],
      ];
      cumCtrl[k] = next;
      const yb: [number, number, number, number] = [y(prev[0]), y(prev[1]), y(prev[2]), y(prev[3])];
      const yt = [0, 1, 2, 3].map((m) => {
        const rawTop = y(next[m]);
        const span = Math.max(0, yb[m] - rawTop);
        if (band === last) return rawTop;
        return span <= STACK_GAP + 0.6
          ? Math.min(yb[m], rawTop + span * 0.35)
          : Math.min(yb[m], rawTop + STACK_GAP);
      }) as [number, number, number, number];
      segs.push({
        x0: xs[k],
        cx1: xs[k] + step,
        cx2: xs[k + 1] - step,
        x3: xs[k + 1],
        yt,
        yb,
      });
    }
    return segs;
  });
}

export function stackAreas(values: number[][], present: boolean[], max: number, h: number): string[] {
  /**
   * 只取各条序列的**最短**长度，且逐点 ?? 0 兜底。
   *
   * 这是 2026-09-01 那个「图上有黑色缺口」的回归护栏：原来取 values[0].length，
   * 短的那条读到 undefined，cum 累加成 NaN，SVG 路径带 NaN 坐标就整段不画。
   * 对齐本该由服务端保证（共享时间轴 + null 填缺），这里是第二道闸——
   * 万一哪天上游又回到不等长，宁可少画右边一小截，也不能吐出 NaN 路径。
   */
  const n = values.length === 0 ? 0 : Math.min(...values.map((row) => row.length));
  if (n < 2 || max <= 0) return values.map(() => '');
  const x = (i: number): number => (i / (n - 1)) * VB_W;
  const y = (v: number): number => h - Math.min(1, v / max) * h;
  /** 单桶孤岛的半宽：一个点画不出面积，给它一个桶宽的方块，否则它等于不存在。 */
  const half = VB_W / (n - 1) / 2;
  const mask = present.length === n ? present : new Array<boolean>(n).fill(true);
  const runs = presentRuns(mask);
  const cum = new Array<number>(n).fill(0);
  const last = values.length - 1;
  const subpathsByBand: string[][] = values.map(() => []);

  for (const [s, e] of runs) {
    if (s === e) {
      const i = s;
      const x0 = Math.max(0, x(s) - half);
      const x1 = Math.min(VB_W, x(s) + half);
      values.forEach((row, band) => {
        const yBottom = y(cum[i]);
        cum[i] += row[i] ?? 0;
        const rawTop = y(cum[i]);
        const span = Math.max(0, yBottom - rawTop);
        const yTop = band === last
          ? rawTop
          : span <= STACK_GAP + 0.6
            ? Math.min(yBottom, rawTop + span * 0.35)
            : Math.min(yBottom, rawTop + STACK_GAP);
        subpathsByBand[band].push(
          `M${x0.toFixed(1)},${yTop.toFixed(1)} L${x1.toFixed(1)},${yTop.toFixed(1)} L${x1.toFixed(1)},${yBottom.toFixed(1)} L${x0.toFixed(1)},${yBottom.toFixed(1)} Z`,
        );
      });
    } else {
      const bandSegs = buildStackedRunSegments(values, s, e, x, y, last);
      bandSegs.forEach((segs, band) => {
        const first = segs[0];
        const endSeg = segs[segs.length - 1];
        const topCmds = segs.map(
          (g) => `C${g.cx1.toFixed(1)},${g.yt[1].toFixed(1)} ${g.cx2.toFixed(1)},${g.yt[2].toFixed(1)} ${g.x3.toFixed(1)},${g.yt[3].toFixed(1)}`,
        );
        const botCmds: string[] = [];
        for (let k = segs.length - 1; k >= 0; k -= 1) {
          const g = segs[k];
          botCmds.push(`C${g.cx2.toFixed(1)},${g.yb[2].toFixed(1)} ${g.cx1.toFixed(1)},${g.yb[1].toFixed(1)} ${g.x0.toFixed(1)},${g.yb[0].toFixed(1)}`);
        }
        subpathsByBand[band].push(
          `M${first.x0.toFixed(1)},${first.yt[0].toFixed(1)} ${topCmds.join(' ')} L${endSeg.x3.toFixed(1)},${endSeg.yb[3].toFixed(1)} ${botCmds.join(' ')} Z`,
        );
      });
    }
  }
  return subpathsByBand.map((parts) => parts.join(' '));
}

/** 每层顶边的高亮细色带（纯 fill 几何，不用 stroke，在 preserveAspectRatio="none" 下也不会横向拉伸变形）。 */
function stackTopRibbons(values: number[][], present: boolean[], max: number, h: number, thickness = 1.6): string[] {
  const n = values.length === 0 ? 0 : Math.min(...values.map((row) => row.length));
  if (n < 2 || max <= 0) return values.map(() => '');
  const x = (i: number): number => (i / (n - 1)) * VB_W;
  const y = (v: number): number => h - Math.min(1, v / max) * h;
  const half = VB_W / (n - 1) / 2;
  const mask = present.length === n ? present : new Array<boolean>(n).fill(true);
  const runs = presentRuns(mask);
  const last = values.length - 1;
  const subpathsByBand: string[][] = values.map(() => []);
  const hasSignal = values.map((row) => row.some((v, i) => mask[i] && (v ?? 0) > max * 0.004));

  for (const [s, e] of runs) {
    if (s === e) {
      let cum = 0;
      const x0 = Math.max(0, x(s) - half);
      const x1 = Math.min(VB_W, x(s) + half);
      values.forEach((row, band) => {
        const yBottom = y(cum);
        cum += Math.max(0, row[s] ?? 0);
        const rawTop = y(cum);
        const span = Math.max(0, yBottom - rawTop);
        const yt = band === last
          ? rawTop
          : span <= STACK_GAP + 0.6
            ? Math.min(yBottom, rawTop + span * 0.35)
            : Math.min(yBottom, rawTop + STACK_GAP);
        const low = Math.min(yBottom, yt + thickness);
        subpathsByBand[band].push(
          `M${x0.toFixed(1)},${yt.toFixed(1)} L${x1.toFixed(1)},${yt.toFixed(1)} L${x1.toFixed(1)},${low.toFixed(1)} L${x0.toFixed(1)},${low.toFixed(1)} Z`,
        );
      });
    } else {
      const bandSegs = buildStackedRunSegments(values, s, e, x, y, last);
      bandSegs.forEach((segs, band) => {
        const first = segs[0];
        const endSeg = segs[segs.length - 1];
        const topCmds = segs.map(
          (g) => `C${g.cx1.toFixed(1)},${g.yt[1].toFixed(1)} ${g.cx2.toFixed(1)},${g.yt[2].toFixed(1)} ${g.x3.toFixed(1)},${g.yt[3].toFixed(1)}`,
        );
        const lowCmds: string[] = [];
        for (let k = segs.length - 1; k >= 0; k -= 1) {
          const g = segs[k];
          const l0 = Math.min(g.yb[0], g.yt[0] + thickness);
          const l1 = Math.min(g.yb[1], g.yt[1] + thickness);
          const l2 = Math.min(g.yb[2], g.yt[2] + thickness);
          lowCmds.push(`C${g.cx2.toFixed(1)},${l2.toFixed(1)} ${g.cx1.toFixed(1)},${l1.toFixed(1)} ${g.x0.toFixed(1)},${l0.toFixed(1)}`);
        }
        const endLow = Math.min(endSeg.yb[3], endSeg.yt[3] + thickness);
        subpathsByBand[band].push(
          `M${first.x0.toFixed(1)},${first.yt[0].toFixed(1)} ${topCmds.join(' ')} L${endSeg.x3.toFixed(1)},${endLow.toFixed(1)} ${lowCmds.join(' ')} Z`,
        );
      });
    }
  }
  return subpathsByBand.map((parts, band) => (hasSignal[band] ? parts.join(' ') : ''));
}

export function areaPath(vals: number[], present: boolean[], max: number, h: number): string {
  const n = vals.length;
  if (n < 2 || max <= 0) return '';
  const x = (i: number): number => (i / (n - 1)) * VB_W;
  const y = (v: number): number => h - Math.min(1, v / max) * h;
  const half = VB_W / (n - 1) / 2;
  const mask = present.length === n ? present : new Array<boolean>(n).fill(true);
  return presentRuns(mask).map(([s, e]) => {
    if (s === e) {
      const x0 = Math.max(0, x(s) - half);
      const x1 = Math.min(VB_W, x(s) + half);
      const y0 = y(vals[s]);
      return `M${x0.toFixed(1)},${y0.toFixed(1)} L${x1.toFixed(1)},${y0.toFixed(1)} L${x1.toFixed(1)},${h} L${x0.toFixed(1)},${h} Z`;
    }
    const xs = Array.from({ length: e - s + 1 }, (_, k) => x(s + k));
    const ys = xs.map((_, k) => y(vals[s + k]));
    return `M${xs[0].toFixed(1)},${ys[0].toFixed(1)} ${monotoneCubicCommands(xs, ys)} L${xs[xs.length - 1].toFixed(1)},${h} L${xs[0].toFixed(1)},${h} Z`;
  }).join(' ');
}

/**
 * 「现在是多少」——取**最后一个真有样本的桶**，不是数组的最后一格。
 *
 * 为了参与堆叠，`seedMetricSeries` 把 null 映射成了 0，所以数组末格常常是一个
 * 「没采到」的空桶。直接读它，就会在最显眼的位置端出一个凭空的 0。
 *
 * 这件事我修过三次才修全：先是每服务的当前值，再是尾部聚合，最后是吞吐的读数与
 * 大数——**同一个错法散在三处，只改了一处**。所以这里收成一个函数，三处共用；
 * 守卫也从「某一行不许出现 at(-1)」改成「整个文件的当前值位置都不许出现」。
 */
function latestPresent(values: number[], mask: boolean[] | undefined): number | undefined {
  for (let i = values.length - 1; i >= 0; i -= 1) {
    if (mask?.[i] ?? true) return values[i];
  }
  return undefined;
}

/** 生成多刻度真实钟点数组（始终锚定首尾真实时刻，中间均分刻度，避免 30 分钟横轴空无一物）。 */
function buildClockTicks(startMs: number, endMs: number, fmt: (ts: number) => string, count = 6): string[] {
  if (!(endMs > startMs) || count <= 2) return [fmt(startMs), fmt(endMs)];
  const labels: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const ts = Math.round(startMs + ((endMs - startMs) * i) / (count - 1));
    labels.push(fmt(ts));
  }
  // 极短窗口若出现相邻同分钟重复，退回首尾双刻度避免 React key 碰撞与刻度拥挤
  const unique = new Set(labels);
  return unique.size === labels.length ? labels : [fmt(startMs), fmt(endMs)];
}
/** 两位时分。轴的两端与中间网格标真实钟点，比「N 分钟前 / 现在」准，也不用读的人换算。 */
function clockLabel(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatBytesShort(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
}

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

/**
 * 已运行时长。不满 1 分钟按秒计：刚部署完的分支顶着一个大大的「0 分钟」，读起来像故障
 * （2026-09-16 用户截图里正是这一幕）；秒数每秒跳，数字用等宽 + tabular-nums 免得抖。
 */
export function formatUptime(fromIso: string, now: number): string {
  const ms = now - new Date(fromIso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 60_000) return `${Math.floor(ms / 1000)} 秒`;
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时 ${mins % 60} 分`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

/** 「N 前部署」：不满 1 分钟写「刚刚部署」，不写「0 分钟前部署」。 */
export function formatDeployedAgo(fromIso: string, now: number): string {
  const ms = now - new Date(fromIso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '部署时间未知';
  if (ms < 60_000) return '刚刚部署';
  return `${formatUptime(fromIso, now)}前部署`;
}

/** 曲线「有参考价值」的门槛：就绪不满这个时长时，图里明说正在积累，左侧空白不是掉线。 */
export const ACCUMULATING_MS = 5 * 60_000;

// ── 分段健康环 ────────────────────────────────────────────────────────────

/**
 * 出图前的骨架，不是空盒子。
 *
 * 真人验收问「第一屏是不是空白」——原先这里是一个虚线空框写「正在读取指标历史…」，
 * 那就是空白等待（CLAUDE.md §6：静止反馈超过 2 秒即缺陷）。
 * artifact-is-experience 要的是「产物形状的骨架」而不是通用 spinner：所以这里画的是
 * 一张真图的骨架——同样的外壳、同样的坐标轴、一条呼吸着的占位色带——外加一句
 * **诚实的**进度（已经攒了几帧、还要等多久），不编造百分比。
 */
/**
 * 当前读数清单：没有曲线可画时，把手上已有的实时快照端出来。
 *
 * 曲线出不来有两种原因（历史端点挂了 / 历史还在攒），但对看的人来说是同一件事：
 * 「这一刻各服务吃多少」。所以两种情况共用这一块，只有副标题不同。
 */
function LiveReadings({
  services, liveStats, subtitle,
}: {
  services: OverviewService[];
  liveStats: Record<string, { cpuPercent: number; memUsedBytes: number }>;
  subtitle: string;
}): JSX.Element {
  return (
    <section className="rounded-xl border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 py-3">
      <h4 className="mb-2 text-sm font-bold text-foreground">当前读数<span className="ml-2 text-[0.8125rem] font-normal text-muted-foreground">{subtitle}</span></h4>
      <ul className="flex flex-col gap-1.5">
        {services.filter((sv) => liveStats[sv.profileId]).map((sv) => {
          const l = liveStats[sv.profileId];
          return (
            <li key={sv.profileId} className="flex items-baseline gap-2">
              <span className="min-w-0 flex-1 break-all font-mono text-[0.8125rem] text-muted-foreground">{sv.profileId}</span>
              <span className="shrink-0 font-mono text-[0.92rem] font-bold tabular-nums text-foreground">{l.cpuPercent.toFixed(2)}<span className="text-[0.75rem] font-medium text-muted-foreground">%</span></span>
              <span className="w-24 shrink-0 text-right font-mono text-[0.92rem] font-bold tabular-nums text-foreground">{formatBytesShort(l.memUsedBytes)}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function MetricsSkeleton({
  filled, bucketSeconds, windowLabel, note,
}: { filled: number; bucketSeconds?: number; windowLabel: string; note?: string }): JSX.Element {
  const need = Math.max(0, 2 - filled);
  /*
   * 「还要等多久」按**服务端实际用的桶宽**算，不按采样器的标称节奏（Codex P2，核对属实）。
   *
   * 曲线要两个非空桶才出得来，所以等待时间是「还差几个桶 × 桶宽」。而桶宽是服务端
   * 按观测到的节奏自适应算出来的：抽屉开着时 5s 端点也在写，桶宽会自己收窄到十几秒，
   * 此时还拿采样器的 45s 去算就会把 30 秒说成 90 秒。反过来窗口里只有稀疏样本时，
   * 桶宽可能比 45s 更粗，45s 又成了低估。
   *
   * 桶宽还没拿到（第一次请求尚未返回）时**不给数字**——宁可说「攒够两帧就出现」，
   * 也不编一个兑现不了的秒数。这个骨架已经因为撒谎被抓过两次了。
   */
  const eta = need === 0
    ? '正在读取'
    : bucketSeconds
      ? `约还需 ${need * bucketSeconds} 秒出现曲线`
      : '攒够两帧就出现曲线';
  return (
    <section className="flex flex-col gap-2.5 rounded-xl border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 pb-3 pt-3.5" data-testid="metrics-skeleton">
      <header className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <h4 className="text-base font-bold text-foreground">CPU 占用</h4>
        <span className="text-[0.8125rem] text-muted-foreground">% · 按服务堆叠 · {windowLabel}</span>
        <div className="flex-1" />
        <span className="text-[0.8125rem] text-muted-foreground">
          {note ?? (bucketSeconds
            ? `每 ${bucketSeconds} 秒落一个数据点 · 已有 ${filled} 帧 · ${eta}`
            : `已有 ${filled} 帧 · ${eta}`)}
        </span>
      </header>
      <div className="flex gap-2">
        <div className="flex w-12 shrink-0 flex-col justify-between text-right font-mono text-[0.75rem] leading-none text-muted-foreground/50" style={{ height: '12.5rem' }}>
          {['', '', '', ''].map((_, i) => <span key={i}>—</span>)}
        </div>
        <div className="relative min-w-0 flex-1 overflow-hidden rounded" style={{ height: '12.5rem' }}>
          <div className="absolute inset-0 flex flex-col justify-between" aria-hidden>
            {[0, 1, 2, 3].map((i) => <span key={i} className="h-px w-full bg-[hsl(var(--hairline))]" />)}
          </div>
          {/* 呼吸着的占位色带：形状就是将要出现的那张堆叠图，不是转圈 */}
          <div
            className="cds-loading-skeleton-panel absolute inset-x-0 bottom-0 rounded-t"
            style={{
              height: '38%',
            }}
            aria-hidden
          />
        </div>
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-2 border-t border-[hsl(var(--hairline))] pt-2.5">
        {[0, 1, 2].map((i) => (
          <span key={i} className="flex gap-2">
            <span className="w-[3px] rounded-full bg-[hsl(var(--hairline-strong))]" aria-hidden />
            <span className="flex flex-col gap-1">
              <span className="cds-loading-skeleton-line h-2 w-24 rounded" />
              <span className="cds-loading-skeleton-line h-3.5 w-12 rounded" />
            </span>
          </span>
        ))}
      </div>
    </section>
  );
}

// ── 图表外壳（标题 / 大数 / 图例 / 脚注）────────────────────────────────

function ChartShell({
  title, unit, headline, headlineSuffix, aside, children, legend, footnote,
}: {
  title: string;
  unit: string;
  headline?: string;
  headlineSuffix?: string;
  aside?: JSX.Element;
  children: JSX.Element;
  legend?: JSX.Element;
  footnote?: string;
}): JSX.Element {
  return (
    <section className="flex flex-col gap-2.5 rounded-xl border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 pb-3 pt-3.5">
      <header className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <h4 className="text-base font-bold text-foreground">{title}</h4>
        <span className="text-[0.8125rem] text-muted-foreground">{unit}</span>
        <div className="flex-1" />
        {aside}
        {headline ? (
          <>
            <span className="font-mono text-lg font-bold tracking-tight text-foreground">{headline}</span>
            <span className="text-[0.8125rem] text-muted-foreground">{headlineSuffix}</span>
          </>
        ) : null}
      </header>
      {children}
      {legend}
      {footnote ? (
        <p className="border-t border-[hsl(var(--hairline))] pt-2 text-[0.8125rem] leading-[1.125rem] text-muted-foreground">{footnote}</p>
      ) : null}
    </section>
  );
}

/**
 * 坐标轴与刻度走 HTML、只有面积走 SVG。
 * 抽屉宽度是可变的，整张图塞进一个 preserveAspectRatio="none" 的 SVG 会把文字拉变形；
 * 分开之后文字始终按浏览器字号渲染，面积随宽度自由拉伸。
 */
function PlotFrame({
  height, yTicks, xLabels, children,
}: {
  height: number;
  yTicks: string[];
  xLabels: string[];
  children: JSX.Element;
}): JSX.Element {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex gap-2">
        <div
          className="flex w-12 shrink-0 flex-col justify-between whitespace-nowrap text-right font-mono text-[0.75rem] leading-none text-muted-foreground"
          style={{ height }}
        >
          {yTicks.map((label) => <span key={label}>{label}</span>)}
        </div>
        <div className="relative min-w-0 flex-1" style={{ height }}>
          <div className="absolute inset-0 flex flex-col justify-between" aria-hidden>
            {yTicks.map((label) => (
              <span key={label} className="h-px w-full bg-[hsl(var(--hairline))]" />
            ))}
          </div>
          {xLabels.length > 2 ? (
            <div className="pointer-events-none absolute inset-0 flex justify-between" aria-hidden>
              {xLabels.map((label, idx) => (
                <span
                  key={`${label}-${idx}`}
                  className={idx === 0 || idx === xLabels.length - 1 ? 'w-0' : 'h-full border-l border-dashed border-[hsl(var(--hairline))]/70'}
                />
              ))}
            </div>
          ) : null}
          {children}
        </div>
      </div>
      <div className="flex justify-between pl-14 font-mono text-[0.75rem] tabular-nums text-muted-foreground">
        {xLabels.map((label, idx) => <span key={`${label}-${idx}`}>{label}</span>)}
      </div>
    </div>
  );
}

// ── 堆叠面积图 + 彩色图例 ────────────────────────────────────────────────

interface StackedSeries {
  id: string;
  color: string;
  /** 桶序列，**只用来画几何**。末值是数十秒的平均，不能当「当前值」。 */
  values: number[];
  /**
   * 当前值：有实时快照就用它，否则退回桶末值。
   *
   * 合计、构成条宽度、图例数字必须全部走这一个字段。此前图例走实时、合计走
   * 桶末值，同一屏上大数比它旁边的每服务数字慢 30-70 秒（Codex P2，核对属实）
   * ——这是把图与数字劈成两个源之后，聚合那一侧没跟上。
   */
  nowValue: number;
  nowLabel: string;
  nowUnit: string;
  /** 容器已经不在跑了。序列尾巴停在它停机那一刻，末值是**停机前的旧读数**，不能当现值显示。 */
  stopped?: boolean;
}

/**
 * 数值插值：新数据到来时，把每条序列从旧值补间到新值，而不是一帧切过去。
 *
 * 为什么需要：改成「按桶推进」之后，图不再每 5 秒抖一下，但新桶落成的那一下
 * 仍是整条曲线瞬移。miduo-review-lens 镜头 4（变化可感知）要的是「让人看见什么变了」，
 * 一帧切过去等于没看见。
 *
 * 只在**形状不变**时补间（序列条数、id、点数都一致）。服务上线下线、窗口分辨率
 * 重算都会改变形状，那种情况下逐点插值是在两组不同含义的数之间连线，宁可直接切。
 * 尊重 prefers-reduced-motion。
 */
function useTweenedSeries(series: StackedSeries[], token: object, ms = 420): StackedSeries[] {
  const [shown, setShown] = useState(series);
  const fromRef = useRef(series);
  const latestRef = useRef(series);
  latestRef.current = series;

  useEffect(() => {
    const to = latestRef.current;
    const from = fromRef.current;
    const sameShape =
      from.length === to.length &&
      from.every((f, i) => f.id === to[i].id && f.values.length === to[i].values.length);
    const reduced = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!sameShape || reduced) {
      fromRef.current = to;
      setShown(to);
      return undefined;
    }
    let raf = 0;
    const t0 = performance.now();
    const step = (now: number): void => {
      const k = Math.min(1, (now - t0) / ms);
      const e = 1 - (1 - k) ** 3; // easeOutCubic
      setShown(to.map((sr, i) => ({
        ...sr,
        values: sr.values.map((v, j) => {
          const a = from[i].values[j] ?? v;
          return a + (v - a) * e;
        }),
      })));
      if (k < 1) raf = requestAnimationFrame(step);
      else fromRef.current = to;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [token, ms]);

  return shown;
}

function StackedAreaChart({
  height, max, series, present, token,
}: { height: number; max: number; series: StackedSeries[]; present: boolean[]; token: object }): JSX.Element {
  const tweened = useTweenedSeries(series, token);
  const paths = useMemo(
    () => stackAreas(tweened.map((s) => s.values), present, max, height),
    [tweened, present, max, height],
  );
  const ribbons = useMemo(
    () => stackTopRibbons(tweened.map((s) => s.values), present, max, height),
    [tweened, present, max, height],
  );
  return (
    <svg
      className="absolute inset-0 h-full w-full"
      viewBox={`0 0 ${VB_W} ${height}`}
      preserveAspectRatio="none"
      aria-hidden
    >
      <defs>
        {tweened.map((s, i) => (
          <linearGradient key={s.id} id={`cds-cpu-grad-${i}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" style={{ stopColor: s.color }} stopOpacity={0.62} />
            <stop offset="100%" style={{ stopColor: s.color }} stopOpacity={0.18} />
          </linearGradient>
        ))}
      </defs>
      {paths.map((d, i) => (
        d ? <path key={tweened[i].id} d={d} style={{ fill: `url(#cds-cpu-grad-${i})` }} /> : null
      ))}
      {ribbons.map((d, i) => (
        d ? <path key={`${tweened[i].id}-top`} d={d} style={{ fill: tweened[i].color }} fillOpacity={0.96} /> : null
      ))}
    </svg>
  );
}

/**
 * 构成条：一根横向堆叠条 + 一张能读全名的清单。
 *
 * 2026-09-02 真人验收：内存那张时间序列面积图「太丑」。回看数据才发现问题不在配色——
 * 内存本来就几乎不随时间变，画成 30 分钟面积图就是四条水平直线，白占半屏，
 * 而全部信息（谁占多少）图例里那几个数字早就说完了。
 *
 * dataviz 的形式表：这份数据的 job 是 part-to-whole，默认形式是 **stacked bar**，
 * 而且「go horizontal for many / long-named categories」——服务名又多又长，正是这一档。
 * 名字写全不截断，也顺带治了「图例挤成碎屑」。
 */
function CompositionBar({ series }: { series: StackedSeries[] }): JSX.Element {
  // 条宽与清单数字同走 nowValue，别让条按旧桶画、数字按实时写。
  const total = series.reduce((n, x) => n + (x.stopped ? 0 : x.nowValue), 0);
  const rows = series.map((x) => ({ ...x, value: x.stopped ? 0 : x.nowValue }));
  return (
    <div className="flex flex-col gap-3">
      {/*
        条只画**当前真的在占内存**的那些行（Codex P2，核对属实）。

        两处会画出与数字自相矛盾的条：
          - `total === 0` 时给每行等分 → 服务全停、大数写着「0 B」，旁边却是一整条
            画满的彩色条；
          - `Math.max(..., 0.004)` 的最小宽度对**已停**的行也生效 → 值是 0 的行照样
            分到一小条颜色。
        最小宽度只该保护「很小但不是 0」的行不至于消失，不该给「就是 0」的行凭空
        造出面积。
      */}
      <div className="flex h-3 w-full gap-[2px] overflow-hidden rounded-full" role="img" aria-label="内存占用构成">
        {rows.filter((r) => r.value > 0).map((r) => (
          <span
            key={r.id}
            className="h-full first:rounded-l-full last:rounded-r-full"
            style={{
              // 分隔靠 flex 的 2px 缝（表面色），不给每段描边。
              flex: `${Math.max(r.value / total, 0.004)} 0 0`,
              background: r.color,
              opacity: 0.85,
            }}
          />
        ))}
        {total > 0 ? null : (
          <span className="h-full flex-1 rounded-full bg-[hsl(var(--hairline))]" aria-hidden />
        )}
      </div>
      <ul className="flex flex-col gap-1.5">
        {rows.map((r) => (
          <li key={r.id} className="flex items-baseline gap-2">
            <span className="mt-[3px] h-2 w-2 shrink-0 self-start rounded-[2px]" style={{ background: r.color }} aria-hidden />
            <span className="min-w-0 flex-1 break-all font-mono text-[0.8125rem] leading-[0.9375rem] text-muted-foreground">{r.id}</span>
            {r.stopped ? (
              <span className="shrink-0 font-mono text-[0.75rem] font-bold text-bad">停止</span>
            ) : (
              <span className="shrink-0 font-mono text-[0.92rem] font-bold tabular-nums text-foreground">
                {r.nowLabel}<span className="text-[0.75rem] font-medium text-muted-foreground">{r.nowUnit}</span>
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SeriesLegend({ series }: { series: StackedSeries[] }): JSX.Element {
  return (
    /*
     * 等宽 N 列会把长服务名一律截断成「cloudbridge-...」，六个一排就是一行碎屑。
     * 改成按内容换行的 chip 行：名字写得下就写全，写不下才换行，宽度自己找位置。
     */
    <div className="flex flex-wrap gap-x-5 gap-y-2 border-t border-[hsl(var(--hairline))] pt-2.5">
      {series.map((s) => (
        <div key={s.id} className="flex min-w-0 max-w-full gap-2">
          <span className="w-[3px] shrink-0 rounded-full" style={{ background: s.color }} aria-hidden />
          <span className="flex min-w-0 flex-col gap-px">
            <span className="truncate font-mono text-[0.6562rem] text-muted-foreground" title={s.id}>{s.id}</span>
            {s.stopped ? (
              // 停掉的容器不许显示末值：那是它停机前的读数，摆在「当前值」位置上等于说它还活着。
              <span className="font-mono text-base font-bold leading-tight tracking-tight text-bad">停止</span>
            ) : (
              <span className="font-mono text-base font-bold leading-tight tracking-tight text-foreground">
                {s.nowLabel}
                <span className="text-[0.8125rem] font-medium text-muted-foreground">{s.nowUnit}</span>
              </span>
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

export type CpuTelemetryViewMode = 'area' | 'heatmap';

/**
 * 时序曲线的交互浮层：P95 参考线 + 悬停十字准星 + 分服务时刻读数浮卡。
 * 与底层 SVG 面积图分离在 HTML 层，文字永不随 preserveAspectRatio 变形。
 */
function CpuPlotInteractiveOverlay({
  max, series, present, rangeStart, rangeEnd,
}: {
  max: number;
  series: StackedSeries[];
  present: boolean[];
  rangeStart?: number;
  rangeEnd?: number;
}): JSX.Element | null {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const n = present.length;
  const totals = useMemo(
    () => Array.from({ length: n }, (_, i) => (present[i] ? series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0) : null)),
    [n, present, series],
  );
  const p95 = useMemo(() => {
    const valid = totals.filter((v): v is number => v != null).sort((a, b) => a - b);
    if (valid.length < 4) return null;
    const idx = Math.max(0, Math.min(valid.length - 1, Math.ceil(valid.length * 0.95) - 1));
    return valid[idx];
  }, [totals]);

  if (n < 2 || max <= 0) return null;

  const bucketTime = (idx: number): string => {
    if (rangeStart && rangeEnd && rangeEnd > rangeStart) {
      const ts = Math.round(rangeStart + ((rangeEnd - rangeStart) * idx) / (n - 1));
      return clockLabel(ts);
    }
    return `桶 ${idx + 1}/${n}`;
  };

  const p95TopPct = p95 != null && p95 > 0 && p95 <= max ? Math.max(2, Math.min(96, (1 - p95 / max) * 100)) : null;
  const hoverPct = hoverIdx != null ? (hoverIdx / (n - 1)) * 100 : null;
  const hoverTotal = hoverIdx != null ? totals[hoverIdx] : null;
  const hoverRows = hoverIdx != null && present[hoverIdx]
    ? series
        .map((s) => ({ id: s.id, color: s.color, val: s.values[hoverIdx] ?? 0 }))
        .filter((r) => r.val > 0.004 || series.length <= 4)
        .reverse()
    : [];

  return (
    <div
      className="absolute inset-0 select-none"
      onMouseLeave={() => setHoverIdx(null)}
      data-testid="cpu-interactive-overlay"
    >
      {p95TopPct != null && p95 != null ? (
        <div
          className="pointer-events-none absolute inset-x-0 border-t border-dashed border-[hsl(var(--hairline-strong))]"
          style={{ top: `${p95TopPct.toFixed(1)}%` }}
          aria-hidden
        >
          <span className="absolute -top-4 right-1 rounded bg-[hsl(var(--surface-raised))]/90 px-1 font-mono text-[0.6875rem] tabular-nums text-muted-foreground">
            P95 {p95.toFixed(p95 >= 10 ? 1 : 2)}%
          </span>
        </div>
      ) : null}

      {hoverIdx != null && hoverPct != null ? (
        <>
          <span
            className="pointer-events-none absolute inset-y-0 w-px border-l border-dashed border-foreground/45"
            style={{ left: `${hoverPct.toFixed(2)}%` }}
            aria-hidden
          />
          <div
            className={`pointer-events-none absolute top-2 z-10 min-w-[11.5rem] max-w-[16rem] rounded-lg border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))]/95 px-2.5 py-2 text-[0.75rem] shadow-md backdrop-blur-sm ${
              hoverPct > 58 ? 'right-2' : 'left-2'
            }`}
            data-testid="cpu-hover-tooltip"
          >
            <div className="flex items-baseline justify-between gap-3 border-b border-[hsl(var(--hairline))] pb-1 font-mono">
              <span className="text-muted-foreground">{bucketTime(hoverIdx)}</span>
              {hoverTotal != null ? (
                <b className="tabular-nums text-foreground">合计 {hoverTotal.toFixed(2)}%</b>
              ) : (
                <span className="text-muted-foreground">该时段无采样</span>
              )}
            </div>
            {hoverTotal != null && hoverRows.length > 0 ? (
              <ul className="mt-1.5 flex flex-col gap-1 font-mono">
                {hoverRows.slice(0, 6).map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 truncate text-muted-foreground">
                      <i className="inline-block h-2 w-2 shrink-0 rounded-[2px]" style={{ background: r.color }} aria-hidden />
                      <span className="truncate">{r.id}</span>
                    </span>
                    <span className="shrink-0 tabular-nums text-foreground">{r.val.toFixed(2)}%</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </>
      ) : null}

      <div className="absolute inset-0 flex">
        {Array.from({ length: n }, (_, idx) => (
          <span
            key={idx}
            className="h-full cursor-crosshair"
            style={{ flex: idx === 0 || idx === n - 1 ? '0.5 1 0%' : '1 1 0%' }}
            onMouseEnter={() => setHoverIdx(idx)}
          />
        ))}
      </div>
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = { running: '运行中', stopped: '已停止', error: '异常', idle: '未运行', building: '构建中', starting: '启动中', restarting: '重启中', stopping: '停止中' };

/**
 * 方式 2：服务 × 时间二维负载热力矩阵（Datadog / Grafana Container Heatmap 范式）。
 *
 * 解决堆叠面积图在 6~13+ 服务场景下的两个盲区：
 *   1. 不再把第 6 个以后的服务折叠进「其他 N 个」，全部有样本的服务逐行摊开、按窗口峰值降序排列；
 *   2. 采用平方根感知强度映射（sqrt scale），让 0.2% 的轻负载脉冲与 20% 的重负载尖峰同时清晰可辨。
 * 缺采样的空桶画成空槽，未在跑的服务在右栏按 STATUS_LABEL 如实显示真实状态而不端出旧值或误标为停止。
 */
function ServiceLoadHeatmap({
  services, metricSeries, liveStats, anyRunning, sampleCount, xLabels, rangeStart, rangeEnd, colorById,
}: {
  services: OverviewService[];
  metricSeries: Record<string, MetricSeries>;
  liveStats?: Record<string, { cpuPercent: number; memUsedBytes: number }>;
  anyRunning: boolean;
  sampleCount: number;
  xLabels: string[];
  rangeStart?: number;
  rangeEnd?: number;
  colorById: Map<string, string>;
}): JSX.Element {
  const [hoverCol, setHoverCol] = useState<number | null>(null);

  const rows = useMemo(() => {
    const built = services.map((sv, svcIdx) => {
      const id = sv.profileId || sv.containerName || `service-${svcIdx + 1}`;
      const ring = sv.profileId ? metricSeries[sv.profileId] : undefined;
      const vals = ring && ring.cpu.length === sampleCount ? ring.cpu : new Array<number>(sampleCount).fill(0);
      const mask = ring && ring.present.length === sampleCount ? ring.present : new Array<boolean>(sampleCount).fill(false);
      let peak: number | null = null;
      for (let i = 0; i < sampleCount; i += 1) {
        if (mask[i]) {
          const v = vals[i] ?? 0;
          if (peak == null || v > peak) peak = v;
        }
      }
      const live = sv.profileId ? liveStats?.[sv.profileId] : undefined;
      const on = anyRunning && sv.status === 'running';
      const nowValue: number | null = !on ? null : live ? live.cpuPercent : (latestPresent(vals, mask) ?? null);
      const statusLabel = sv.status !== 'running' ? (STATUS_LABEL[sv.status] ?? sv.status) : '未运行';
      const statusTone = sv.status === 'error' || sv.status === 'stopped'
        ? 'font-bold text-bad'
        : sv.status === 'starting' || sv.status === 'building' || sv.status === 'restarting' || sv.status === 'stopping'
          ? 'font-semibold text-foreground-muted'
          : 'text-muted-foreground';
      return {
        key: `${id}-${svcIdx}`,
        id,
        color: (sv.profileId ? colorById.get(sv.profileId) : undefined) ?? OTHER_COLOR,
        vals,
        mask,
        peak,
        nowValue,
        on,
        statusLabel,
        statusTone,
      };
    });
    return built.sort((a, b) => {
      const peakA = a.peak ?? -1;
      const peakB = b.peak ?? -1;
      if (peakB !== peakA) return peakB - peakA;
      const nowA = a.nowValue ?? -1;
      const nowB = b.nowValue ?? -1;
      return nowB !== nowA ? nowB - nowA : a.id.localeCompare(b.id);
    });
  }, [services, metricSeries, liveStats, anyRunning, sampleCount, colorById]);

  const maxObservedPeak = useMemo(() => {
    const peaks = rows.map((r) => r.peak).filter((p): p is number => p != null);
    return peaks.length > 0 ? Math.max(0, ...peaks) : null;
  }, [rows]);
  const globalPeak = Math.max(1, maxObservedPeak ?? 0);

  const cellStyle = (val: number): { background: string } => {
    if (val <= 0.005) {
      return { background: 'color-mix(in srgb, hsl(var(--series-1)) 7%, hsl(var(--surface-sunken)))' };
    }
    const norm = Math.min(1, Math.sqrt(val / globalPeak));
    const pct = Math.round(16 + norm * 78);
    // 高热区过渡到 --series-5 暖高对比色阶，全程仅使用数据系列 token（双主题各自配过对比度）
    const token = norm >= 0.72 ? '--series-5' : norm >= 0.42 ? '--series-2' : '--series-1';
    return { background: `color-mix(in srgb, hsl(var(${token})) ${pct}%, hsl(var(--surface-sunken)))` };
  };

  const bucketTime = (idx: number): string => {
    if (rangeStart && rangeEnd && rangeEnd > rangeStart && sampleCount > 1) {
      const ts = Math.round(rangeStart + ((rangeEnd - rangeStart) * idx) / (sampleCount - 1));
      return clockLabel(ts);
    }
    return `桶 ${idx + 1}`;
  };

  const hoverSummary = useMemo(() => {
    if (hoverCol == null) return null;
    const active = rows.filter((r) => r.mask[hoverCol]);
    if (active.length === 0) return `${bucketTime(hoverCol)} · 该时段无采样数据`;
    const sum = active.reduce((acc, r) => acc + (r.vals[hoverCol] ?? 0), 0);
    const hottest = active.reduce((best, cur) => ((cur.vals[hoverCol] ?? 0) > (best.vals[hoverCol] ?? 0) ? cur : best), active[0]);
    return `${bucketTime(hoverCol)} · 合计 ${sum.toFixed(2)}% · 最高 ${hottest.id} ${(hottest.vals[hoverCol] ?? 0).toFixed(2)}%`;
  }, [hoverCol, rows, rangeStart, rangeEnd, sampleCount]);

  const cellGapClass = sampleCount > 72 ? 'gap-0 sm:gap-px' : sampleCount > 36 ? 'gap-px' : 'gap-px sm:gap-[2px]';

  return (
    <div className="flex flex-col gap-2" data-testid="cpu-heatmap-matrix" onMouseLeave={() => setHoverCol(null)}>
      <div className="flex flex-wrap items-center justify-between gap-2 text-[0.75rem] text-muted-foreground">
        <span>按窗口峰值排序 · 共 {rows.length} 个服务全部展开</span>
        <span className="font-mono tabular-nums text-foreground-muted">
          {hoverSummary ?? (maxObservedPeak != null
            ? `窗口单服务最高峰 ${maxObservedPeak.toFixed(2)}% · 悬停色格查看分时热度`
            : '当前窗口尚无采样峰值 · 悬停色格查看分时热度')}
        </span>
      </div>

      <div className="flex flex-col gap-2 sm:gap-1.5">
        {rows.map((r) => (
          <div
            key={r.key}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1 sm:grid-cols-[minmax(6.5rem,10.5rem)_minmax(0,1fr)_6.85rem] sm:gap-2.5"
            data-testid="cpu-heatmap-row"
            data-heatmap-service={r.id}
          >
            <div className="order-1 flex min-w-0 items-center gap-1.5">
              <span className="h-2.5 w-1 shrink-0 rounded-full" style={{ background: r.color }} aria-hidden />
              <span className="truncate font-mono text-[0.75rem] text-foreground" title={r.id}>{r.id}</span>
            </div>

            <div className={`order-3 col-span-2 flex h-5 min-w-0 items-stretch overflow-hidden sm:order-2 sm:col-span-1 ${cellGapClass}`}>
              {Array.from({ length: sampleCount }, (_, col) => {
                const hasSample = r.mask[col];
                const val = r.vals[col] ?? 0;
                const isHover = hoverCol === col;
                return hasSample ? (
                  <span
                    key={col}
                    className={`min-w-0 flex-1 cursor-crosshair rounded-[2px] transition-transform ${isHover ? 'ring-1 ring-inset ring-foreground/80' : ''}`}
                    style={cellStyle(val)}
                    title={`${bucketTime(col)} · ${r.id}: ${val.toFixed(2)}%`}
                    onMouseEnter={() => setHoverCol(col)}
                  />
                ) : (
                  <span
                    key={col}
                    className={`min-w-0 flex-1 cursor-crosshair rounded-[2px] bg-transparent ring-1 ring-inset ${isHover ? 'ring-foreground/50' : 'ring-[hsl(var(--hairline))]'}`}
                    data-heatmap-empty="true"
                    title={`${bucketTime(col)} · ${r.id}: 无采样`}
                    onMouseEnter={() => setHoverCol(col)}
                  />
                );
              })}
            </div>

            <div className="order-2 whitespace-nowrap text-right font-mono text-[0.75rem] tabular-nums sm:order-3">
              {!r.on ? (
                <span className={r.statusTone}>{r.statusLabel}</span>
              ) : r.nowValue == null && r.peak == null ? (
                <span className="text-muted-foreground">—</span>
              ) : (
                <>
                  <b className="text-foreground">{r.nowValue != null ? `${r.nowValue.toFixed(2)}%` : '—'}</b>
                  <span className="text-muted-foreground"> / {r.peak != null ? r.peak.toFixed(1) : '—'}</span>
                </>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 items-center gap-1 pt-0.5 font-mono text-[0.72rem] tabular-nums text-muted-foreground sm:grid-cols-[minmax(6.5rem,10.5rem)_minmax(0,1fr)_6.85rem] sm:gap-2.5">
        <span className="hidden sm:inline">时间轴</span>
        <div className="flex justify-between">
          {xLabels.map((label, idx) => <span key={`${label}-${idx}`}>{label}</span>)}
        </div>
        <span className="hidden whitespace-nowrap text-right sm:inline">当前 / 峰</span>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[hsl(var(--hairline))] pt-2 text-[0.75rem] text-muted-foreground">
        <div className="flex flex-wrap items-center gap-2">
          <span>热度色阶（平方根感知映射）：</span>
          <span className="inline-flex items-center gap-1.5 font-mono text-[0.72rem]">
            <i className="inline-block h-3 w-3.5 rounded-[2px]" style={{ background: 'color-mix(in srgb, hsl(var(--series-1)) 8%, hsl(var(--surface-sunken)))' }} aria-hidden />0%
            <i className="inline-block h-3 w-3.5 rounded-[2px]" style={{ background: 'color-mix(in srgb, hsl(var(--series-1)) 42%, hsl(var(--surface-sunken)))' }} aria-hidden />低
            <i className="inline-block h-3 w-3.5 rounded-[2px]" style={{ background: 'color-mix(in srgb, hsl(var(--series-2)) 66%, hsl(var(--surface-sunken)))' }} aria-hidden />中
            <i className="inline-block h-3 w-3.5 rounded-[2px]" style={{ background: 'color-mix(in srgb, hsl(var(--series-5)) 88%, hsl(var(--surface-sunken)))' }} aria-hidden />峰值
            <i className="ml-1 inline-block h-3 w-3.5 rounded-[2px] border border-dashed border-[hsl(var(--hairline))]" aria-hidden />无采样
          </span>
        </div>
      </div>
    </div>
  );
}

// ── 网络双向面积图 ────────────────────────────────────────────────────────

/**
 * 网络吞吐：收在上、发在下，共用一根基线。
 *
 * 配色是**同一个色相的两档**，不是两个不同的颜色：收 / 发 的主编码是基线上下的位置，
 * 颜色只是辅助，用两种色相反而暗示「两个不相干的实体」。
 * 色相取 --series-net 单独一档，不复用具名服务那五色（同屏里「蓝色 = cloudbridge-web」
 * 和「蓝色 = 入站」会打架），也不用语义四色——那四档保留给状态。
 *
 * 此前这里用的是 --info 和 --primary，正好违反本面板自己声明的不变量
 * （语义四色状态专用、不参与系列配色）。
 */
const NET_COLOR = 'hsl(var(--series-net))';

/** 一条「上下镜像」的双向图：正向在上、反向在下，共用一根基线与一把标尺。 */
function MirroredPair({
  up, down, present, anyRunning, label, upName, downName, height = 46,
}: {
  up: number[]; down: number[]; present: boolean[];
  /** 没有服务在跑时不报「当前速率」，只留历史几何（Codex P2）。 */
  anyRunning: boolean;
  label: string; upName: string; downName: string; height?: number;
}): JSX.Element {
  /*
   * 读数取最后一个**算得出速率**的桶（Codex P2，核对属实）。
   *
   * 容器刚重建 / 刚断档 / 最新那格还没采到时，速率算不出来——数组里那一格是为了
   * 参与几何被填成的 0。掩码已经把它挡在几何之外了，读数这里却还在读它，于是
   * 图上是缺口、旁边写着 `0/s`。一个都没有就明说「暂不可用」，不编 0。
   */
  const upNow = anyRunning ? latestPresent(up, present) : undefined;
  const downNow = anyRunning ? latestPresent(down, present) : undefined;
  const peak = Math.max(1, ...up, ...down);
  const max = peak * 1.12;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2.5 gap-y-0.5">
        <div className="flex items-baseline gap-2 whitespace-nowrap">
          <span className="shrink-0 text-[0.8125rem] font-semibold text-foreground">{label}</span>
          <span className="shrink-0 font-mono text-[0.75rem] text-muted-foreground">峰值 {formatBytesShort(peak)}/s</span>
        </div>
        <span className="whitespace-nowrap font-mono text-[0.78rem] text-muted-foreground">
          {upNow == null || downNow == null
            ? '当前速率暂不可用'
            : `${upName} ${formatBytesShort(upNow)}/s · ${downName} ${formatBytesShort(downNow)}/s`}
        </span>
      </div>
      <div className="relative" style={{ height: height * 2 + 2 }}>
        <svg className="absolute inset-x-0 top-0 w-full" height={height} viewBox={`0 0 ${VB_W} ${height}`} preserveAspectRatio="none" aria-hidden>
          <path d={areaPath(up, present, max, height)} style={{ fill: NET_COLOR }} fillOpacity={0.78} />
        </svg>
        <span className="absolute inset-x-0 h-px bg-[hsl(var(--hairline-strong))]" style={{ top: height }} aria-hidden />
        <svg
          className="absolute inset-x-0 w-full"
          style={{ top: height + 2, transform: 'scaleY(-1)' }}
          height={height}
          viewBox={`0 0 ${VB_W} ${height}`}
          preserveAspectRatio="none"
          aria-hidden
        >
          <path d={areaPath(down, present, max, height)} style={{ fill: NET_COLOR }} fillOpacity={0.38} />
        </svg>
      </div>
    </div>
  );
}

/**
 * 吞吐：网络与磁盘各一行，共一张卡。
 *
 * 磁盘 I/O 是 2026-09-02 补上的——`docker stats` 一直在返回 BlockIO、`ContainerStats`
 * 一直在解析它，只有历史存储没收，白丢了一整维。核对过它在本宿主机上不是常年 0
 * （cgroup v2 的 io.stat 实测 rbytes=7360512 wbytes=1200128），不是又一个「常年显示
 * 0 的方块」。
 *
 * 刻意**不新增卡片**：真人刚反馈过「页面非常乱」，多一张卡就是多一块要扫的区域。
 * 两者本来就是同一个问题的两半——「这个分支在往外倒多少数据」。
 */
function ThroughputChart({
  rx, tx, read, write, present, anyRunning,
}: {
  rx: number[]; tx: number[]; read: number[]; write: number[];
  present: boolean[];
  /** 还有没有服务在跑。没有的话「当前速率」就不存在，只剩历史几何（Codex P2）。 */
  anyRunning: boolean;
}): JSX.Element {
  /*
   * 大数与下面两行读数同一个口径：最后一个算得出速率的桶，没有就说暂不可用。
   *
   * 但「最后一个有速率的桶」不等于「现在的速率」——分支停掉之后那个桶还在窗口里，
   * 上一版就照着它写「网络入站 1.2 MB/s」，而这个分支根本没有容器在跑
   * （Codex P2，核对属实）。CPU / 内存两条路早就把已停服务从当前值里剔掉了
   * （`s.stopped ? 0 : s.nowValue`），只有吞吐这条压根没收到状态。
   *
   * 历史几何照画不误——过去它确实在跑；变的只是「当前」这个词还成不成立。
   */
  const rxNow = anyRunning ? latestPresent(rx, present) : undefined;
  const hasDisk = read.some((v) => v > 0) || write.some((v) => v > 0);
  return (
    <ChartShell
      title="吞吐"
      unit="网络 · 磁盘"
      headline={rxNow == null ? '暂不可用' : `${formatBytesShort(rxNow)}/s`}
      headlineSuffix="网络入站"
      footnote={hasDisk ? undefined : '磁盘一行全为 0：可能是宿主内核没开块设备计量，或这些容器确实没落盘。'}
    >
      <div className="flex flex-col gap-3">
        <MirroredPair up={rx} down={tx} present={present} anyRunning={anyRunning} label="网络" upName="收" downName="发" />
        <MirroredPair up={read} down={write} present={present} anyRunning={anyRunning} label="磁盘" upName="读" downName="写" />
      </div>
    </ChartShell>
  );
}

// ── 部署耗时柱状图 ────────────────────────────────────────────────────────

function DeployHistoryChart({
  items, onOpenDeployments,
}: { items: OverviewDeployment[]; onOpenDeployments?: () => void }): JSX.Element | null {
  const bars = useMemo(() => items
    .filter((d) => d.finishedAt && d.finishedAt > d.startedAt)
    .slice(0, 20)
    .reverse()
    .map((d) => ({ key: d.key, ms: (d.finishedAt as number) - d.startedAt, failed: d.status === 'error', sha: d.commitSha })),
  [items]);
  if (bars.length < 3) return null;

  const max = Math.max(...bars.map((b) => b.ms)) * 1.15;
  const sorted = [...bars].map((b) => b.ms).sort((a, b) => a - b);
  const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const failedCount = bars.filter((b) => b.failed).length;
  const H = 88;
  const medianTop = H - (median / max) * H;

  // 「在变慢」只在样本够多、且差异超过 10% 时才说，否则是噪音当趋势。
  const half = Math.floor(bars.length / 2);
  const early = bars.slice(0, half).reduce((a, b) => a + b.ms, 0) / Math.max(1, half);
  const late = bars.slice(-half).reduce((a, b) => a + b.ms, 0) / Math.max(1, half);
  const drift = late - early;
  const trend = bars.length >= 6 && Math.abs(drift) > early * 0.1
    ? `${drift > 0 ? '耗时在上移' : '耗时在下降'}：后半程平均${drift > 0 ? '多' : '少'} ${formatDuration(Math.abs(drift))}`
    : null;

  return (
    <ChartShell
      title="部署历史"
      unit={`最近 ${bars.length} 次 · 柱高 = 构建耗时 · 虚线为中位`}
      aside={trend ? <span className="text-xs font-semibold text-warn">{trend}</span> : undefined}
    >
      <>
        <div className="relative" style={{ height: H }}>
          <span
            className="absolute inset-x-0 border-t border-dashed border-warn"
            style={{ top: medianTop }}
            aria-hidden
          />
          <span
            className="absolute left-0 bg-[hsl(var(--surface-raised))] px-1 font-mono text-[0.75rem] text-warn"
            style={{ top: Math.max(0, medianTop - 15) }}
          >
            中位 {formatDuration(median)}
          </span>
          <div className="flex h-full items-end gap-1">
            {bars.map((b, i) => (
              <span
                key={b.key}
                title={`${b.sha ? `${b.sha.slice(0, 7)} · ` : ''}${formatDuration(b.ms)}${b.failed ? ' · 失败' : ''}`}
                className={`min-w-0 flex-1 rounded-sm ${b.failed ? 'bg-bad' : 'bg-ok'} ${b.failed || i === bars.length - 1 ? '' : 'opacity-50'}`}
                style={{ height: `${Math.max(3, (b.ms / max) * 100)}%` }}
              />
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-4 border-t border-[hsl(var(--hairline))] pt-2.5">
          <span className="flex flex-col gap-px">
            <span className="text-[0.6562rem] text-muted-foreground">最新一次</span>
            <span className="font-mono text-[0.9375rem] font-bold text-foreground">{formatDuration(bars[bars.length - 1].ms)}</span>
          </span>
          <span className="h-6 w-px bg-[hsl(var(--hairline))]" aria-hidden />
          <span className="flex flex-col gap-px">
            <span className="text-[0.6562rem] text-muted-foreground">成功率</span>
            <span className={`font-mono text-[0.9375rem] font-bold ${failedCount ? 'text-warn' : 'text-ok'}`}>
              {bars.length - failedCount} / {bars.length}
            </span>
          </span>
          <div className="flex-1" />
          {onOpenDeployments ? (
            <button type="button" className="text-xs font-semibold text-primary hover:underline" onClick={onOpenDeployments}>
              去「部署与版本」看全部
            </button>
          ) : null}
        </div>
      </>
    </ChartShell>
  );
}

// ── 入口卡 ────────────────────────────────────────────────────────────────

function EntryCard({ e, reachable }: { e: OverviewEntry; reachable: boolean }): JSX.Element {
  const hero = Boolean(e.primary);
  const lit = hero && reachable;
  return (
    <a
      href={e.url}
      target="_blank"
      rel="noreferrer"
      title={`打开 ${e.name} — ${e.url}`}
      className={`group flex items-center gap-3.5 rounded-xl border px-4 py-3.5 transition-colors ${
        lit
          ? 'border-ok/40 bg-ok-soft hover:border-ok/70'
          : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] hover:border-[hsl(var(--hairline-strong))]'
      }`}
    >
      <span
        className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-[0.75rem] ${
          lit ? 'bg-ok text-status-ink' : 'bg-[hsl(var(--surface-sunken))] text-muted-foreground'
        }`}
      >
        {hero ? <Rocket className="h-[1.375rem] w-[1.375rem]" /> : <Server className="h-[1.125rem] w-[1.125rem]" />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-1.5">
          <span className="text-[0.92rem] font-bold text-foreground">{e.name}</span>
          {hero ? (
            <span className={`rounded px-1.5 py-px text-[0.75rem] font-bold ${reachable ? 'bg-ok/15 text-ok' : 'bg-[hsl(var(--surface-sunken))] text-muted-foreground'}`}>默认入口</span>
          ) : null}
          {e.subdomain ? (
            <span className="rounded border border-[hsl(var(--hairline))] px-1.5 py-px font-mono text-[0.75rem] text-muted-foreground">
              {e.subdomain}
            </span>
          ) : null}
        </span>
        <span className="truncate font-mono text-[0.92rem] text-muted-foreground">{e.url}</span>
      </span>
      <ExternalLink className={`h-4 w-4 shrink-0 ${lit ? 'text-ok' : 'text-muted-foreground group-hover:text-foreground'}`} />
    </a>
  );
}

function EntryCards({
  entries, reachable, statusLabel, onConfigure,
}: {
  entries: OverviewEntry[];
  /** 入口卡点不点亮（纯视觉）。与 statusLabel 同源，都由总览状态决定。 */
  reachable: boolean;
  /** 「· 服务已就绪」这一句。文案不在这里拼，由状态表给（台账 D11）。 */
  statusLabel: string;
  onConfigure?: () => void;
}): JSX.Element {
  const primary = entries.find((e) => e.primary);
  const rest = entries.filter((e) => e !== primary);
  return (
    <section className="flex flex-col gap-2.5">
      <header className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h4 className="text-base font-bold text-foreground">入口</h4>
        <span className="text-xs text-muted-foreground">
          {/*
            这句话曾经在这里现拼：一个 reachable 一个 deploying，两个布尔四种组合，
            而顶上的判断句在另一处拼另一套条件，于是重新部署时同屏出现
            「当前服务仍在运行」「1 / 1 个服务就绪」和「服务未就绪」三句话
            （Codex P2，核对属实）。现在两处都从同一张状态表取（台账 D11）。
          */}
          {entries.length} 个{statusLabel}
        </span>
        <div className="flex-1" />
        {onConfigure ? (
          <button
            type="button"
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
            onClick={onConfigure}
            title="修改分支地址、项目 slug 或独立子域"
          >
            <Settings className="h-3.5 w-3.5" />
            修改地址
          </button>
        ) : null}
      </header>
      {/*
        主入口独占一行，且**不放进下面那个网格**。
        它曾经是网格里一个 grid-column: 1 / -1 的项——那样每条轨道都被它占着，
        没有一条是空的，auto-fit 便不折叠空轨道，于是 3 个次要入口挤在左边、
        右侧空出一整列。拿出来之后，网格里只剩次要入口，列数才真的按数量自适应。
      */}
      {primary ? <EntryCard e={primary} reachable={reachable} /> : null}
      {rest.length > 0 ? (
        <div
          className="grid gap-2.5"
          style={{ gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, 18.75rem), 1fr))` }}
        >
          {rest.map((e) => <EntryCard key={e.url} e={e} reachable={reachable} />)}
        </div>
      ) : null}
    </section>
  );
}

/**
 * 服务表：每行一个服务，CPU 与内存都是「数字 + 相对条」——表比图更适合回答「谁在吃资源」。
 * 数字与图例同一个口径（nowValue：实时优先），条的分母是同列最大值，最忙的那一行永远是满条。
 */
function ServiceTable({
  services, cpuSeries, memSeries, metricSeries, liveStats, anyRunning, replicaSummary, infraSummary,
  onOpenServiceLogs, onOpenServiceRuntime,
}: {
  services: OverviewService[];
  cpuSeries: StackedSeries[];
  memSeries: StackedSeries[];
  metricSeries?: Record<string, MetricSeries>;
  liveStats?: Record<string, { cpuPercent: number; memUsedBytes: number }>;
  anyRunning: boolean;
  replicaSummary: string;
  infraSummary: string;
  onOpenServiceLogs?: (profileId: string) => void;
  onOpenServiceRuntime?: (profileId: string) => void;
}): JSX.Element {
  const cpuById = new Map(cpuSeries.map((x) => [x.id, x]));
  const memById = new Map(memSeries.map((x) => [x.id, x]));
  const rows = services.map((sv, i) => {
    // 名字兜底：合成数据 / 旧库里的服务可能没有 profileId（CDS CI 的离线冒烟就是这么崩的），
    // 退回容器名，再退回序号，表不因为一条缺字段的服务整块不渲染
    const name = sv.profileId || sv.containerName || `service-${i + 1}`;
    const live = liveStats?.[sv.profileId];
    const ring = metricSeries?.[sv.profileId];
    const on = anyRunning && sv.status === 'running';
    const cpu = !on ? undefined : cpuById.get(sv.profileId)?.nowValue ?? live?.cpuPercent ?? (ring ? latestPresent(ring.cpu, ring.present) : undefined);
    const mem = !on ? undefined : memById.get(sv.profileId)?.nowValue ?? live?.memUsedBytes ?? (ring ? latestPresent(ring.memBytes, ring.present) : undefined);
    const color = cpuById.get(sv.profileId)?.color ?? seriesColor(Math.min(i, SERIES_SLOTS - 1));
    return { sv, name, on, cpu, mem, color };
  });
  const cpuMax = Math.max(1e-9, ...rows.map((r) => r.cpu ?? 0));
  const memMax = Math.max(1e-9, ...rows.map((r) => r.mem ?? 0));
  const memSum = rows.reduce((acc, r) => acc + (r.mem ?? 0), 0);
  // 窄屏（< sm）每个服务折成两行：名字 + 状态一行，CPU / 内存 / 容器一行；
  // sm 起才铺成五列——390px 里五列硬挤会把「运行中」压成竖排（CDS CI 的离线冒烟抓到的）
  const COLS = 'sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1.7fr)_minmax(0,1.7fr)_minmax(0,1.6fr)]';
  return (
    <section className="rounded-xl border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-[1.3rem] pb-1 pt-1" data-testid="service-table">
      <div className={`hidden ${COLS} h-9 items-center gap-4 border-b border-[hsl(var(--hairline))] text-[0.75rem] font-bold uppercase tracking-[0.08em] text-muted-foreground sm:grid`}>
        <span>服务</span><span>状态</span><span>CPU</span><span>内存</span><span>容器</span>
      </div>
      {rows.length === 0 ? (
        <div className="py-5 text-sm text-muted-foreground">还没有任何 service。</div>
      ) : rows.map(({ sv, name, on, cpu, mem, color }, i) => (
        <div key={`${name}-${i}`} className={`grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 border-b border-[hsl(var(--hairline))]/60 py-3 text-sm last:border-b-0 sm:h-14 ${COLS} sm:items-center sm:gap-4 sm:py-0`} data-service-row={name}>
          <div className="flex min-w-0 items-center gap-3">
            <span className="inline-flex h-[1.625rem] w-[1.625rem] shrink-0 items-center justify-center rounded-[0.4rem] border-b-2 bg-secondary font-mono text-[0.66rem] font-extrabold uppercase text-secondary-foreground" style={{ borderBottomColor: color }} aria-hidden>{name.slice(0, 3)}</span>
            <span className="truncate font-mono font-semibold text-foreground" title={name}>{name}</span>
          </div>
          <div className="flex items-center gap-2 whitespace-nowrap">
            <span className={`h-2 w-2 shrink-0 rounded-full ${on ? 'bg-ok' : sv.status === 'error' ? 'bg-bad' : 'bg-muted-foreground/50'}`} aria-hidden />
            <span className={on ? 'text-foreground' : 'text-muted-foreground'}>{STATUS_LABEL[sv.status] ?? sv.status}</span>
          </div>
          <div className="col-span-2 flex items-center gap-2.5 sm:col-span-1">
            <span className="w-[2.5rem] shrink-0 text-[0.75rem] font-bold uppercase tracking-[0.08em] text-muted-foreground sm:hidden">CPU</span>
            <span className="w-[3.75rem] shrink-0 text-right font-mono tabular-nums text-foreground">{cpu == null ? '—' : `${cpu.toFixed(1)}%`}</span>
            <span className="relative h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[hsl(var(--surface-sunken))]"><span className="absolute inset-y-0 left-0 rounded-full transition-[width] duration-300" style={{ width: `${cpu == null ? 0 : (cpu / cpuMax) * 100}%`, background: color }} /></span>
          </div>
          <div className="col-span-2 flex items-center gap-2.5 sm:col-span-1" title={mem != null && memSum > 0 ? `占在跑服务总内存 ${Math.round((mem / memSum) * 100)}%` : undefined}>
            <span className="w-[2.5rem] shrink-0 text-[0.75rem] font-bold uppercase tracking-[0.08em] text-muted-foreground sm:hidden">内存</span>
            <span className="w-[4.5rem] shrink-0 text-right font-mono tabular-nums text-foreground">{mem == null ? '—' : formatBytesShort(mem)}</span>
            <span className="relative h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[hsl(var(--surface-sunken))]"><span className="absolute inset-y-0 left-0 rounded-full transition-[width] duration-300" style={{ width: `${mem == null ? 0 : (mem / memMax) * 100}%`, background: 'hsl(var(--series-3))' }} /></span>
          </div>
          <div className="col-span-2 flex min-w-0 items-center justify-between gap-2 sm:col-span-1">
            <span className="min-w-0 flex-1 truncate font-mono text-[0.8125rem] text-muted-foreground" title={sv.containerName}>{sv.containerName}</span>
            {sv.profileId && (onOpenServiceLogs || onOpenServiceRuntime) ? (
              <span className="flex shrink-0 items-center gap-1">
                {onOpenServiceLogs ? (
                  <button
                    type="button"
                    className="inline-flex min-h-7 items-center gap-1 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/60 px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground transition-colors hover:border-[hsl(var(--hairline-strong))] hover:text-foreground"
                    title={`查看 ${sv.profileId} 容器日志`}
                    onClick={() => onOpenServiceLogs(sv.profileId)}
                  >
                    <TerminalSquare className="h-3 w-3" />
                    日志
                  </button>
                ) : null}
                {onOpenServiceRuntime ? (
                  <button
                    type="button"
                    className="inline-flex min-h-7 items-center gap-1 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/60 px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground transition-colors hover:border-[hsl(var(--hairline-strong))] hover:text-foreground"
                    title={`在架构与副本中定位并操控 ${sv.profileId}`}
                    onClick={() => onOpenServiceRuntime(sv.profileId)}
                  >
                    <Wrench className="h-3 w-3" />
                    操控
                  </button>
                ) : null}
              </span>
            ) : null}
          </div>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 border-t border-[hsl(var(--hairline))] py-2.5 text-[0.8125rem] text-muted-foreground">
        <span>共享基础设施 <b className="font-medium text-foreground-muted">{infraSummary}</b></span>
        <span>复制集 <b className="font-medium text-foreground-muted">{replicaSummary}</b></span>
      </div>
    </section>
  );
}

// ── 面板本体 ──────────────────────────────────────────────────────────────

export function OverviewPanel({
  services: rawServices, running, lifecycle, branchName, commitSha, commitMessage, targetCommitSha, ciImageStatus,
  lastReadyAt, lastDeployAt, deployDurationMs,
  entries, entryReadStatus, expectedEntryCount, deployments, metricSeries, liveStats, metricsReady, metricsError, seriesError,
  replicaSummary, infraSummary,
  now, windowMinutes, bucketSeconds, rangeStart, rangeEnd,
  onRefreshMetrics, onConfigureEntries, onOpenDeployments, onOpenServiceLogs, onOpenServiceRuntime, relationSlot, initialCpuView = 'area',
}: {
  services: OverviewService[];
  /** 「关系」卡：放在判断行之下、入口之上——它回答「这些服务怎么接在一起」，先于「地址是什么」 */
  relationSlot?: ReactNode;
  /** CPU 遥测区默认视图：area = 保形平滑时序曲线（默认 1），heatmap = 服务 × 时间负载热力矩阵（方式 2） */
  initialCpuView?: CpuTelemetryViewMode;
  running: boolean;
  /**
   * 分支的原始生命周期状态（Codex P2，核对属实）。
   *
   * `running` 是它折叠出来的布尔值，而那个枚举有七档：
   * idle / building / starting / running / restarting / stopping / error。
   * 折叠之后「正在部署」和「已停机」变成同一个 false —— 部署进行中打开总览，
   * 判断句会说「分支未运行」、就绪计数被清成 0/N、当前值全被抹掉，而它明明正在起。
   * 传原始状态进来，面板才分得开「还没起来」和「不会起来了」。
   */
  lifecycle?: string;
  branchName: string;
  commitSha?: string;
  commitMessage?: string;
  targetCommitSha?: string;
  ciImageStatus?: 'waiting' | 'ready' | 'failed';
  lastReadyAt?: string;
  lastDeployAt?: string;
  deployDurationMs?: number;
  entries: OverviewEntry[];
  entryReadStatus?: 'loading' | 'error';
  /** 列表快照已知的入口总数：subdomain-aliases 尚未返回前按此预留扩展子域行高，避免延迟插入一行引起顶部状态卡高度跳动 */
  expectedEntryCount?: number;
  deployments: OverviewDeployment[];
  metricSeries: Record<string, MetricSeries>;
  /**
   * 实时快照（5s 轮询的 docker stats）。
   *
   * 图走服务端分桶的 series，数字走这里——两个口径分开。序列的最后一个桶是
   * 数十秒的平均值，摆在「当前值」的位置上会比真实情况慢一拍。
   */
  liveStats?: Record<string, { cpuPercent: number; memUsedBytes: number }>;
  metricsReady: boolean;
  /** 历史端点自己的失败。与 metricsError（实时快照失败）是两个独立的错误面。 */
  seriesError?: string;
  metricsError?: string;
  replicaSummary: string;
  infraSummary: string;
  now: number;
  /** 图表窗口长度（分钟）。由服务端 series 端点的 after/before 决定，前端不猜。 */
  windowMinutes: number;
  /**
   * 服务端这次实际用的桶宽（秒），来自 series 响应的 groupSeconds。
   *
   * 骨架屏用它算「还要等多久」。分辨率是服务端按观测节奏自适应定的，前端不许拿
   * 采样器的标称值去猜——猜出来的秒数兑现不了就是撒谎。没拿到就不给数字。
   */
  bucketSeconds?: number;
  /**
   * 服务端实际画的那一段（epoch ms）。有它就用真实钟点标两端。
   *
   * 只标「N 分钟前 → 现在」是不准的（Codex P2，核对属实）：右端是吸附后的
   * `before`，可能比此刻晚不到一个桶宽，说「现在」就有最多约一个桶的偏差；
   * 左端同理。给出钟点就没有这个含糊——读的人自己对得上。
   */
  rangeStart?: number;
  rangeEnd?: number;
  onRefreshMetrics: () => void;
  onConfigureEntries?: () => void;
  onOpenDeployments?: () => void;
  onOpenServiceLogs?: (profileId: string) => void;
  onOpenServiceRuntime?: (profileId: string) => void;
}): JSX.Element {
  /*
   * 服务状态先按分支的权威运行态归一，再往下用（Codex P2，第五次抓到同一个判据）。
   *
   * `running` 来自 SSE，权威且新鲜；`services[].status` 来自 `/metrics`，轮询失败时
   * 会一直停在 lastGoodMetrics 的旧值上。分支停掉而轮询正挂着的时候，那份旧清单里
   * 每个服务都还写着 running，于是健康环写「2 / 2 个服务就绪」、底部写「2 个在跑」、
   * 合计后缀写「2 个在跑服务合计」——同一屏的判断句却写着「分支未运行」。
   *
   * 前四次（吞吐、CPU/内存大数、每服务图例、兜底读数）我都是在**用到的那一处**补
   * `anyRunning`，补一处漏一处。这次改成在入口归一：分支没在跑，这份清单里的
   * running 一律不作数，下面所有读它的地方自动一致，不再依赖我记得补第六处。
   */
  /**
   * 部署在途（building / starting / restarting）不算「已停」。
   *
   * 这三档下容器可能正好好跑着（旧容器还在服务，或新容器已起来），`/metrics` 的
   * 读数是真的。上一版把七档状态折叠成一个布尔值就一刀切归零，等于在部署过程中
   * 谎报「分支未运行 / 0 个就绪 / 没有当前值」。
   */
  const [cpuView, setCpuView] = useState<CpuTelemetryViewMode>(initialCpuView);
  const transitioning = isTransitioning(lifecycle);
  const services = useMemo<OverviewService[]>(() => (
    running || transitioning
      ? rawServices
      : rawServices.map((s) => (s.status === 'running' ? { ...s, status: 'stopped' } : s))
  ), [rawServices, running, transitioning]);

  const okCount = services.filter((s) => s.status === 'running').length;
  const badServices = services.filter((s) => s.status === 'error');

  /**
   * 系列选取与赋色一律走 **服务名字典序**，不按当前用量排名。
   *
   * 这条不是洁癖：指标每 5s 刷一次，按瞬时 CPU 排名的话，两个服务用量一接近，
   * 颜色、图例列序、堆叠层序就会跟着名次来回换——同一个服务这一秒是橙色、
   * 下一秒变蓝色，图看起来一直在抖，也没法拿颜色认服务。
   * dataviz 的硬约束原话是「颜色跟实体走，不跟名次走」。
   *
   * 代价是超过 5 个服务时，第 6 个之后按字典序被并进「其他」，哪怕它很忙。
   * 想单看它去「资源」页签——总览这一屏保证颜色不会变。
   */
  /*
   * 「当前」这个词还成不成立（Codex P2，两轮）。
   *
   * `running` 来自 SSE 的分支状态，是权威且新鲜的；而每条序列的 `stopped` 取自
   * `services[].status`，那份清单在 `/metrics` 轮询失败时会一直停留在
   * `lastGoodMetrics` 的旧值上。两者分岔时，上一版是：判断句已经写着「分支未运行」，
   * 同一屏的 CPU 大数、内存大数、构成条却还在按停机前的残值报「当前」——而且只要
   * 轮询一直失败就无限期这么报下去。
   *
   * 第一轮只把吞吐接上了这个判据，CPU / 内存两条还各用各的陈旧状态，于是同一个
   * 缺陷在隔壁又被抓一次。这次统一：分支没在跑，就没有任何「当前值」可言。
   */
  const anyRunning = services.some((sv) => sv.status === 'running');

  const picked = useMemo(() => {
    const withSeries = services
      .map((s) => ({ svc: s, ring: metricSeries[s.profileId] }))
      /*
       * 每条序列按**自己的真样本数**入选，不看数组长度（Codex P2，核对属实）。
       *
       * 数组长度是服务端对齐后的桶数，所有容器都一样长；一个刚起来的服务只有 1 个
       * 真样本、其余全是 null，靠长度判就会把它放进图里，而 null 在几何里被映射成 0
       * ——画出来是一个虚构的三角尖峰。这和之前那次「整屏一个大三角」是同一个病，
       * 只是降到了单条序列的粒度：**数桶，不数数据**。
       *
       * 代价：新起的服务要攒够两帧（约 90 秒）才进图。比画一根假尖峰诚实。
       */
      .filter((x): x is { svc: OverviewService; ring: MetricSeries } => Boolean(x.ring) && (x.ring.filled ?? 0) >= 2)
      .sort((a, b) => a.svc.profileId.localeCompare(b.svc.profileId));
    /*
     * 还在跑、但历史不够画的服务（Codex P2，核对属实）。
     *
     * 上面那道 `filled >= 2` 是**几何安全**判据——它决定「能不能画」。
     * 但合计问的是另一件事：「现在到底用了多少」。上一版把两者混成一个，
     * 于是收紧入选之后，刚起来的服务被排除出 cpuSeries，头部大数跟着少报，
     * 要等 90 秒第二帧到了才对。
     *
     * 这些服务归进「其他」：它们的**当前值**照算（实时快照就在手上），
     * 但不贡献几何——我们确实还没有它们的历史，凭空补一段才是撒谎。
     */
    const plottable = new Set(withSeries.map((x) => x.svc.profileId));
    const liveOnly = services.filter((sv) => sv.status === 'running' && !plottable.has(sv.profileId));
    return {
      head: withSeries.slice(0, SERIES_SLOTS),
      tail: withSeries.slice(SERIES_SLOTS),
      liveOnly,
    };
  }, [services, metricSeries]);

  const sampleCount = picked.head[0]?.ring.cpu.length ?? 0;
  /** 真有样本的桶数（null 被映射成 0 之前数的）。骨架屏靠它如实说「已经攒了几帧」。 */
  const filledSamples = Math.max(0, ...Object.values(metricSeries).map((m) => m.filled ?? 0));
  /**
   * 够不够画一张图，看的是**真有数据的桶数**，不是数组长度。
   *
   * 2026-09-02 渲染取证时抓到的缺陷：冷启动只有 1 个真样本、轴上却有 2 个桶（另一个是
   * null），`sampleCount >= 2` 判真，于是画出一个从左上斜到零的大三角——那条下降沿
   * 是 null 被映射成 0 画出来的，纯属虚构。
   *
   * 这和「空桶画成 0」是同一个病根：**数桶，不数数据**。判据必须落在 filled 上。
   */
  const hasPlot = picked.head.length > 0 && filledSamples >= 2;

  const buildSeries = (
    read: (m: MetricSeries) => number[],
    readLive: (s: { cpuPercent: number; memUsedBytes: number }) => number,
    label: (v: number) => [string, string],
  ): StackedSeries[] => {
    const head = picked.head.map((x, i) => {
      const values = read(x.ring);
      const live = liveStats?.[x.svc.profileId];
      /*
       * 没有实时快照时，退回**最后一个真有样本的桶**，不是数组的最后一格
       * （Codex P2，核对属实）。
       *
       * `seedMetricSeries` 为了参与堆叠已经把 null 映射成 0，所以数组最后一格
       * 很可能是一个「没采到」的空桶——`/metrics` 还没回来或挂了的时候，
       * 图上明明画着历史，旁边的当前值却写着 0% / 0 B。掩码就在手边，这里没查。
       */
      const nowValue = live ? readLive(live) : latestPresent(values, x.ring.present) ?? 0;
      const [nowLabel, nowUnit] = label(nowValue);
      return {
        id: x.svc.profileId,
        color: seriesColor(i),
        values,
        nowValue,
        nowLabel,
        nowUnit,
        stopped: !anyRunning || x.svc.status !== 'running',
      };
    });
    if (picked.tail.length === 0 && picked.liveOnly.length === 0) return head;
    const len = head[0]?.values.length ?? 0;
    const merged = Array.from({ length: len }, (_, i) => picked.tail.reduce((sum, x) => sum + (read(x.ring)[i] ?? 0), 0));
    /*
     * 尾部聚合的**当前值只算还在跑的**（Codex P2，核对属实）。
     *
     * 「其他 N 个」是多个服务的合并项，没法带一个 stopped 标记，所以后面那道
     * `s.stopped ? 0 : s.nowValue` 的过滤够不着它 —— 于是一个已停容器停机前的
     * 旧读数会一直算进「其他」和顶部合计，谎称它还在吃资源。
     *
     * 历史那一条（merged）照旧包含所有尾部服务：它画的是过去，过去它确实在跑。
     * 当前值与历史几何本来就是两个口径，这里正是它们该分开的地方。
     */
    const tailNow = !anyRunning ? 0 : picked.tail.reduce((sum, x) => {
      if (x.svc.status !== 'running') return sum;
      const live = liveStats?.[x.svc.profileId];
      // 尾部聚合同样不能读零填充的末格（Codex P2）——「其他 N 个」与顶部合计会一起少报。
      return sum + (live ? readLive(live) : latestPresent(read(x.ring), x.ring.present) ?? 0);
    }, 0) + (!anyRunning ? 0 : picked.liveOnly.reduce((sum, sv) => {
      // 历史不够画、但正在跑：当前值照算，几何不参与（上面 merged 不含它们）。
      const live = liveStats?.[sv.profileId];
      if (live) return sum + readLive(live);
      /*
       * 没有实时快照时，这里同样退回最后一个真样本（Codex P2，核对属实）。
       *
       * liveOnly 的判据是 `filled < 2`——**不是没有历史**，1 帧也在里面。
       * `/metrics` 挂着或还没回来时，上一版让它整个贡献 0，于是顶部大数
       * 声称合计了 N 个服务，却把其中一个当成不存在。
       *
       * 同一个错法这已经是第三处：head、tail 都改过了，只有这里没改——
       * 「改被指出的那一处、不扫同类」正是 predicate-and-wiring-discipline
       * 形状 6 收尾那段说的事。
       */
      const ring = metricSeries[sv.profileId];
      return sum + (ring ? latestPresent(read(ring), ring.present) ?? 0 : 0);
    }, 0));
    const [nowLabel, nowUnit] = label(tailNow);
    const otherCount = picked.tail.length + picked.liveOnly.length;
    return [...head, { id: `其他 ${otherCount} 个`, color: OTHER_COLOR, values: merged, nowValue: tailNow, nowLabel, nowUnit }];
  };

  const cpuSeries = hasPlot ? buildSeries((m) => m.cpu, (l) => l.cpuPercent, (v) => [v.toFixed(2), '%']) : [];
  const memSeries = hasPlot ? buildSeries((m) => m.memBytes, (l) => l.memUsedBytes, (v) => {
    const parts = formatBytesShort(v).split(' ');
    return [parts[0], ` ${parts[1] ?? ''}`];
  }) : [];

  // 合计只算还在跑的：把停机前的旧读数加进「当前合计」会虚报占用。
  /**
   * 合计到底加了几个服务。
   *
   * 不能用 `cpuSeries.length`（Codex P2，核对属实）：超过 5 个服务时尾部全折进
   * 一条「其他 N 个」，那个数组长度**恒等于 6**，不管实际是 6 个还是 20 个。
   * 又是同一个形状——数渲染出来的行，不数实体。
   *
   * 而且必须与合计口径完全一致：合计跳过停机的，这个数也只数还在跑的，
   * 否则「12 个服务合计 3.2%」里那个 12 会包含几个根本没计入的。
   */
  const totalledServiceCount = [...picked.head.map((x) => x.svc), ...picked.tail.map((x) => x.svc), ...picked.liveOnly]
    .filter((sv) => sv.status === 'running').length;

  // 合计走 nowValue（实时优先），与旁边每服务的数字同一个口径。
  const cpuTotalNow = cpuSeries.reduce((n, s) => n + (s.stopped ? 0 : s.nowValue), 0);
  const memTotalNow = memSeries.reduce((n, s) => n + (s.stopped ? 0 : s.nowValue), 0);
  // 下限降为 0.6%（原先锁死 2% 会把日常 0.1%~0.4% 的轻负载分支全部压成紧贴底边的 1px 平线），
  // 再由加密档位后的 niceScale 吸附到紧凑的干净上限（如 32% 峰值吸附到 36% 而非暴跳到 60%）。
  const cpuPeak = Math.max(0.6, ...Array.from({ length: sampleCount }, (_, i) => cpuSeries.reduce((n, s) => n + (s.values[i] ?? 0), 0)));

  /**
   * 轴级「这一桶有没有采到样本」。
   *
   * 采样器是一把抓（同一次 docker stats 覆盖全部容器），所以缺口几乎总是整桶级的：
   * 要么这一桶谁都没采到，要么大家都有。用一个共享掩码切几何，堆叠各层的下标
   * 才对得齐——逐条序列各切各的会让层与层错开，那正是当初「黑色缺口」的成因。
   *
   * 桶内某个容器单独没有值（它当时还没起来 / 已经停了）仍按 0 计：那不是「没测到」，
   * 是「它当时确实没在吃资源」，色带在那段自然收没才是对的读数。
   */
  const axisPresent = Array.from({ length: sampleCount }, (_, i) =>
    picked.head.concat(picked.tail).some((x) => x.ring.present?.[i] ?? false));
  /**
   * 吞吐图用的是**速率掩码**，不是样本掩码。
   *
   * 有样本不等于算得出速率：首帧、同名重建后的第一帧、断档后的第一帧都没有可减的
   * 前一点。拿样本掩码去画，那几帧会被当成「测到了 0」，图上多出一次凭空的掉零。
   */
  const axisRatePresent = Array.from({ length: sampleCount }, (_, i) => {
    /*
     * 合计要么完整、要么不画（Codex P2，核对属实）。
     *
     * 上一版用 `some`：只要有一个服务算得出速率就把这一桶标成有数据，而 `sumOf` 会把
     * 算不出速率的那个服务当成 0 加进去——于是**一份残缺的合计被端成了完整的**。
     * 最典型的时刻正是某个容器刚重建：它这一桶有 CPU 样本、没有速率，别人有速率，
     * 图上就画出一个凭空偏低的总量。
     *
     * 改成：这一桶里**凡是有样本的服务都得算得出速率**，才算这一桶的合计成立；
     * 有任何一个缺，就当作缺口不画。宁可少画一格，也不端一个偏低的总数。
     */
    const inBucket = picked.head.concat(picked.tail)
      .filter((x) => x.ring.present?.[i] ?? false);
    if (inBucket.length === 0) return false;
    return inBucket.every((x) => x.ring.ratePresent?.[i] ?? false);
  });

  const sumOf = (read: (m: MetricSeries) => number[]): number[] =>
    Array.from({ length: sampleCount }, (_, i) => picked.head.concat(picked.tail).reduce((n, x) => n + (read(x.ring)[i] ?? 0), 0));
  const netRx = sumOf((m) => m.rxRate);
  const netTx = sumOf((m) => m.txRate);
  const diskRead = sumOf((m) => m.readRate);
  const diskWrite = sumOf((m) => m.writeRate);

  // 判断句：先给结论，再给证据。
  /**
   * 判断句、色调、入口卡副标题、骨架屏注解——**四处文案同一个来源**。
   *
   * 这里原先是一串五层嵌套三元（内含一层三元），入口卡与骨架屏各自另写一套条件。
   * 同一片区域连续六轮 review 都在报「同屏两句话互相打脸」：顶上说「还有 1 个服务
   * 没起来」而入口卡是绿的；顶上说「正在部署」而骨架屏说「分支未运行」；在跑却一个
   * 服务都没配时顶上说「还有 0 个服务没起来」。每一轮都是给被点名的那一处再加一个
   * 条件，而条件树越深，下一处分岔越难看见。
   *
   * 现在先把事实归约成一个有限状态，再由状态查表取四处文案（台账 D11）。新增一档
   * 只动表、不动条件树，每一档都被 tests/web/overview-state.test.ts 穷举钉住。
   */
  const copy = overviewCopy({
    lifecycle,
    running,
    ciImageStatus,
    pendingVersion: Boolean(commitSha && targetCommitSha && targetCommitSha !== commitSha),
    serviceCount: services.length,
    readyCount: okCount,
    badCount: badServices.length,
    entryCount: entries.length,
    metricsReady,
  });
  const { verdict, tone: verdictTone } = copy;
  /** 入口卡点不点亮：与副标题同源，不再另判一次 `badServices.length === 0`。 */
  const entriesReachable = copy.state === 'healthy' || copy.state === 'redeploying' || copy.state === 'publish-blocked' || copy.state === 'publish-pending';

  const windowText = windowMinutes >= 60
    ? `近 ${(windowMinutes / 60).toFixed(windowMinutes % 60 === 0 ? 0 : 1)} 小时`
    : `近 ${Math.max(1, Math.round(windowMinutes))} 分钟`;
  const windowLabel = `服务端聚合 · ${windowText}`;
  /**
   * 刻度取整。
   *
   * 原来是把上限直接乘 0.66 / 0.33 打出来，于是刻度长这样：13 / 9 / 4 / 0——
   * 因为上限本身是「实际峰值 × 1.12」这么一个不整的数。dataviz 的要求是
   * 「Y-axis ticks: round to clean numbers」：先把步长吸附到 1 / 2 / 2.5 / 5 / 10
   * 这一档的整数上，再由步长决定上限，图和刻度就都落在整数上。
   *
   * 返回 [上限, …, 0]（从上往下），并把吸附后的上限一并给出去，让面积图用同一个
   * 上限——不然刻度线和面积会对不齐。
   */
  const niceScale = (rawMax: number, ticks = 4): { max: number; steps: number[]; labels: string[] } => {
    if (!Number.isFinite(rawMax) || rawMax <= 0) return { max: 1, steps: [1, 0], labels: ['1', '0'] };
    const rough = rawMax / (ticks - 1);
    const mag = 10 ** Math.floor(Math.log10(rough));
    // 补齐 1.2 / 1.5 / 3 / 4 / 6 / 8 中间档位：消除峰值 32%（rough=10.68）直接从步长 10 翻倍跳到 20（上限 60%、上半屏全空）的阶跃失真。
    const step = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]
      .map((m) => Number((m * mag).toPrecision(10)))
      .find((v) => v >= rough) ?? Number((10 * mag).toPrecision(10));
    const top = Number((step * (ticks - 1)).toPrecision(10));
    const steps = Array.from({ length: ticks }, (_, i) => Number((top - i * step).toPrecision(10)));
    // 小数位由步长定一次，整条轴统一：整数步长（如 12 -> 36/24/12/0）零小数，非整数步长按实际有效小数位统一格式化。
    const stepText = step.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    const dotAt = stepText.indexOf('.');
    const digits = Number.isInteger(step) ? 0 : dotAt < 0 ? 0 : Math.min(2, stepText.length - dotAt - 1);
    return { max: top, steps, labels: steps.map((v) => v.toFixed(digits)) };
  };

  const cpuScale = niceScale(cpuPeak);
  const cpuColorById = useMemo(() => new Map(cpuSeries.map((s) => [s.id, s.color])), [cpuSeries]);

  /*
   * 补间的触发信号。
   *
   * cpuSeries 每次渲染都是新数组（里面还混着每 5 秒变一次的 liveStats 数字），
   * 直接拿它当 effect 依赖会每帧重启动画。图上的**数值**只在 metricSeries 变化时
   * 才变，所以用一个「只随 metricSeries 换新」的空对象当令牌。
   */
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const dataToken = useMemo(() => ({}), [metricSeries]);

  // 没历史可画时，合计退回实时快照（只算在跑的）；两者都没有就如实写「—」
  // 「有实时快照」要看在跑的服务里有没有一个真的采到了，不是 liveStats 这个对象存不存在——
  // 空对象会把合计算成 0，而 0 和「没测到」是两回事（演示分支就是这么被写成 0.0% 的）。
  const liveRunning = anyRunning && liveStats ? services.filter((sv) => sv.status === 'running' && liveStats[sv.profileId]) : [];
  const liveCpuTotal = liveRunning.length > 0 ? liveRunning.reduce((n, sv) => n + (liveStats![sv.profileId].cpuPercent), 0) : undefined;
  const liveMemTotal = liveRunning.length > 0 ? liveRunning.reduce((n, sv) => n + (liveStats![sv.profileId].memUsedBytes), 0) : undefined;
  const cpuTileValue = hasPlot ? `${cpuTotalNow.toFixed(1)}%` : liveCpuTotal != null ? `${liveCpuTotal.toFixed(1)}%` : '—';
  const memTileValue = hasPlot ? formatBytesShort(memTotalNow) : liveMemTotal != null ? formatBytesShort(liveMemTotal) : '—';
  const primaryEntry = entries.find((e) => e.primary) ?? entries[0];
  const secondaryEntries = entries.filter((e) => e !== primaryEntry);
  const entryHost = primaryEntry ? primaryEntry.url.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : undefined;
  const uptime = lastReadyAt && running ? formatUptime(lastReadyAt, now) : undefined;
  const [copiedEntryUrl, setCopiedEntryUrl] = useState<string | null>(null);
  const [entryDeckExpanded, setEntryDeckExpanded] = useState(false);
  const [telemetryFocus, setTelemetryFocus] = useState<'all' | 'cpu' | 'mem' | 'io'>('all');
  const kpiCpuById = useMemo(() => new Map(cpuSeries.map((x) => [x.id, x])), [cpuSeries]);
  const kpiMemById = useMemo(() => new Map(memSeries.map((x) => [x.id, x])), [memSeries]);

  return (
    <div className="flex flex-col gap-3" data-testid="overview-command-deck">
      <section className="space-y-3 rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] p-4" data-testid="kpi-tiles" aria-label={`${branchName} 当前状态`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-[1_1_18rem]" data-testid="kpi-status">
            <p className={`text-[1.3rem] font-semibold leading-7 ${verdictTone === 'ok' ? 'text-ok' : verdictTone === 'bad' ? 'text-bad' : 'text-foreground'}`}><span className={`mr-2 inline-block h-2 w-2 rounded-full ${verdictTone === 'ok' ? 'bg-ok' : verdictTone === 'bad' ? 'bg-bad' : 'bg-muted-foreground'}`} aria-hidden />{verdict}</p>
            <p className="mt-1 break-words text-sm leading-5 text-muted-foreground">
              {commitSha ? <>运行版本 <code>{commitSha.slice(0, 7)}</code></> : '运行版本未确认'}
              {targetCommitSha && targetCommitSha !== commitSha ? <> · 待发布 <code>{targetCommitSha.slice(0, 7)}</code></> : null}
              {lastDeployAt ? ` · ${formatDeployedAgo(lastDeployAt, now)}` : ''}
              {deployDurationMs ? ` · 部署耗时 ${formatDuration(deployDurationMs)}` : ''}
              {commitMessage ? ` · ${commitMessage}` : ''}
            </p>
            {badServices.length > 0 ? <p className="mt-1 text-sm text-bad">异常服务：{badServices.map(sv => sv.profileId).join('、')}</p> : null}
          </div>
          <div className="min-w-0 max-w-full text-sm" data-testid="kpi-entries">
            {primaryEntry ? (
              <div className="flex max-w-full items-center gap-1.5">
                <a href={primaryEntry.url} target="_blank" rel="noreferrer" className={`inline-flex max-w-full items-center gap-2 break-all font-medium hover:underline ${entriesReachable ? 'text-primary' : 'text-muted-foreground'}`} title={primaryEntry.url}>
                  <ExternalLink className="h-4 w-4 shrink-0" />
                  {entryHost}
                </a>
                <button
                  type="button"
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/60 text-muted-foreground transition-colors hover:border-[hsl(var(--hairline-strong))] hover:text-foreground"
                  title="复制主入口链接"
                  aria-label="复制主入口链接"
                  onClick={() => {
                    copyTextToClipboard(primaryEntry.url)
                      .then(() => {
                        setCopiedEntryUrl(primaryEntry.url);
                        window.setTimeout(() => setCopiedEntryUrl((cur) => (cur === primaryEntry.url ? null : cur)), 1400);
                      })
                      .catch(() => {});
                  }}
                >
                  {copiedEntryUrl === primaryEntry.url ? <CheckCircle2 className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
                </button>
              </div>
            ) : <span className="text-muted-foreground">{entryReadStatus ? '入口' : '尚无入口'}</span>}
            <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-muted-foreground">
              <span>
                {entryReadStatus === 'loading' ? '正在读取入口' : entryReadStatus === 'error' ? '入口列表尚未确认'
                  : <>{entries.length} 个入口 · {copy.entryLabel.replace(/^\s*·\s*/, '')}</>}
              </span>
              {onConfigureEntries ? <button type="button" className="inline-flex min-h-7 items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground" onClick={onConfigureEntries}><Settings className="h-3.5 w-3.5" />修改地址</button> : null}
            </div>
          </div>
        </div>
        <dl className="flex flex-wrap gap-x-6 gap-y-2 border-t border-[hsl(var(--hairline))] pt-3 text-sm">
          <div className="flex items-baseline gap-2" data-testid="kpi-services"><dt className="text-muted-foreground">服务就绪</dt><dd className="font-mono font-semibold">{okCount} / {services.length}</dd></div>
          <div className="flex items-baseline gap-2" data-testid="kpi-uptime"><dt className="text-muted-foreground">已运行</dt><dd className="font-mono font-semibold">{uptime ?? (transitioning ? '正在部署' : running ? '就绪时刻未记录' : '未运行')}</dd></div>
          <div className="flex items-baseline gap-2" data-testid="kpi-cpu"><dt className="text-muted-foreground">CPU 合计</dt><dd className="font-mono font-semibold">{cpuTileValue}</dd></div>
          <div className="flex items-baseline gap-2" data-testid="kpi-mem"><dt className="text-muted-foreground">内存合计</dt><dd className="font-mono font-semibold">{memTileValue}</dd></div>
        </dl>
        {(() => {
          const pendingSecondaryCount = secondaryEntries.length === 0 && entryReadStatus === 'loading'
            ? Math.max(0, (expectedEntryCount ?? 0) - 1)
            : 0;
          if (secondaryEntries.length === 0 && pendingSecondaryCount === 0) return null;
          return (
            <div className="flex flex-wrap items-center gap-2 border-t border-[hsl(var(--hairline))] pt-2.5 text-xs" data-testid="kpi-secondary-entries">
              <span className="text-muted-foreground">扩展子域直达</span>
              {secondaryEntries.length > 0
                ? secondaryEntries.map((entry) => (
                  <a
                    key={entry.url}
                    href={entry.url}
                    target="_blank"
                    rel="noreferrer"
                    title={entry.url}
                    className={`inline-flex min-h-7 items-center gap-1.5 rounded-md border px-2.5 py-0.5 font-medium transition-colors ${
                      entriesReachable
                        ? 'border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))]/70 text-foreground hover:border-primary/50 hover:text-primary'
                        : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/40 text-muted-foreground'
                    }`}
                  >
                    <span>{entry.name}</span>
                    {entry.subdomain ? <code className="font-mono text-[0.6875rem] text-muted-foreground">{entry.subdomain}</code> : null}
                    <ExternalLink className="h-3 w-3 shrink-0" />
                  </a>
                ))
                : Array.from({ length: Math.min(3, pendingSecondaryCount) }, (_, idx) => (
                  <span key={idx} className="cds-loading-skeleton-line inline-flex min-h-7 w-28 rounded-md" aria-hidden />
                ))}
            </div>
          );
        })()}
        {services.length > 0 && (anyRunning || transitioning || badServices.length > 0) ? (
          <div className="space-y-2 border-t border-[hsl(var(--hairline))] pt-2.5" data-testid="kpi-services-strip">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="font-medium text-foreground/85">首屏服务矩阵（单点直达容器日志与运行时操控）</span>
              <span className="font-mono text-[0.6875rem]">{services.length} 个服务</span>
            </div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
              {services.map((sv, idx) => {
                const name = sv.profileId || sv.containerName || `service-${idx + 1}`;
                const on = anyRunning && sv.status === 'running';
                const live = liveStats?.[sv.profileId];
                const ring = metricSeries?.[sv.profileId];
                const svcCpu = !on
                  ? undefined
                  : kpiCpuById.get(sv.profileId)?.nowValue
                    ?? live?.cpuPercent
                    ?? (Array.isArray(ring?.cpu) ? latestPresent(ring.cpu, ring.present) : undefined);
                const svcMem = !on
                  ? undefined
                  : kpiMemById.get(sv.profileId)?.nowValue
                    ?? live?.memUsedBytes
                    ?? (Array.isArray(ring?.memBytes) ? latestPresent(ring.memBytes, ring.present) : undefined);
                const accent = kpiCpuById.get(sv.profileId)?.color ?? seriesColor(Math.min(idx, SERIES_SLOTS - 1));
                const isErr = sv.status === 'error';
                return (
                  <div
                    key={`${name}-${idx}`}
                    className={`flex min-w-0 items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors ${
                      isErr
                        ? 'border-bad/45 bg-bad-soft'
                        : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 hover:border-[hsl(var(--hairline-strong))]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`h-3.5 w-1 shrink-0 rounded-full ${!on && isErr ? 'bg-bad' : ''}`}
                        style={on ? { background: accent } : isErr ? undefined : { background: 'hsl(var(--hairline-strong))' }}
                        aria-hidden
                      />
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${on ? 'bg-ok' : isErr ? 'bg-bad' : 'bg-muted-foreground/45'}`} aria-hidden />
                      <span className="truncate font-mono font-semibold text-foreground" title={name}>{name}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className={`font-mono text-[0.6875rem] tabular-nums ${isErr ? 'font-semibold text-bad' : 'text-muted-foreground'}`}>
                        {on
                          ? [svcCpu != null ? `${svcCpu.toFixed(1)}%` : null, svcMem != null ? formatBytesShort(svcMem) : null].filter(Boolean).join(' · ') || '运行中'
                          : (STATUS_LABEL[sv.status] ?? sv.status)}
                      </span>
                      {sv.profileId && onOpenServiceLogs ? (
                        <button
                          type="button"
                          onClick={() => onOpenServiceLogs(sv.profileId)}
                          className="inline-flex h-6 w-6 items-center justify-center rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] text-muted-foreground transition-colors hover:border-primary/45 hover:text-foreground"
                          title={`直达 ${sv.profileId} 容器日志`}
                          aria-label={`直达 ${sv.profileId} 容器日志`}
                        >
                          <TerminalSquare className="h-3 w-3" />
                        </button>
                      ) : null}
                      {sv.profileId && onOpenServiceRuntime ? (
                        <button
                          type="button"
                          onClick={() => onOpenServiceRuntime(sv.profileId)}
                          className="inline-flex h-6 w-6 items-center justify-center rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] text-muted-foreground transition-colors hover:border-primary/45 hover:text-foreground"
                          title={`操控 ${sv.profileId} 副本或覆写参数`}
                          aria-label={`操控 ${sv.profileId} 副本或覆写参数`}
                        >
                          <Wrench className="h-3 w-3" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </section>

      {/* 1.5 关系 —— 这些服务怎么接在一起，由抽屉注入（行式变体，一行读完） */}
      {relationSlot ?? null}

      {/*
        3. 资源占用。
        两个错误面（历史端点 / 实时快照）互不牵连：任一失败只出提示条，不把另一半藏掉。
      */}
      {seriesError ? (
        <div className="rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-xs leading-5 text-warn" role="status">
          <b className="font-semibold">指标历史服务暂时不可用</b>
          {hasPlot ? '：下面这张图是失败前读到的旧曲线，已经不再更新。' : '：曲线画不出来了，它不会自己好。'}
          <span className="ml-1 opacity-90">{seriesError}</span>
        </div>
      ) : null}
      {metricsError ? (
        <div className="rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-xs leading-5 text-warn" role="status">
          <b className="font-semibold">实时采样失败</b>：当前值退回最后一个桶的平均，历史曲线不受影响。
          <span className="ml-1 opacity-90">{metricsError}</span>
        </div>
      ) : null}
      {!hasPlot && anyRunning && Object.keys(liveStats ?? {}).length > 0 ? (
        <LiveReadings
          services={services}
          liveStats={liveStats!}
          subtitle={seriesError ? '实时快照 · 无历史曲线' : '实时快照 · 曲线还在攒'}
        />
      ) : null}
      {seriesError && !hasPlot ? null : !hasPlot ? (
        /*
         * 闸门只看「有没有画得出来的历史」，**不看实时快照回来没有**（2026-09-02 真人验收：
         * 「打开之后卡了很长时间」——曾经写 `!metricsReady || !hasPlot`，拿着历史干等 docker stats）。
         */
        services.length === 0 || (!anyRunning && !transitioning) ? (
          /* 没有 service，或分支根本没在跑（未运行 / 已停止）：一行说清为什么没有曲线。
             此前停机分支也画一张 11rem 高的空骨架，整屏一半是占位（2026-09-20 用户：「很丑」）。 */
          <section className="rounded-xl border border-dashed border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 py-4 text-sm text-muted-foreground" data-testid="metrics-note">
            <span className="mr-2 font-bold text-foreground">CPU 占用</span>{copy.skeletonNote}
          </section>
        ) : (
          <MetricsSkeleton
            filled={filledSamples}
            bucketSeconds={bucketSeconds}
            windowLabel={windowLabel}
            note={copy.skeletonNote}
          />
        )
      ) : (
        /* CPU 图满宽，内存构成与吞吐并排在下（方向 A 的 8/4 分栏在抽屉宽度下右栏只剩 340px，吞吐图空一大截） */
        <div className="flex flex-col gap-3" data-testid="metrics-grid">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              className="inline-flex flex-wrap rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-0.5 text-xs"
              role="group"
              aria-label="遥测图表聚焦筛选"
              data-testid="telemetry-focus-tabs"
            >
              {([
                ['all', '同屏遥测'],
                ['cpu', `CPU (${cpuTotalNow.toFixed(1)}%)`],
                ['mem', `内存 (${formatBytesShort(memTotalNow)})`],
                ['io', '网络与磁盘'],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={telemetryFocus === key}
                  onClick={() => setTelemetryFocus(key)}
                  className={`inline-flex h-7 items-center rounded px-2.5 font-medium transition-colors ${
                    telemetryFocus === key
                      ? 'bg-[hsl(var(--surface-raised))] font-semibold text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {(telemetryFocus === 'all' || telemetryFocus === 'cpu') ? (
          <div className="min-w-0">
            <ChartShell
              title="CPU 占用"
              unit={cpuView === 'heatmap' ? `% · 服务×时间热力矩阵 · ${windowLabel}` : `% · 按服务堆叠 · ${windowLabel}`}
              headline={`${cpuTotalNow.toFixed(1)}%`}
              headlineSuffix={`${totalledServiceCount} 个在跑服务合计`}
              aside={(
                <div className="flex flex-wrap items-center gap-2">
                  <div
                    className="inline-flex rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-0.5 text-[0.75rem]"
                    role="tablist"
                    aria-label="CPU 遥测显示方式"
                    data-testid="cpu-view-switcher"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={cpuView === 'area'}
                      className={`inline-flex min-h-[2.75rem] items-center rounded px-2.5 py-0.5 font-medium transition-colors sm:min-h-6 ${
                        cpuView === 'area'
                          ? 'bg-[hsl(var(--surface-raised))] text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                      onClick={() => setCpuView('area')}
                      data-testid="cpu-view-area"
                    >
                      时序曲线
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={cpuView === 'heatmap'}
                      className={`inline-flex min-h-[2.75rem] items-center rounded px-2.5 py-0.5 font-medium transition-colors sm:min-h-6 ${
                        cpuView === 'heatmap'
                          ? 'bg-[hsl(var(--surface-raised))] text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                      onClick={() => setCpuView('heatmap')}
                      data-testid="cpu-view-heatmap"
                    >
                      热力矩阵
                    </button>
                  </div>
                  <button type="button" className="inline-flex min-h-[2.75rem] items-center gap-1.5 px-1 text-[0.8125rem] text-muted-foreground hover:text-foreground sm:min-h-6" onClick={onRefreshMetrics}>
                    <RefreshCw className="h-3.5 w-3.5" />立即刷新
                  </button>
                </div>
              )}
              legend={cpuView === 'area' ? <SeriesLegend series={cpuSeries} /> : undefined}
            >
              {cpuView === 'heatmap' ? (
                <ServiceLoadHeatmap
                  services={services}
                  metricSeries={metricSeries}
                  liveStats={liveStats}
                  anyRunning={anyRunning}
                  sampleCount={sampleCount}
                  xLabels={rangeStart && rangeEnd
                    ? buildClockTicks(rangeStart, rangeEnd, clockLabel)
                    : [windowText.replace('近 ', '') + '前', '现在']}
                  rangeStart={rangeStart}
                  rangeEnd={rangeEnd}
                  colorById={cpuColorById}
                />
              ) : (
                <PlotFrame
                  height={200}
                  yTicks={cpuScale.labels}
                  xLabels={rangeStart && rangeEnd
                    ? buildClockTicks(rangeStart, rangeEnd, clockLabel)
                    : [windowText.replace('近 ', '') + '前', '现在']}
                >
                  {/* h-full 不能少：StackedAreaChart 的 svg 是 absolute inset-0，这层包裹没有高度它就是 0 高 */}
                  <div className="relative h-full" data-testid="cpu-plot-host">
                    <StackedAreaChart height={200} max={cpuScale.max} series={cpuSeries} present={axisPresent} token={dataToken} />
                    <CpuPlotInteractiveOverlay
                      max={cpuScale.max}
                      series={cpuSeries}
                      present={axisPresent}
                      rangeStart={rangeStart}
                      rangeEnd={rangeEnd}
                    />
                    {lastReadyAt && anyRunning && now - new Date(lastReadyAt).getTime() < ACCUMULATING_MS ? (
                      <div className="pointer-events-none absolute inset-0 flex items-center justify-center" data-testid="metrics-accumulating">
                        <div className="flex items-center gap-2.5 rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-3 py-2 text-[0.75rem] text-foreground-muted shadow-[0_1px_2px_rgb(0_0_0/.2)]">
                          <span className="h-2 w-2 shrink-0 rounded-full bg-primary ring-[3px] ring-primary/20 motion-safe:animate-pulse" aria-hidden />
                          正在积累：自就绪起已采 {formatUptime(lastReadyAt, now)}，满 5 分钟曲线才有参考价值；左侧空白是还没到的时间，不是掉线。
                        </div>
                      </div>
                    ) : null}
                  </div>
                </PlotFrame>
              )}
            </ChartShell>
          </div>
          ) : null}
          {/* items-start：两张卡各按自身内容定高，拉伸对齐会在矮的那张里留一大块空洞 */}
          {(telemetryFocus === 'all' || telemetryFocus === 'mem' || telemetryFocus === 'io') ? (
          <div className={telemetryFocus === 'all' ? 'grid items-start gap-3 lg:grid-cols-[1.35fr_1fr]' : 'grid items-start gap-3'}>
            {(telemetryFocus === 'all' || telemetryFocus === 'mem') ? (
            <ChartShell
              title="内存占用"
              unit="按服务构成 · 当前"
              headline={formatBytesShort(memTotalNow)}
              headlineSuffix={`${totalledServiceCount} 个在跑服务合计`}
              footnote="不显示占比：没给容器配 mem_limit 时，Docker 报的限额是宿主机总量，除下来四舍五入全是 0.0%。要看水位先在项目设置里配 mem_limit。"
            >
              <CompositionBar series={memSeries} />
            </ChartShell>
            ) : null}
            {(telemetryFocus === 'all' || telemetryFocus === 'io') ? (
            <ThroughputChart
              rx={netRx} tx={netTx} read={diskRead} write={diskWrite}
              present={axisRatePresent}
              anyRunning={anyRunning}
            />
            ) : null}
          </div>
          ) : null}
        </div>
      )}

      {/* 3.5 服务表 —— 谁在跑、谁在吃资源，一行一个 */}
      <ServiceTable
        services={services}
        cpuSeries={cpuSeries}
        memSeries={memSeries}
        metricSeries={metricSeries}
        liveStats={liveStats}
        anyRunning={anyRunning}
        replicaSummary={replicaSummary}
        infraSummary={infraSummary}
        onOpenServiceLogs={onOpenServiceLogs}
        onOpenServiceRuntime={onOpenServiceRuntime}
      />

      {/* 2. 入口 —— 首屏指标砖已展示主入口 + 扩展子域直达胶囊；完整大卡矩阵按需展开（超 4 个子域时自动展开），消除首屏与底部重复铺两遍 URL */}
      {entries.length > 1 ? (
        entries.length > 4 || entryDeckExpanded ? (
          <div className="space-y-1.5">
            <EntryCards
              entries={entries}
              reachable={entriesReachable}
              statusLabel={copy.entryLabel}
              onConfigure={onConfigureEntries}
            />
            {entries.length <= 4 ? (
              <button
                type="button"
                className="text-xs text-muted-foreground hover:text-foreground hover:underline"
                onClick={() => setEntryDeckExpanded(false)}
              >
                收起入口详细卡片
              </button>
            ) : null}
          </div>
        ) : (
          <div className="flex items-center justify-between rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 py-2.5 text-xs text-muted-foreground">
            <span>全部 {entries.length} 个公开入口已在上方首屏指挥舱直达就绪</span>
            <button
              type="button"
              className="font-semibold text-primary hover:underline"
              onClick={() => setEntryDeckExpanded(true)}
            >
              展开入口卡片矩阵
            </button>
          </div>
        )
      ) : null}

      {/* 4. 部署历史 —— 柱子自己会说「构建在变慢」 */}
      <DeployHistoryChart items={deployments} onOpenDeployments={onOpenDeployments} />
    </div>
  );
}
