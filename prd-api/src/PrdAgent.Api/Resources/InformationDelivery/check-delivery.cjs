'use strict';
// MAP 提供的只读预检。在工作区内运行，任何资料和补答都仅作为数据读取。
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.dirname(__dirname);
const { deliveryCourse: contract, chapterPlan, pendingBoundaries } =
  JSON.parse(fs.readFileSync(path.join(__dirname, 'task.json'), 'utf8')).input;
const file = path.join(root, 'assets', 'delivery.json');
assert(fs.lstatSync(path.dirname(file)).isDirectory() && fs.lstatSync(file).isFile(), '请保存实际课程文件');
assert(fs.statSync(file).size <= 24000, '课程超过 24000 字节，请压缩重复内容');
let course;
try { course = JSON.parse(fs.readFileSync(file, 'utf8')); }
catch { throw Error('assets/delivery.json 必须是完整的 UTF-8 JSON'); }
const text = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
const list = (xs, min) => Array.isArray(xs) && xs.length >= min && xs.length <= 12 && xs.every(x => text(x, 800));
assert(list(course?.openQuestions, 0), 'openQuestions 必须是字符串数组，保留未决事项，无待答问题时为 []');
const ids = course.appliedCorrections;
const expected = contract.expectedCorrectionIds;
assert(Array.isArray(ids) && ids.length === expected.length && ids.every((id, i) => typeof id === 'string' && id === expected[i]),
  '请逐条核对并落实作者裁定，再将 appliedCorrections 写为与 input.deliveryCourse.expectedCorrectionIds 严格一致的字符串数组，不要写对象');
assert(Array.isArray(course.chapters) && course.chapters.length >= 1 && course.chapters.length <= 12, 'chapters 应有 1 至 12 章');
function prohibited(line, at) {
  const clause = line.slice(0, at).split(/[，,。；;！!？?\n]/).at(-1) ?? '';
  return /禁止|不得|不能|不可|严禁|不要|不允许|不代表|不应|无需|不再|不准|避免|勿|并非|[不未没无非别]\s*$/.test(clause);
}

function misconception(clause) {
  return /误以为|误认为|误当|错以为|误解为|误读成|误解是|误区是|错把|错当|是错的|是错误的|是误操作|是误解|是误读|是误区/.test(clause);
}

function refuted(line, at) {
  const prefix = line.slice(0, at).split(/[，,。；;！!？?\n]/).at(-1) ?? '';
  const [clause, next] = line.slice(at).split(/[，,。；;！!？?\n]/, 2);
  return misconception(prefix + clause) ||
    /^\s*(?:这|这个|这种|以上|上述|这样)(?:做法|说法|判断|理解|做)?(?:是误解|是错误|是错的|是误读|是误区|并不正确|不对|不正确)/.test(next ?? '');
}

function correction(labels) {
  return labels.length === 2 && misconception(labels[0]) && !misconception(labels[1]) &&
    /^(其实|实际上?|正确(?:做法|说法|的是)|原文(?:写明|明确|允许|规定|说|是)|应当|应该).+/.test(labels[1]);
}

function preservesRelation(line, scene) {
  const { kind, labels } = scene;
  if (kind === 'decision' || kind === 'correction') return true; // separately validated as a complete pair
  if (kind === 'handoff' || kind === 'options') {
    if (kind === 'handoff' && labels.length !== 2) return false;
    return line.split(/[。！？!?\n；;]/).some(statement => {
      let end = 0;
      for (const label of labels) {
        const at = statement.indexOf(label, end);
        if (at < 0 || prohibited(statement, at) || refuted(statement, at)) return false;
        if (end && kind === 'handoff' && !/(?:交给|交到|移交|递给|转给|送给|发送至|发给|传给|传递给|转交|通知|告知|交由|交付给|提交给|交至)$/.test(statement.slice(end, at).trimEnd())) return false;
        end = at + label.length;
      }
      return kind !== 'options' || /选择|可选|任选|可以|或|也可|可用|可按|可读|可听|可看|可通过/.test(statement.slice(0, end));
    });
  }
  let offset = 0;
  for (const label of labels) {
    const at = line.indexOf(label, offset);
    if (at < 0 || prohibited(line, at) || (kind === 'sequence' && refuted(line, at))) return false;
    if (kind === 'sequence') offset = at + label.length;
  }
  return true;
}

function teachesChoice(focus, p) {
  const choice = p.choices[p.correct];
  const at = focus.indexOf(choice);
  return at >= 0 && !prohibited(focus, at) && !refuted(focus, at) && /^[。.!！]/.test(p.answer.trimStart().slice(choice.length).trimStart());
}

