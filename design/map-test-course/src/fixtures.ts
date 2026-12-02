/* 演示数据（只用于原型，不进源码差异；同一份导出到 设计文档/演示数据.json，实现取证共用）。
 * 课程与教程草稿都是虚构示例，只在模拟服务端使用。 */
import type { Course, CourseSummary, OutlineLesson, TutorialStep, TutorialTemplate } from '@/pages/learning-course/types';
import { stepShots } from './stepShots';
import reviewVideo from './assets/lesson-review.webm';
import reviewPoster from './assets/lesson-review-poster.webp';
import loopVideo from './assets/lesson-loop.webm';
import loopPoster from './assets/lesson-loop-poster.webp';
import handbook from './assets/handbook.pdf';
import p1 from './assets/handbook-p1.webp';
import p2 from './assets/handbook-p2.webp';
import p3 from './assets/handbook-p3.webp';
import p4 from './assets/handbook-p4.webp';
import p5 from './assets/handbook-p5.webp';
import p6 from './assets/handbook-p6.webp';
import p7 from './assets/handbook-p7.webp';
import p8 from './assets/handbook-p8.webp';
import kbHandbook from './assets/kb-handbook.pdf';
import kb1 from './assets/kb-p1.webp';
import kb2 from './assets/kb-p2.webp';
import kb3 from './assets/kb-p3.webp';
import courseCover from './assets/course-cover.webp';

export const COURSE_ID = 'automation-testing';

const pages = [
  [p1, '封面'], [p2, '第 1 课 · 代码评审'], [p3, '第 1 课 · 判断意见'], [p4, '第 2 课 · 视觉验收'],
  [p5, '第 3 课 · 单元测试'], [p6, '第 4 课 · 联合测试'], [p7, '第 5 课 · 闭环'], [p8, '附录 · 检查清单'],
].map(([imageUrl, title]) => ({ imageUrl, title }));
const pdf = (lessonRange: [number, number]) => ({ title: '自动化测试实践 · 教材', url: handbook, sizeLabel: '115 KB', pages, lessonRange });

const at = (i: number) => Math.round(i * 4.4 * 10) / 10;

