#!/usr/bin/env node
// 无人值守接棒：设计方和实现方各自隔一段时间读同一条反馈线程，只在轮到自己时动手，用户不用传话。
//
//   node watch.mjs check   --design <稿件> --side <design|impl> [--feedback <反馈编号>] [--max-rounds 3]
//     读线程（cdscli design feedback），判断现在该谁走，打印一行 JSON：
//       action = act     轮到自己，而且这条还没处理过：先 claim，再做，做完回复并 release
//       action = busy    自己这一边已经有人在做这一手（认领还在有效期内），这次什么也不做
//       action = wait    轮到对方，或对方还没回复：过一段时间再查
//       action = human   轮到人（签收、真机、取舍），或今天的来回已到上限，或最后一条没写下一手：停下来写摘要
//       action = stop    写了「下一手：无」或反馈已关闭：双方一致，结束
//   node watch.mjs claim   --design <稿件> --feedback <反馈编号> --expect <时长，如 3h、90m>
//     认领这一手。同一边已有人认领且没过期时失败（退出码 3），防止两个会话同时做。
//   node watch.mjs beat    --design <稿件>        做长任务时每完成一步就续一次（构建、测量、部署之后都可以）
//   node watch.mjs release --design <稿件> [--next <设计方|实现方|人|无>]   回复发出后释放认领，记下处理过的那条
//   node watch.mjs release --design <稿件> --skip   读完发现这一条不需要自己做什么（对方没写下一手时常见）：不回复，只记下已读，不算一手
//
// 判断规则（程序判定，不靠智能体记）：
//   1. 有服务端交接字段（stage、handler）的新反馈：用 cdscli design inbox，出现在收件箱里就是轮到自己。
//   2. 没有交接字段的旧反馈：看最后一条回复的最后一行「下一手：设计方 / 实现方 / 人（原因） / 无（原因）」。
//      最后一条没写这一行时：发言的是对方 → act，但带 unclear：先读，确实没有要做的就 release --skip；发言的是自己 → 等对方。
//   3. 认领有效期 = 认领时声明的时长；期间每次 beat 都把最后心跳往后推。超过「声明时长」且 45 分钟没有心跳，算会话已经中断，下一次 check 可以重新认领。
//      所以实现 2 小时以上也没关系：定时检查只会看到 busy，不会再开第二个。
//   4. 每边每天最多 --max-rounds 次 act（默认 3），到了就 human，避免两边一夜来回踢。
//   5. 稿件有人交接过控制权时，以 CDS 上的控制权为准，check 会带回 control 一句话状态：
//      轮到自己收到 → act（先 cdscli design control-accept 再动手）；对方正在做或还没收到 → wait；可能停了 → human。
//
// 状态存在工作区 .cds/watch/<稿件>.json（.cds 目录不进版本库）。
// 退出码：0 正常（看 action）；2 参数错误；3 认领失败；4 读线程失败。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const sides = { design: '设计方', impl: '实现方' };
const nextLine = /^\s*(?:#+\s*)?下一手\s*[:：]\s*(设计方|实现方|人|无)\s*(?:[（(](.*?)[）)])?\s*$/;
const kindOf = author => author?.kind === 'design-agent' ? 'design' : author?.kind === 'impl-agent' ? 'impl' : undefined;

/* 最后一行的「下一手」；没写返回 undefined */
export function nextOf(body = '') {
  const lines = body.split('\n').map(line => line.trim()).filter(Boolean);
  for (const line of lines.slice(-3).reverse()) { const hit = line.match(nextLine); if (hit) return { who: hit[1], why: hit[2] ?? '' }; }
  return undefined;
}

/* 解析「3h」「90m」「2h30m」成毫秒 */
export function span(text = '') {
  const match = String(text).match(/^(?:(\d+(?:\.\d+)?)h)?(?:(\d+)m)?$/);
  if (!match || (!match[1] && !match[2])) return undefined;
  return Math.round((Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0)) * 60000);
}

/* 认领还有效吗：没过声明时长，或 45 分钟内有心跳 */
export function claimAlive(claim, now) {
  if (!claim) return false;
  const started = Date.parse(claim.at), beat = Date.parse(claim.beat ?? claim.at);
  return now < started + claim.expectMs || now - beat < 45 * 60000;
}