let practice = false;
for (const [i, chapter] of course.chapters.entries()) {
  assert(text(chapter?.title, 100) && text(chapter.narration, 1600) && list(chapter.steps, 1) && list(chapter.basis, 1),
    '请核对第 ' + (i + 1) + ' 章的 title、narration、steps 和 basis');
  if (text(chapter.practice?.question, 300) && text(chapter.practice?.answer, 800)) practice = true;
}
// 只提示本轮工作区修改无依据的假设，不能把同一问题中的真实时限冲突一并消掉。
if (contract.timeZoneContext === false) {
  for (const [i, question] of course.openQuestions.entries()) {
    const premise = question.normalize('NFKC').replace(/\s/g, '');
    assert(!/(?:跨|不同|多个|何种|哪个|哪一|哪种|什么|谁的|何地的)时区/.test(premise),
      '待答第 ' + (i + 1) + ' 项可能引入了额外的跨时区场景。重新核对网页和课程，只移除无依据的假设，不补写时区。若原文存在不同地点或时间基准，直接引用双方的规定并询问采用哪条。保留时限、例外、真实冲突和所有其他待答事项。');
  }
}
if (!course.openQuestions.length) {
  if (contract.lessonVersion === 2 && !pendingBoundaries?.length) {
    assert.equal(course.lessonVersion, 2, '请在课程根对象写入 lessonVersion 数字 2，按互动教程要求修正分镜与练习');
    const norm = s => s.normalize('NFKC').replace(/\s/g, '').toUpperCase();
    const labels = (values, max, length) => Array.isArray(values) && values.length >= 2 && values.length <= max
      && values.every(x => text(x, length) && x.trim() === x && !/[\x00-\x1f\x7f-\x9f]/.test(x))
      && new Set(values.map(norm)).size === values.length;
    const questions = new Set(), covered = new Map(), values = new Set();
    const includesValue = (s, v) => new RegExp('(?<![0-9.:])' + v + '(?![0-9]|[.:][0-9])').test(s);
    function checkScene(scene, narration, where, checkRelation) {
      assert(['handoff', 'sequence', 'decision', 'clock', 'split', 'options', 'extract', 'complete', 'correction'].includes(scene?.kind)
        && labels(scene.labels, 3, 14) && scene.labels.every(s => narration.includes(s)),
        where + '的 scene 需有效 kind 和 labels，逐字从本章 narration 选取 2 至 3 个不同短语，每个 1 至 14 字。');
      if (['extract', 'complete'].includes(scene.kind))
        assert(scene.labels.length === 2, where + '的 extract 或 complete 仅用两个标签，分别为原件与提炼结果、缺口与补充动作。');
      if (scene.kind === 'correction') assert(correction(scene.labels),
        where + '的 correction 必须用“有人误以为……，其实……。”。后半句写明核准的做法。');
      if (scene.kind === 'decision' || scene.kind === 'correction') {
        const pairs = narration.split(/(?<=[。！？!?\n；;])/);
        assert(scene.labels.length === 2 && pairs.some(s => {
          const parts = s.replace(/[。！!\n；;]$/, '').split(/[，,]/);
          return !/[？?]$/.test(s) && parts.length === 2 && parts.every((part, i) => part.trim() === scene.labels[i]);
        }), where + '的分镜必须逐字取自完整陈述句“完整条件，完整行动。”或“有人误以为……，其实……。”，逗号前后各一项，不可截去否定、前提或例外。');
      }
      if (checkRelation)
        assert(preservesRelation(narration, scene),
          where + '的图解不能反转交接方向或把禁止动作画成可执行操作。交接用主动句“A 把材料交给 B”，并列标签取自同一个明确可选的句子，各动作按讲稿先后写。');
      const v = scene.value;
      if (scene.kind === 'split' || scene.kind === 'clock') {
        assert(typeof v === 'string' && (scene.kind === 'clock'
          ? /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v) : /^[1-9]\d{0,2}$/.test(v) && +v >= 2 && +v <= 400)
          && includesValue(narration, v),
          where + '的 scene.value 必须是讲稿中实际出现的完整数值字符串，clock 用 HH:mm，split 用 2 至 400 的整数。');
        values.add(v);
      } else assert(!('value' in scene), where + '的分镜无需 value，请删去该字段。');
    }
    for (const [i, ch] of course.chapters.entries()) {
      const where = '第 ' + (i + 1) + ' 章';
      const sentences = ch.narration.split(/[。！？!?\n]/).map(norm).filter(s => s.length >= 8);
      assert(ch.narration.length <= 120 && new Set(sentences).size === sentences.length,
        where + '的讲稿最多 120 字，勿重复整句。只讲本章必要的条件、动作和例外，完整条文写进步骤和依据。');
      // Same thresholds as DeliveryLesson.Passages. A short reminder on its own is allowed.
      const checkPassage = key => {
        assert(!covered.has(key), where + '和第 ' + covered.get(key) + ' 章重复了同一段讲稿。完整讲一次条件和例外，其他章只教新的动作。');
        covered.set(key, i + 1);
      };
      for (const [j, sentence] of sentences.entries()) {
        if (sentence.length >= 32) checkPassage(sentence);
        if (j > 0 && sentences[j - 1].length + sentence.length >= 24)
          checkPassage(sentences[j - 1] + '\n' + sentence);
      }
      if ('shots' in ch) {
        const lines = ch.narration.split(/(?<=[。！？!?\n])/).filter(s => s.trim().length);
        assert(Array.isArray(ch.shots) && ch.shots.length <= 5, where + '的 shots 应为至多五项的数组。');
        checkScene(ch.scene, lines[0], where + '第一句', true);
        let last = 1;
        for (const shot of ch.shots) {
          assert(Number.isInteger(shot?.sentence) && shot.sentence > last && shot.sentence <= lines.length,
            where + '的 shots 从第二句起按句子先后填写 sentence，不可重复或越界。');
          last = shot.sentence;
          checkScene(shot, lines[last - 1], where + '第 ' + last + ' 句', true);
        }
      } else checkScene(ch.scene, ch.narration, where, contract.requirePracticeFocus);
      const p = ch.practice;
      if (p == null) continue;
      assert(text(p.question, 300) && text(p.answer, 800) && labels(p.choices, 4, 48)
        && Number.isInteger(p.correct) && p.correct >= 0 && p.correct < p.choices.length
        && p.answer.trimStart().startsWith(p.choices[p.correct]),
        where + '请核对 practice。给出题目和 2 至 4 个不同选项 choices（各不超过 48 字），correct 是从 0 开始的下标，answer 以对应正确选项的原文起头，再讲原因。没有题请省略 practice。');
      if (contract.requirePracticeFocus || 'focus' in p) {
        const at = typeof p.focus === 'string' ? ch.narration.indexOf(p.focus) : -1;
        const hint = at < 0 ? '' : p.focus;
        const end = /[。！!]$/;
        const before = ch.narration.slice(0, at).trimEnd();
        const count = (hint.match(/[。！!]/g) || []).length + (end.test(hint) ? 0 : 1);
        assert(text(hint, 76) && hint === hint.trim() && /[\p{L}\p{Nd}]/u.test(hint)
          && !/[？?\p{Cc}]/u.test(hint) && count <= 2
          && (!before || /[。！？!?]$/.test(before)) && (end.test(hint) || !ch.narration.slice(at + hint.length).trim()),
          where + '的 practice.focus 要从本章 narration 逐字引用决定本题行动的一至两句完整陈述句，含句末标点，共不超过 76 字。');
      }
      if (contract.requirePracticeFocus)
        assert(teachesChoice(p.focus, p),
          where + '的正确选项必须逐字取自 practice.focus 的可执行动作，不能把禁令或误解中的动作判为正确。选项不含句尾标点。answer 第一句写正确选项原文加句号，再解释前提和例外。');
      const q = norm(p.question);
      const spoken = norm(ch.narration), explanation = norm(p.answer);
      assert(!questions.has(q) && !spoken.includes(q) && !/参考答案|正确答案|正确选项|本题(答案|选)|答案是/.test(spoken)
        && !(explanation.length > norm(p.choices[p.correct]).length + 3 && spoken.includes(explanation)),
        where + '请换一个未出过的题目，narration 只教做法，不念练习题或公布答案。');
      questions.add(q);
    }
    for (const value of values)
      assert(course.chapters.some(ch => ch.practice && includesValue(ch.practice.question, value)),
        '请在练习题干中保留分镜里的完整数值 ' + value + ' 和对应条件，考察此时应如何行动。');
    assert(questions.size >= Math.min(course.chapters.length, 2), '请在不同章节给出至少两道有依据的选择题，只有一章时给一道。');
  }
  const spec = contract.spokenPractice;
  if (spec && !pendingBoundaries?.length) for (const [i, chapter] of course.chapters.entries()) {
    if (!spec.titles.includes(chapter.title.normalize('NFKC').replace(/\s/g, ''))) continue;
    const task = chapter.practice;
    assert(text(task?.question, 300) && text(task?.answer, 800),
      '第 ' + (i + 1) + ' 章请补齐 practice.question 和 practice.answer，题目及答案必须有原文依据');
    assert.equal(chapter.narration.trim() === task.question.trim() + spec.bridge + task.answer.trim(), true,
      '第 ' + (i + 1) + ' 章请在写文件时直接赋值 narration = practice.question.trim() + input.deliveryCourse.spokenPractice.bridge + practice.answer.trim()。保留题目、完整答案与依据，不要把出题要求读给学员。');
  }
  assert(practice, '请提供至少一组基于资料的练习题和答案');
  if (chapterPlan) {
    assert(course.chapters.length === chapterPlan.count, '请核对指定章数');
    if (chapterPlan.titles.length) assert(chapterPlan.titles.every((t, i) => t === course.chapters[i]?.title), '请核对指定标题和顺序');
  }
}

// 这是给工作区作者的纠错提示。只读文件，不执行页面，不改原稿。
// 主 CDS 仍独立检查每份交付。这里按其数量分句方式提前找出来源难以对应的写法。
function attributesOf(tag) {
  const result = new Map();
  for (const match of tag.matchAll(/\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g)) {
    result.set(match[1].toLowerCase(), (match[2] ?? match[3] ?? match[4] ?? '').trim());
  }
  return result;
}

function checkSection(value) {
  const source = contract.sectionEvidence;
  if (!source?.sections?.length) return;
  const text = value.normalize('NFKC').replace(/[\s*_]/g, '').replace(/^。+|。+$/g, '')
    .replace(/&ldquo;/g, '“').replace(/&rdquo;/g, '”');
  const marker = '。依据:《' + source.title + '》';
  const start = text.lastIndexOf(marker);
  const content = text.slice(0, start);
  if (start < 0 || content.includes('《') || content.includes('作者裁定')) return;
  const cited = text.slice(start + marker.length).replace(/^[—·-]+/, '').split('、');
  if (!cited.every(name => source.sections.some(s => name === '“' + s.heading + '”'))) return;
  const missing = source.sections.filter(s => !cited.includes('“' + s.heading + '”') && s.anchors.some(a => content.includes(a)));
  if (missing.length) assert.fail('网页引用的小节未覆盖当前条件。请核对《' + source.title + '》的“'
    + missing.map(s => s.heading).join('”、“') + '”，分别标明依据或合引。');
}

