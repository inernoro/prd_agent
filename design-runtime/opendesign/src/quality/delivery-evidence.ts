import { decodeHtmlText, extractVisibleHtmlText } from './html.js';

const compact = (s: string) => s.normalize('NFKC').replace(/&(?:le|leq);/gi, '≤').replace(/[\s*_`]/g, '');
const split = (s: string) => s.split(/[。！？!?;；,，\n]/).map(compact).filter(Boolean);
// Keep process instructions distinct from the user's messages and from the sources cited in the lesson.
export const correctionEditingNotes = [
  '以下是编辑检查项，不能引用为业务规则或作者裁定，也不要把这些检查项写进成品。',
  '只保留原文与裁定直接支持的要求和算例。不要增加适用范围或合规要求。核对时限约束的具体动作，不得把相邻步骤并入同一时限。不要根据角色推测人数。',
  '从首份草稿开始，待答问题、依据和网页只用资料原题与小节或作者裁定定位，保留冲突原句，不粘贴内部文件位置。',
  '每章讲稿直接讲清条件、操作与例外，不能只说本章介绍什么。依据写真实中文标题和小节或作者裁定，不出现工作区路径。',
  '逐章比对两份成品，保留作者具体给出的算例、数量、单位和练习答案。不得将相邻步骤的职责转嫁给另一角色，未指定负责人时不推断。只列有依据的真实小节，不杜撰首段说明。',
].join('\n');

// Include prior instructions because an author can resume a workspace containing an earlier draft.
const privateClauses = [...split(correctionEditingNotes), '角色数量不代表人数', '时限只约束原文指定的动作']
  .filter(s => s.length >= 8);

function leakedEditingNote(reader: string, source: string, replies: string[]): boolean {
  const visible = compact(reader);
  const originals = compact(source);
  const decisions = replies.map(compact);
  for (const clause of privateClauses) {
    if (!visible.includes(clause)) continue;
    const latest = decisions.filter(decision => decision.includes(clause)).at(-1);
    if (latest) {
      const [before, after] = latest.split(clause);
      if (/(?:删除|去掉|撤回|不要写|勿写|不能引用|取消)[‘“"'「『:]*$/.test(before)
        || /^[’”"'」』,，。:]*(?:并非|不是|不属于)(?:我的|作者的?)?裁定/.test(after)) return true;
      continue;
    }
    if (!originals.includes(clause)) return true;
    // Quoting the source is allowed, attributing it to the author requires their own message.
    if (visible.split(clause).slice(0, -1).some(prefix => /作者裁定[:—–‘“"'「『-]*$/.test(prefix))) return true;
  }
  return false;
}

const packageLimit = /(?:每(?:个)?|单)(?:归档|分)?包(?:条目数|数量)?(?:必须|应当|应|需)?(?:少于|小于|低于|不得达到|<)(\d{1,12})(条|件|份|个)/;
const inclusive = /(?:每(?:个)?|单)(?:归档|分)?包(?:条目数|数量)?(?:最多(?:可|包含|为)?|不(?:得|能)?超过|允许|上限(?:为)?|≤|<=)(\d{1,12})(条|件|份|个)/;
const within = /(?:每(?:个)?|单)(?:归档|分)?包(?:的?(?:条目数|数量))?(?:必须|应当|应|需)?(?:控制在|限制在|在)?(\d{1,12})(条|件|份|个)以内/;
const joinExcludedEndpoint = (text: string) => text.replace(/(以内)[,，]\s*(?=不(?:含|包括)\s*\d)/g, '$1');

function excludedEndpoint(match: RegExpExecArray) {
  const rest = match.input.slice(match.index + match[0].length);
  const excluded = /^[(【]?不(?:含|包括)(\d{1,12})(条|件|份|个)?/.exec(rest);
  return !!excluded && excluded[1] === match[1] && (!excluded[2] || excluded[2] === match[2]);
}
const disclaimed = /不要|不要求|无需|不需要|不必|不可|不允许|并不|不是|并非|不应|不能(?!超过)|错误|有误|不正确|误写|改掉|删除|移除|禁止|请勿|不得写|未经|纠正|未确定|待确认|未说明/;
const mention = (phrase: string) => disclaimed.test(phrase) || phrase.includes('是否');
const qualified = /经.{1,24}(?:批准|确认|同意)|仅限|例外|特殊情况|特批|如果|若|当.{1,25}时/;

function publishedTitle(html: string) {
  return decodeHtmlText(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1] ?? '');
}

// Compare reader-facing text only. Changing a stylesheet, a receipt array, JSON
// formatting or a pending question does not apply the author's decision.
export function deliveryReaderText(html: string, course: string): string {
  let chapters: unknown = [];
  try { chapters = JSON.parse(course)?.chapters; } catch { /* Validation reports malformed JSON. */ }
  const texts = [compact(publishedTitle(html)), compact(extractVisibleHtmlText(html))];
  if (Array.isArray(chapters)) {
    for (const chapter of chapters) {
      for (const value of [chapter?.title, chapter?.narration, chapter?.steps, chapter?.basis,
        chapter?.practice?.question, chapter?.practice?.answer]) {
        for (const text of Array.isArray(value) ? value : [value]) {
          if (typeof text === 'string') texts.push(compact(text));
        }
      }
    }
  }
  return JSON.stringify(texts);
}

// Only definite per-package limits count. An instruction to split a total at N implies
// nothing about the capacity of an individual package. An exception is not a new default.
function strictLimit(evidence: string[]) {
  let cap: { count: number; unit: string } | undefined;
  for (const phrase of evidence) {
    if (mention(phrase) || qualified.test(phrase) || /[吗呢]$/.test(phrase)) continue;
    const threshold = within.exec(phrase);
    const strict = packageLimit.exec(phrase) ?? (threshold && excludedEndpoint(threshold) ? threshold : undefined);
    if (strict) cap = { count: Number(strict[1]), unit: strict[2] };
    else if (inclusive.test(phrase) || threshold) cap = undefined;
  }
  return cap;
}

// A timestamp in a start condition (e.g. the date of the first submission) is not a
// deadline for that action. Compare only explicit action/time pairs, never bare times.
function* deadlinePairs(phrase: string): Generator<[string, string]> {
  const governed = /(?:超过|晚于)([01]?\d:\d{2}|2[0-3]:\d{2})(?:才)?|([01]?\d:\d{2}|2[0-3]:\d{2})(?:之?[前后]|以[前后])(?:必须|务必|应当|应|需|须)?/g;
  // Only follow adjacent, coordinated actions. A role such as 审核人 or an
  // unrelated clause must not inherit the deadline of the preceding action.
  const action = /^(?:逐包|完成)?(?:全部|所有|每个|各个|各)?(?:(?:归档包|归档任务|包|材料|文件|任务)的?)?(提交|审核|关闭)(?!人)/;
  const join = /^(?:归档任务|归档包|任务|工作|材料|文件)?(?:并且|以及|同时|并|和|与|及|、)/;
  for (const pair of phrase.matchAll(governed)) {
    let tail = phrase.slice(pair.index + pair[0].length);
    for (let match = action.exec(tail); match; match = action.exec(tail)) {
      yield [pair[1] || pair[2], match[1]];
      tail = tail.slice(match[0].length);
      const link = join.exec(tail);
      if (!link) break;
      tail = tail.slice(link[0].length);
    }
  }
  const explicit = /(提交|审核|关闭)(?:(?:截止(?:时间)?|时限|期限)(?:是|为|定为|按)?(?:首次提交(?:当日|当天))?|以首次提交(?:当日|当天))([01]?\d:\d{2}|2[0-3]:\d{2})/g;
  for (const pair of phrase.matchAll(explicit)) yield [pair[2], pair[1]];
}

function deadlineGuard(evidence: string[]): (phrase: string) => string | undefined {
  const late = /(?:超时|逾期)(提交|审核|关闭)(?!人)/;
  const clocks = new Map<string, Set<string>>();
  const allowed = new Set<string>();
  for (const phrase of evidence) {
    if (mention(phrase)) continue;
    for (const [at, action] of deadlinePairs(phrase)) {
      const actions = clocks.get(at) ?? new Set<string>();
      actions.add(action);
      clocks.set(at, actions);
      allowed.add(action);
    }
    const explicit = late.exec(phrase);
    if (explicit) allowed.add(explicit[1]);
  }
  return (phrase) => {
    if (!clocks.size) return;
    for (const [at, action] of deadlinePairs(phrase)) {
      const actual = clocks.get(at);
      if (actual && !actual.has(action)) {
        return at + ' 的时限针对“' + [...actual].join('、') + '”，不能改成“' + action + '”。请同时核对网页、步骤、讲稿和练习答案。';
      }
    }
    const action = late.exec(phrase)?.[1];
    if (action && allowed.size === 1 && !allowed.has(action))
      return '超时只对“' + [...allowed][0] + '”有明确依据。不要误写为“超时' + action + '”。请逐项核对触发例外时的实际动作。';
  };
}

// A polished introduction can repeat the question as a statement and omit
// the whole answer. Only reject a bare scenario, never require a verbatim
// answer or assume that a normal instructional chapter needs an exercise.
function onlyPracticePrompt(spoken: string, question: string, answer: string) {
  const end = /(?:的(?:处理方式|处理方法|解决办法|做法|操作步骤)|(?:应当|应该|应|要)?(?:如何处理|怎么处理|怎么办))[。.!?]*$/;
  if (!end.test(spoken)) return false;
  const plain = (value: string) => value.replace(/\p{P}/gu, '');
  const scenario = (value: string) => plain(value
    .replace(/^[^,。.!?:]{0,20}(?:练习|场景|思考题|问题)[^,。.!?:]{0,20}:(?!\d)/, '')
    .replace(end, ''));
  const subject = scenario(spoken);
  return subject.length >= 8 && scenario(compact(question)).endsWith(subject)
    && plain(spoken) !== plain(compact(answer));
}

// The original evidence is captured before tools run. Reader text may quote real file names,
// but must not cite a private execution path as the location of a source.
export function deliveryEvidenceProblem(html: string, course: string, source: string, replies: string[]): string | undefined {
  // The receiving iframe intentionally has no script capability.
  for (const match of html.matchAll(/<button\b[^>]*>([\s\S]{0,512}?)<\/button\s*>/gi)) {
    if (/答案|解答|解题|解析|answer/i.test(extractVisibleHtmlText(match[1])))
      return '网页不能执行脚本。练习答案必须直接显示，或使用原生 details 和 summary 展开，不允许用按钮切换。';
  }
  const {chapters, appliedCorrections, lessonVersion} = JSON.parse(course);
  const texts = [publishedTitle(html), extractVisibleHtmlText(html).replace(/&(?:le|leq);/gi, '≤')];
  // A true/false exercise may deliberately quote a false instruction. Still check
  // every character of the prompt for private paths and internal receipt identifiers.
  const prompts: string[] = [];
  JSON.stringify(chapters, (key, value) => {
    // Choices include deliberate mistakes. Scan them for paths and receipts like a question, not as instructions.
    if (lessonVersion === 2 && key === 'choices' && Array.isArray(value) && value.every(v => typeof v === 'string')) {
      prompts.push(...value);
      return undefined;
    }
    if (typeof value === 'string') (key === 'question' ? prompts : texts).push(value);
    return value;
  });
  const reader = texts.join('\n');
  const publicText = [reader, ...prompts].join('\n');
  if (Array.isArray(appliedCorrections)) {
    const visible = compact(decodeHtmlText(html) + '\n' + publicText).toLowerCase();
    const citations = new Set([...compact(publicText).toLowerCase().matchAll(/作者裁定(?:编号|id)?[:#]?([a-f0-9]{8})(?![a-f0-9])/g)]
      .map(match => match[1]));
    for (const id of appliedCorrections) {
      if (typeof id === 'string' && id.length >= 12 && citations.has(id.slice(0, 8).toLowerCase()))
        return '读者看到了缩写的回执编号。依据只写作者裁定和真实来源小节，保留 appliedCorrections 中的完整记录。';
      if (typeof id === 'string' && id.length >= 12 && visible.includes(id.toLowerCase()))
        return '读者看到了内部回执编号。网页和教程只标注作者裁定及相关小节，回执编号仅保留在 appliedCorrections。';
    }
  }
  // Match a working location, not a component inside a public URL.
  const internal = /(?<![a-z0-9_./-])(?:\/workspace\/(?:knowledge|brief|current|assets)\/|(?:\.\/)?(?:knowledge|知识)\/(?:author-corrections\.md|(?:upload-)?\d{2}-(?:[0-9a-f]{16,}\/source\.[a-z0-9]{1,10}|[a-z0-9._-]+\.md))(?![a-z0-9_/-]|\.[a-z0-9]))/i;
  const hasLocation = (text: string) => internal.test(text.replace(/https?:\/\/[^\s<>"'“”‘’（）【】。；，、)]+/gi, ' '));
  if (hasLocation(decodeHtmlText(html)) || hasLocation(publicText))
    return '发现工作区路径。请把网页和课程中的内部引用换成原文实际标题及小节，区分原文和作者裁定。';
  if (Array.isArray(chapters)) {
    for (const [index, chapter] of chapters.entries()) {
      if (typeof chapter?.narration !== 'string' || !chapter?.steps?.length) continue;
      const spoken = compact(chapter.narration);
      const question = chapter.practice?.question;
      const withoutLabel = (t: string) => compact(t).replace(/^(?:练习题|思考题|练习|问题)[:.]/, '');
      const unanswered = /(?:(?:答案|解答|解析|处理方式|处理方法|做法|操作步骤)(?:如下|见下文)|(?:答案|解答|解析)(?:为|是|:))[。.:!]*$/;
      if (typeof question === 'string' && question.trim() && typeof chapter.practice.answer === 'string' && chapter.practice.answer.trim()
        && (withoutLabel(spoken) === withoutLabel(question) || unanswered.test(spoken)
          || onlyPracticePrompt(spoken, question, chapter.practice.answer)))
        return '第 ' + (index + 1) + ' 章的讲稿在答案前中断。请让 narration 先说出练习题，再完整讲出 practice.answer 中的具体做法、条件和例外。';
      if (/^(?:本章|这一章|本节)(?:说明|介绍|概述|通过|讲解|展示)[^。！？!?]{0,68}(?:步骤|规则|要求|流程|掌握程度|理解程度|操作方法|相关内容)(?:[,，](?:所有|均|都|无|需)[^。！？!?]{0,26})?[。！!]?$/.test(spoken))
        return '第 ' + (index + 1) + ' 章只有章节简介。请逐章检查 narration，直接用完整讲稿说出具体操作、条件、例外。';
    }
  }
  // Only an explicit count in the author's own instruction is a constraint.
  // Source headings such as “第三章” and quantities in examples are not instructions.
  let expectedChapters: number | undefined;
  for (const reply of replies) {
    for (const item of compact(reply).matchAll(/(?:请按以下|以下是|改为|分为|使用|只要|只保留|请写成|共写)([1-9]\d?|[一二两三四五六七八九十])章/g)) {
      if (/(?:不要|改掉|禁止|请勿|无需|不再|不必)$/.test(item.input.slice(0, item.index))) continue;
      expectedChapters = Number(item[1]) || '零一二三四五六七八九十'.indexOf(item[1].replace('两', '二'));
    }
  }
  if (expectedChapters && Array.isArray(chapters) && chapters.length !== expectedChapters)
    return '作者要求 ' + expectedChapters + ' 章，当前课程为 ' + chapters.length + ' 章。按作者指定顺序组织网页及课程，不能自行增加概述或省去练习。';
  const evidence = [source, ...replies].flatMap(split);
  if (replies.length) {
    for (const phrase of split(reader)) {
      if (/(?:人|者|角色|分工|责任|方式|规则|数量|时间|时限|日期|条件|范围|流程|上限|处理)(?:为|仍|尚|[:：])?(?:待定|待作者确认|有待确认|未确定)$/.test(phrase)
        && !evidence.includes(phrase))
        return '正文仍将执行条件或责任标为待定。按作者裁定同步网页、步骤和讲解，确实没有答案时列为待答问题。';
    }
  }
  const cap = strictLimit([source, ...replies].flatMap(input =>
    joinExcludedEndpoint(input).split(/[。！!;；\n]|(?<=[?？])/).filter(s => !/[?？]/.test(s)).flatMap(split)));
  const deadlineProblem = deadlineGuard(evidence);
  const known = evidence.filter(t => !mention(t) && !/不适用于|不包括|排除/.test(t)).join('\n');
  // “确认内容是否合规” is an instruction, even though its object contains 是否.
  const inspection = /(?:核对|检查|审查|核查|审核|确认)(?:每个|各)?(?:归档包|包|归档|材料|文件)?(?:的)?(?:内容)?(?:的)?/;
  const requiresCompliance = new RegExp(inspection.source + '(?:是否合规|合规性)');
  const requiresCompleteness = new RegExp(inspection.source + '(?:完整性|是否完整)');
  const supports = (action: RegExp, subject: string) => [source, ...replies].some(input =>
    input.split(/[。！!;；\n]|(?<=[?？])/).some(sentence =>
      !/[?？]/.test(sentence) && split(sentence).some(clause =>
        !disclaimed.test(clause) && !clause.startsWith('是否') && !/不(?:新增|增加|引入|包括|适用于|进行|加)|排除|是否(?:需要|须|应|必须|要)/.test(clause)
        && (action.test(clause) || (!clause.includes('是否') && clause.includes(subject))))));
  const complianceInSource = supports(requiresCompliance, '合规');
  const completenessInSource = supports(requiresCompleteness, '完整性');
  // Give the single repair turn all the distinct issues, including changes to
  // a role or deadline that may occur after the first quantity error.
  const issues = new Set<string>();
  if (leakedEditingNote(publicText, source, replies))
    issues.add('成品引用了编辑检查项。逐一核对网页和教程中的讲解与依据，删除无出处的检查项，只把作者原话支持的结论标为作者裁定，原文有依据的内容请改引实际来源。');
  let unsupportedScope = false;
  const sameScope = /(?:仅|只)?适用于([^,，。！？；;\n]{4,80})/g;
  for (const piece of joinExcludedEndpoint(reader).split(/[。！!;；，,\n]|(?<=[?？])/)) {
    const phrase = compact(piece);
    if (disclaimed.test(phrase) || /[?？]/.test(phrase)) continue;
    if (!complianceInSource && !phrase.startsWith('是否') && (requiresCompliance.test(phrase)
      || (!phrase.includes('是否') && /合规(?:性)?(?:检查|审查|审核)|(?:检查|审查|审核|核查)(?:内容|材料|文件)?(?:的)?合规性/.test(phrase))))
      issues.add('没有资料要求额外的合规检查。只写有依据的操作，不要将逐项确认扩写成新的审核或整改要求。');
    if (!completenessInSource && !phrase.startsWith('是否') && requiresCompleteness.test(phrase))
      issues.add('资料没有要求另行核对内容完整性。删除这项新增操作，保留原本的角色分工。');
    if (phrase.includes('是否')) continue;
    const deadline = deadlineProblem(phrase);
    if (deadline) issues.add(deadline);
    for (const scope of phrase.matchAll(sameScope)) {
      if (!phrase.includes('不适用于') && !known.includes(scope[1])) unsupportedScope = true;
    }
    const threshold = within.exec(phrase);
    const claim = inclusive.exec(phrase) ?? threshold;
    if (cap && claim && claim[2] === cap.unit && Number(claim[1]) >= cap.count
      && !(claim === threshold && Number(claim[1]) === cap.count && excludedEndpoint(claim))
      && !(qualified.test(phrase) && known.includes(phrase)))
      issues.add(`每包必须少于 ${cap.count} ${cap.unit}。网页、每章和练习答案的容量上限均须满足严格不等式。`);
  }
  const messages = [...issues];
  if (unsupportedScope) messages.unshift('适用范围缺少原文依据。删除所有无出处的适用范围、前提和合规检查，不能将“适用于”改写成另一种限制。直接从第一项具体操作讲起。');
  return messages.length ? messages.slice(0, 6).join('\n') : undefined;
}
