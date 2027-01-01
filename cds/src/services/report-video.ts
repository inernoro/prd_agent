import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { parseFragment, Parser, Token, Tokenizer, TokenizerMode, type DefaultTreeAdapterMap } from 'parse5';
import { marked } from 'marked';

const LARGE_REPORT = 32_768;
type Element = DefaultTreeAdapterMap['element'];
const hasSource = (el: Element) => el.attrs.some(({ name, value }) => name === 'src' && value.trim());
export const mayContainVideo = (content: string) => /<video[\s/>]/i.test(content);

// parse5 默认会逐字符拼接属性和文本。对数 MB 的录屏，这些中间字符串会耗尽线程的堆。
// 只在已确定的值、正文或注释状态合并连续的普通 ASCII 字符，原文逐字保留。
// 标签名、属性名、引号、实体、空白和所有状态切换始终交给原分词器。
class ReportTokenizer extends Tokenizer {
  // y 将匹配固定在当前读指针，不匹配时立即沿用逐字符处理。
  private readonly run = /[a-zA-Z0-9+/]{8}[a-zA-Z0-9+/]*/y;

  private takeRun(): string | undefined {
    const { html, pos } = this.preprocessor;
    this.run.lastIndex = pos;
    const text = this.run.exec(html)?.[0];
    // 分词器调用状态处理器时已读入首字符。
    if (text) this._advanceBy(text.length - 1);
    return text;
  }

  private appendValue(): boolean {
    const text = this.takeRun();
    if (!text) return false;
    this.currentAttr.value += text;
    return true;
  }

  protected override _stateAttributeValueDoubleQuoted(cp: number) {
    if (!this.appendValue()) super._stateAttributeValueDoubleQuoted(cp);
  }

  protected override _stateAttributeValueSingleQuoted(cp: number) {
    if (!this.appendValue()) super._stateAttributeValueSingleQuoted(cp);
  }

  protected override _stateAttributeValueUnquoted(cp: number) {
    if (!this.appendValue()) super._stateAttributeValueUnquoted(cp);
  }

  protected override _stateComment(cp: number) {
    const token = this.currentToken;
    if (token?.type === Token.TokenType.COMMENT) {
      const text = this.takeRun();
      if (text) {
        token.data += text;
        return;
      }
    }
    super._stateComment(cp);
  }

  protected override _callState(cp: number) {
    if (this.state === TokenizerMode.DATA || this.state === TokenizerMode.RCDATA ||
        this.state === TokenizerMode.RAWTEXT || this.state === TokenizerMode.SCRIPT_DATA ||
        this.state === TokenizerMode.PLAINTEXT) {
      const text = this.takeRun();
      if (text) return this._emitChars(text);
    }
    super._callState(cp);
  }
}

function parseReportFragment(html: string) {
  if (html.length < LARGE_REPORT) return parseFragment(html);
  // 沿用 parseFragment 的默认模板上下文与建树过程，只换用上面的分词器。
  const parser = Parser.getFragmentParser<DefaultTreeAdapterMap>();
  parser.tokenizer = new ReportTokenizer(parser.options, parser);
  parser.tokenizer.write(html, true);
  return parser.getFragment();
}

/** 只识别正文中的播放器，忽略脚本、注释、示例文本和单独的海报。 */
export function reportHasVideo(content: string, format: 'html' | 'md' = 'html'): boolean {
  if (!mayContainVideo(content)) return false;

  // 与阅读页一样先渲染 Markdown。代码围栏和行内代码中的标签是示例。
  const html = format === 'md' ? marked.parse(content, { async: false, gfm: true }) : content;
  const pending = parseReportFragment(html).childNodes;
  while (pending.length) {
    const node = pending.pop()!;
    if (!('tagName' in node)) continue;
    if (node.tagName === 'video' && (hasSource(node) || node.childNodes.some(
      child => 'tagName' in child && child.tagName === 'source' && hasSource(child),
    ))) return true;
    for (const child of node.childNodes) pending.push(child);
  }
  return false;
}

// 新建、编辑和显式回填共享并发上限。读取和导出不调用识别器。
const waiting: Array<() => void> = [];
let running = 0;

export async function reportHasVideoAsync(content: string, format: 'html' | 'md'): Promise<boolean> {
  if (!mayContainVideo(content)) return false;
  if (content.length < LARGE_REPORT) return reportHasVideo(content, format);
  if (running < 2) running++;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    return await parseInWorker(content, format);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

async function parseInWorker(content: string, format: 'html' | 'md'): Promise<boolean> {
  const options = { workerData: { content, format }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 160 } };
  let worker: Worker;
  if (import.meta.url.endsWith('.ts')) {
    const api = createRequire(import.meta.url).resolve('tsx/esm/api');
    const entry = new URL('./report-video-worker.ts', import.meta.url).href;
    const loader = `require(${JSON.stringify(api)}).tsImport(${JSON.stringify(entry)}, { parentURL: ${JSON.stringify(import.meta.url)} });`;
    worker = new Worker(loader, { ...options, eval: true });
  } else {
    worker = new Worker(new URL('./report-video-worker.js', import.meta.url), options);
  }
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('video detection timed out')), 5000);
      worker.once('message', value => typeof value === 'boolean' ? resolve(value) : reject(new Error('invalid detection')));
      worker.once('error', reject);
      worker.once('exit', () => { clearTimeout(timer); reject(new Error('video worker stopped')); });
    });
  } finally {
    await worker.terminate();
  }
}