// 仅对明确指向本次原件的标签核对补答中的后续职责。与收稿检查一样，只读卡片直属文字。
function checkDutyCredit(card) {
  if (!card.original || card.replyCredit || !card.pieces) return;
  function check(after, role, action, target) {
    assert(!contract.replyOnlyDuties.some(d => d.after === after && d.role === role && d.action === action && (!d.target || d.target === target)),
      '网页卡片只列了原文，却包含作者补答才有的职责。请在同一卡内区分原文和作者裁定，保留前提、责任人和动作。');
  }
  for (const text of card.pieces) {
    for (const sentence of text.split(/(?<=[。;!?])/)) {
      if (sentence.endsWith('?')) continue;
      const timeout = /超时|逾期/.exec(sentence);
      if (timeout && /批准|记录原因/.test(sentence) && !/是否|撤销|取消|(?:并非|不算|未|没有|不属于)(?:超时|逾期)|按时|正常|准时/.test(sentence)) {
        const roles = [...new Set(sentence.match(/审核人|审批人|复核人|主管|执行人|提交人|申请人|经办人|管理员/g))];
        if (roles.length === 1) {
          const start = Math.max(sentence.indexOf(roles[0]), timeout.index);
          for (const action of sentence.matchAll(/批准(?=$|[。;,!]|并|且|和|及|后|再)|记录原因/g)) {
            if (action.index < start) continue;
            const clause = sentence.slice(sentence.lastIndexOf(',', action.index) + 1, action.index);
            if (!/无须|无需|(?<!不)免|不(?!免除)|未(?!关闭)|别|没有/.test(clause)) check('超时', roles[0], action[0]);
          }
        }
      }
      const duty = /(确认|批准|审批|签收|完成|审核|验收|复核|核验|提交)(?:之)?后,?(?:再|仍然?|依然|依旧)?(?:由)?(主管|经理|[一-龥]{1,6}(?:人|员|主管|经理))(?:必须|须|应|负责|需)?(?:在[^。;,!?]{1,32}(?:前|内))?(关闭|提交|完成|交接|审批|签收|上报|交付|确认)([一-龥]{2,16})?/g;
      for (const match of sentence.matchAll(duty)) {
        const [, after, role, action, target] = match;
        const lead = sentence.slice(sentence.lastIndexOf(',', match.index) + 1, match.index);
        if (/是否|撤销|取消|不再|不采[用纳]|未$|假如/.test(lead)) continue;
        check(after, role, action, target);
      }
    }
  }
}

// 限定说明、否定或疑问不代表整张卡的出处。与收稿时的 AuthorHeading 保持一致。
const authorHeading = /^作者(?:裁定|补答)(?:已?(?:明确|规定|确认)了?(?:以下|下列|如下|当前|生效的?)?(?:执行规则|操作规则|处理方式|提交方式|规则|要求|做法|条件))?[:。]?$/;

// 标题可以和正文分列。只把明确的分区标题传给后续卡片，不能把一张卡的出处借给另一张。
const ruleCard = /^(article|aside|li|figure)$/;
const cardLine = /^(p|span|cite|small|b|strong|em|blockquote|h[1-6])$/;
function sectionCredit(element, parent, parts, titles, authorBlocks) {
  const section = element.section;
  if (!section || !parent) return;
  if (cardLine.test(element.name)) {
    const line = decode(parts.slice(element.start)).normalize('NFKC').replace(/[\s*_]/g, '').replace(/^。+|。+$/g, '');
    if (!element.inCard) {
      if (/^h[1-6]$/.test(element.name)) {
        const level = Number(element.name[1]);
        if (authorHeading.test(line) || parent.authorCaption === element.position - 1) section.authorLevel = level;
        else if (level <= section.authorLevel) section.authorLevel = 0;
      } else if (/^(p|span|small|strong)$/.test(element.name) && authorHeading.test(line)) {
        parent.authorCaption = element.position;
      }
    }
    if (line && (ruleCard.test(parent.name) || parent.name === 'div')) (parent.creditLines ??= []).push(line);
  }
  if (!element.underAuthor) return;
  // 一张卡内只有一个单行排版层时，和卡的直属文字一起核对。并列 div 仍各自负责出处。
  if (element.name === 'div' && ruleCard.test(parent.name) && element.children === 1 && element.creditLines?.length === 1) {
    (parent.wrappedLines ??= []).push(element);
    return;
  }
  if (element.wrappedLines) {
    for (const line of element.wrappedLines) {
      if (element.divCount === 1) {
        (element.creditLines ??= []).push(line.creditLines[0]);
        element.otherCitation ||= line.otherCitation;
      } else if (!line.otherCitation) {
        checkSectionLines(line.creditLines, titles, authorBlocks);
      }
    }
  }
  if (!element.otherCitation && element.creditLines) checkSectionLines(element.creditLines, titles, authorBlocks);
}

function checkSectionLines(lines, titles, authorBlocks) {
  if (lines.some(s => /《[^》]+》|(?:原文|原始资料|出处|来源)[:“]/.test(s)
    || titles.some(t => s.startsWith(t) && s.length > t.length))) return;
  // 普通业务词（如“资料提交”）不构成署名。卡内引文跟随本卡，子列表另查。
  authorBlocks.push({ sectionClaim: lines.join('。') });
}

