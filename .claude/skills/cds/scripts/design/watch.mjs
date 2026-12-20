#!/usr/bin/env node
// 无人值守接棒：设计方和实现方各自隔一段时间读同一条反馈线程，只在轮到自己时动手，用户不用传话。
//
//   node watch.mjs pickup --side <design|impl> --design <稿件> --feedback <完整编号> --expect 90m [--wait 20m]
//   node watch.mjs pass --side <design|impl> --design <稿件> --feedback <完整编号> --control-id <当前编号> --note <交接说明> [--to <接手人编号>]
//   node watch.mjs check   --design <稿件> --side <design|impl> [--feedback <反馈编号>] [--max-rounds 3]
//     读线程（cdscli design feedback），判断现在该谁走，打印一行 JSON：
//       action = act     轮到自己，而且这条还没处理过：先 claim，再做，做完回复并 release
//       action = busy    自己这一边已经有人在做这一手（认领还在有效期内），这次什么也不做
//       action = wait    轮到对方，或对方还没回复：过一段时间再查
//       action = human   有明确的人工事项，例如签收、真机、取舍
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
//   4. 旧反馈每天每边最多 --max-rounds 次 act（默认 3），到上限就等下一日再查。
//   5. 稿件有人交接过控制权时，以 CDS 上的控制权为准，check 会带回 control 一句话状态：
//      轮到自己收到 → act。等其他智能体时始终 wait，逾期保留 needsAttention 和控制编号。
//
//   6. 主站换版时带回原轮和接手顺序。未指派时只提示补查，不按历史留言领取。
// 认领存在 .cds/watch/<稿件>.json。检查只写 checks 子目录，不能从旧快照覆盖其他会话的认领。
// 退出码：0 正常（看 action）；2 参数错误；3 认领失败；4 读线程失败。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFailure } from './resume.mjs';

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
  const needsAttention = control.state === 'stalled' || Boolean(control.needsAttention);
  const said = { control: control.text, controlState: control.state, needsAttention };
  if (!control.mine) {
    // 超时只说明接手进度。保持原指派，不能据此把其他智能体的工作转成用户待办。
    const person = control.control?.holder?.kind === 'person';
    return { action: needsAttention && person ? 'human' : 'wait', reason: control.text, ...said };
  }
  if (control.state === 'stalled') return { action: 'act', reason: '自己的上一个会话可能中断，先核对原控制编号和恢复条件', ...said };
  return control.state === 'waiting' ? { action: 'act', reason: '控制权已交给自己，先确认接收并说明工作和预计用时', ...said }
    : { action: 'busy', reason: control.text, ...said };
}

/* 纯函数：给一条反馈、这一边的状态、我是谁，决定做什么 */
// 同页改动只作追溯依据，即使正文提到“下一手”也不改变接手顺序。
const latestReply = thread => (thread?.replies ?? []).filter(row => row.message?.kind !== 'coedit')
  .sort((a, b) => String(a.at).localeCompare(String(b.at))).at(-1);

