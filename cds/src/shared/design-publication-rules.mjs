// 稿件发布门禁的判据。CDS 发布接口和技能里的 gate.mjs 运行同一份：本地通过的，CDS 就不会再因为同一条规则退回。
// 技能包里的 cli/design-publication-rules.mjs 是它的原样拷贝，由 refresh_manifest.py 同步，测试核对逐字节一致。
import { createHash } from 'node:crypto';
import { inspectDesignAcceptance } from './design-acceptance-standard.mjs';

export const designPublicationGateLimit = Math.floor(4 * 1024 * 1024 * 0.95);
/** G-13 画面检查。宽度、慢速倍数、键盘高度（像素）、慢机器上打开的上限（毫秒）、没有显卡时停着不动的处理器占用上限（一个核的百分比） */
export const designStates = { policy: 'states-v1', file: 'checks/states.json', widths: [1920, 1440, 1000, 375],
  machines: ['减少动态', '慢机器', '手机打字'], slowdown: 4, keyboard: 336, openMs: 5000, idleCpu: 50 };
/** G-14 真实模型。每处模型输出的材料要有平常、很短、很长三种，每种至少跑两次 */
export const designModel = { policy: 'model-v1', kinds: ['normal', 'short', 'long'], runs: 2 };
/** G-15 草稿源锚点保真对账。凡关联源草稿（BRD-*）的正式稿，须通过保真对账并显式声明所有合理偏离 */
export const designFidelity = { policy: 'fidelity-v1', file: 'checks/fidelity.json', minScore: 80 };
/** 演示数据只认这两份源码，一份不多一份不少（CDS 解析稿件包和本地门禁共用） */
export const designDemoDataFiles = Object.freeze(['src/fixtures.ts', 'src/data-design.ts']);
/** 交接场景 attach 步骤的虚构附件：没有目录的 .txt、.md、.markdown 文本 */
export const designAttachmentExtensions = Object.freeze(['.txt', '.md', '.markdown']);
export const isDesignAttachmentName = name => typeof name === 'string' && !/[\u0000-\u001f\\/:]/.test(name) && /\.(?:txt|md|markdown)$/i.test(name);

const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
const text = value => typeof value === 'string' && Boolean(value.trim());
const integer = (value, min) => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
const decoder = new TextDecoder('utf-8', { fatal: true });
const readText = bytes => { if (!bytes) return undefined; try { return decoder.decode(bytes); } catch { return undefined; } };
const readObject = (files, name) => { try { return object(JSON.parse(readText(files.get(name)) ?? '')); } catch { return undefined; } };