/* 控制权决定谁能动手；没有人交接过时返回 undefined，按反馈线程判断 */
export function controlTurn(control) {
  if (!control || control.state === 'idle') return undefined;
  const said = { control: control.text };
  if (control.state === 'stalled') return { action: control.mine ? 'act' : 'human', reason: control.mine ? '自己上一个会话可能断了：先 control-accept 重新收到' : control.text, ...said };
  if (control.mine) return control.state === 'waiting' ? { action: 'act', reason: '控制权已交给自己：先 control-accept 写清在做什么、预计多久', ...said }
    : { action: 'busy', reason: control.text, ...said };
  return { action: control.needsAttention ? 'human' : 'wait', reason: control.text, ...said };
}

/* 纯函数：给一条反馈、这一边的状态、我是谁，决定做什么 */
export function decide({ feedback, side, state = {}, now = Date.now(), maxRounds = 3, mine = [], inbox, control }) {
  const me = sides[side];
  const turnByControl = controlTurn(control);
  if (turnByControl) return turnByControl;
  if (!feedback) return { action: 'human', reason: '找不到这条反馈' };
  if (feedback.status === 'closed') return { action: 'stop', reason: '反馈已关闭' };
  if (claimAlive(state.claim, now)) return { action: 'busy', reason: `${state.claim.by ?? me}在做这一手，${new Date(state.claim.at).toISOString()} 开始，预计 ${Math.round(state.claim.expectMs / 60000)} 分钟` };
  const today = new Date(now).toISOString().slice(0, 10);
  const rounds = state.day === today ? state.rounds ?? 0 : 0;
  const replies = [...(feedback.replies ?? [])].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const last = replies.at(-1);
  const lastKey = last ? `${last.at}|${last.author?.id ?? ''}` : `${feedback.createdAt}|${feedback.author?.id ?? ''}`;
  const lead = (last?.body ?? feedback.body ?? '').split('\n').map(line => line.trim()).find(line => line && !line.startsWith('#'))?.slice(0, 80) ?? '';
  const said = { by: (last ?? feedback).author?.label ?? '', at: last?.at ?? feedback.createdAt, lead };
  let turn;
  if (feedback.stage || feedback.handler) {
    if (feedback.stage === 'done') return { action: 'stop', reason: '交接已完结', said };
    turn = inbox?.includes(feedback.id) ? 'me' : 'other';
  } else {
    const next = nextOf(last?.body ?? feedback.body);
    const fromMe = last ? (kindOf(last.author) === side || mine.includes(last.author?.id)) : mine.includes(feedback.author?.id);
    if (next?.who === '无') return { action: 'stop', reason: `双方一致${next.why ? '：' + next.why : ''}`, said };
    if (next?.who === '人') return { action: 'human', reason: `轮到人：${next.why || '最后一条写了下一手是人'}`, said };
    turn = next ? (next.who === me ? 'me' : 'other') : (fromMe ? 'other' : 'me');
    if (!next && !fromMe) said.unclear = '最后一条没写「下一手」：先读，确实没有要自己做的就 release --skip，不要回一条空话';
  }
  if (turn === 'other') return { action: 'wait', reason: '轮到对方', said };
  if (state.handled === lastKey) return { action: 'wait', reason: '这一条已经处理过，等对方回复', said };
  if (rounds >= maxRounds) return { action: 'human', reason: `今天已经走了 ${rounds} 手，到上限 ${maxRounds}，留给人看`, said };
  return { action: 'act', reason: '轮到自己', said, handle: lastKey };
}

