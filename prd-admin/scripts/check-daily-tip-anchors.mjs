import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
const seedFile = 'prd-api/src/PrdAgent.Api/Controllers/Api/DailyTipsController.cs';
const frontend = join(root, 'prd-admin/src');

function staticStrings(value) {
  if (!value) return [];
  if (ts.isStringLiteralLike(value)) return [value.text];
  if (ts.isJsxExpression(value) || ts.isParenthesizedExpression(value)) return staticStrings(value.expression);
  if (ts.isConditionalExpression(value)) {
    return [...staticStrings(value.whenTrue), ...staticStrings(value.whenFalse)];
  }
  return [];
}

function spreadProperties(value) {
  if (ts.isObjectLiteralExpression(value)) return value.properties.filter(ts.isPropertyAssignment);
  if (ts.isParenthesizedExpression(value)) return spreadProperties(value.expression);
  if (ts.isConditionalExpression(value)) {
    return [...spreadProperties(value.whenTrue), ...spreadProperties(value.whenFalse)];
  }
  return [];
}

function stateOptions(node) {
  if (!ts.isArrayBindingPattern(node.name) || !node.initializer || !ts.isCallExpression(node.initializer)) return;
  const [state] = node.name.elements;
  const { expression, typeArguments } = node.initializer;
  const valueType = typeArguments?.[0];
  if (!state || !ts.isBindingElement(state) || !ts.isIdentifier(state.name) ||
      !ts.isIdentifier(expression) || expression.text !== 'useState' || !valueType) return;
  const types = ts.isUnionTypeNode(valueType) ? valueType.types : [valueType];
  return { name: state.name.text, options: types.flatMap((type) =>
    ts.isLiteralTypeNode(type) ? staticStrings(type.literal) : []) };
}

function frontendAnchors() {
  const attributes = new Map();
  const componentProps = [];
  const forwarded = new Map();
  // 分段控件按选项渲染：锚点写在选项对象里，由 data-tour-id={option.dataTourId} 落到 DOM。
  const optionProps = [];
  const forwardedMembers = new Set();
  const productionFiles = readdirSync(frontend, { recursive: true }).filter((file) =>
    /\.[jt]sx$/.test(file) && !/\.(test|spec|stories|fixture)\.[jt]sx$/.test(file) &&
    !file.split(/[\\/]/).some((part) => /^__(?:tests|mocks|fixtures|snapshots)__$/.test(part)));

  function addAttribute(name, values) {
    const known = attributes.get(name) ?? new Set();
    for (const value of values) known.add(value);
    attributes.set(name, known);
  }

  for (const file of productionFiles) {
    const source = readFileSync(join(frontend, file), 'utf8');
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);

    function visit(node, component, stateValues) {
      if (ts.isFunctionDeclaration(node) && node.name) {
        component = node.name.text;
        stateValues = new Map();
      }
      if (ts.isVariableDeclaration(node)) {
        const state = stateOptions(node);
        if (state) stateValues.set(state.name, state.options);
      }

      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
        const ids = staticStrings(node.initializer);
        if (ids.length) optionProps.push({ name: node.name.text, ids });
      }

      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(tree);
        const native = /^[a-z]/.test(tag);
        const props = node.attributes.properties.flatMap((prop) =>
          ts.isJsxSpreadAttribute(prop) ? spreadProperties(prop.expression) : [prop]);
        for (const prop of props) {
          const name = prop.name.text;
          const value = prop.initializer;
          if (!name?.startsWith('data-')) {
            const idsFromProps = staticStrings(value);
            if (!native && idsFromProps.length) componentProps.push({ tag, name, ids: idsFromProps });
            continue;
          }
          const expression = value && ts.isJsxExpression(value) ? value.expression : value;
          const identifier = expression && ts.isIdentifier(expression) ? expression.text : undefined;
          // 工作区等动态属性从本组件的 useState 字面量类型取值。
          addAttribute(name, [...staticStrings(value), ...(stateValues.get(identifier) ?? [])]);

          if (name === 'data-tour-id' && native && expression && ts.isPropertyAccessExpression(expression)) {
            forwardedMembers.add(expression.name.text);
          }

          // 共享组件的 tourId 等属性必须继续传给实际的 DOM 元素。
          if (name === 'data-tour-id' && component && native && identifier) {
            const propsForComponent = forwarded.get(component) ?? new Set();
            propsForComponent.add(identifier);
            forwarded.set(component, propsForComponent);
          }
        }
      }
      ts.forEachChild(node, (child) => visit(child, component, stateValues));
    }
    visit(tree, undefined, new Map());
  }

  for (const prop of componentProps) {
    if (forwarded.get(prop.tag)?.has(prop.name)) addAttribute('data-tour-id', prop.ids);
  }
  for (const prop of optionProps) {
    if (forwardedMembers.has(prop.name)) addAttribute('data-tour-id', prop.ids);
  }
  return attributes;
}