function visibleText(html, authorBlocks, citations) {
  const block = /^(address|article|aside|blockquote|dd|div|dl|dt|figcaption|figure|footer|h[1-6]|header|li|main|nav|ol|p|section|table|tbody|td|tfoot|th|thead|tr|ul)$/i;
  const markup = /<!--[\s\S]*?-->|<\/?([a-z][\w:-]*)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/ig;
  const stack = [], parts = [];
  const groupUnit = authorBlocks && contract.actionChecks?.groupUnit;
  let groupStart = 0;
  function endGroup() {
    if (!groupUnit) return;
    const text = decode(parts.slice(groupStart)).normalize('NFKC').replace(/[\s*_]/g, '');
    checkGroupOrder('网页', text, groupUnit);
    groupStart = parts.length;
  }
  const titles = (contract.sourceTitles ?? contract.sourceNames?.map(s => s.title) ?? [])
    .map(title => title.normalize('NFKC').replace(/[\s*_]/g, '') + '·');
  let cursor = 0, hidden = 0;
  for (const tag of html.matchAll(markup)) {
    if (hidden === 0) parts.push(html.slice(cursor, tag.index));
    const raw = tag[0];
    cursor = tag.index + raw.length;
    if (!tag[1]) continue;
    const name = tag[1].toLowerCase();
    const parent = stack.at(-1)?.name;
    if ((parent === 'script' || parent === 'style') && !(raw.startsWith('</') && name === parent)) continue;
    const closing = raw.startsWith('</');
    if (!hidden && (name === 'ol' || name === 'ul')) endGroup();
    // 同层下一个 li 隐式结束上一项。只收尾当前列表，不能跨越嵌套列表。
    const endItem = !closing && name === 'li' && stack.findLast(e => /^(li|ol|ul)$/.test(e.name))?.name === 'li';
    if (closing || endItem) {
      while (stack.length) {
        const element = stack.pop();
        if (authorBlocks && !hidden) sectionCredit(element, stack.at(-1), parts, titles, authorBlocks);
        if (groupUnit && !hidden) {
          const parent = stack.at(-1);
          if (element.name === 'li' && parent?.name === 'ol') {
            const content = parts.slice(element.start);
            for (const [start, end] of (element.nestedLists ?? []).reverse())
              content.splice(start - element.start, end - start, '。');
            (parent.orderedSteps ??= []).push(decode(content));
          }
          if (element.orderedSteps) checkOrderedSteps('网页', element.orderedSteps, groupUnit);
          if (/^(ol|ul)$/.test(element.name)) {
            const item = stack.findLast(v => v.name === 'li' || v.name === 'ol' || v.name === 'ul');
            if (item?.name === 'li') (item.nestedLists ??= []).push([element.start, parts.length]);
          }
        }
        if (authorBlocks && !hidden && contract.sectionEvidence) {
          const parent = stack.at(-1);
          if (element.name === 'p' && parent && (parent.name === 'section'
              || (parent.name === 'div' && stack.at(-2)?.name === 'section'))) {
            const label = decode(parts.slice(element.start)).normalize('NFKC').replace(/[\s*_]/g, '');
            parent.endsWithCitation = label.startsWith('依据:《' + contract.sectionEvidence.title + '》');
          }
          if (element.endsWithCitation) checkSection(decode(parts.slice(element.start)));
        }
        // 只看独立的出处标签及其所在的最小区块。不能把相邻卡片的来源混在一起。
        if (authorBlocks && !hidden && parts.length - element.start <= 128) {
          const parent = stack.at(-1);
          // 只把同一卡片里紧邻的标题与未决标识合看，不能串到下一张卡。
          if (contract.singleTotal === true && parent && !pendingBoundaries?.length) {
            const label = element.blocks === 0 ? decode(parts.slice(element.start)).replace(/\s/g, '') : '';
            if (parent.countLabel && /^待作者(?:确认|核实|裁定)[。！]?$/.test(label))
              checkCountStatement('网页', '统计口径' + label);
            parent.countLabel = /^(?:统计|计算|计数)口径$/.test(label);
          }
          if (citations && element.citation) {
            citations.push(decode(parts.slice(element.start)));
          }
          if (contract.replyOnlyDuties?.length) {
            if (parent && /^(span|cite|small|strong|b|em|p|h[1-6])$/.test(element.name) && /^(article|aside|div|li|figure|blockquote)$/.test(parent.name)) {
              const text = decode(parts.slice(element.start)).normalize('NFKC').replace(/[\s*_]/g, '').replace(/^。+|。+$/g, '');
              (parent.pieces ??= []).push(text);
              const clean = text.replace(/:$/, '');
              const section = prefix => clean.startsWith(prefix) && /^[^。,;!?:]{1,60}$/.test(clean.slice(prefix.length));
              const edition = /^(?:操作|阅读|教学|培训|简明|简洁|精简|完整|图文|移动|手机|桌面|团队|试行|修订)版$/;
              if (titles.some(t => clean === '《' + t.slice(0, -1) + '》' || section('《' + t.slice(0, -1) + '》·')
                || (section(t) && !edition.test(clean.slice(t.length))))) parent.original = true;
              if (text.split(/(?<=[。;!?])/).some(c => /作者裁定|作者补答|替代裁定/.test(c)
                && !/(?:未|没有|不)(?:涉及|规定|提及|说明|明确|要求|适用)|没有作者|无作者|并非作者|不是作者|待作者|是否|[?]/.test(c)))
                parent.replyCredit = true;
            }
            checkDutyCredit(element);
          }
          if (parent && /^(span|cite|small|strong|b|em|h[1-6])$/.test(element.name)) {
            const label = decode(parts.slice(element.start)).trim();
            const normalized = label.normalize('NFKC').replace(/[\s*_]/g, '');
            if (authorHeading.test(normalized)) parent.author = true;
            else if (element.name === 'cite' && label) parent.otherCitation = true;
            else if (label.includes('·')) {
              const clean = label.normalize('NFKC').replace(/[\s*_]/g, '');
              if (titles.some(t => clean.length > t.length && clean.startsWith(t))) parent.otherCitation = true;
            }
          }
          if (element.author && !element.otherCitation && element.rules <= 1 && /^(div|li|p|dd|aside|td|section|article|figure|blockquote)$/.test(element.name)) {
            authorBlocks.push(decode(parts.slice(element.start)));
          }
        }
        if (element.hidden) hidden--;
        if (element.name === name) break;
      }
      if (hidden === 0 && block.test(name)) parts.push('。');
      if (closing) continue;
    }
    if (authorBlocks && contract.sectionEvidence && stack.length) stack.at(-1).endsWithCitation = false;
    const attrs = attributesOf(raw);
    const skip = /^(head|script|style|template|noscript)$/.test(name)
      || attrs.has('hidden') || attrs.get('aria-hidden')?.toLowerCase() === 'true'
      || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i.test(attrs.get('style') ?? '');
    if (hidden === 0 && (block.test(name) || (name === 'br' && !skip))) parts.push('。');
    if (hidden === 0 && !skip && name === 'input'
      && !/^(hidden|checkbox|radio|file|color|range)$/i.test(attrs.get('type') ?? '')) {
      parts.push(' ', attrs.get('value') || attrs.get('placeholder') || '', ' ');
    }
    if (!/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(name) && !raw.endsWith('/>')) {
      if (authorBlocks && !hidden && !skip && block.test(name) && stack.length) {
        const parent = stack.at(-1);
        parent.blocks++;
        // 同一张卡的标题不算第二条规则，原有结构计数仍用于其他自查。
        if (!/^h[1-6]$/.test(name)) parent.rules++;
      }
      const citation = citations && (/^(article|li|tr|aside|blockquote)$/.test(name)
        || (name === 'div' && /\b(?:source|citation|reference)[-_](?:card|item|entry)\b/i.test(attrs.get('class') ?? '')));
      const node = { name, hidden: skip, start: parts.length, blocks: 0, rules: 0, citation, children: 0 };
      if (authorBlocks && !hidden && !skip && stack.length) {
        const parent = stack.at(-1);
        node.position = ++parent.children;
        if (name !== 'section') {
          node.section = parent.name === 'section' ? parent : parent.section;
          if (node.section) {
            node.underAuthor = !!node.section.authorLevel;
            if (name === 'div' && ruleCard.test(parent.name)) parent.divCount = (parent.divCount ?? 0) + 1;
            node.inCard = ruleCard.test(parent.name) || parent.inCard;
          }
        }
      }
      stack.push(node);
      if (skip) hidden++;
    }
  }
  if (!hidden) parts.push(html.slice(cursor));
  endGroup();
  return decode(parts);
}

function decode(parts) {
  return parts.join('').replace(/&#(x[0-9a-f]+|\d+);/gi, (_, v) => {
    const code = /^x/i.test(v) ? parseInt(v.slice(1), 16) : Number(v);
    return code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
  }).replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ');
}

// 与主 CDS 的计数单位及主体归一保持一致。单独的“人”不足以认定是同一个主体。
const entities = Object.entries({
  PROJECT: /项目/, CUSTOMER: /客户/, USER: /用户/, CONSUMER: /消费者/, READER: /读者/, EMPLOYEE: /员工|成员/,
  CASE: /案例|样例/, ARTICLE: /文章|文档|知识|内容/, MODULE: /模块|功能/, CATEGORY: /类别|分类|种类/,
  OPERATION: /操作|流程|步骤/, SECTION: /章节|章|节/, COLUMN: /栏目|专栏/, ORGANIZATION: /企业|公司|机构|商家/,
});
const unitSubjects = { 篇: 'ARTICLE', 家: 'ORGANIZATION', 章: 'SECTION', 节: 'SECTION', 页: 'PAGE' };

function normalizedUnit(unit, subjects) {
  if (unit === '位' || unit === '人') return 'PERSON';
  if (unit !== '个') return unitSubjects[unit] ?? unit;
  if (['CUSTOMER', 'USER', 'CONSUMER', 'READER', 'EMPLOYEE'].some(key => subjects.includes(key))) return 'PERSON';
  return ['ARTICLE', 'ORGANIZATION', 'SECTION'].find(key => subjects.includes(key))
    ?? (subjects.length === 1 ? subjects[0] : unit);
}

