/**
 * 工程规划人话防线与标题去噪共用模块。
 *
 * 1. 服务端写入门禁（Layer 2）：拦截生硬代码片段、文件路径、堆栈和长哈希混入用户正面文案，
 *    返回 422 plain_language_required，指引智能体改写为普通中文，技术细节转入 engScope / links。
 * 2. 展示标题去噪（表达一致性）：供工程规划时间线与设计记录页（tab=log）共用，
 *    将尾部裸提交哈希、PR 编号、分支前缀剥离为角落工程标签，保留正文可读性。
 */

export interface PlainLanguageIssue {
  field: string;
  token: string;
  hint: string;
}

export interface PlainLanguageResult {
  ok: boolean;
  issues: PlainLanguageIssue[];
}

const KNOWN_PRODUCT_TERMS = new Set([
  'API', 'PR', 'UI', 'UX', 'CDS', 'MAP', 'ADR', 'PDR', 'SSO', 'URL', 'HTTP', 'HTTPS',
  'JSON', 'HTML', 'CSS', 'SVG', 'MCP', 'CLI', 'SDK', 'CI', 'CD', 'AI', 'LLM', 'PDF',
  'PNG', 'ZIP', 'CSV', 'YAML', 'MECE', 'SLA', 'ETA', 'WIP', 'ID', 'IP', 'TCP', 'TLS',
  'Git', 'GitHub', 'MongoDB', 'Redis', 'MySQL', 'PostgreSQL', 'Docker', 'Playwright',
  'Chrome', 'Safari', 'iPhone', 'Windows', 'Linux', 'Mac', 'Antigravity', 'Codex',
  'Claude', 'Cursor', 'OpenCode', 'Apple', 'HIG', 'V1', 'V2', 'V3',
]);

const CODE_FENCE_RE = /```/;
const STACK_TRACE_RE = /\b(?:TypeError|ReferenceError|SyntaxError|NullReferenceException|UnhandledPromiseRejection)\b|^\s+at\s+\S+\s*\([^)]+:\d+:\d+\)/m;
const CODE_SYNTAX_RE = /\b(?:const|let|var|function|async\s+function|import\s+\{|export\s+(?:const|function|class)|SELECT\s+.+\s+FROM|INSERT\s+INTO)\b|=>\s*\{|\(\)\s*=>/;
const FILE_PATH_RE = /(?:^|[\s（(「])(?:[a-z0-9_.-]+\/){2,}[a-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|cs|py|css|scss|json|yml|yaml|sql|sh)(?::\d+)?(?=$|[\s），)。、])/i;
const RAW_SHA_RE = /\b[0-9a-f]{7,40}\b/i;
const CAMEL_IDENTIFIER_RE = /\b([a-z]{2,}[A-Z][A-Za-z0-9]{2,})\b/g;
const SNAKE_IDENTIFIER_RE = /\b([a-z]{2,}(?:_[a-z0-9]{2,})+)\b/g;

function inspectField(field: string, value: string | undefined, strictIdentifiers: boolean): PlainLanguageIssue[] {
  if (!value) return [];
  const issues: PlainLanguageIssue[] = [];
  if (CODE_FENCE_RE.test(value)) {
    issues.push({ field, token: '```', hint: '不要把代码块放进面向人的决策描述，请改写为一句业务结论，技术实现放到工程依据。' });
    return issues;
  }
  const stackMatch = STACK_TRACE_RE.exec(value);
  if (stackMatch) {
    issues.push({ field, token: stackMatch[0].slice(0, 40), hint: '不要粘贴报错堆栈，请说明业务影响与决策原因。' });
    return issues;
  }
  const syntaxMatch = CODE_SYNTAX_RE.exec(value);
  if (syntaxMatch) {
    issues.push({ field, token: syntaxMatch[0].slice(0, 40), hint: '不要写代码语句，请用普通中文说明做了什么取舍。' });
    return issues;
  }
  const pathMatch = FILE_PATH_RE.exec(value);
  if (pathMatch) {
    issues.push({ field, token: pathMatch[0].trim(), hint: '文件路径请放进 engScope 或 links，不要放在决策主文案里。' });
    return issues;
  }
  const shaMatch = RAW_SHA_RE.exec(value);
  if (shaMatch && /[a-f]/i.test(shaMatch[0]) && /\d/.test(shaMatch[0])) {
    issues.push({ field, token: shaMatch[0], hint: '提交哈希请放到工程依据或关联 PR，标题和说明里直接写做了什么。' });
    return issues;
  }
  if (strictIdentifiers) {
    for (const match of value.matchAll(CAMEL_IDENTIFIER_RE)) {
      const token = match[1];
      if (!KNOWN_PRODUCT_TERMS.has(token) && token.length >= 8) {
        issues.push({ field, token, hint: `标题中包含程序变量名「${token}」，请改用普通中文表达，把技术标识放进 engScope。` });
        return issues;
      }
    }
    for (const match of value.matchAll(SNAKE_IDENTIFIER_RE)) {
      const token = match[1];
      if (!KNOWN_PRODUCT_TERMS.has(token) && !token.startsWith('prd_') && token.length >= 8) {
        issues.push({ field, token, hint: `标题中包含内部标识「${token}」，请改用普通中文表达，把技术标识放进 engScope。` });
        return issues;
      }
    }
  }
  return issues;
}

export function validatePlainLanguageDecision(fields: {
  title: string;
  summary?: string;
  rationale?: string;
  humanQuote?: string;
  tradeoff?: string;
  rejectedOption?: string;
  revisitWhen?: string;
}): PlainLanguageResult {
  const issues: PlainLanguageIssue[] = [
    ...inspectField('title', fields.title, true),
    ...inspectField('summary', fields.summary, false),
    ...inspectField('rationale', fields.rationale, false),
    ...inspectField('humanQuote', fields.humanQuote, false),
    ...inspectField('tradeoff', fields.tradeoff, false),
    ...inspectField('rejectedOption', fields.rejectedOption, false),
    ...inspectField('revisitWhen', fields.revisitWhen, false),
  ];
  return { ok: issues.length === 0, issues };
}

export function formatPlainLanguageRejection(issues: readonly PlainLanguageIssue[]): string {
  const first = issues[0];
  if (!first) return '请使用面向业务与协作者的普通中文描述决策，把代码与路径放入工程依据。';
  return `决策文案不够人话（${first.field} 含「${first.token}」）：${first.hint}`;
}

export { cleanPlainHeadline, type CleanHeadlineResult } from '../shared/engineering-planning-text.js';
