/** Read-only UI loading inventory: JSX positions, not template names or grep hits. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const sourceRoot = path.resolve(here, '../web/src');
const files = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]);
const progressOwners = new Map([
  ['DbProbePanel', '真实数据库探测阶段与已等待秒数'],
  ['IndexCatalogPanel', '索引比对阶段与已等待秒数'],
  ['EnvSetupDialog', '数据库初始化信号扫描阶段'],
  ['ServiceLogsPanel', '已有日志旁的后台读取状态'],
  ['WebEntryConfigDialog', '逐个地址验证状态图标'],
  ['BranchSearchDropdown', '已有远程结果旁的刷新状态'],
  ['PreviewActionSplitButton', '预览按钮的动作反馈'],
  ['ApiProbe', '诊断接口实测状态'],
  ['ProjectCard', '真实仓库克隆状态徽标；项目内容并非页面请求占位'],
  ['SelfUpdateStatusPanel', '真实 self-update 排空与进程切换阶段，保留后端阶段说明'],
  ['ReleaseGovernancePanel', '已加载申请的待独立审批业务状态；批准与撤销操作不属于请求占位'],
  ['IdentityRecoveryPanel', '已加载申请的待人工批准业务状态；保留原项目、账号选择与批准拒绝操作'],
  ['AccountActionFacts', '已读到账号申请后显示人工确认截止时间'],
  ['HandoffCheck', '已读取稿件，本版交接检查尚未启动'],
]);
export const loadingCondition = text => {
  const positive = text.replace(/(['"])(.*?)\1/g, (match, quote, value) => ['loading', 'checking', 'pending'].includes(value) ? match : '""').replace(/!\s*(?:\w+\.)*\w*[Ll]oading\w*/g, 'false');
  return /!\s*(?:[\w.]*[Rr]eady|[\w.]*[Ll]oaded)\b/.test(positive) || /(?:===|==)\s*['"](?:loading|checking|pending)['"]/.test(positive) || /\b(?:\w*[Ll]oading|\w*[Ff]etching|discovering)\b/.test(positive);
};
function ownerOf(node, sf) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) && p.name) return p.name.text;
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && p.initializer && (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer))) return p.name.text;
  }
  return '<module>';
}
function hasJsx(node) {
  let yes = false;
  const visit = n => { if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) yes = true; ts.forEachChild(n, visit); };
  visit(node); return yes;
}
export function auditLoadingCoverage(root = sourceRoot) {
  const waits = [], sharedSites = [];
  for (const file of files(root).filter(f => f.endsWith('.tsx'))) {
    const text = fs.readFileSync(file, 'utf8'), sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const position = n => ({ file: path.relative(root, file), line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, owner: ownerOf(n, sf) });
    const visit = n => {
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
        const name = n.tagName.getText(sf);
        if (['ContentLoading', 'LoadingBlock'].includes(name) || /Skeleton$/.test(name)) {
          const attr = n.attributes.properties.find(a => ts.isJsxAttribute(a) && a.name.getText(sf) === 'label');
          sharedSites.push({ ...position(n), component: name, label: attr?.initializer?.getText(sf) ?? '加载中' });
        }
      }
      let condition, body;
      if (ts.isConditionalExpression(n)) { condition = n.condition; body = n.whenTrue; }
      if (ts.isIfStatement(n)) { condition = n.expression; body = n.thenStatement; }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) { condition = n.left; body = n.right; }
      if (condition && body && loadingCondition(condition.getText(sf)) && hasJsx(body)) {
        const record = { ...position(n), condition: condition.getText(sf), category: 'uncovered', reason: '' };
        let control = false;
        for (let p = n.parent; p; p = p.parent) {
          if (ts.isJsxAttribute(p) || ts.isJsxElement(p) && /^(?:Button|button|select|option)$/.test(p.openingElement.tagName.getText(sf))) control = true;
        }
        const markup = body.getText(sf);
        if (control || /^\(?\s*<(?:Button|button)\b/.test(markup)) { record.category = 'action'; record.reason = '按钮或原生控件的等待反馈'; }
        else if (/<(?:ContentLoading|LoadingBlock|\w*Skeleton|ConsoleRouteFallback)\b|cds-loading-skeleton-/.test(markup)) { record.category = 'skeleton'; }
        else if (progressOwners.has(record.owner) && (
          record.owner === 'DbProbePanel' && record.condition === "state.status === 'loading'" ||
          record.owner === 'IndexCatalogPanel' && record.condition === "state.status === 'loading'" ||
          record.owner === 'EnvSetupDialog' && record.condition.includes('databaseInit.status') ||
          record.owner === 'ServiceLogsPanel' && record.condition.includes('isCurrent') ||
          record.owner === 'WebEntryConfigDialog' && record.condition.includes('c.state') ||
          record.owner === 'BranchSearchDropdown' && record.condition === 'remoteLoading' ||
          record.owner === 'ProjectCard' && record.condition === '!isReady && cloneLabel' ||
          record.owner === 'SelfUpdateStatusPanel' && record.condition === "data.restartStatus === 'pending' && data.restartWait" ||
          record.owner === 'ReleaseGovernancePanel' && record.condition.startsWith("current.status === 'pending'") && markup.includes("decide('approve')") ||
          record.owner === 'IdentityRecoveryPanel' && record.condition === "r.status === 'pending'"
            && /<select\b/.test(markup) && markup.includes('/approve') && markup.includes('/reject') ||
          record.owner === 'AccountActionFacts' && record.condition === "entry.expiresAt && entry.status === 'pending'"
            && markup.includes('确认截止') ||
          record.owner === 'HandoffCheck' && record.condition === "status.status === 'pending'"
            && markup.includes('运行检查后，才能从本版开始实施') ||
          record.owner === 'PreviewActionSplitButton' || record.owner === 'ApiProbe'
        )) { record.category = 'progress'; record.reason = progressOwners.get(record.owner); }
        else if (/^<Loader2\b/.test(markup) && record.owner === 'CommandPalette') { record.category = 'progress'; record.reason = '搜索输入框刷新指示，结果区域另有骨架'; }
        waits.push(record);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { sharedSites, waits, uncovered: waits.filter(x => x.category === 'uncovered'), counts: { shared: sharedSites.length, contentLoading: sharedSites.filter(x => x.component === 'ContentLoading').length, loadingBlock: sharedSites.filter(x => x.component === 'LoadingBlock').length, conditionalViews: waits.length } };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = auditLoadingCoverage();
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (process.argv.includes('--check') && result.uncovered.length) process.exitCode = 1;
}