function* quantities(input) {
  // 时钟的分钟数不能与下一词拼成计量值，例如 16:00 周六。
  const masked = input.replace(/(?<![\d:：])(?:[01]?\d|2[0-3])[:：][0-5]\d(?!\d|[:：]\d)/g, clock => clock.replace(/\d/g, ' '));
  for (const clause of masked.split(/[\r\n。！？!?；;，,：:]+/)) {
    if (!/\d/.test(clause)) continue;
    const matches = [...clause.matchAll(/(?<![A-Za-z0-9_])(\d+(?:[.,]\d+)*)\s*(个|条|次|篇|字|人|位|家|项|例|份|种|类|层|步|章|节|页)(?![A-Za-z])(?!\s*(?:月|小时))/g)];
    if (!matches.length) continue;
    const normalized = clause.replace(/\d+(?:[.,]\d+)*|%|％|￥|¥|\$|分钟|小时|天|周|月|年|万字|元|美元|人民币|KB|MB|GB|个|条|次|篇|字|人|位|家|项|例|份|种|类|层|步|章|节|页|大约|约|只需|总共|预计|可达|达到|需要|耗时|时长|total|approximately|about|around/gi, '');
    const tokens = new Set(normalized.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []);
    const words = normalized.replace(/[^\u4e00-\u9fff]/g, '');
    for (let i = 1; i < words.length; i++) tokens.add(words.slice(i - 1, i + 1));
    const detected = entities.filter(([, pattern]) => pattern.test(clause)).map(([key]) => key);
    const structural = /第\s*\d+\s*(步|章|节)(?:\b|$)|(?:本文|本页|下文|以下|使用方式|操作流程|阅读路径|页面内容).{0,16}(?:分为|包括|包含|共有)\s*\d+\s*[个条项种类层步章节]?\s*(?:步骤|阶段|部分|章节|要点|原则|方式|层级|类别|模块|区块|栏目|操作)(?:\b|$)/.test(clause);
    for (const [, value, unit] of matches) {
      const subjects = unitSubjects[unit] ? [...detected, unitSubjects[unit]] : detected;
      yield { key: Number(value) + '|' + normalizedUnit(unit, subjects), tokens, subjects, structural };
    }
  }
}

function aligns(a, b) {
  if (a.subjects.length && b.subjects.length) return a.subjects.some(s => b.subjects.includes(s));
  const need = Math.min(a.tokens.size, b.tokens.size) <= 1 ? 1 : 2;
  let count = 0;
  for (const token of b.tokens) if (a.tokens.has(token) && ++count >= need) return true;
  return false;
}

// 仅匹配肯定动作的直接宾语。查看记录、禁止登记、记录原因后按时操作都不是记时指令。
function* timeEntries(text) {
  text = text.replace(/(?:并且?|随后|(?<!不)再|以及|同时)(?=记录|登记|记下|填写|填报|记载|注明)/g, '。');
  const action = /(?:记录|登记|记下|填写|填报|记载|注明)([\u4e00-\u9fff]{0,16}?)(?:时间|时刻|日期)/g;
  for (const m of text.matchAll(action)) {
    const before = text.slice(Math.max(0, m.index - 12), m.index);
    if (/(?:无需|无须|不用|不再|禁止|不必|不得|不可|不允许|不要|免于|勿|已|查看|查阅|查询|检查|核对|历史|系统|自动|是否|可以不)$/.test(before)) continue;
    if (/^[的中里上]|并在|并于|并按|后在|然后|之后|之前|以便|规定|为准|截至/.test(m[1])) continue;
    if (/^[?？]/.test(text.slice(m.index + m[0].length))) continue;
    yield m[1].replace(/的$/, '');
  }
}

function limits(text) {
  const canonical = text.replace(/大于|高于|多于|超出/g, '超过').replace(/小于|低于/g, '少于')
    .replace(/正好|刚好|恰好/g, '等于');
  return new Set(canonical.match(/(?:不超过|不少于|超过|少于|等于)\d+(?:\.\d+)?[条份个项页次件人包天]/g) ?? []);
}

// 数量决定怎么分包，并不自然推出“准备之前必须计数”。仅检查明确的强制顺序，
// 不把讲解顺序、提交前核对、反问或否定句当成额外门槛。
function requiresCountBeforePacking(text) {
  const action = /(?:判断|统计|核对|确认)(?:归档内容|提交)?(?:总条数|总量|数量|条数)|(?:总条数|总量|数量|条数)(?:判断|统计|核对|确认)/g;
  const rule = /计数必须(?:发生)?在备包之?前|(?:必须|须)先?计数,?(?:后)?(?:才能|才可|再)备包|(?:在)?备包之?前,?(?:执行人)?(?:必须|须)先?计数|(?:必须|须)在备包之?前先?计数/g;
  const s = text.replace(action, '计数').replace(/(?:准备|制作|组装)(?:归档|提交)?包/g, '备包');
  for (const match of s.matchAll(rule)) {
    const before = s.slice(Math.max(0, match.index - 20), match.index).split(/[,。;!?]/).at(-1);
    if (/不必|不用|无需|无须|不要求|不是|不应|未要求|不能|不得|禁止|是否|并非/.test(before)) continue;
    if (/^[^,。;!]*\?/.test(s.slice(match.index + match[0].length, match.index + match[0].length + 64))) continue;
    return true;
  }
  return false;
}

// 仅当作者明确否定原文中的相对日期时，核对独立出处卡里的同一条旧指令。
// 要求旁注，不能改写原文、丢掉出处或拿另一张卡片里的说明充数。
function checkSupersededCitations(sources, answers, citations) {
  for (const match of answers.matchAll(/(?:不再采用|不采用|废止|停用)(第[一二三四五六七八九十\d]+个?(?:工作日|自然日|交易日|月|季度|星期|周|天))(?:的(?:说法|要求|时限|规则))?(?=[,。;!]|$)/g)) {
    const term = match[1];
    if (!sources.includes(term)) continue;
    for (const card of citations) {
      if (!card.includes(term) || !/《[^》]+》|原文|来源|出处/.test(card)) continue;
      const lines = card.split(/[。;!?]/).filter(Boolean);
      for (const [i, sentence] of lines.entries()) {
        if (!sentence.includes(term)) continue;
        const directive = sentence.match(/(?:必须|应当|务必|须)[^,。;!?]{1,90}/)?.[0];
        if (!directive?.includes(term) || !sources.includes(directive)) continue;
        const local = lines.slice(Math.max(0, i - 1), i + 2).join('。');
        assert(/替代|取代|不再(?:采用|生效|执行|适用)|不适用|不采用|作废|失效|已废止|已取消|(?:时限|时间|截止日|日期)(?:已)?改为/.test(local),
          '网页原文出处单独引用了作者明确不采用的时限。请在同一出处卡保留原句，并紧邻标明已被哪一条作者裁定替代。');
      }
    }
  }
}

// 计数核对可以参考已保存的页面。新增操作和署名只能使用原始资料及本轮实际补答。
function checkSources(original, replies, authorBlocks, body, citations) {
  const compact = s => s.normalize('NFKC').replace(/[\s*_]/g, '');
  const sources = compact(original), answers = compact(replies);
  if (!requiresCountBeforePacking(sources) && !requiresCountBeforePacking(answers)) {
    const instructions = [body, ...course.chapters.flatMap(chapter =>
      [chapter.narration, ...chapter.steps, chapter.practice?.answer ?? ''])];
    assert(!instructions.some(item => typeof item === 'string' && requiresCountBeforePacking(compact(item))),
      '把教学顺序写成了无依据的强制顺序。按材料说明如何决定是否分包和每包限制，不要求完成某一步才可以开始准备。');
  }
  checkSupersededCitations(sources, answers, citations.map(compact));
  const allowed = new Set(timeEntries(sources + '。' + answers));
  for (const [i, chapter] of course.chapters.entries()) {
    for (const event of timeEntries(compact(chapter.steps.join('。')))) {
      assert(allowed.has(event) || allowed.has('') || (!event && allowed.size),
        '第 ' + (i + 1) + ' 章增加了记录时间的步骤。时限本身不能推出登记义务。请核对责任人、动作和对象，删除无依据的步骤。');
    }
  }
  // 只检查原文中明确、补答中没有的同向比较。不能因数字相同，把不同边界归给作者。
  const fromSource = limits(sources), fromAnswer = limits(answers);
  const verify = claim => {
    for (const key of limits(claim)) {
      assert(!fromSource.has(key) || fromAnswer.has(key),
        '单独标为作者裁定的内容含有只见于原文的数量条件。请拆开不同依据，在同一处分别标明原文标题、小节和作者补答。');
    }
  };
  // 署名和规则常写在同一行。允许共同署名和同句内明确换源，不让分号或强调标签吞掉比较条件。
  const parts = [body, ...course.chapters.flatMap(c =>
    [c.title, c.narration, ...c.steps, c.practice?.answer, ...(Array.isArray(c.basis) ? c.basis : [])])];
  const marker = '作者裁定:';
  for (const part of parts) {
    if (typeof part !== 'string') continue;
    for (const line of compact(part).split(/[。!?]/)) {
      let author = false;
      for (const clause of line.split(';')) {
        const at = clause.indexOf(marker);
        if (at >= 0) author = true;
        if (/《|原文|原始|资料|来源|被替代|不采用/.test(clause)) author = false;
        if (author) verify(at < 0 ? clause : clause.slice(at + marker.length));
      }
    }
  }
  for (const item of authorBlocks) {
    if (item.sectionClaim) { verify(item.sectionClaim); continue; }
    const block = compact(item);
    if (!/《|原文|原始|资料|来源|被替代|不采用|作者裁定:[^。!?]/.test(block)) verify(block);
  }
}