function seedReferences(source) {
  // 屏蔽注释并保留原行号。优先匹配字符串，避免把 URL 内的 // 当注释。
  const code = source.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (token) => token.startsWith('/') ? token.replace(/[^\r\n]/g, ' ') : token);
  const declaration = /^    internal static List<DailyTip> BuildDefaultTips\([^\n]+\)/m.exec(code);
  if (!declaration) throw new Error('找不到内置小技巧目录 BuildDefaultTips。请同步更新锚点检查。');
  const method = code.slice(declaration.index).split(/^    }/m, 1)[0];
  const seeds = [...method.matchAll(/^[ \t]+T\(\s*(?:"([\w-]+)"|(\w+))/gm)];
  if (seeds.length === 0) throw new Error('内置小技巧目录中没有可识别的教程。');

  const sections = [{ start: 0, name: '共享教程选择器' }];
  for (const seed of seeds) {
    const constant = seed[2] && new RegExp(`\\bconst string ${seed[2]}\\s*=\\s*"([\\w-]+)"`).exec(code)?.[1];
    sections.push({ start: seed.index, name: seed[1] ?? constant ?? seed[2] });
  }

  const references = [];
  for (const [index, section] of sections.entries()) {
    const block = method.slice(section.start, sections[index + 1]?.start);
    const steps = [...block.matchAll(/\bSelector\s*=[\s\S]*?,\s*Title\s*=\s*"((?:\\.|[^"\\])*)"/g)];
    const targets = block.matchAll(/\[\s*(data-[\w-]+)(?:\s*=\s*(?:\\?"([\w-]+)\\?"|'([\w-]+)'|([\w-]+)))?\s*\]/g);
    for (const target of targets) {
      const stepIndex = steps.findIndex((step) => target.index >= step.index && target.index < step.index + step[0].length);
      const offset = declaration.index + section.start + target.index;
      references.push({
        selector: target[0].replace(/\\"/g, '"'),
        attribute: target[1],
        value: target[2] ?? target[3] ?? target[4],
        line: source.slice(0, offset).split('\n').length,
        context: stepIndex < 0 ? section.name : `${section.name} · 第 ${stepIndex + 1} 步「${steps[stepIndex][1]}」`,
      });
    }
  }
  if (references.length === 0) throw new Error('内置小技巧目录中没有可检查的属性选择器。');
  return { references, seedCount: seeds.length };
}

function reportMissing({ selector, line, context }) {
  const message = `${context} 缺少页面元素 ${selector}。请恢复锚点，或同步更新教程。`;
  if (process.env.GITHUB_ACTIONS === 'true') {
    const escaped = message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
    console.log(`::error file=${seedFile},line=${line},title=小技巧锚点缺失::${escaped}`);
  } else {
    console.error(`${seedFile}:${line} ${message}`);
  }
}

const { references, seedCount } = seedReferences(readFileSync(join(root, seedFile), 'utf8'));
const attributes = frontendAnchors();
const missing = references.filter(({ attribute, value }) => {
  const allowed = attributes.get(attribute);
  return !allowed || (value !== undefined && !allowed.has(value));
});
const reports = new Map(missing.map((reference) => [`${reference.line} ${reference.selector}`, reference]));
for (const reference of reports.values()) reportMissing(reference);
if (reports.size > 0) process.exitCode = 1;
else console.log(`已核对 ${seedCount} 条内置小技巧的 ${new Set(references.map(({ selector }) => selector)).size} 个锚点。`);
