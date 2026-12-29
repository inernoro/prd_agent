// This module is only imported by the offline review tool.
import ts from 'typescript';
import { relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const driverPath = 'src/infra/state-store/mongo-split-handle.ts';
const mongoPath = 'src/infra/state-store/mongo-split-store.ts';
const entities = ['CdsState', 'Project', 'BranchEntry', 'DeploymentRun',
  'PersistedDeploymentIntent', 'DeploymentVersion', 'SelfUpdateRecord',
  'GithubWebhookDelivery', 'ProjectActivityLog', 'StoredAcceptanceTask'];
const isString = x => typeof x === 'string' && !!x.trim();
const positive = n => Number.isSafeInteger(n) && n > 0;
const digest = s => createHash('sha256').update(s).digest('hex');
const keyOf = (tsType, checker) => checker.typeToString(tsType, undefined,
  ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope);

// Build a structural signature through aliases, imports, inherited properties, arrays and index signatures.
// Other root entities are checked once under their own names. No application code is executed.
export function inspect(cdsDir, overlays = {}) {
  const files = ['src/types.ts','src/acceptance-types.ts',mongoPath,driverPath,'src/infra/state-store/state-history.ts'].map(f=>resolve(cdsDir,f));
  const options = {target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.ESNext,
    moduleResolution:ts.ModuleResolutionKind.Bundler, strict:true, skipLibCheck:true, noEmit:true, types:[]};
  const host=ts.createCompilerHost(options);
  const originalRead=host.readFile.bind(host);
  const exists=host.fileExists.bind(host);
  const libPath=ts.getDefaultLibFilePath(options).replace(/lib\.[^/\\]*$/, '');
  const local=f=>!f.replaceAll('\\','/').includes('/node_modules/') || f.startsWith(libPath);
  host.fileExists=f=>local(f)&&exists(f);
  host.readFile=f=>Object.hasOwn(overlays,f)?overlays[f]:local(f)?originalRead(f):undefined;
  const root = resolve(cdsDir, 'src');
  const sources = new Set([...ts.sys.readDirectory(root, ['.ts', '.tsx']), ...Object.keys(overlays)]);
  const drivers = [...sources].filter(path => !path.endsWith('.d.ts') &&
    /(?:\.\s*collection\b|\[\s*['"]collection['"]\s*\])/.test(host.readFile(path) ?? ''));
  const program = ts.createProgram([...new Set([...files, ...drivers])], options, host);
  const checker = program.getTypeChecker();
  const named = new Map();
  for (const path of files) {
    const sf = program.getSourceFile(path);
    if (!sf) throw new Error('缺少 ' + path);
    if (program.getSyntacticDiagnostics(sf).length) throw new Error('无法解析 ' + path);
    for (const node of sf.statements) {
      if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
        named.set(node.name.text,checker.getTypeAtLocation(node.name));
      }
    }
  }
  const at = sym => sym.valueDeclaration ?? sym.declarations?.[0];
  function propType(symbol) {
    const node = at(symbol);
    if (!node) throw new Error('缺少字段声明 ' + symbol.getName());
    return checker.getTypeOfSymbolAtLocation(symbol, node);
  }
  const rootTypes = new Map(entities.map(name=>[named.get(name),name]));
  const rows = {};
  function describe(type, owner) {
    const active = new Set();
    const flags = new Set();
    function shape(t) {
      if (rootTypes.has(t) && t !== owner) { flags.add('entity'); return '@'+rootTypes.get(t); }
      if (t === named.get('GlobalRest')) return '@CdsState';
      // Date is encoded as a BSON timestamp. Lib method symbols (e.g.
      // Symbol.toPrimitive) include process-local compiler ids.
      const symbol = t.getSymbol();
      if (symbol?.getName() === 'Date' && symbol.declarations?.some(d => program.isSourceFileDefaultLibrary(d.getSourceFile()))) return '@Date';
      if (active.has(t)) { flags.add('recursive'); return '@recursive'; }
      if (t.flags & (ts.TypeFlags.Unknown|ts.TypeFlags.Any|ts.TypeFlags.TypeParameter)) {
        flags.add('opaque'); return keyOf(t,checker);
      }
      if (t.flags & ts.TypeFlags.String) flags.add('text');
      if (t.isUnionOrIntersection()) {
        active.add(t);
        const parts = t.types.map(shape).sort();
        active.delete(t);
        return (t.isUnion()?'union':'intersection')+JSON.stringify(parts);
      }
      if (!(t.flags & ts.TypeFlags.Object)) return keyOf(t,checker);
      if (checker.isArrayType(t) || checker.isTupleType(t)) {
        flags.add('list'); active.add(t);
        const items=checker.getTypeArguments(t).map(shape);
        active.delete(t);
        return (checker.isTupleType(t)?'tuple':'list')+JSON.stringify(items);
      }
      active.add(t);
      const indices = checker.getIndexInfosOfType(t).map(index=>{
        flags.add('map'); return shape(index.keyType)+'->'+shape(index.type);
      });
      const props = checker.getPropertiesOfType(t).map(p=>{
        const mark = p.flags & ts.SymbolFlags.Optional ? '?' : '!';
        const pt = checker.getTypeOfPropertyOfType(t,p.getName());
        if(!pt) flags.add('opaque');
        return [p.getName()+mark, pt ? shape(pt) : 'unresolved'];
      }).sort(([a],[b])=>a<b?-1:a>b?1:0);
      active.delete(t);
      if (!props.length && !indices.length) flags.add('opaque');
      return JSON.stringify([props,indices.sort()]);
    }
    const signature=shape(type);
    return {shape:digest(signature),flags:[...flags].sort()};
  }
  for(const name of [...entities,'ISplitMongoHandle','GlobalRest','Stored']) {
    const type=named.get(name);
    if(!type) throw new Error('找不到持久化类型 '+name);
    const fields=checker.getPropertiesOfType(type);
    if(!fields.length) throw new Error('持久化类型没有可检查字段 '+name);
    if(checker.getIndexInfosOfType(type).length) throw new Error('根类型不可使用开放索引 '+name);
    for(const member of fields) {
      const field=member.getName();
      // GlobalRest and Stored are storage-only envelopes. Their domain fields
      // are already inspected at the corresponding root.
      if (name === 'GlobalRest') {
        const domain = checker.getPropertyOfType(named.get('CdsState'), field);
        if (domain && at(member) === at(domain)) continue;
      }
      const t=propType(member);
      if(name==='ISplitMongoHandle') {
        const sig=checker.getNonNullableType(t).getCallSignatures()[0];
        const ret=sig?.getReturnType();
        if (!field.endsWith('Collection') && ret?.getSymbol()?.getName() !== 'ISplitMongoCollection') continue;
        if(!ret) throw new Error('集合声明缺少返回类型 '+field);
        const item=ret.aliasTypeArguments?.[0] ?? checker.getTypeArguments(ret)[0];
        if (!item) throw new Error('无法识别集合类型 '+field);
        rows[name+'.'+field]=describe(item,type);
      } else {
        rows[name+'.'+field]=describe(t,type);
      }
    }
  }
  // Inventory driver access independently of adapter naming. A new direct
  // collection call must be reviewed even outside the split store. Include
  // the driver's actual BSON envelope, not just the public domain interface.
  const counts = new Map();
  for (const file of drivers) {
    const path = relative(cdsDir, file).replaceAll('\\', '/');
    const source = program.getSourceFile(file);
    if (!source) throw new Error('无法解析 Mongo 访问点 ' + path);
    function visit(node) {
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        const property = ts.isPropertyAccessExpression(expr) ? expr.name.text :
          ts.isElementAccessExpression(expr) && expr.argumentExpression?.text;
        if (property === 'collection') {
          let scope = node.parent;
          while (scope && !(ts.isFunctionLike(scope) && scope.name)) scope = scope.parent;
          const key = 'Mongo.' + path + '#' + (scope?.name?.getText(source) ?? 'module');
          const n = (counts.get(key) ?? 0) + 1;
          counts.set(key, n);
          const model = node.typeArguments?.[0];
          const shape = model && describe(checker.getTypeFromTypeNode(model), undefined).shape;
          const name = node.arguments[0]?.getText(source);
          rows[key + '.' + n] = { shape: digest(JSON.stringify([name, shape])), flags: [] };
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return rows;
}

export function changes(previous,current) {
  return [...new Set([...Object.keys(previous),...Object.keys(current)])].sort()
    .filter(path=>previous[path]?.shape!==current[path]?.shape)
    .map(path=>({path,kind:!previous[path]?'新增':!current[path]?'删除':'变更',field:current[path]}));
}

export function evaluate(previous,current,policy,verifiedHistory = new Set()) {
  const list=changes(previous,current);
  const issues=[];
  const totals=new Map();
  for (const {path,kind,field} of list) {
    const entry=Object.hasOwn(policy,path)?policy[path]:null;
    const report=message=>issues.push({path,kind,message});
    if(!entry || !isString(entry.owner)) {report('缺少设计声明或责任模块');continue}
    if(!field) {
      if (!isString(entry.migration)) report('删除持久化字段必须说明旧数据兼容和迁移');
      continue;
    }
    if (entry.shape !== field.shape) report('结构与评审过的声明不一致，请核对新字段及容量依据');
    if (path.startsWith('Mongo.') && entry.contract) {
      const contract = policy[entry.contract];
      if (!contract || contract.location !== 'collection' || !current[entry.contract])
        report('实际 Mongo 访问没有对应的存储契约');
      continue;
    }
    if (entry.location === 'read-only' &&
        path === 'Mongo.src/infra/state-store/mongo-split-handle.ts#capacityPage.1' && isString(entry.evidence)) continue;
    // A domain array is a collection only after a split-store round trip proved
    // that the global document holds just its root, with pages in the history store.
    const paged = verifiedHistory.has(path);
    if (paged) {
      const history = policy['ISplitMongoHandle.historyPartsCollection'];
      if (!path.startsWith('CdsState.') || !field.flags.includes('list') ||
          !history || history.shape !== current['ISplitMongoHandle.historyPartsCollection']?.shape ||
          history.location !== 'collection' || history.overflow !== 'chunk' || history.growth !== 'history' ||
          ['collection', 'growth', 'overflow', 'retentionDays', 'maxBytes'].some(key => entry[key] !== history[key]))
        report('历史字段与实际分片集合的容量或保留约定不一致');
    }
    const collection=paged || path.startsWith('ISplitMongoHandle.') || path.startsWith('Mongo.');
    if(entry.location!==(collection?'collection':'document')) report('存放位置与模型不一致');
    if(!positive(entry.maxBytes) || entry.maxBytes>12*1024*1024) report('缺少合法的单项字节上限或超过 12 MiB 的单文档预算');
    if(!positive(entry.retentionDays) && entry.retentionDays!=='while-current' &&
      entry.retentionDays!=='while-referenced') report('缺少有效保留周期');
    if(!isString(entry.evidence)) report('缺少容量上界或回归测试依据');
    if(collection) {
      if(!isString(entry.partition) || !isString(entry.collection)) report('独立集合必须注明集合及分区依据');
      if(!['archive','chunk','reject-before-change'].includes(entry.overflow)) report('缺少独立集合超限策略');
      if(!['current','history'].includes(entry.growth)) report('缺少增长方式');
      if(entry.growth==='history' && entry.retentionDays==='while-current') report('历史数据必须指定归档周期或引用保护');
    } else {
      if(entry.growth!=='current' || field.flags.some(k=>['list','map','opaque','recursive','entity'].includes(k))) {
        report('新增或变更的可增长结构不得直接嵌入文档。拆成独立记录，核心字段只保留有界当前值或引用');
      }
      if(entry.overflow!=='reject-before-change' && entry.overflow!=='external-reference')
        report('核心字段必须声明超限时拒绝本次变更或改用外部引用');
      if(positive(entry.maxBytes)) {
        const root=path.split('.')[0];
        totals.set(root,(totals.get(root)||0)+entry.maxBytes);
      }
    }
  }
  for(const [root,bytes] of totals) if(bytes>12*1024*1024)
    issues.push({path:root,kind:'合计',message:'仅本次变更声明的字节上限合计已超过 12 MiB'});
  for(const path of Object.keys(policy)) if(!list.some(x=>x.path===path))
    issues.push({path,kind:'声明',message:'声明没有匹配到本次结构变化，请检查拼写或基线'});
  return {list,issues};
}
