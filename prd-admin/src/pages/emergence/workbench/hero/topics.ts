import type { EmergenceTreeSummary as Tree } from '@/services/contracts/emergence';

export type Topic = { label: string; members: number[] };

// 问法、动作和数量往往会在完全无关的想法里反复出现。保留题材，跳过这些句式。
const generic = new Set(('如何 怎样 怎么 怎么样 能否 能不能 可以 能够 希望 想要 如果 一个 一张 一条 一次 一种 一场 一本 一起 ' +
  '为什么 什么 哪些 哪里 这个 那个 这里 这样 我们 你们 他们 自己 大家 用户 关于 围绕 通过 成为 变成 做成 做到 需要 ' +
  '设计 创建 实现 生成 制作 优化 解决 找到 问题 想法 点子 方案 内容 方向 效果 功能 页面 主题 继续 涉及 讨论 涌现 ' +
  '新的 全新 有哪些 有没有 想做 更好 帮我 一下 提升 测试 未命名 新的涌现 新建涌现 the for how can and to from with on ai').split(' '));

type Candidate = { label: string; members: Set<number>; named: boolean };

/** 每棵树一票。优先看原问题和标题，其次用已有方向。星团名必须能追溯到每一棵树。 */
export function topicsOf(rows: Tree[]): Topic[] {
  if (rows.length < 2) return [];
  const corpus = rows.map(r => [...new Set([r.question, r.origin, r.title]
    .map(t => t?.trim().slice(0, 200)).filter((t): t is string => !!t))]);
  const phrases = new Map<string, Candidate>();
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : undefined;
  const vote = (label: string, i: number, named = false) => {
    const key = label.toLowerCase();
    if (key.length < 2 || generic.has(key) || /^\d+$/.test(key)) return;
    const term = phrases.get(key) ?? { label, members: new Set<number>(), named: false };
    term.named ||= named;
    term.members.add(i);
    phrases.set(key, term);
  };
  corpus.forEach((texts, i) => {
    for (const text of texts) {
      for (const hit of text.matchAll(/[「《“【]([^」》”】\s]{2,12})[」》”】]/gu)) vote(hit[1], i, true);
      const parts = segmenter ? Array.from(segmenter.segment(text), x => x.segment) : text.match(/[a-zA-Z]+|./gu) ?? [];
      for (let k = 0; k < parts.length; k++) {
        const first = parts[k];
        if ((segmenter && first.length === 1) || generic.has(first)) continue;
        let phrase = '';
        for (let j = k; j < parts.length && j < k + 6; j++) {
          const word = parts[j];
          if (!/^[\p{L}\p{M}]+$/u.test(word) || generic.has(word)) break;
          phrase += word;
          if (phrase.length > 12 || (j > k && /[a-z]/i.test(phrase))) break;
          if (word.length > 1 || !segmenter || /^[书节展馆园站图集课码包]$/.test(word)) vote(phrase, i);
        }
      }
    }
  });
  // 明确圈出的主题可能在其他句子里没有引号，甚至分词边界也会变化。
  const normalized = corpus.map(a => a.join('\n').toLowerCase());
  for (const [key, term] of phrases) {
    if (term.named) normalized.forEach((s, i) => { if (s.includes(key)) term.members.add(i); });
  }
  const ranked = [...phrases.values()].filter(t => t.members.size > 1).map(t => ({
    ...t, weight: (t.named ? 3 : 1) * Math.min(4.5, Math.sqrt(t.label.length) + 1) * Math.log2(2 + t.members.size),
  })).sort((a, b) => b.weight - a.weight || a.label.localeCompare(b.label, 'zh'));
  const taken = new Set<number>(), groups: Topic[] = [];
  for (const term of ranked) {
    const members = [...term.members].filter(i => !taken.has(i)).sort((a, b) => a - b);
    if (members.length < 2) continue;
    groups.push({ label: term.label, members });
    members.forEach(i => taken.add(i));
  }
  // 原问题措辞不同，同一个具体方向也能把它们连起来。只采纳完整重合的短标题，
  // 避免共用模板或单个动词吞掉题材更明确的星团。
  const shared = new Map<string, number[]>();
  rows.forEach((row, i) => {
    if (taken.has(i)) return;
    for (const label of new Set(row.heads?.map(h => h.trim()))) {
      if (label.length < 3 || label.length > 12 || generic.has(label) || /^[方向方案选项\d一二三A-C\s]+$/u.test(label)) continue;
      if (!shared.has(label)) shared.set(label, []);
      shared.get(label)!.push(i);
    }
  });
  for (const [label, indices] of [...shared.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const members = indices.filter(i => !taken.has(i));
    if (members.length < 2) continue;
    const group = groups.find(g => g.label === label);
    if (group) group.members.push(...members);
    else groups.push({ label, members });
    members.forEach(i => taken.add(i));
  }
  return groups.sort((a, b) => b.members.length - a.members.length || a.label.localeCompare(b.label, 'zh'));
}
