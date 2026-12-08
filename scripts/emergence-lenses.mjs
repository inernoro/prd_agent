#!/usr/bin/env node
/**
 * 把《研发质量审查标准》生成涌现页的论点牌。
 * 标准在公开仓库 inernoro/standard，文字采用 CC BY 4.0，所以每张卡写明出自哪个附录。句子照原文，不改写。
 * 标准升级后重新运行一次：node scripts/emergence-lenses.mjs [--ref 提交或标签]
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const REPO = 'inernoro/standard', OUT = new URL('../prd-api/src/PrdAgent.Api/Resources/emergence-lenses.json', import.meta.url);
const at = process.argv.indexOf('--ref');
const gh = (path, ...more) => execFileSync('gh', ['api', path, ...more], { encoding: 'utf8', maxBuffer: 32 << 20 });
const ref = JSON.parse(gh(`repos/${REPO}/commits/${at > 0 ? process.argv[at + 1] : 'main'}`)).sha;
const read = (path) => gh(`repos/${REPO}/contents/${path}?ref=${ref}`, '-H', 'Accept: application/vnd.github.raw').replace(/\r\n/g, '\n');
const version = read('CHANGELOG.md').match(/^## (v[\d.]+)/m)[1], name = `《研发质量审查标准》${version}`;
const rows = (text) => text.split('\n').filter((l) => /^\|/.test(l) && !/^[|\s:-]+$/.test(l)).map((l) => l.replace(/^\||\|$/g, '').split('|').map((c) => c.replace(/\*\*/g, '').trim()));

const assumptions = read('appendix/B-assumptions.md').split(/^### (?=A-\d+ )/m).slice(1).map((block) => {
  const [, code, title, what] = block.match(/^(A-\d+) (.+?)：(.+)/), field = (key) => block.match(new RegExp(`[*]{2}${key}[*]{2}：(.+)`))[1].trim();
  return { id: code, code, title, deck: '关键假设', source: `${name} 附录 B`, ask: `我们默认「${what.trim()}」。万一不成立，会怎样，靠什么兜住？`, breaks: field('什么时候会不成立'), see: field('怎么验'), fix: field('推荐兜底') };
});
/* 关键词用附录 I 的短名字，问句和一句话在总纲的表里 */
const short = new Map(rows(read('appendix/I-values.md')).filter((c) => /^\d+$/.test(c[0])).map((c) => [c[0], c[1]]));
let part = '';
const values = rows(read('VALUES.md')).filter((c) => c.length >= 5 && /^\d+$/.test(c[1])).map(([stage, n, , ask, line]) => {
  if (stage.length > 1) part = stage;
  return { id: `value-${n}`, title: short.get(n), part, deck: '核心价值观', source: `${name} 核心价值观`, ask, fix: line };
});
const layers = rows(read('appendix/C-fallbacks.md').split('## 通用兜底措施')[0]).filter((c) => /^\d /.test(c[0])).map(([title, ask, fix], i) =>
  ({ id: `layer-${i + 1}`, title: title.replace(/^\d /, ''), deck: '五层防线', source: `${name} 附录 C`, ask, fix }));
const book = JSON.parse(read('standard/scenarios.json')), groups = new Map(book.groups.map((g) => [g.id, g.name]));
const scenarios = book.items.map((s) => ({ id: s.id, code: s.id, title: s.title, part: groups.get(s.group), deck: '真实场景', source: `${name} 附录 A`, ask: `${s.title}，会怎样？`, see: s.do, fix: s.expect, severe: s.severe }));
const six = [
  ['打破关键假设', '它最依赖的前提是什么？如果不成立，会怎样？'], ['最糟的一天', '在最忙、最乱的那天，它会先坏在哪里？'], ['只做一半', '如果只能做一半，留下哪一半还成立？'],
  ['换成反对者', '最不想要它的人会怎么说？'], ['谁会吃亏', '做成以后，谁的事情反而变麻烦了？'], ['怎么知道错了', '看到什么，就该停下来？'],
].map(([title, ask], i) => ({ id: `base-${i}`, title, ask, deck: '加固六问', source: '内置' }));

/* 三种推演。还没自己挑过置顶的人，左边最上面就是它们，见 EmergenceLensService.DefaultPins */
const resident = [
  ['collapse', '假设崩塌', '这条方向最承重的那个假设是什么？让它塌掉，顺着推下去：哪一步最先失效，谁最先发现，损失有多大？'],
  ['playout', '实时推演', '把它真的跑起来：第一天、第一周、第一个月、规模翻十倍时，每一步是谁在做什么？第一次卡住在哪一步？'],
  ['attack', '进攻推演', '站到对面全力进攻它：最强的反对理由是什么，哪条证据最能把它驳倒？它答不上来的那一问，就是要补的地方。'],
].map(([id, title, ask]) => ({ id: 'resident-' + id, title, ask, deck: '常用推演', source: '内置' }));

const items = [...resident, ...assumptions, ...values, ...layers, ...scenarios, ...six];
const count = (deck) => items.filter((x) => x.deck === deck).length;
const bad = items.filter((x) => !x.title || !x.ask || (x.deck === '关键假设' && !(x.breaks && x.see && x.fix)) || (x.deck === '真实场景' && !(x.see && x.fix && x.part)));
if (bad.length || count('关键假设') < 8 || count('核心价值观') !== 12 || count('五层防线') !== 5 || count('真实场景') < 60) throw new Error(`标准的写法变了，没有认全：${JSON.stringify({ 关键假设: count('关键假设'), 核心价值观: count('核心价值观'), 五层防线: count('五层防线'), 真实场景: count('真实场景'), bad: bad.slice(0, 2) })}`);
writeFileSync(OUT, `${JSON.stringify({ source: `https://github.com/${REPO}`, commit: ref, version, license: 'CC BY 4.0', items }, null, 1)}\n`);
console.log(version, ref.slice(0, 9), `${items.length} 张`);