export function initialCourse(): Course {
  const c: Course = {
    id: COURSE_ID,
    title: '自动化测试实践',
    subtitle: '用 Agent 做代码评审、视觉验收、单元测试与联合测试，发现问题后修复、复测、交付',
    wip: true,
    outcomes: ['给 Agent 足够的上下文，让意见带证据', '分清真问题与误报', '用同一组输入复测证明修好了', '写出三段式交付说明'],
    origin: { author: '周妍', template: '实战演练', templateId: 'tpl-practice' },
    lessons: [
      {
        id: 'l1', index: 1, title: '代码评审：让 Agent 先读懂改动，再下结论', minutes: 18, status: 'current', stepsDone: [], steps: [
          { id: 'l1s1', title: '找到要评审的改动', instruction: '打开这次要评审的改动（合并请求链接或改动说明），用一句话写下它要解决的需求。', expected: '手上有两样东西：改动链接、一句话需求。', explain: { kind: 'video', atSec: at(1), untilSec: at(2), label: '给全上下文' }, collect: [{ key: '改动链接', label: '改动链接', placeholder: '例如 https://code.example/merge/482' }, { key: '一句话需求', label: '一句话需求', placeholder: '例如 满减和折扣叠加时先减后折，应付不低于 0' }] },
          { id: 'l1s2', title: '让智能体评审', instruction: '第 1 步写下的链接和需求已经换进下面这段话，复制给你的智能体即可。', expected: '智能体返回一份带编号的意见清单，每条都有文件、行号和能复现的输入。', agentPrompt: '请评审这个改动：{改动链接}\n需求是：{一句话需求}\n只报会让用户拿到错误结果、或让已有功能坏掉的问题。每条给出文件和行号、能复现的输入、期望与实际，按严重程度排序。没有证据的猜测不要报。', explain: { kind: 'video', atSec: at(2), untilSec: at(3), label: '意见带证据' } },
          { id: 'l1s3', title: '逐条判断', instruction: '对清单里每一条写上「采纳」或「驳回」。驳回的写一句理由，例如「函数没有共享状态，不需要加锁」。', expected: '清单每条后面都有你的结论，驳回的都有理由。', explain: { kind: 'video', atSec: at(3), untilSec: at(4), label: '逐条判断' }, collect: [{ key: '采纳的意见编号和内容', label: '你采纳的几条（编号和内容）', placeholder: '例如 1. 满减被乘上折扣率　2. 删掉了不低于 0 的保护', multiline: true }], tip: '只采纳带证据、会让用户拿到错结果的；没有证据的猜测、和需求无关的建议都驳回。例如函数没有共享状态却被建议「加锁」，驳回。' },
          { id: 'l1s4', title: '让智能体修复并复测', instruction: '把采纳的几条交给智能体修复，并让它用同一组输入重跑测试。', expected: '智能体说明改了哪几处，测试全部通过。', agentPrompt: '请修复下面这几条意见：{采纳的意见编号和内容}\n只改这几处，不要顺手改别的。改完后用同一组输入重跑相关测试，告诉我改了哪些文件、测试结果如何。', explain: { kind: 'video', atSec: at(4), untilSec: at(5), label: '修完复测' } },
        ],
        keyPoints: ['上下文给全：diff、需求、测试三样一起交', '每条意见要有文件、行号和能复现的输入', '判断归你，复测归测试'],
        summary: '把 diff、需求和测试一起交给 Agent，要求每条意见带文件、行号和能复现的输入，再由你逐条判断。',
        media: {
          video: {
            url: reviewVideo, posterUrl: reviewPoster, durationSec: 27.1, resumeAtSec: 9,
            chapters: [{ atSec: 0, title: '评审要回答什么' }, { atSec: at(1), title: '给全上下文' }, { atSec: at(2), title: '意见带证据' }, { atSec: at(3), title: '逐条判断' }, { atSec: at(4), title: '修完复测' }, { atSec: at(5), title: '小结' }],
            transcript: [
              { atSec: 0, text: '评审不是挑语法，而是判断这次改动会不会让用户拿到错的结果。' },
              { atSec: at(1), text: '第一步，把改动的 diff、需求原文、相关测试一起交给 Agent。缺一样，它就只能猜。' },
              { atSec: at(2), text: '第二步，要求每条意见带证据：文件、行号，和一个能复现问题的输入。' },
              { atSec: at(3), text: '第三步，逐条判断。Agent 也会误报，比如给纯计算函数建议加锁。看证据，不看语气。' },
              { atSec: at(4), text: '第四步，修完必须复测。同一组输入再跑一遍，红变绿才算修好。' },
              { atSec: at(5), text: '三句话带走：上下文给全，意见要证据，判断归你、复测归测试。' },
            ],
          },
          pdf: pdf([2, 3]),
          article: {
            readMinutes: 6,
            blocks: [
              { type: 'p', text: '代码评审最常见的失败，是 Agent 给了十几条意见，看上去很专业，你却不知道哪条该改。问题不在 Agent，而在交给它的材料和你要求它交回的东西。' },
              { type: 'figure', imageUrl: stepShots.l1s2, caption: '交对了材料，Agent 返回的是这样一份清单：每条带文件、行号与严重程度，你只需要逐条判断。' },
              { type: 'h2', id: 'context', text: '一、交给 Agent 的三样材料' },
              { type: 'list', items: ['改动 diff：它才知道改了哪些行', '需求原文：它才知道本来要做到什么，不会把需求当缺陷', '相关测试：它才知道现在如何证明，建议才能被验证'] },
              { type: 'h2', id: 'prompt', text: '二、一条可以直接用的提示词' },
              { type: 'code', lang: 'text', code: '请评审这次改动：\n1. 只报会让用户拿到错误结果、或让已有功能坏掉的问题\n2. 每条给出：文件:行号、能复现的输入、期望与实际\n3. 按 P0 / P1 / P2 排序，风格建议放最后\n4. 没有证据的猜测不要报', caption: '把需求原文和 diff 附在这段提示词后面' },
              { type: 'callout', tone: 'tip', title: '为什么要「能复现的输入」', text: '有了输入，你和测试都能独立验证这条意见；没有输入的意见，只能靠信任。' },
              { type: 'h2', id: 'judge', text: '三、逐条判断：采纳、驳回、记录' },
              { type: 'p', text: '采纳：证据可复现，影响用户结果。驳回：前提不成立，比如函数是纯计算，却被建议加锁。记录：有价值但不在本次范围，登记到后续。' },
              { type: 'callout', tone: 'warn', title: '最容易误报的三类', text: '并发、性能、安全类意见最容易「听起来很对」。先问：这段代码真的有共享状态、真的在热路径、真的接收外部输入吗？' },
              { type: 'h2', id: 'next', text: '四、下一步' },
              { type: 'p', text: '读完往下看「跟着做」：把优惠券叠加计算的改动交给你的智能体评审，再一起找出那一处误报。' },
            ],
          },
        },
      },
      {
        id: 'l2', index: 2, title: '视觉验收：截图、对照、标注', minutes: 15, status: 'todo', stepsDone: [], steps: [
          { id: 'l2s1', title: '截两张图', instruction: '用同一份演示数据，在改动前和改动后的页面各截一张图；浅色和深色主题各来一组。', expected: '有四张图：改动前后 × 浅色深色。', explain: { kind: 'pdf', page: 4, label: '第 4 页 · 视觉验收' } },
          { id: 'l2s2', title: '让智能体对照', instruction: '把两张图交给智能体，请它列出差异。', expected: '一份差异清单，每条写明位置和看到了什么。', agentPrompt: '这是同一个页面改动前（第一张）和改动后（第二张）的截图。请逐处列出两者的差异，每条写明位置、改动前是什么、改动后是什么，并判断是否影响用户使用（文字截断、遮挡、对比度不足算影响）。', explain: { kind: 'pdf', page: 4, label: '第 4 页 · 视觉验收' } },
          { id: 'l2s3', title: '判断哪些是缺陷', instruction: '在清单上标出缺陷和「在容差内」。1px 左右的阴影或间距偏差算容差内。', expected: '缺陷都有标记，容差内的写了理由。', explain: { kind: 'pdf', page: 4, label: '第 4 页 · 视觉验收' }, tip: '影响使用才算缺陷：文字被截断、被遮挡、对比度不足；1px 左右的阴影或间距偏差算容差内。' },
        ],
        keyPoints: ['基线与实际用同一份演示数据截图', '桌面与手机、浅色与深色都要截', '截断、遮挡、对比度不足是缺陷；1px 偏差在容差内'],
        summary: '同一份演示数据下截基线与实际两张图，让 Agent 标出差异，你判断哪些是缺陷、哪些在容差内。',
        missingReason: { video: '本课没有视频：操作都在图文里一步步截了图' },
        media: {
          pdf: pdf([4, 4]),
          article: {
            readMinutes: 5,
            blocks: [
              { type: 'p', text: '视觉问题很难用断言写出来：按钮文字被截断、深色主题下明细看不清。最可靠的方法是对照两张截图。' },
              { type: 'h2', id: 'shoot', text: '一、怎么截' },
              { type: 'list', items: ['基线与实际用同一份演示数据', '桌面与 375 宽手机各截一张', '浅色与深色主题都要截'] },
              { type: 'callout', tone: 'warn', title: '最常见的两种缺陷', text: '按钮文案被截断看不到金额；深色主题下明细文字几乎看不清。这两种都要判为缺陷。' },
              { type: 'h2', id: 'tolerance', text: '二、容差怎么定' },
              { type: 'p', text: '文字截断、遮挡、对比度低于 4.5 一律是缺陷；阴影 1px 偏差这类肉眼难辨的差异，在容差内。' },
            ],
          },
        },
      },
      {
        id: 'l3', index: 3, title: '单元测试：先写一条会失败的测试', minutes: 16, status: 'todo', stepsDone: [], steps: [
          { id: 'l3s1', title: '让智能体写测试', instruction: '把被测的功能说明交给智能体，请它补测试。', expected: '智能体给出几条测试，每条写明测什么。', agentPrompt: '请为 {功能名称} 补单元测试，覆盖：{要覆盖的情况}。每条测试先在旧代码上失败、修复后通过；不要依赖当前时间和随机数。', explain: { kind: 'pdf', page: 5, label: '第 5 页 · 单元测试' }, collect: [{ key: '功能名称', label: '要测的功能', placeholder: '例如 优惠券叠加计算' }, { key: '要覆盖的情况', label: '要覆盖的情况', placeholder: '例如 满减后再打折、优惠后不低于 0、券过期', multiline: true }] },
          { id: 'l3s2', title: '删掉会时好时坏的测试', instruction: '逐条看测试：只要它的结果会随日期、随机数或执行顺序变化，就删掉。', expected: '留下的每条测试，失败时都能说明代码坏了。', explain: { kind: 'pdf', page: 5, label: '第 5 页 · 单元测试' }, tip: '问自己：明天再跑、换个顺序跑，结果会不会变？会变就删。' },
          { id: 'l3s3', title: '跑一遍', instruction: '让智能体把测试跑三遍。', expected: '三遍结果一致，全部通过。', agentPrompt: '请把刚才保留的测试连续运行三次，告诉我每次的结果。如果有任何一次结果不同，指出是哪条测试。', explain: { kind: 'pdf', page: 5, label: '第 5 页 · 单元测试' } },
        ],
        keyPoints: ['每条测试先在旧代码上失败，再在修复后通过', '不依赖当前时间与随机数', '审测试和审代码一样严'],
        summary: '让 Agent 生成测试，但每条都要先在旧代码上失败、修复后通过；依赖时间或随机数的测试要删掉。',
        missingReason: { video: '本课没有视频：图文与教材已覆盖' },
        media: {
          pdf: pdf([5, 5]),
          article: { readMinutes: 5, blocks: [
            { type: 'p', text: '测试的价值在于：它失败时，你确定是代码坏了。依赖当前时间的测试做不到这一点。' },
            { type: 'h2', id: 'prompt', text: '一、提示词' },
            { type: 'code', lang: 'text', code: '为 applyCoupons 补单元测试：\n1. 覆盖满减后再折扣、金额归零、四舍五入到分\n2. 每条先在旧代码上失败，再在修复后通过\n3. 不要依赖当前时间与随机数' },
            { type: 'h2', id: 'review', text: '二、审测试和审代码一样严' },
            { type: 'p', text: '一条测试如果今天绿明天红，你就不知道它证明了什么。删掉它，比留着更安全。' },
          ] },
        },
      },
      {
        id: 'l4', index: 4, title: '联合测试：把真实链路串起来', minutes: 14, status: 'todo', stepsDone: [], steps: [
          { id: 'l4s1', title: '写下要串起来的链路', instruction: '用一行写清用户要走的路，例如「加购 → 选券 → 下单 → 订单详情」。', expected: '有一行链路说明。', explain: { kind: 'pdf', page: 6, label: '第 6 页 · 联合测试' }, collect: [{ key: '链路', label: '要串起来的链路', placeholder: '例如 加购 → 选券 → 下单 → 订单详情' }] },
          { id: 'l4s2', title: '让智能体在预览地址上走一遍', instruction: '把链路和预览地址交给智能体，请它按真实页面走一遍并核对。', expected: '智能体报告每一步页面上看到的内容，最后的金额与接口返回一致。', agentPrompt: '请在 {预览地址} 上按这条链路走一遍：{链路}。每一步告诉我页面上看到了什么；最后核对页面显示的金额是否等于接口返回的金额。不要用本地模拟数据。', explain: { kind: 'pdf', page: 6, label: '第 6 页 · 联合测试' }, collect: [{ key: '预览地址', label: '预览地址', placeholder: '例如 https://feature-coupon.preview.example' }] },
        ],
        keyPoints: ['单元测试证明不了接口与页面对得上', '联合测试打真实预览地址，不打本地桩', '断言页面显示 = 接口返回'],
        summary: '每个函数都对，拼在一起仍可能错。联合测试打真实部署的预览地址，断言页面显示与接口返回一致。',
        missingReason: { video: '本课没有视频：图文与教材已覆盖' },
        media: {
          pdf: pdf([6, 6]),
          article: { readMinutes: 4, blocks: [
            { type: 'p', text: '接口字段名不一致、金额单位一个是元一个是分，单元测试都发现不了。' },
            { type: 'h2', id: 'shape', text: '一、一条联合测试的形状' },
            { type: 'code', lang: 'text', code: '加购 → 选券 → 下单接口 → 订单详情页\n断言：页面显示的应付金额 = 接口返回的 payable' },
            { type: 'callout', tone: 'tip', title: '打真实部署', text: '联合测试打预览地址，不打本地桩；桩只能证明你写的桩是对的。' },
          ] },
        },
      },
      {
        id: 'l5', index: 5, title: '闭环：修复、复测、交付', minutes: 12, status: 'todo', stepsDone: [], steps: [
          { id: 'l5s1', title: '整理改了什么', instruction: '把这次采纳并修复的问题列成清单，驳回的单独列出并附理由。', expected: '两份清单：已修复、已驳回（带理由）。', explain: { kind: 'video', atSec: at(1), untilSec: at(2), label: '修复' }, collect: [{ key: '已修复的问题', label: '已修复', placeholder: '例如 满减被乘上折扣率；不低于 0 的保护', multiline: true }, { key: '已驳回的问题和理由', label: '已驳回（附理由）', placeholder: '例如 建议加锁：函数没有共享状态', multiline: true }] },
          { id: 'l5s2', title: '让智能体起草交付说明', instruction: '把清单和测试结果交给智能体，请它按三段式起草。', expected: '一份三段式交付说明：能做什么、怎么证明、还没做到什么。', agentPrompt: '请根据下面的内容起草交付说明，分三段：现在能做什么、怎么证明（写测试数量和结果）、还没做到什么（写已知边界）。不要写「应该没问题」这类没有证据的话。\n已修复：{已修复的问题}\n已驳回：{已驳回的问题和理由}\n测试结果：{测试结果}', explain: { kind: 'video', atSec: at(3), untilSec: at(4), label: '交付说明' }, collect: [{ key: '测试结果', label: '测试结果', placeholder: '例如 单元 3 条、联合 1 条，连续 3 遍全部通过' }] },
          { id: 'l5s3', title: '自己读一遍再交', instruction: '逐句读：每一句都要能指到一条证据，指不到的删掉或挪到「还没做到」。', expected: '交付说明里每句话都有出处。', explain: { kind: 'video', atSec: at(3), untilSec: at(4), label: '交付说明' }, tip: '每一句都要能指到一条证据；指不到的删掉，或挪到「还没做到」。' },
        ],
        keyPoints: ['只改被证实的问题，驳回写理由', '用同一组输入复测', '交付说明三段：能做什么 · 怎么证明 · 还没做到'],
        summary: '只改被证实的问题，用同一组输入复测，写出三段式交付说明：能做什么、怎么证明、还没做到什么。',
        media: {
          video: {
            url: loopVideo, posterUrl: loopPoster, durationSec: 22.6,
            chapters: [{ atSec: 0, title: '三件事' }, { atSec: at(1), title: '修复' }, { atSec: at(2), title: '复测' }, { atSec: at(3), title: '交付说明' }, { atSec: at(4), title: '小结' }],
            transcript: [
              { atSec: 0, text: '一次交付要回答三件事：改了什么、怎么证明、还剩什么。' },
              { atSec: at(1), text: '修复只改被证实的问题。驳回的意见写清理由，不顺手多改。' },
              { atSec: at(2), text: '复测用同一份输入证明：单元测试守住边界，联合测试守住整条链路。' },
              { atSec: at(3), text: '交付说明三段式：能做什么，怎么证明，还有什么没做到。' },
              { atSec: at(4), text: '没复测的修复不算修复。交付说明里没有证据的那句话，就是下一次返工。' },
            ],
          },
          pdf: pdf([7, 8]),
          article: { readMinutes: 4, blocks: [
            { type: 'h2', id: 'note', text: '交付说明模板' },
            { type: 'code', lang: 'text', code: '能做什么：满减与折扣叠加后金额正确\n怎么证明：单元测试 12/12，联合测试 3/3\n还没做到：多币种未覆盖，已登记' },
            { type: 'p', text: '每一句都要能指向一条证据。写不出证据的那句，要么删掉，要么移到「还没做到」。' },
          ] },
        },
      },
    ],
  };
  return { ...c, lessons: c.lessons.map(l => ({ ...l, steps: l.steps.map(st => ({ ...st, expectedImage: stepShots[st.id] })) })) };
}

