/** 教学结构和画面风格是两件事。示例只在本地试读，提交时只带结构与用户自己的稿件。 */
export const lessonPatterns = [
  {
    id: 'evidence', title: '案例推演', source: '网关教程', styleId: 'opuscar:dataviz',
    line: '从一个异常入手，找证据，验证判断。',
    prompt: '用一个贯穿全课、取材于所选教材的情境开场。首屏给出可查的线索和一个需要判断的问题，引导读者先做预测，再逐步核对证据、验证结论。用教材支持的图表、时间线或带标注的对照图呈现证据，标出关键差异。每次选择都应改变解释，说明证据能和不能证明什么，允许重试。最后换一个情境让读者独立判断。',
    question: '哪条记录能定位这次慢请求？',
    context: '上午 10:42，用户反馈响应很慢。当时有多条请求，只有一条用了 8.4 秒。',
    options: [
      { text: '当天的请求总量', feedback: '总量看不到单次耗时。换条线索，找能对应到时间和请求编号的记录。' },
      { text: '包含时间、耗时和请求编号的记录', feedback: '10:42 的 8.4 秒峰值对应一条具体请求。拿它的编号继续查上游调用，才能判断时间花在哪里。', correct: true },
    ],
  },
  {
    id: 'workshop', title: '决策工作坊', source: '产品思维', styleId: 'opuscar:risograph',
    line: '比较可选方案，做取舍，再迭代一版。',
    prompt: '用教材中的一个具体目标与约束开场，把章节组织成递进的决策工作坊。首屏让读者在有真实取舍的做法中选择，用主题插图或并列示例直观呈现差异。逐步展示选择的后果、依据和改进动作，让下一步承接前一步的结果，支持回看与改选。最后用教材里的判断标准形成一份可复用的检查清单。',
    question: '先验证哪个需求？',
    context: '同事开会前常常要重录 PDF 里的表格。你只有一周时间验证解决方案。',
    options: [
      { text: '验证会前把一张表格转成可编辑内容能省多久', feedback: '人、场景和结果都明确了。用同一张表格对比耗时和录入错误，就能检验是否值得继续。', correct: true },
      { text: '验证做一款万能文档工具有没有价值', feedback: '范围太大，一周后很难判断结果。试着把目标收窄到一个人要完成的一项具体工作。' },
    ],
  },
] as const;

export type LessonPattern = typeof lessonPatterns[number];

export function lessonRequest(goal: string, pattern?: LessonPattern) {
  if (!pattern) return goal.trim();
  return [
    goal.trim(),
    `教学模板「${pattern.title}」\n${pattern.prompt}`,
    '内容只取自本次教材。练习如需虚构数据或情境请标明模拟，保留教材关键概念和例外，按用户的学习目标和所选视觉风格适配。',
  ].filter(Boolean).join('\n\n');
}