export function decide({ feedback, side, state = {}, now = Date.now(), maxRounds = 3, mine = [], inbox, control, continuation }) {
  const me = sides[side];
  const turnByControl = controlTurn(control);
  const ctl = control?.control;
  const { deployment, next, targetVersion, controlId } = continuation ?? {};
  const live = { deployment, next, targetVersion, controlId };
  if (turnByControl) {
    if (!continuation) return turnByControl;
    // A named handoff survives a deployment change. Its owner, role and thread must still match.
    if (!ctl?.id || ctl.id !== controlId || ctl.feedbackId !== continuation.feedbackId ||
        !feedback || feedback.id !== ctl.feedbackId || feedback.status === 'closed' || feedback.stage === 'done' ||
        (control.mine && (
          ctl.holder?.id !== continuation.actor?.id || kindOf(ctl.holder) !== side ||
          kindOf(continuation.actor) !== side || continuation.action === 'check-role' ||
          (control.state === 'waiting' && continuation.action !== 'receive')))) {
      return { action: 'wait', reason: '指派与当前身份、角色或反馈不一致，请重新核对交接记录' };
    }
    return { ...turnByControl, ...live };
  }
  if (!feedback) return { action: 'wait', needsAttention: true, reason: '未定位反馈，请重新核对原稿与完整反馈编号' };
  if (feedback.status === 'closed') return { action: 'stop', reason: '反馈已关闭' };
  if (claimAlive(state.claim, now)) return { action: 'busy', reason: `${state.claim.by ?? me}在做这一手，${new Date(state.claim.at).toISOString()} 开始，预计 ${Math.round(state.claim.expectMs / 60000)} 分钟` };
  const today = new Date(now).toISOString().slice(0, 10);
  const rounds = state.day === today ? state.rounds ?? 0 : 0;
  const last = latestReply(feedback);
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
  if (continuation?.action === 'unassigned' && ['changed', 'unverified'].includes(deployment?.status)) {
    return { action: 'wait', reason: next || '先核对当前部署与正式指派，保留原轮', ...live };
  }
  if (turn === 'other') return { action: 'wait', reason: '轮到对方', said };
  if (state.handled === lastKey) return { action: 'wait', reason: '这一条已经处理过，等对方回复', said };
  if (rounds >= maxRounds) {
    const retryAt = new Date(Date.parse(today) + 86_400_000).toISOString();
    return { action: 'wait', retryAt, reason: `已达到当日 ${maxRounds} 手上限，跨日后重新核对`, said };
  }
  return { action: 'act', reason: '轮到自己', said, handle: lastKey };
}

/* ── 命令行 ── */
const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '..', '..', 'cli', 'cdscli.py');
class EmptyResponse extends Error {}

function cds(args, mayRestart = false) {
  const run = spawnSync(process.env.PYTHON ?? 'python', ['-I', '-X', 'utf8', cli, '--workspace-credential', 'design', ...args],
    { encoding: 'utf8', env: { ...process.env, CDSCLI_NO_DRIFT_CHECK: '1' }, maxBuffer: 256 * 1024 * 1024 });
  let out;
  try { out = JSON.parse(run.stdout); } catch { /* 不回显 CLI 原文 */ }
  if (out?.ok && run.status === 0 && out.data) return out.data;
  if (['control', 'feedback', 'inbox', 'feedback-assignees'].includes(args[0])) {
    const status = Number.isInteger(out?.httpStatus) && out.httpStatus >= 400 && out.httpStatus <= 599
      ? `（HTTP ${out.httpStatus}）` : '';
    const reason = `CDS ${args[0]} 读取失败${status}。${readFailure(out)}。请先核对控制权，勿重复提交。`;
    if (mayRestart && run.status === 3 && out?.ok === false && out.readFailure === 'empty_response')
      throw new EmptyResponse(reason);
    console.error(reason);
    process.exit(4);
  }
  const trace = /^[a-f0-9]{8}$/i.test(out?.trace) ? '，请求 ' + out.trace : '';
  console.error(`CDS ${args[0]} 未返回可核对的回执${trace}。请重新读取控制权，勿重复提交。`);
  process.exit(4);
}
// 指派是唯一的自动接收依据。读取异常时停止，不能退回按留言猜人。
function readControl(design, read) {
  const page = read(['control', design]);
  const row = page.items?.find(item => item.designId === design);
  const continuation = page.continuation;
  if (!row || (continuation && (continuation.designId !== design || !page.actorId ||
      continuation.actor?.id !== page.actorId || continuation.controlId !== row.control?.id))) {
    console.error('交接回执不一致，请重新读取控制权');
    process.exit(4);
  }
  return { control: row, continuation, projectId: page.projectId, actorId: page.actorId };
}