export function summaryOf(course: Course): CourseSummary {
  const next = course.lessons.find(l => l.status !== 'done');
  return {
    id: course.id, title: course.title, subtitle: course.subtitle, wip: course.wip, level: '入门到实战',
    lessonCount: course.lessons.length, lessons: course.lessons.map(l => ({ id: l.id, shortTitle: l.title.split('：')[0] })), minutes: course.lessons.reduce((s, l) => s + l.minutes, 0), coverUrl: course.id === COURSE_ID ? courseCover : undefined,
    progress: { lessonsDone: course.lessons.filter(l => l.status === 'done').length, stepsDone: course.lessons.reduce((n, l) => n + l.stepsDone.length, 0), stepsTotal: course.lessons.reduce((n, l) => n + l.steps.length, 0), nextLessonId: next?.id, nextLessonTitle: next ? `第 ${next.index} 课` : undefined },
    origin: course.origin,
  };
}

/* ---------------- 教程智能体 ---------------- */

export const templates: TutorialTemplate[] = [
  { id: 'tpl-onboarding', name: '上手教程', summary: '让新人从零把一件事做成，适合工具、系统、流程的入门', structure: '3–5 课 · 每课 3–5 步', shape: { lessons: 4, steps: 4 } },
  { id: 'tpl-practice', name: '实战演练', summary: '围绕一个真实任务，从准备到交付走一遍完整闭环', structure: '4–6 课 · 每课 3–6 步', shape: { lessons: 5, steps: 5 } },
  { id: 'tpl-training', name: '培训课程', summary: '讲清概念与规则，每课配一个小练习巩固', structure: '5–8 课 · 每课 2–3 步', shape: { lessons: 6, steps: 2 } },
  { id: 'tpl-manual', name: '操作手册', summary: '按场景查用的分步手册，不追求顺序学完', structure: '按场景分课 · 每课 4–8 步', shape: { lessons: 3, steps: 6 } },
];