/** 回执和它检查的那份文件对得上：按 LF 算，Windows 检出的 CRLF 不算改动 */
export const designContentDigest = bytes => createHash('sha256').update(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1').digest('hex');

function inspectManifest({ manifest, files, acceptance }, add) {
  const missing = ['project', 'title', 'rationale', 'prototype', 'checks'].filter(key => !text(manifest[key]));
  if (missing.length || !integer(manifest.prototypeVersion, 1) || !text(manifest.date) || !/^\d{4}-\d{2}-\d{2}$/.test(manifest.date)
    || typeof manifest.notes !== 'string' || !Array.isArray(manifest.docs) || !manifest.docs.every(text)
    || !Array.isArray(manifest.screens) || !Array.isArray(manifest.acceptance)
    || (manifest.id !== undefined && !text(manifest.id))
    || (manifest.framework != null && (!text(manifest.framework) || !integer(manifest.frameworkVersion, 1)))) {
    add('G-01', `design.json 的必填字段、原型版本或日期格式无效${missing.length ? `（缺 ${missing.join('、')}）` : ''}`);
  }
  for (const item of Array.isArray(manifest.screens) ? manifest.screens : []) {
    const row = object(item);
    if (!row || !text(row.id) || !/^[a-z0-9][a-z0-9-]*$/.test(row.id)
      || !text(row.route) || !row.route.startsWith('#/') || !text(row.entryReadySelector)
      || !Array.isArray(row.themes) || !row.themes.length) {
      add('G-02', '请为每个画面填写唯一编号、#/ 路由、视口、主题和就绪选择器'); break;
    }
  }
  for (const item of acceptance) {
    if (!/^A-\d{2,3}$/.test(item.id) || !item.screenId || !text(item.expected)
      || (item.how === 'measure' && !item.expected.includes('检查：'))) {
      add('G-03', `验收项须引用画面并填写规则和预期，测量预期须包含「检查：」（${item.id}）`); break;
    }
  }
  const absent = [manifest.rationale, manifest.prototype, manifest.checks, ...(Array.isArray(manifest.docs) ? manifest.docs : [])].filter(name => !files.has(name));
  if (absent.length) add('G-04', `请补齐 design.json 引用的思路、原型、自检和文档（${absent.join('、')}）`);
}

function inspectChecks(files, checksPath, add) {
  const results = readObject(files, checksPath);
  const allowances = files.has('tools/gate-allow.json') ? readObject(files, 'tools/gate-allow.json') : {};
  if (!allowances || (allowances.checks !== undefined && !Array.isArray(allowances.checks))) {
    add('G-05', '门禁例外登记须使用有效的自检条目列表');
    return {};
  }
  const exceptions = new Set();
  for (const value of allowances.checks ?? []) {
    const entry = object(value);
    if (!entry || !text(entry.name) || !text(entry.owner) || !text(entry.reason) || exceptions.has(entry.name)) add('G-05', '自检例外须有唯一名称、负责人和理由');
    else exceptions.add(entry.name);
  }
  if (!results || !Array.isArray(results.items) || results.total !== results.items.length) { add('G-05', '自检总数须与条目数量一致'); return allowances; }
  let passed = 0;
  for (const value of results.items) {
    const item = object(value);
    if (!item || !text(item.name) || typeof item.pass !== 'boolean') { add('G-05', '自检条目须提供名称和布尔值结果'); return allowances; }
    if (item.pass) passed++;
    else if (!exceptions.has(item.name)) add('G-05', `未通过的自检须登记负责人和理由（${item.name}）`);
  }
  if (results.passed !== passed) add('G-05', '自检通过数须与结果一致');
  return allowances;
}

function inspectHeadings(files, next, add) {
  for (const name of ['思路.md', '交付说明.md']) {
    const body = readText(files.get(name));
    const heading = body?.match(/^#[ \t]+([^\r\n]+)$/m)?.[1];
    if (!heading?.includes(`（V${next}）`)) add('G-06', `${name} 的标题须标明（V${next}）`);
    if (name === '交付说明.md' && /__[A-Z]+__|TODO|待填/.test(body ?? '')) add('G-06', '交付说明仍有占位符');
  }
}

const deltaKeys = ['added', 'removed', 'changed'];
function deltaIds(before, after, fields) {
  const left = new Map(before.map(row => [row.id, row]));
  const right = new Map(after.map(row => [row.id, row]));
  return {
    added: after.filter(row => !left.has(row.id)).map(row => row.id).sort(),
    removed: before.filter(row => !right.has(row.id)).map(row => row.id).sort(),
    changed: after.filter(row => {
      const old = left.get(row.id);
      return old && fields.some(key => JSON.stringify(old[key] ?? null) !== JSON.stringify(row[key] ?? null));
    }).map(row => row.id).sort(),
  };
}
function validDelta(count, rows, actual) {
  const counts = object(count);
  const details = object(rows);
  return deltaKeys.every(key => {
    const values = details?.[key];
    return counts?.[key] === actual[key].length && Array.isArray(values) && values.every(row => text(object(row)?.id))
      && JSON.stringify(values.map(row => row.id).sort()) === JSON.stringify(actual[key]);
  });
}
const sourceHashes = rows => new Map(rows.filter(row => row.path.startsWith('src/')).map(row => [row.path, row.sha256]));

function inspectHistory(input, { history, designId, sourceCommit }, next, add) {
  const { files } = input;
  const registry = readObject(files, 'versions.json');
  const index = readObject(files, 'changes/index.json');
  if (!registry || !index || !Array.isArray(registry.versions) || !Array.isArray(index.from)
    || (registry.design !== undefined && registry.design !== designId)
    || index.to !== next || registry.versions.length !== history.length || index.from.length !== history.length) {
    add('G-07', `版本登记和差异索引须覆盖 CDS 中的全部历史，并指向 V${next}`);
    return;
  }
  const currentSources = sourceHashes(input.indexedFiles);
  for (const [position, old] of history.entries()) {
    const previous = object(registry.versions[position]);
    const row = object(index.from[position]);
    const prefix = `changes/v${old.version}-v${next}/`;
    const summaryPath = prefix + 'summary.json';
    const documentPath = prefix + 'changes.md';
    const patchPath = prefix + 'source.diff';
    if (previous?.version !== old.version || previous.commit !== old.sourceCommit || row?.version !== old.version || row.commit !== old.sourceCommit
      || !Array.isArray(row.files) || !row.files.includes(summaryPath) || !row.files.includes(documentPath)
      || new Set(row.files).size !== row.files.length
      || row.files.some(name => ![summaryPath, documentPath, patchPath].includes(name) || !files.has(name))
      || !text(readText(files.get(documentPath)))) {
      add('G-07', `V${old.version} 的登记提交或差异文件与 CDS 记录不符`);
      continue;
    }
    const summary = readObject(files, summaryPath);
    const from = object(summary?.from);
    const to = object(summary?.to);
    const sources = object(summary?.source);
    const patchSize = files.get(patchPath)?.length;
    if (from?.commit !== old.sourceCommit) {
      add('G-07', `V${old.version} 的差异摘要写的提交不是 CDS 记录的发布提交`);
      continue;
    }
    if (!summary || summary.direction !== 'upgrade' || from.version !== old.version
      || to?.version !== next || (to.commit != null && to.commit !== sourceCommit)
      || !integer(row.sourceFiles, 0) || sources?.files !== row.sourceFiles || !integer(sources.bytes, 0)
      || (patchSize !== undefined && (!row.files.includes(patchPath) || sources.bytes !== patchSize))
      || !validDelta(row.screens, summary.screens, deltaIds(old.screens, input.screens, ['name', 'route', 'viewport', 'entryActions']))
      || !validDelta(row.acceptance, summary.acceptance, deltaIds(old.acceptance, input.acceptance, ['rule', 'expected', 'how', 'screenId', 'priority', 'slots', 'interaction']))) {
      add('G-07', `V${old.version} 的差异摘要与实际稿件变化不符`);
      continue;
    }
    if (old.delivery) {
      const priorSources = sourceHashes(old.delivery.files);
      const changed = [...new Set([...priorSources.keys(), ...currentSources.keys()])].filter(name => priorSources.get(name) !== currentSources.get(name));
      if (changed.length !== row.sourceFiles) add('G-07', `V${old.version} 的源码文件数与实际变化不符`);
    }
  }
}

const secret = /(?<![A-Za-z0-9_])(?:cds[kp]_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const email = /[a-z0-9._%+-]{1,64}@([a-z0-9.-]{1,253}\.[a-z]{2,63})\b/gi;
const exampleDomain = /(?:^|\.)example\.(?:com|org|net|test|invalid)$|\.(?:example|invalid)$/i;
const domainPattern = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
const textFile = /\.(?:mdx?|txt|json|ya?ml|html?|css|[cm]?js|[tj]sx?|csv|toml|xml|svg|diff|env|ini)$/i;
/** 回执只说哪个文件、哪一类，不带原值 */
function inspectPrivacy(files, allowances, privateHosts, add) {
  const requested = allowances.forbiddenHosts ?? [];
  if (!Array.isArray(requested) || requested.length > 64 || !requested.every(host => text(host) && host.length <= 253 && domainPattern.test(host))) {
    add('G-08', '敏感站点列表须使用有效域名');
    return;
  }
  const hosts = [...new Set([...privateHosts, ...requested].filter(host => text(host) && domainPattern.test(host)))];
  const escaped = hosts.map(host => host.replace(/\./g, '\\.')).join('|');
  const privateHost = escaped ? new RegExp(`(?:^|[^a-z0-9_-])(?:${escaped})(?=\\.?(?:$|[^a-z0-9_.-]))`, 'i') : undefined;
  for (const [name, bytes] of files) {
    let body = readText(bytes);
    if (textFile.test(name)) body ??= bytes.toString('latin1');
    else if (body?.includes('\0')) body = undefined;
    if (name === 'tools/gate-allow.json' && body) {
      const { forbiddenHosts: _declaredHosts, ...rest } = allowances;
      body = JSON.stringify(rest);
    }
    for (const value of [name, body]) {
      if (!value) continue;
      const where = secret.test(name) || privateHost?.test(name) || name.includes('@') ? '文件名' : name;
      if (secret.test(value) || privateHost?.test(value)) add('G-08', `稿件含有凭据样式、真实邮箱或敏感站点，请替换为虚构数据（${where}）`);
      for (const match of value.matchAll(email)) {
        if (!exampleDomain.test(match[1])) { add('G-08', `稿件含有真实邮箱，请替换为虚构数据（${where}）`); break; }
      }
    }
  }
}

/** 每个画面走过全部状态和机器，一处问题都没有；和上一版一模一样的画面可以沿用 */
function inspectStates(input, history, add) {
  if (!input.screens.length) return;
  const how = '运行 release.mjs check，或 states.mjs --dir <稿件目录>';
  const receipt = readObject(input.files, designStates.file);
  if (!receipt) return add('G-13', `没有画面检查的回执 ${designStates.file}：${how}`);
  const prototype = input.files.get(input.manifest.prototype);
  if (receipt.policy !== designStates.policy || !prototype || receipt.prototype !== designContentDigest(prototype)) return add('G-13', `画面检查不是对这份原型做的：${how}`);
  const kinds = Array.isArray(receipt.kinds) ? receipt.kinds : [];
  if (receipt.status !== 'passed' || kinds.length) return add('G-13', `画面检查还有 ${kinds.length || '若干'} 种问题没改：${kinds.slice(0, 3).map(kind => `${kind?.rule} ${kind?.what}`).join('；')}`);
  const last = history.at(-1);
  for (const screen of input.screens) {
    const runs = object(receipt.screens)?.[screen.id];
    const needed = [...designStates.widths.filter(width => width < 768 || screen.viewport === 'desktop').map(String), ...designStates.machines];
    const kept = last && Array.isArray(runs) && runs.includes(`同 V${last.version}`) && last.screens.some(old => old.id === screen.id && old.route === screen.route);
    if (!kept && !needed.every(run => Array.isArray(runs) && runs.includes(run))) { add('G-13', `画面 ${screen.id} 没有走完全部状态和机器：${how}`); return; }
  }
  for (const entry of Array.isArray(receipt.allow) ? receipt.allow : []) {
    if (!text(entry?.what) || !text(entry.why) || /^\s*(?:\*|body|html|main|#root|\.react-flow)\s*$/.test(entry.what)) { add('G-13', '有意切掉的要写具体的选择器和原因，不能整页放过'); return; }
  }
}

/** 稿件里哪些内容由模型写出来，有没有拿真实模型跑过。没有凭据时如实记缺，可以发布来看，不能开始实现 */
export function inspectDesignModel(manifest, files) {
  const issues = [], gaps = [], rows = manifest.modelOutputs;
  if (text(object(rows)?.none)) return { issues, gaps };
  if (!Array.isArray(rows) || !rows.length) return { issues: ['design.json 要写 modelOutputs：列出由模型写出来的内容，或写 { "none": "为什么没有" }'], gaps };
  for (const row of rows) {
    const name = text(row?.title) ? row.title : '未命名';
    if (!text(row?.id) || !/^[a-z0-9][a-z0-9-]*$/.test(row.id) || !text(row.title)) { issues.push('modelOutputs 每条要有 id（小写字母、数字、短横线）和 title'); continue; }
    const spec = files.get(`model/${row.id}.json`), proof = readObject(files, `checks/model/${row.id}.json`);
    if (!spec) issues.push(`「${name}」缺少 model/${row.id}.json（提示词、材料和断言）`);
    else if (!proof || proof.policy !== designModel.policy) issues.push(`「${name}」没有真实模型的回执：运行 model-run.mjs`);
    else if (proof.spec !== designContentDigest(spec)) issues.push(`「${name}」的提示词、材料或断言改过，重跑 model-run.mjs`);
    else if (proof.status === 'missing' && text(proof.reason)) gaps.push(name);
    else if (proof.status !== 'passed') issues.push(`「${name}」真实模型没通过：${(proof.failed ?? []).slice(0, 2).map(item => `${item.case}，${item.check}`).join('；')}`);
    else if (!text(proof.model) || !designModel.kinds.every(kind => (proof.outputs ?? []).filter(item => item?.kind === kind && text(item.text)).length >= designModel.runs)) issues.push(`「${name}」的样例不全：平常、很短、很长的材料各要 ${designModel.runs} 次`);
  }
  return { issues, gaps };
}
const vagueDeviation = /^(?:整体微调|全页重写|全部重写|略作调整|适当优化|样式调整|其他|无|待定|按需调整|微调|优化|调整)$/i;

/** G-15 草稿源锚点保真对账。未关联源草稿的老稿件不触发；关联源草稿时要求对账通过且零未声明高危偏离 */
export function inspectDesignFidelity(input, context, add) {
  const manifestAnchor = object(input.manifest.sourceAnchor);
  const ctxAnchor = object(context?.sourceAnchor);
  const sourceFrames = Array.isArray(input.manifest.sourceFrames) ? input.manifest.sourceFrames : [];
  const firstFrameBoard = sourceFrames.map(row => object(row)?.boardId).find(val => text(val));
  const declaredBoardId = text(ctxAnchor?.boardId)
    ? ctxAnchor.boardId.trim()
    : text(manifestAnchor?.boardId)
      ? manifestAnchor.boardId.trim()
      : text(input.manifest.sourceBoard)
        ? input.manifest.sourceBoard.trim()
        : text(firstFrameBoard)
          ? firstFrameBoard.trim()
          : undefined;
  if (!declaredBoardId) {
    if (sourceFrames.length > 0) {
      return add('G-15', 'design.json 声明了 sourceFrames 映射，须同时声明 sourceBoard 或 sourceAnchor 并通过保真对账');
    }
    return;
  }

  const expectedHash = text(ctxAnchor?.htmlSha256)
    ? ctxAnchor.htmlSha256.trim()
    : text(manifestAnchor?.htmlSha256)
      ? manifestAnchor.htmlSha256.trim()
      : undefined;
  const how = `运行 fidelity.mjs --dir <稿件目录> --board ${declaredBoardId} 生成 ${designFidelity.file}`;
  const receipt = readObject(input.files, designFidelity.file);
  if (!receipt) return add('G-15', `稿件关联源草稿 ${declaredBoardId}，缺少保真对账回执 ${designFidelity.file}：${how}`);
  const prototype = input.files.get(input.manifest.prototype);
  if (receipt.policy !== designFidelity.policy || !prototype || receipt.prototype !== designContentDigest(prototype)) {
    return add('G-15', `保真对账回执不是对当前原型生成的：${how}`);
  }
  const receiptAnchor = object(receipt.anchor);
  if (!receiptAnchor || String(receiptAnchor.boardId ?? '').trim().toUpperCase() !== declaredBoardId.toUpperCase()) {
    return add('G-15', `保真对账回执引用的草稿编号与来源 ${declaredBoardId} 不一致`);
  }
  if (expectedHash && String(receiptAnchor.htmlSha256 ?? '').trim() !== expectedHash) {
    return add('G-15', `保真对账回执的源草稿摘要与冻结锚点不符，请重新拉取冻结快照对账`);
  }
  const deviations = Array.isArray(receipt.declaredDeviations) ? receipt.declaredDeviations : [];
  for (const dev of deviations) {
    const row = object(dev);
    const what = typeof row?.what === 'string' ? row.what.trim() : '';
    const why = typeof row?.why === 'string' ? row.why.trim() : '';
    if (!text(row?.dimension) || what.length < 4 || why.length < 4 || vagueDeviation.test(what) || vagueDeviation.test(why)) {
      return add('G-15', '已声明的偏离须写清具体改了什么与原因，不能用「整体微调」「全页重写」敷衍放过');
    }
  }
  const unexplained = Array.isArray(receipt.unexplainedDrifts) ? receipt.unexplainedDrifts : [];
  const blocking = unexplained.filter(item => object(item)?.severity === 'error');
  const screenReports = Array.isArray(receipt.screenReports) ? receipt.screenReports : [];

  // 声明了多屏 sourceFrames 映射时，必须逐屏完整、唯一覆盖每一个 (screenId, frameCode)
  if (sourceFrames.length > 0) {
    const expectedPairs = [];
    const expectedKeys = new Set();
    for (const rawMap of sourceFrames) {
      const m = object(rawMap);
      const sId = text(m?.screenId) ? m.screenId.trim() : '';
      const fCode = text(m?.frameCode) ? m.frameCode.trim() : '';
      if (!sId || !fCode) return add('G-15', 'sourceFrames 每条映射须同时提供 screenId 和 frameCode');
      const key = `${sId}::${fCode.toLowerCase()}`;
      if (expectedKeys.has(key)) return add('G-15', `sourceFrames 存在重复映射：${sId} -> ${fCode}`);
      expectedKeys.add(key);
      expectedPairs.push({ screenId: sId, frameCode: fCode, key });
    }
    if (sourceFrames.length > 1 || screenReports.length > 0) {
      if (screenReports.length !== expectedPairs.length) {
        return add('G-15', `保真对账回执的逐屏结果数量（${screenReports.length}）与 sourceFrames 映射数量（${expectedPairs.length}）不符`);
      }
      const seenKeys = new Set();
      for (const rawSr of screenReports) {
        const sr = object(rawSr);
        const sId = text(sr?.screenId) ? sr.screenId.trim() : '';
        const fCode = text(sr?.frameCode) ? sr.frameCode.trim() : '';
        const key = `${sId}::${fCode.toLowerCase()}`;
        if (!sId || !fCode || !expectedKeys.has(key) || seenKeys.has(key)) {
          return add('G-15', `保真对账逐屏结果未准确匹配 sourceFrames 映射（异常项：${sId || '?'} -> ${fCode || '?'}）`);
        }
        seenKeys.add(key);
      }
    }
  }

  const failedScreens = screenReports.filter(row => {
    const item = object(row);
    if (!item) return true;
    const screenBlocking = Array.isArray(item.unexplainedDrifts)
      ? item.unexplainedDrifts.some(d => object(d)?.severity === 'error')
      : false;
    return item.status !== 'passed' || screenBlocking;
  });
  const score = typeof receipt.overallScore === 'number' && Number.isFinite(receipt.overallScore) ? receipt.overallScore : -1;
  const minScore = typeof receipt.minScore === 'number' && Number.isFinite(receipt.minScore)
    ? Math.max(designFidelity.minScore, receipt.minScore)
    : designFidelity.minScore;
  if (receipt.status !== 'passed' || score < minScore || blocking.length > 0 || failedScreens.length > 0) {
    const screenDetail = failedScreens
      .slice(0, 2)
      .map(item => `${object(item)?.screenId ?? object(item)?.frameCode ?? '?'} (${object(item)?.overallScore ?? '?'}%)`)
      .join('、');
    const detail = blocking.slice(0, 2).map(item => object(item)?.summary).filter(Boolean).join('；') || (screenDetail ? `未达标画面：${screenDetail}` : '');
    return add('G-15', `源草稿保真对账未通过（得分 ${score < 0 ? '无效' : `${score}%`}，阈值 ${minScore}%${detail ? `：${detail}` : ''}）`);
  }
}

/**
 * @param {object} input manifest（design.json 原样）、archiveBytes、files（包内路径 → 内容）、indexedFiles（路径和 sha256）、screens、acceptance
 * @param {object} context history（CDS 已有的各版）、designId、sourceCommit、privateHosts、sourceAnchor
 * 返回全部问题，顺序就是规则顺序：CDS 退回第一条，本地一次列全
 */
export function inspectDesignPublication(input, context) {
  const issues = [];
  const add = (rule, message) => { issues.push({ rule, message }); };
  const next = (context.history.at(-1)?.version ?? 0) + 1;
  inspectManifest(input, add);
  const allowances = inspectChecks(input.files, input.manifest.checks, add);
  inspectHeadings(input.files, next, add);
  inspectHistory(input, context, next, add);
  inspectPrivacy(input.files, allowances, context.privateHosts ?? [], add);
  if (input.archiveBytes > designPublicationGateLimit) add('G-09', '上传 ZIP 不得超过 3.8 MiB');
  for (const issue of inspectDesignAcceptance(input.manifest)) add('G-11', `${issue.field}${issue.ruleId ? `（${issue.ruleId}）` : ''} ${issue.message}`);
  inspectStates(input, context.history, add);
  for (const message of inspectDesignModel(input.manifest, input.files).issues) add('G-14', message);
  inspectDesignFidelity(input, context, add);
  return issues;
}