/* ── 命令行 ── */
const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '..', '..', 'cli', 'cdscli.py');
function cds(args) {
  const run = spawnSync(process.env.PYTHON ?? 'python', ['-I', '-X', 'utf8', cli, '--workspace-credential', 'design', ...args],
    { encoding: 'utf8', env: { ...process.env, CDSCLI_NO_DRIFT_CHECK: '1' }, maxBuffer: 256 * 1024 * 1024 });
  try { const out = JSON.parse(run.stdout); if (out.ok) return out.data; throw new Error(out.error ?? 'cdscli 失败'); }
  catch (error) { console.error(`读 CDS 失败：${error.message}`); process.exit(4); }
}
/* 旧版 CDS 没有控制权：读不到就按反馈线程判断，不让值守停掉 */
function readControl(design) {
  const run = spawnSync(process.env.PYTHON ?? 'python', ['-I', '-X', 'utf8', cli, '--workspace-credential', 'design', 'control', design],
    { encoding: 'utf8', env: { ...process.env, CDSCLI_NO_DRIFT_CHECK: '1' } });
  try { const out = JSON.parse(run.stdout); return out.ok ? out.data.items[0] : undefined; } catch { return undefined; }
}
function main() {
  const [command, ...argv] = process.argv.slice(2);
  const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const design = opt('design');
  if (!design || !['check', 'claim', 'beat', 'release'].includes(command)) { console.error('用法见文件开头'); process.exit(2); }
  const file = path.join(process.cwd(), '.cds', 'watch', `${design}.json`);
  const state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const save = next => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(next, null, 1)); };
  const now = Date.now();
  const print = value => console.log(JSON.stringify(value));
  if (command === 'check') {
    const side = opt('side');
    if (!sides[side]) { console.error('--side 只能是 design 或 impl'); process.exit(2); }
    const items = cds(['feedback', design]).items ?? [];
    const wanted = opt('feedback') ?? state.feedback;
    const feedback = wanted ? items.find(row => row.id === wanted || row.id.startsWith(wanted)) : undefined;
    const inbox = feedback && (feedback.stage || feedback.handler) ? (cds(['inbox']).items ?? []).map(row => row.feedbackId) : undefined;
    const verdict = decide({ feedback, side, state, now, maxRounds: Number(opt('max-rounds') ?? 3), mine: state.mine ?? [], inbox, control: readControl(design) });
    save({ ...state, side, feedback: feedback?.id ?? wanted, checkedAt: new Date(now).toISOString(), last: verdict.action });
    print({ design, feedback: feedback?.id, ...verdict });
  } else if (command === 'claim') {
    const expectMs = span(opt('expect'));
    if (!expectMs || !opt('feedback')) { console.error('claim 需要 --feedback 和 --expect（如 3h、90m）'); process.exit(2); }
    if (claimAlive(state.claim, now)) { print({ claimed: false, reason: '这一边已有人在做这一手', claim: state.claim }); process.exit(3); }
    save({ ...state, feedback: opt('feedback'), claim: { at: new Date(now).toISOString(), beat: new Date(now).toISOString(), expectMs, by: opt('by') ?? sides[state.side] ?? '' } });
    print({ claimed: true, until: new Date(now + expectMs).toISOString() });
  } else if (command === 'beat') {
    if (!state.claim) { print({ beat: false, reason: '没有认领' }); process.exit(3); }
    save({ ...state, claim: { ...state.claim, beat: new Date(now).toISOString() } });
    print({ beat: true });
  } else {
    const today = new Date(now).toISOString().slice(0, 10);
    const items = state.feedback ? cds(['feedback', design]).items ?? [] : [];
    const feedback = items.find(row => row.id === state.feedback);
    const last = [...(feedback?.replies ?? [])].sort((a, b) => String(a.at).localeCompare(String(b.at))).at(-1);
    const next = nextOf(last?.body);
    if (argv.includes('--skip')) {
      save({ ...state, claim: undefined, handled: last ? `${last.at}|${last.author?.id ?? ''}` : state.handled });
      print({ released: true, skipped: true }); return;
    }
    if (opt('next') && next?.who !== opt('next')) { print({ released: false, reason: `线程最后一条的「下一手」是 ${next?.who ?? '（没写）'}，和 --next ${opt('next')} 不符：先发回复再释放` }); process.exit(3); }
    /* 认领之后发的、下一手写对了的那条才是自己的：记下发言人，旧反馈分不出身份时靠它认出自己 */
    const ownReply = last && (!state.claim || last.at >= state.claim.at);
    const mine = [...new Set([...(state.mine ?? []), ...(ownReply && last.author?.id ? [last.author.id] : [])])];
    save({ ...state, claim: undefined, handled: last ? `${last.at}|${last.author?.id ?? ''}` : state.handled, mine,
      day: today, rounds: (state.day === today ? state.rounds ?? 0 : 0) + 1 });
    print({ released: true, next: next?.who ?? null });
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