export const sourceLibrary = {
  sample: { id: 'src-sample', kind: 'sample' as const, name: '示例资料：MAP 知识库使用说明.md', meta: '示例 · 4,820 字', status: 'ready' as const },
  knowledge: { id: 'src-kb', kind: 'knowledge' as const, name: '知识库 · 客服组操作手册', meta: '知识库文档 · 12 条', status: 'ready' as const },
};

export const kbOutline: OutlineLesson[] = [
  { id: 'kb1', title: '建一个团队知识库', goal: '给团队建一个名称清楚、范围合适的知识库', stepTitles: ['新建知识库', '设定可见范围', '请智能体写库说明'] },
  { id: 'kb2', title: '上传与整理文档', goal: '把散落的资料变成「一条讲一件事」的条目', stepTitles: ['上传整份资料', '请智能体拆分并起标题', '检查拆分结果'] },
  { id: 'kb3', title: '用标签和目录让人找得到', goal: '让同事三下之内找到要的那一条', stepTitles: ['定标签', '整理目录', '找同事试搜一次'] },
  { id: 'kb4', title: '分享给同事并收集反馈', goal: '把知识库用起来，并持续改掉没帮助的条目', stepTitles: ['生成分享链接', '开启反馈', '每周改一条'] },
];

const kbPdf = (lessonRange: [number, number]) => ({ title: '新同事用 MAP 知识库整理团队文档', url: kbHandbook, sizeLabel: '62 KB', pages: [[kb1, '封面'], [kb2, '建库与整理'], [kb3, '找得到、用得上']].map(([imageUrl, title]) => ({ imageUrl, title })), lessonRange });
const kbSteps: Record<string, TutorialStep[]> = {
  kb1: [
    { id: 'kb1s1', title: '新建知识库', instruction: '在 MAP 左侧点「知识库」，再点「新建」，名称写成「团队 · 用途」，例如「客服组 · 操作手册」。', expected: '知识库列表里出现你新建的库。', explain: { kind: 'pdf', page: 2, label: '第 2 页 · 建库与整理' }, collect: [{ key: '名称', label: '知识库名称', placeholder: '例如 客服组 · 操作手册' }] },
    { id: 'kb1s2', title: '设定可见范围', instruction: '先选「团队内可见」。等内容整理好，再决定是否对全员开放。', expected: '知识库名称旁显示「团队内」。', explain: { kind: 'pdf', page: 2, label: '第 2 页 · 建库与整理' } },
    { id: 'kb1s3', title: '请智能体写库说明', instruction: '复制下面的话给你的智能体，把生成的说明贴到知识库简介里。', expected: '简介里写清这个库放什么、不放什么、谁来维护。', agentPrompt: '请帮我为团队知识库写一段 100 字以内的简介。知识库名称：{名称}。写清三件事：这里放什么、不放什么、有问题找谁（{维护人}）。', explain: { kind: 'pdf', page: 2, label: '第 2 页 · 建库与整理' }, collect: [{ key: '维护人', label: '维护人', placeholder: '例如 周妍' }] },
  ],
  kb2: [
    { id: 'kb2s1', title: '上传整份资料', instruction: '把手头的操作文档整份上传，不用先自己拆。', expected: '资料出现在知识库里，系统显示已读取的字数。', explain: { kind: 'pdf', page: 2, label: '第 2 页 · 建库与整理' } },
    { id: 'kb2s2', title: '请智能体拆分并起标题', instruction: '把资料原文贴进下面的空里，再复制给你的智能体。', expected: '得到若干条目，每条一个问题式标题。', agentPrompt: '请把下面这份资料拆成若干条知识条目，每条只讲一件事；标题写成同事会问的问题，例如「怎么给客户退款？」。保留原文的关键步骤，不要补充资料里没有的内容。\n资料：{粘贴原文}', explain: { kind: 'pdf', page: 2, label: '第 2 页 · 建库与整理' }, collect: [{ key: '粘贴原文', label: '资料原文', placeholder: '把要拆分的资料原文贴在这里', multiline: true }] },
    { id: 'kb2s3', title: '检查拆分结果', instruction: '逐条看：一条里讲了两件事的就再拆；标题看不出讲什么的就改。', expected: '每条标题一看就知道它回答什么问题。', explain: { kind: 'pdf', page: 2, label: '第 2 页 · 建库与整理' }, tip: '一条只回答一个问题；标题读起来像同事会问的话。' },
  ],
  kb3: [
    { id: 'kb3s1', title: '定标签', instruction: '按业务对象定 3–6 个标签，例如订单、退款、发票，给每条打上。', expected: '每条至少有一个标签。', explain: { kind: 'pdf', page: 3, label: '第 3 页 · 找得到、用得上' } },
    { id: 'kb3s2', title: '整理目录', instruction: '目录最多两层。超过两层的，说明该拆成两个知识库。', expected: '目录不超过两层。', explain: { kind: 'pdf', page: 3, label: '第 3 页 · 找得到、用得上' } },
    { id: 'kb3s3', title: '找同事试搜一次', instruction: '请一位同事用他自己的说法搜三个问题，记下没搜到的。', expected: '三个问题都搜到了；没搜到的已补关键词。', explain: { kind: 'pdf', page: 3, label: '第 3 页 · 找得到、用得上' }, tip: '让同事用自己的话搜，不要先告诉他标题。' },
  ],
  kb4: [
    { id: 'kb4s1', title: '生成分享链接', instruction: '在知识库右上角点「分享」，复制链接发到团队群。', expected: '同事能用链接打开知识库。', explain: { kind: 'pdf', page: 3, label: '第 3 页 · 找得到、用得上' } },
    { id: 'kb4s2', title: '开启反馈', instruction: '在设置里打开「有帮助 / 没帮助」。', expected: '每条底部出现两个反馈按钮。', explain: { kind: 'pdf', page: 3, label: '第 3 页 · 找得到、用得上' } },
    { id: 'kb4s3', title: '每周改一条', instruction: '每周看一次「没帮助」最多的条目，请智能体帮你改写。', expected: '那一条的「没帮助」次数开始下降。', agentPrompt: '下面这条知识条目被同事标了很多次「没帮助」。请站在第一次遇到这个问题的新同事角度改写：先给结论，再给步骤，最后写常见错误。不要加入原文没有的事实。\n原文：{条目内容}', explain: { kind: 'pdf', page: 3, label: '第 3 页 · 找得到、用得上' }, collect: [{ key: '条目内容', label: '那条知识的原文', placeholder: '把「没帮助」最多的那一条贴在这里', multiline: true }] },
  ],
};