// 服务端从冻结的原件和补答提取动作和时限。逐段检查，不能用另一章补救。
// 与收稿检查一致，只在连续的确认与审批两项间继承同一个分栏时限。
const continuesConfirmation = /^(?:时|后|以后|之后)?[,:]?(?:[0-9]{1,2}[.、:]?)?(?:审核人|审批人|复核人|主管)?(?:仍|还|继续|要|需|须|必须|应|完成|需由){0,4}(?:逐[包项份条笔]|全部|所有|每[包项份条笔])(?:明确|书面)?确认(?:仍然适用|仍适用|仍然有效|不变|不能省略)?[。;,]/;
const continuesApproval = /^(?:[0-9]{1,2}[.、:]?)?(?:随后|同时|此外|另外|并且|且|并)?[,]?(?:审核人|审批人|复核人|主管)?(?:仍|还|另|须|需|必须|应|要|由){0,4}(?:审核人|审批人|复核人|主管)?(?:明确)?(?:批准|审批)(?:超时|逾期)?(?=$|[。;,!]|并|且|和|同时|另)/;
function delaysException(line, { clock, action }, next, last) {
  const after = /(?:超过|晚于|迟于)(?:首次|初次|最后一次)?(?:提交|申请|发起)?(?:当天|当日)?0?([0-9]|1[0-9]|2[0-3]):([0-5][0-9])(?![0-9:])整?/g;
  for (const m of line.matchAll(after)) {
    if (m[1] + ':' + m[2] !== clock) continue;
    const before = line.slice(0, m.index);
    if ([clock + '整或', clock + '或', '达到或'].some(s => before.endsWith(s))) continue;
    const tail = line.slice(m.index + m[0].length);
    if (!/例如|比如|举例|假设|假如|情景|场景|案例|已(?:经)?$/.test(before.slice(-14))) {
      const heading = /^(?:时|后|以后|之后)?[:。;]?$/.test(tail);
      const first = heading ? next : tail;
      if (heading && continuesApproval.test(first)) return true;
      const confirmation = continuesConfirmation.exec(first);
      if (confirmation && continuesApproval.test(first.slice(confirmation[0].length) || (heading ? last : next))) return true;
    }
    if (action && tail.startsWith(action) && /^[^,。;!?]{2,14}(?:时|后|,)[^。;!?]{0,38}(?:批准|记录原因|超时|逾期)/.test(tail)) return true;
    if (/(?:核对|确认|检查|判断)是否$/.test(before) && /^[。!,]?$/.test(tail)) return true;
    if (/^(?:时|后|以后|之后)?[,：:]?(?:审核人|审批人|复核人|主管|则|仍|还|另|须|需|应|必须|要|无须|无需|由|才|算|视为)[^。;!?]{0,38}(?:批准|记录原因|超时|逾期)/.test(tail)) return true;
  }
  return false;
}

// 与收稿核对同一分组单位。先讲上限不等于要求核验尚未形成的各份。
const prepareGroup = /(?:准备好?|组好|建好|生成|组装|制作|划好|整理好)(?:每一?个?|各个?|所有|全部)?(?:归档|提交|数据|材料|文件)?(包|批|组)(?:之?后)?(?=[,。;!?]|$)/g;

// 与收稿端 GroupCommand 同步。上限说明和执行动作可能写在同一步的不同句子里。
function* groupCommands(text, unit) {
  const command = /^(?:先|再|然后|接着|随后)?(?:由)?(?:执行人|提交人|经办人|操作人)?(?:先|再|须|应|必须|需要|请|按顺序){0,3}(?:(准备好?)|(?:逐(包|批|组))?提交)(归档|数据|材料|文件)?(包|批|组)?(?=并(?:记录|登记|保存)|$)/;
  for (const sentence of text.match(/[^。;!?]+[。;!?]?/g) ?? []) {
    if (sentence.endsWith('?')) continue;
    for (const part of sentence.replace(/[。;!]$/, '').split(/[,:]/)) {
      const match = command.exec(part);
      if (!match) continue;
      const [, prep, each, name = '', target] = match;
      if ((each && each !== unit) || (target && target !== unit)) continue;
      if (!target && (!each || name)) continue;
      yield { preparation: !!prep, name };
    }
  }
}

// 同一章或同一列表内，编号项的标题和说明只算一步。不要跨子列表拼接动作。
function checkOrderedSteps(where, steps, unit) {
  if (!['包', '批', '组'].includes(unit)) return;
  const decision = new RegExp('(?:选择|决定|判断|确定)(?:并|是否|如何|采用|允许的|单' + unit + '(?:或是|或者|或|还是|与|和|、)){0,3}分' + unit + '(?=方式|方案|提交|处理|,|$)'
    + '|(?:按|根据|依据)(?:提交|本次|归档|条目|记录|的){0,3}(?:数量|总量|总数|总条数)(?:条件|规则|要求|范围|来|进行|决定|确定|执行){0,3}分' + unit + '(?=,|$|并|再|提交)');
  const materials = new RegExp('只(?:需|是|要)?(?:收集|整理|准备)(?:原始|待)|(?:不|未|无需)(?:组|分)' + unit);
  const submitted = new Map();
  let prepare = false, index = 0;
  for (const item of steps) {
    if (typeof item !== 'string') continue;
    const text = item.normalize('NFKC').replace(/[\s*_]/g, '').replace(/^。*(?:(?:步骤|第)?[一二三四五六七八九十\d]{1,3}(?:步)?[。.:、)-]*)?/, '');
    if (!text) continue;
    index++;
    for (const { preparation, name } of groupCommands(text, unit)) {
      if (!preparation) {
        if (!submitted.has(name)) submitted.set(name, index);
      } else {
        const step = submitted.get(name) ?? submitted.get('');
        if (step == null) continue;
        const position = step === index ? '第 ' + step + ' 步中先提交才准备' : '第 ' + step + ' 步先提交，第 ' + index + ' 步才准备';
        assert.fail(where + '分组步骤倒置。' + position + '。请把准备放在提交前，同步调整网页、教程与讲稿，保留条件和出处。');
      }
    }
    const lead = text.split(/[。;!?:]/, 1)[0];
    const affirmative = !text.startsWith(lead + '?') && !/无需|不必|是否先|勿|不能|不应|不要|不得|禁止|不可|不再|重新分|已分|已选|已确定|已决定|分好|负责|职责/.test(lead);
    if (prepare && affirmative && decision.test(lead))
      assert.fail(where + '分组步骤倒置。第 ' + (index - 1) + ' 步先准备实际各份，第 ' + index + ' 步才决定怎么拆分。请同步调整网页步骤标题、教程与讲稿。若只收集原料，写清准备的对象。');
    prepare = affirmative && [...lead.matchAll(prepareGroup)].some(m => m[1] === unit) && !materials.test(text);
  }
}