// 仅 check 可在连续空白回执后重读一次。放弃整份旧快照，保留首次核实的身份。
async function checkSnapshot(design, inspect) {
  const start = Date.now();
  let first;
  const check = mayRestart => {
    const read = args => cds(args, mayRestart);
    const assignment = () => {
      const live = readControl(design, read);
      first ??= live;
      if (first.projectId !== live.projectId || first.actorId !== live.actorId) {
        console.error('检查期间工作区身份已变化，请重新核对'); process.exit(4);
      }
      return live;
    };
    return inspect(assignment, read);
  };
  try { return check(true); } catch (error) {
    if (!(error instanceof EmptyResponse)) throw error;
    if (Date.now() - start >= 10000) {
      console.error(error.message); process.exit(4);
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
    return check(false);
  }
}

// 只有等待明确的另一位智能体时可以只读指派摘要。它永远不能用来领取或推断新任务。
export function waitingThread({ control, continuation }, wanted) {
  const ctl = control?.control;
  if (control?.mine !== false || !['waiting', 'working', 'stalled'].includes(control.state)
      || continuation?.action !== 'wait' || !continuation.actor?.id || !ctl?.id || !wanted || !kindOf(ctl.holder)
      || !ctl.holder.id || ctl.holder.id === continuation.actor.id || !Array.isArray(continuation.threads)
      || ctl.holder.id !== continuation.holder?.id || ctl.holder.kind !== continuation.holder.kind
      || ctl.id !== continuation.controlId || ctl.feedbackId !== wanted || continuation.feedbackId !== wanted) return;
  return continuation.threads.find(t => t?.id === wanted && ['open', 'responded'].includes(t.status) && t.stage !== 'done');
}

export function pickup({ design, feedback, side, expect, state = {}, now = Date.now() }, api) {
  if (!Object.hasOwn(sides, side) || !/^DSN-[A-Z0-9-]+$/i.test(design ?? '') ||
      !/^FDB-[A-Z0-9-]+$/i.test(feedback ?? '') || !span(expect))
    return { action: 'hold', reason: '请明确稿件、完整反馈编号、角色和预计用时' };
  if (claimAlive(state.claim, now)) return { action: 'busy', reason: '当前工作区有人在做' };
  const peek = () => api(['control', design]);
  const page = peek();
  const row = page.items?.find(i => i.designId === design);
  const who = page.continuation, ctl = row?.control;
  if (!page.projectId || !row || !who || who.designId !== design || !page.actorId ||
      who.actor?.id !== page.actorId || kindOf(who.actor) !== side)
    return { action: 'hold', reason: '未核对项目和角色，保留原指派' };
  if (!ctl || !row.mine || ctl.holder.id !== page.actorId)
    return { action: 'wait', reason: row.text };
  if (who.controlId !== ctl.id || !ctl.id || kindOf(ctl.holder) !== side || ctl.feedbackId !== feedback ||
      who.feedbackId !== feedback) return { action: 'hold', reason: '指派的角色、编号或线程不一致' };
  if (row.state === 'working') return { action: 'busy', reason: row.text };
  if (row.state !== 'waiting' || who.action !== 'receive' || ctl.accepted ||
      !who.threads?.some(t => t.id === feedback) || (side === 'impl' && !who.targetVersion))
    return { action: 'hold', reason: '请核对目标和处理状态，未抢占或恢复其他会话' };
  const result = api(['control-accept', design, '--control-id', ctl.id, '--feedback-id', feedback, '--expect', expect]);
  const after = peek();
  const current = after.items?.find(i => i.designId === design);
  if (result?.result?.id !== ctl.id || after.actorId !== page.actorId || after.projectId !== page.projectId ||
      !current?.mine || current.state !== 'working' || current.control?.id !== ctl.id ||
      current.control?.holder.id !== page.actorId || current.control?.feedbackId !== feedback ||
      after.continuation?.designId !== design || after.continuation.controlId !== ctl.id ||
      after.continuation.actor?.id !== page.actorId || kindOf(after.continuation.actor) !== side ||
      after.continuation.feedbackId !== feedback || after.continuation.targetVersion !== who.targetVersion)
    return { action: 'hold', reason: '接收回读不一致，请核对原稿，勿重复接收' };
  return { action: 'accepted', design, feedback, side, controlId: ctl.id, targetVersion: who.targetVersion,
    next: after.continuation.next ?? current.control.accepted?.doing,
    deployment: after.continuation.deployment, runId: after.continuation.run?.id };
}

// 只交给已指派的对方智能体。对方不是上一手时用明确的 --to，不能由留言选择目标。
export function pass({ design, feedback, side, controlId, note, to }, api) {
  const other = side === 'design' ? 'impl' : 'design';
  const hold = reason => ({ action: 'hold', reason });
  if (!Object.hasOwn(sides, side) || !controlId || !feedback || !note?.trim() || note.length > 80)
    return hold('需要角色、控制权编号、完整反馈编号和不超过 80 字的交接说明');
  const page = api(['control', design]);
  const row = page.items?.find(i => i.designId === design);
  const ctl = row?.control, who = page.continuation;
  if (!row?.mine || !page.actorId || !page.projectId || row.state !== 'working' ||
      ctl?.id !== controlId || ctl.holder.id !== page.actorId || kindOf(ctl.holder) !== side ||
      who?.actor?.id !== page.actorId || kindOf(who.actor) !== side || who.controlId !== ctl.id ||
      who.feedbackId !== feedback || ctl.feedbackId !== feedback || !ctl.accepted?.at)
    return hold('当前指派与本次交接不一致');
  const target = to || ctl.from?.id;
  const people = api(['feedback-assignees']);
  if (!target || people.projectId !== page.projectId ||
      !people.items?.some(a => a.id === target && kindOf(a) === other))
    return hold('未找到对应角色的接手人，保留当前控制权');
  const messages = api(['feedback', design]);
  const thread = messages.items?.find(f => f.id === feedback);
  const reply = latestReply(thread);
  if (messages.projectId !== page.projectId || messages.designId !== design || thread?.status === 'closed' ||
      !reply || reply.author.id !== page.actorId || Date.parse(reply.at) < Date.parse(ctl.accepted.at) ||
      nextOf(reply.body)?.who !== sides[other])
    return hold('先在原线程回写这一手的结果和下一手');
  const sent = api(['control-give', design, '--control-id', ctl.id, '--feedback-id', feedback, '--to', target, '--note', note]);
  const after = api(['control', design]);
  const dest = after.items?.find(i => i.designId === design)?.control;
  if (!dest || after.projectId !== page.projectId || dest.id === ctl.id || dest.id !== sent?.result?.id ||
      dest.feedbackId !== feedback || dest.holder.id !== target || kindOf(dest.holder) !== other)
    return hold('交出后回读未确认，请重新核对原指派，勿重复交出');
  return { action: 'given', controlId: dest.id, recipient: sides[other], received: Boolean(dest.accepted),
    handled: reply.at + '|' + page.actorId };
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const design = opt('design');
  if (!/^DSN-[A-Z0-9-]+$/i.test(design ?? '') || !['check', 'claim', 'beat', 'release', 'pickup', 'pass'].includes(command)) { console.error('用法见文件开头'); process.exit(2); }
  const file = path.join(process.cwd(), '.cds', 'watch', `${design}.json`);
  const checkFile = path.join(path.dirname(file), 'checks', `${design}.json`);
  const load = name => existsSync(name) ? JSON.parse(readFileSync(name, 'utf8')) : {};
  const save = (next, target = file) => {
    mkdirSync(path.dirname(target), { recursive: true });
    const tmp = target + '.' + process.pid + '.tmp';
    writeFileSync(tmp, JSON.stringify(next, null, 1), { mode: 0o600 });
    renameSync(tmp, target);
  };
  const print = value => console.log(JSON.stringify(value));
  if (command === 'check') {
    const side = opt('side');
    if (!Object.hasOwn(sides, side)) { console.error('--side 只能是 design 或 impl'); process.exit(2); }
    return checkSnapshot(design, (assignment, read) => {
      const live = assignment();
      const state = load(file);
      const checked = state.claim ? {} : load(checkFile);
      const wanted = opt('feedback') ?? live.control.control?.feedbackId ?? (state.claim ? state.feedback : checked.feedback ?? state.feedback);
      const waiting = waitingThread(live, wanted);
      if (waiting) {
        print({ design, feedback: waiting.id, ...decide({ feedback: waiting, side, ...live }) });
        return;
      }
      const messages = read(['feedback', design]);
      if (messages.designId !== design || messages.projectId !== live.projectId || !Array.isArray(messages.items)) {
        console.error('反馈和交接回执未指向同一稿件，请重新核对'); process.exit(4);
      }
      const items = messages.items;
      const matches = wanted ? items.filter(row => row.id.startsWith(wanted)) : [];
      const feedback = matches.find(row => row.id === wanted) ?? (matches.length === 1 ? matches[0] : undefined);
      const inbox = feedback && (feedback.stage || feedback.handler) ? (read(['inbox']).items ?? []).map(row => row.feedbackId) : undefined;
      const assess = (snapshot, local) => decide({ feedback, side, state: local,
        maxRounds: Number(opt('max-rounds') ?? 3), mine: local.mine ?? [], inbox, ...snapshot });
      let current = load(file);
      let verdict = assess(live, current);
      // 读原文期间可能已转交。只有准备行动、结束或请人介入时需要再次核对。
      if (!['wait', 'busy'].includes(verdict.action)) {
        const fresh = assignment();
        current = load(file);
        verdict = assess(fresh, current);
      }
      if (!current.claim) save({ side, feedback: feedback?.id ?? wanted, checkedAt: new Date().toISOString(), last: verdict.action }, checkFile);
      print({ design, feedback: feedback?.id, ...verdict });
    });
  }
  const now = Date.now();
  const state = load(file);
  const checked = ['claim', 'release'].includes(command) && !state.claim ? load(checkFile) : {};
  if (command === 'pass') {
    const side = opt('side'), feedback = opt('feedback');
    const result = pass({ design, feedback, side, controlId: opt('control-id'), note: opt('note'), to: opt('to') }, cds);
    if (result.action === 'given') {
      const day = new Date().toISOString().slice(0,10);
      save({ ...state, side, feedback, claim: undefined, handled: result.handled,
        day, rounds: (state.day === day ? state.rounds ?? 0 : 0) + 1 });
    } else process.exitCode = 3;
    print(result);
  } else if (command === 'pickup') {
    const wait = opt('wait') ? span(opt('wait')) : 0;
    if (wait === undefined || wait > 2 * 3600_000) { console.error('单次等待不超过 2h'); process.exit(2); }
    const until = now + wait;
    for (;;) {
      const current = load(file);
      const outcome = pickup({ design, side: opt('side'), feedback: opt('feedback'), expect: opt('expect'), state: current }, cds);
      if (outcome.action !== 'wait' || Date.now() >= until) {
        if (outcome.action === 'accepted') save({ ...current, side: outcome.side, feedback: outcome.feedback,
          claim: { at: new Date().toISOString(), expectMs: span(opt('expect')), by: sides[outcome.side], controlId: outcome.controlId } });
        print(outcome);
        if (outcome.action === 'hold') process.exitCode = 3;
        return;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(60000, until - Date.now())));
    }
  } else if (command === 'claim') {
    const expectMs = span(opt('expect'));
    if (!expectMs || !opt('feedback')) { console.error('claim 需要 --feedback 和 --expect（如 3h、90m）'); process.exit(2); }
    if (claimAlive(state.claim, now)) { print({ claimed: false, reason: '这一边已有人在做这一手', claim: state.claim }); process.exit(3); }
    save({ ...state, feedback: opt('feedback'), claim: { at: new Date(now).toISOString(), beat: new Date(now).toISOString(), expectMs, by: opt('by') ?? sides[checked.side ?? state.side] ?? '' } });
    print({ claimed: true, until: new Date(now + expectMs).toISOString() });
  } else if (command === 'beat') {
    if (!state.claim) { print({ beat: false, reason: '没有认领' }); process.exit(3); }
    save({ ...state, claim: { ...state.claim, beat: new Date(now).toISOString() } });
    print({ beat: true });
  } else {
    const today = new Date(now).toISOString().slice(0, 10);
    const target = state.claim ? state.feedback : checked.feedback ?? state.feedback;
    const items = target ? cds(['feedback', design]).items ?? [] : [];
    if (JSON.stringify(load(file)) !== JSON.stringify(state)) {
      print({ released: false, reason: '读取期间认领或进度已变化，请重新检查' }); process.exit(3);
    }
    const feedback = items.find(row => row.id === target);
    const last = latestReply(feedback);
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