export function kbCourse(): Course {
  return {
    id: 'kb-team-docs', title: '新同事用 MAP 知识库整理团队文档', subtitle: '建库、上传整理、让人找得到、分享收反馈，四课跟着做', wip: false,
    outcomes: [], origin: { author: '林知夏', template: '上手教程', templateId: 'tpl-onboarding' }, draftId: 'draft-onboard',
    lessons: kbOutline.map((o, i) => ({
      id: o.id, index: i + 1, title: o.title, summary: o.goal + '。', keyPoints: o.stepTitles, minutes: 8 + i * 2, status: i === 0 ? 'current' : 'todo',
      missingReason: { video: '作者没有选择生成视频' },
      media: { pdf: kbPdf(i < 2 ? [2, 2] : [3, 3]), article: { readMinutes: 3, blocks: [
        { type: 'p', text: `${o.goal}。这一课只做三件事：${o.stepTitles.join('、')}。` },
        { type: 'h2', id: `${o.id}-why`, text: '为什么这样做' },
        { type: 'p', text: i === 1 ? '一条讲一件事、标题写成问题，同事搜的时候用自己的话也能搜到。' : i === 2 ? '找不到的知识等于不存在。标签按业务对象定，目录最多两层，搜索才稳定。' : i === 3 ? '知识库要被用起来才会越来越好，「没帮助」就是最直接的改进清单。' : '名称和范围定清楚，后面的人才知道什么该放进来。' },
        { type: 'callout', tone: 'tip', title: '可以让智能体代劳', text: '下面「跟着做」里带「给智能体的话」的步骤，复制给你常用的智能体即可。' },
      ] } },
      steps: kbSteps[o.id].map(s => ({ ...s, expectedImage: stepShots[s.id] })), stepsDone: [],
    })),
  };
}