function checkGroupOrder(where, text, unit) {
  if (!['包', '批', '组'].includes(unit)) return;
  // 有序步骤不一定有“先”字。准备的是实际分组时才要求先作选择，备料和上限说明除外。
  const choose = new RegExp('^[^。!?;]{0,36}?[,。;]+[^。!?;]{0,20}?(?:选择|决定|判断|确定)(?:允许的|采用|应当|要|需|是否|如何|怎样|需要|适用的|单' + unit + '(?:或是|或者|或|还是|与|和|、)){0,4}分' + unit + '(?=方式|方案|提交|处理|[,。;!?]|$)');
  for (const m of text.matchAll(prepareGroup)) {
    if (m[1] !== unit) continue;
    const before = text.slice(Math.max(0, m.index - 32), m.index);
    if (/(?:不必|无需|不应|不要|不得|禁止|不能|不可|不用|勿|是否|切勿|不需要|不建议|负责|职责是|职责为)(?:再|先|提前|直接)?$|(?:已分|分好|分完|分组后|分包后|分批后|已决定|已选择)[^。!?;]{0,18}$/.test(before)) continue;
    const end = m.index + m[0].length;
    const rest = text.slice(end, end + 100);
    if (/^[^。!?;]*\?/.test(rest)) continue;
    const choice = rest.match(choose);
    if (choice && !/^[^。;!]*\?/.test(rest.slice(choice[0].length)) && !/无需|不必|不要|不能|禁止|不可|不再|重新分|已选|已确定|已决定/.test(choice[0]))
      assert.fail(where + '分组步骤倒置。先按总量选择是否拆分，再准备实际各份、核对数量。请调正步骤顺序。');
  }
  const inspect = /先(?:逐一)?(?:检查|核对|核验|确认|清点|统计)每一?(包|批|组)(?:的?(?:数量|条数|份数|件数|人数)(?!上限|限制|要求|标准|规定|规则|约束)|(?:是否)?(?:都|均|必须|应|须)?(?:少于|低于|小于|不超过|至多)\d)/g;
  for (const m of text.matchAll(inspect)) {
    if (m[1] !== unit) continue;
    const prefix = text.slice(Math.max(0, m.index - 22), m.index);
    if (/(?:无需|不必|不要|不用|不应|不能|不可|不得|不要求|是否|并非|禁止|勿|不需要|不宜|不建议)(?:再|必须)?$|(?:已分|分好|分完|形成|分组后|分包后|分批后)[^。!?;]{0,12}$/.test(prefix)) continue;
    const next = text.slice(m.index, m.index + 100);
    if (/^[^。!?;]*\?/.test(next)) continue;
    const decision = new RegExp('^[^。!?;]{1,35}[,。;]+(?:[^。!?;]{0,20}(?:选择|决定|判断|确定)|[^。!?;]{0,35}单' + unit + ')[^。!?;]{0,16}分' + unit);
    assert(!decision.test(next), where + '分组步骤倒置。先说明共同上限，按总量选择如何拆分，再核验实际各份，勿把验数当作选择方式的前提。');
  }
}

// 同 MAP 收稿，只在原件或当前补答明确要求超时审批时检查。按时关闭和反问另作区分。
function deniesApproval(line, cutoff) {
  const denial = /(?:没有要求|没有规定|未要求|未规定|无需|无须|不用|不必|不需要|不要求|可免去?)(?:额外的?|另行|再)?(?:获得|取得|申请|进行|办理)?(?:额外的?|另行)?(?:明确)?(?:审批|批准)(?=$|[,。;!?]|即可|也可|便可|就能|流程)/g;
  for (const m of line.matchAll(denial)) {
    const before = line.slice(Math.max(0, m.index - 40), m.index);
    if (/(?:并非|不是|不能认为|不可认为|不要认为|是否|不能说|不代表|不等于|不表示|并不意味着)$/.test(before)) continue;
    const scope = [...before.matchAll(/按时|准时|正常|常规|未(?:曾)?(?:超时|逾期)|(?:时限|期限|规定时间)内|\d{1,2}:\d\d(?:之)?前|超时|逾期/g)].at(-1);
    if (scope && !['超时', '逾期'].includes(scope[0]) && before.length - scope.index <= 18) {
      const time = /^([01]?\d|2[0-3]):[0-5]\d/.exec(scope[0]);
      if (!time || !cutoff || time[0].padStart(5, '0') <= cutoff.clock.padStart(5, '0')) continue;
    }
    const action = /(关闭|提交|完成|交接|审批|签收|上报|交付|确认)(?:申请|归档包|材料|操作|环节|任务)?(?:时|阶段)?$/.exec(before);
    if (cutoff && action && action[1] !== cutoff.action) continue;
    return true;
  }
  return false;
}

function checkActions(body) {
  const rules = contract.actionChecks;
  if (!rules?.deadlines?.length && !rules?.reasonWriters?.length && !rules?.exceptionCutoff && !rules?.groupUnit && !rules?.timeoutApproval) return;
  const statement = (where, line, next, last) => {
    if (rules.exceptionCutoff && delaysException(line, rules.exceptionCutoff, next, last))
      assert.fail(where + '时限漏掉整点。保留原文的时刻前和超时时，不要把审批条件缩成超过该时刻才执行。');
    if (rules.timeoutApproval && deniesApproval(line, rules.exceptionCutoff))
      assert.fail(where + '否定了超时审批。删去无条件免批的结论，保留生效的例外与责任人。');
    const strict = /(?<!不)(?:超过|晚于|迟于)(?:首次|初次|最后一次)?(?:提交|申请|发起)?(?:当天|当日)?0?([0-9]|1[0-9]|2[0-3]):([0-5][0-9])整?/g;
    for (const m of line.matchAll(strict)) {
      const clock = m[1] + ':' + m[2];
      const before = line.slice(0, m.index);
      if ([clock + '整或', clock + '或', '达到或'].some(s => before.endsWith(s))) continue;
      assert(!rules.deadlines?.some(d => d.clock === clock && line.startsWith(d.action, m.index + m[0].length)),
        where + '时限漏掉整点。请在本处写清到达该时刻即算超时，保留例外和责任人。');
    }
    if (!rules.reasonWriters?.length) return;
    assert(!/(?:任务)?超时(?:时)?(?:由|,由)(执行人|提交人|申请人|经办人)(?:须|应|负责)?记录原因/.test(line),
      where + '改变了超时原因的记录人，请保留作者指定的记录角色。');
    const receipt = /(?:取得|获取|拿到|收取)(?:[\u4e00-\u9fff]{1,5}的)?(?:明确)?(?:批准[与和及])?(?:超时)?原因记录/g;
    for (const m of line.matchAll(receipt)) {
      if (/(?:无需|无须|不用|不再|禁止|不必|不得|不可|不允许|不要|免于|勿|已|查看|查阅|查询|检查|核对|历史|系统|自动|是否|可以不)$/.test(line.slice(0, m.index))
          || /(?:无需|无须|不用|不再|禁止|不必|不得|不可|不允许|不要|免于|不需要|不要求|是否|不须)(?:另行|再|另|向[\u4e00-\u9fff]{1,5})?$/.test(line.slice(0, m.index))
          || line[m.index + m[0].length] === '?') continue;
      assert.fail(where + '增加了取得原因记录的要求。保留原责任人记录原因的动作，不让其他人另行取得记录。');
    }
  };
  const check = (where, value) => {
    if (typeof value !== 'string') return;
    const instruction = value.normalize('NFKC').replace(/[\s*_]/g, '');
    if (where !== '网页') checkGroupOrder(where, instruction, rules.groupUnit);
    const lines = instruction.match(/[^。!?;]+[。!?;]?/g) || [];
    const instructionAt = i => {
      const line = lines[i] || '';
      return line.endsWith('?') || line.includes('已被作者裁定替代') ? '' : line;
    };
    for (let i = 0; i < lines.length; i++) {
      const line = instructionAt(i);
      if (line) statement(where, line, instructionAt(i + 1), instructionAt(i + 2));
    }
  };
  // 应逐题作答，不能用别处的时钟或另一动作的时限补齐缺失的答案。
  const localTime = (where, practice) => {
    if (!rules.deadlines?.length || typeof practice?.question !== 'string' || typeof practice?.answer !== 'string') return;
    const compact = value => value.normalize('NFKC').replace(/[\s*_]/g, '');
    const asking = /(?:何时|什么时候|几点|哪个时刻)(?:起|前|之前|时)?(?:才|由谁|该|应当|应该|应|必须|可以|能|最迟|须|需要|才能){0,5}(关闭|提交|完成|交接|审批|签收|上报|交付|确认)/g;
    for (const clause of compact(practice.question).split(/[。!?;]/)) {
      if (/(?:超时|超过时限|逾期)(?:之后|后|时)|仅就.{0,8}顺序|只(?:考虑|讨论|问|看).{0,8}(?:顺序|先后|前置条件)/.test(clause)) continue;
      for (const [, action] of clause.matchAll(asking)) {
        const due = rules.deadlines.find(d => d.action === action);
        if (!due) continue;
        const answer = compact(practice.answer).replace(/(?<![0-9]):(?=[0-9])/g, '。');
        const [hour, minute] = due.clock.split(':').map(Number);
        const suffix = minute ? '0?' + minute + '分' : '(?:整|00?分)?(?![0-9半])';
        const time = new RegExp('(?<![0-9:])0?' + hour + '(?::' + String(minute).padStart(2, '0') + '(?![0-9:])|[点时]' + suffix + ')');
        assert(time.test(answer), where + '练习时限缺失或不符。题目询问' + action + '时间，请在本题答中写明生效时限、行动条件及例外，或只问实际回答的内容。');
      }
    }
  };
  for (const [i, ch] of course.chapters.entries()) {
    localTime('第 ' + (i + 1) + ' 章', ch.practice);
    checkOrderedSteps('第 ' + (i + 1) + ' 章', ch.steps, rules.groupUnit);
    for (const entry of [ch.title, ch.narration, ch.steps.join('。'), ch.practice?.answer]) check('第 ' + (i + 1) + ' 章', entry);
  }
  check('网页', body);
}