const testOutline: OutlineLesson[] = initialCourse().lessons.map(l => ({ id: l.id, title: l.title, goal: l.summary, stepTitles: l.steps.map(s => s.title) }));
const ticketOutline: OutlineLesson[] = [
  { id: 'tk1', title: '看懂一张工单', goal: '读懂工单里的客户诉求、订单与优先级', stepTitles: ['打开工单列表', '读懂一张工单'] },
  { id: 'tk2', title: '查订单与历史', goal: '在回复前找全订单与历史沟通', stepTitles: ['查订单', '请智能体总结历史沟通'] },
  { id: 'tk3', title: '回复与升级', goal: '按话术回复，超出权限的及时升级', stepTitles: ['请智能体起草回复', '判断是否升级'] },
];
const weeklyOutline: OutlineLesson[] = [
  { id: 'wk1', title: '准备本周素材', goal: '把本周做的事收集到一处', stepTitles: ['导出提交记录', '列出会议与决定'] },
  { id: 'wk2', title: '让周报智能体起草', goal: '用周报智能体按团队模板起草', stepTitles: ['选模板', '贴入素材', '检查初稿'] },
  { id: 'wk3', title: '改成自己的话并提交', goal: '删掉空话，补上数字与下周计划', stepTitles: ['删空话', '补数字', '提交'] },
];
const defectOutline: OutlineLesson[] = [
  { id: 'df1', title: '一条好缺陷长什么样', goal: '知道标题、复现步骤、期望与实际怎么写', stepTitles: ['看一条好例子'] },
  { id: 'df2', title: '在缺陷管理里提交', goal: '用缺陷智能体提交并补全截图', stepTitles: ['打开提交面板', '请智能体整理描述'] },
];

export const draftSeeds = { testOutline, ticketOutline, weeklyOutline, defectOutline, kbOutline };