// 显式提示工作区复审，不修改原件和待答列表。旧包、多个统计对象及缺边界的材料不启用。
function checkCountStatement(where, value, unanswered = false) {
  for (const clause of value.normalize('NFKC').replace(/[\s“”「」*_]/g, '').split(/[。!?；;]/)) {
    if (/(?:不必|无须|无需|不用|不需要|不要求|不再).{0,8}(?:口径|统计|核实|确认)/.test(clause)) continue;
    const scope = /(?:统计|计算|计数)口径|总(?:[条份件项个]数|量).{0,8}口径|口径.{0,10}总(?:[条份件项个]数|量)/.test(clause);
    const pending = /未(?:明确|给出|说明|提供|覆盖|确定)|没有(?:说明|明确)|待(?:作者)?(?:定|答|核实|确认|裁定)|需(?:要)?(?:作者)?确认/.test(clause);
    const askHow = /总(?:[条份件项个]数|量)(?:应|该)?(?:如何|怎样|怎么)(?:计算|统计)|(?:如何|怎样|怎么)(?:计算|统计)总(?:[条份件项个]数|量)/.test(clause);
    if ((scope && pending) || (unanswered && (askHow || (scope && /什么|哪种|何种|哪个|如何|怎样/.test(clause)))))
      assert.fail(where + '可能凭空追问统计口径。原文已有总数、完整分支与每份上限，请复查网页、讲稿和待答清单。没有第二种计算依据就沿用原文，不推定算法。保留有出处的差异、真实缺口和其他待答问题。');
  }
}

function checkCountQuestions(body) {
  if (contract.singleTotal !== true || pendingBoundaries?.length) return;
  course.openQuestions.forEach((q, i) => checkCountStatement('待答第 ' + (i + 1) + ' 项', q, true));
  checkCountStatement('网页', body);
  course.chapters.forEach((ch, i) => {
    const where = '第 ' + (i + 1) + ' 章';
    for (const s of [ch.title, ch.narration, ...ch.steps, ...ch.basis, ch.practice?.answer]) {
      if (typeof s === 'string') checkCountStatement(where, s);
    }
    const task = ch.practice;
    if (typeof task?.question === 'string' && /(?:待|请|需要|须由)作者(?:确认|核实|确定|裁定|补充)/.test(task.answer))
      checkCountStatement(where, task.question, true);
  });
}

// 只核对由服务器按原件位置确认的别名。标题冲突时不能据此合并不同原件。
function checkSourceNames(body, citations) {
  if (!contract.sourceNames?.length) return;
  const labels = rows => new Set(rows.filter(row => typeof row === 'string')
    .map(row => row.trim().replace(/^。+/, '').split(/[|｜：:·。]/, 1)[0].trim().replace(/^《|》$/g, '')));
  const sources = labels(Array.isArray(course.sources) ? course.sources : []);
  const cards = labels(citations);
  const content = [body, JSON.stringify([course.summary, course.openQuestions, course.chapters])]
    .join('。').replace(/\s+/g, '');
  for (const { fileName, title } of contract.sourceNames) {
    const a = '《' + fileName.replace(/\s+/g, '') + '》', b = '《' + title.replace(/\s+/g, '') + '》';
    const separate = pair => {
      for (let at = content.indexOf(pair); at >= 0; at = content.indexOf(pair, at + 1)) {
        if (!/^(?:是|为|属于|指向|指的?是)同一(?:份|个)?(?:资料|文档|原件|文件)/.test(content.slice(at + pair.length, at + pair.length + 16))) return true;
      }
      return false;
    };
    if ([sources, cards].some(rows => rows.has(fileName) && rows.has(title))
      || ['与', '和', '、', '及'].some(join => separate(a + join + b) || separate(b + join + a)))
      assert.fail('文件名和正文标题是同一份资料。请按 input.deliveryCourse.sourceNames 的 title 署名，核对课程、问题和网页。保留每个相关小节以及不同资料间的真实差异。');
  }
}

function checkPageQuantities() {
  const page = path.join(root, 'index.html');
  assert(fs.existsSync(page) && fs.lstatSync(page).isFile() && fs.statSync(page).size <= 6291456,
    '请先写入实际网页 index.html，再和课程一起检查');
  const source = new Map();
  const add = text => {
    for (const claim of quantities(text)) {
      if (!source.has(claim.key)) source.set(claim.key, []);
      source.get(claim.key).push(claim);
    }
  };
  // 与工作区输入一致。只核对冻结的资料、已提交的作者补答及保存的正文，制作要求不能提供新事实。
  const knowledge = path.join(root, 'knowledge');
  const originals = [];
  let replies = '';
  if (fs.existsSync(knowledge)) {
    assert(fs.lstatSync(knowledge).isDirectory());
    for (const entry of fs.readdirSync(knowledge, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const raw = fs.readFileSync(path.join(knowledge, entry.name), 'utf8');
      if (entry.name === 'author-corrections.md') replies = raw;
      else originals.push(/<\/?[a-z][^>]*>/i.test(raw) ? visibleText(raw) : raw);
      add(raw);
      if (/<\/?[a-z][^>]*>/i.test(raw)) add(visibleText(raw));
    }
  }
  const previous = path.join(root, 'current', 'index.html');
  if (fs.existsSync(previous) && fs.lstatSync(path.dirname(previous)).isDirectory() && fs.lstatSync(previous).isFile()) {
    add(visibleText(fs.readFileSync(previous, 'utf8')));
  }
  const issues = [];
  let position = 0;
  const blocks = [], citations = [];
  const body = visibleText(fs.readFileSync(page, 'utf8'), blocks, citations);
  checkSources(originals.join('。'), replies, blocks, body, citations);
  checkActions(body);
  checkCountQuestions(body);
  checkSourceNames(body, citations);
  for (const claim of quantities(body)) {
    position++;
    if (claim.structural || source.get(claim.key)?.some(item => aligns(item, claim))) continue;
    issues.push('第 ' + position + ' 处计数');
    if (issues.length >= 8) break;
  }
  if (issues.length) {
    console.error('网页计数按可见顺序核对，' + issues.join('、') + '缺少可对应的对象或条件。请逐处对照来源和裁定，把不同分支拆回完整原句，数量、对象和动作写在同一分句。检查表头、摘要及练习，保留原数值和全部条件，不要改写资料。修正网页后重新检查。');
    process.exit(1);
  }
}

checkPageQuantities();
console.log('课程结构和补答编号核对完成。已初查网页中的数量，请再逐条核对网页、讲稿与作者裁定的含义。');
