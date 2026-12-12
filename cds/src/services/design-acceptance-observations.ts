import type { Page } from 'playwright';
import type { DesignRule, DesignTheme } from '../shared/design-workspace.js';
import type { DesignVisualCheck, DesignVisualChecks } from '../shared/design-visual.js';
import { measureDesignTextContrast } from './design-text-contrast.js';

export async function measureDesignPage(page: Page, theme?: DesignTheme) {
  const layout = await page.evaluate(() => {
    const dom = {
      visible(element: Element) {
        return element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible'
          && (!element.checkVisibility || element.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true }));
      },
      find(selector: string) {
        return Array.from(document.querySelectorAll(selector)).find(dom.visible);
      },
      read(element?: Element) {
        if (!element) return null;
        const { x, y, width, height } = element.getBoundingClientRect();
        return [x, y, width, height].map(value => Math.round(value * 10) / 10);
      },
      spread(numbers: number[]) {
        return numbers.length ? Math.max(...numbers) - Math.min(...numbers) : 0;
      },
      hasClippedCardText(card: Element) {
        const nodes = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
          const parent = node.parentElement;
          if (!node.nodeValue?.trim() || !parent || parent.closest('[aria-hidden=true], svg, .sr-only') || !dom.visible(parent)) continue;
          range.selectNodeContents(node);
          for (const rect of range.getClientRects()) {
            let { left, right } = rect;
            for (let edge: Element | null = parent; edge && card.contains(edge); edge = edge.parentElement) {
              const style = getComputedStyle(edge);
              if (style.display === 'inline' || !['clip', 'hidden'].includes(style.overflowX)) continue;
              const start = edge.getBoundingClientRect().left + edge.clientLeft;
              const end = start + edge.clientWidth;
              if (left >= start - 1 && right <= end + 1) continue;
              if (style.textOverflow !== 'ellipsis') return true;
              // The title already has its own ellipsis. Test only the part it can display against outer edges.
              left = Math.max(left, start);
              right = Math.min(right, end);
              if (right <= left) break;
            }
          }
        }
        return false;
      },
      controlRows(group: Element) {
        const controls = Array.from(group.children).flatMap(child => {
          const control = child.matches('details') ? child.querySelector(':scope > summary')
            : child.matches('button, a[href], input, select, summary, [role="tab"], [role="button"], label:has(input)') ? child : undefined;
          if (!control || !dom.visible(control)) return [];
          const rectangle = control.getBoundingClientRect();
          return rectangle.width > 0 && rectangle.height > 0 ? [rectangle] : [];
        });
        if (controls.length < 2) return [];
        const layout = getComputedStyle(group);
        if (['flex', 'inline-flex'].includes(layout.display) && layout.flexDirection.startsWith('row') && layout.flexWrap === 'nowrap') {
          return [controls];
        }
        const rows: DOMRect[][] = [];
        for (const box of controls.sort((left, right) => left.top - right.top)) {
          const matching = rows.find(([first]) => Math.min(first.bottom, box.bottom) - Math.max(first.top, box.top) > 0);
          if (matching) matching.push(box);
          else rows.push([box]);
        }
        return rows.filter(row => row.length > 1);
      },
    };
    const head = dom.find('.dw-head--draft,.dw-head--v3,.dw-library-top,.dw-library-head,.dw-library-bar');
    const tabs = dom.find('.dw-tablinks');
    const tabControls = Array.from(tabs?.children ?? [])
      .filter(element => element.matches('button, a[href], [role=tab]') && dom.visible(element))
      .map(element => dom.read(element)!);
    const surface = dom.find('.dw-workspace,main');
    const activeDialog = Array.from(document.querySelectorAll('[role="dialog"]'))
      .filter(element => dom.visible(element) && !element.closest('[aria-hidden="true"]')).at(-1);
    const layers = [
      dom.read(head), tabControls[0] ?? null, dom.read(surface),
      dom.read(activeDialog ?? dom.find('details[open] .dw-info-panel, .dw-skills[open] > .dw-skill-guide, .dw-overlay')),
      dom.read(dom.find('.dw-draft-footer, main > footer')),
    ];
    const headerRows = Array.from(document.querySelectorAll('.dw-tablinks, .dw-draft-actions, .dw-head-actions, .dw-library-bar .dw-tools'))
      .flatMap(group => dom.controlRows(group));
    const headerAlignment = headerRows.length ? Math.max(...headerRows.map(row => Math.max(dom.spread(row.map(box => box.top)),
      dom.spread(row.map(box => box.bottom)), dom.spread(row.map(box => box.height))))) : null;
    const modal = document.body.hasAttribute('data-scroll-locked') ? activeDialog : undefined;
    const regions = modal ? [modal, ...modal.querySelectorAll('*')] : Array.from(document.querySelectorAll('main,main *'));
    const scrolling = regions.filter(element => {
      const style = getComputedStyle(element);
      return ['scroll', 'auto'].includes(style.overflowY) && dom.visible(element) && element.scrollHeight > element.clientHeight + 1;
    });
    const width = document.documentElement.clientWidth;
    const content = document.documentElement.scrollWidth;
    const raw = { markdown: 0, html: 0, json: 0, credential: 0 };
    const readerBlocks = new Map<Element, { all: string; prose: string }>();
    const textNodes = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let scanned = 0;
    for (let node = textNodes.nextNode(); node && scanned < 90_000; node = textNodes.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest('script, style, template, option, svg, .sr-only') || !dom.visible(parent)
        || parent.checkVisibility && !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const bookend = parent.closest('p, li, td, th, div, pre, summary, h1, h2, h3, h4, h5, h6') ?? parent;
      const block = readerBlocks.get(bookend) ?? { all: '', prose: '' };
      const text = (node.nodeValue ?? '').slice(0, 90_000 - scanned);
      scanned += text.length;
      block.all += text;
      block.prose += parent.closest('pre, code, kbd, samp') ? ' ' : text;
      readerBlocks.set(bookend, block);
    }
    for (const { all, prose } of readerBlocks.values()) {
      raw.markdown += Number(/^(?: {0,3}#{1,6}[ \t]| {0,3}[\x60~]{3}|\s*[-*+] \[[ xX]\])|\[[^\]\n]+\]\([^\n)]+\)|\*\*[^*\n]+\*\*|__[^_\n]+__|[\x60][^\x60\n]+[\x60]/m.test(prose));
      raw.html += Number(/<\/?[a-z][\w-]*(?:\s+[^<>\n]*)?\s*\/?>/i.test(prose));
      raw.json += Number(/[\[{]\s*(?:\{\s*)?"[^"\n]+"\s*:/.test(prose));
      raw.credential += Number(/\bBearer[ \t]+\S{20,}|-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{24,}|github_pat_[\w]{24,})\b/.test(all));
    }
    const textControls = Array.from((surface ?? document).querySelectorAll('button, summary, [role=tab]'))
      .filter(element => dom.visible(element) && !element.closest('[aria-hidden=true]'));
    const clippedControls = textControls.filter(element => {
      if (element.matches('.dw-framework-card, .dw-fw-tile')) return dom.hasClippedCardText(element);
      const label = element.querySelector('span') ?? element;
      const style = getComputedStyle(label);
      return label.clientWidth > 0 && label.scrollWidth > label.clientWidth + 1
        && ['clip', 'hidden'].includes(style.overflowX) && style.textOverflow !== 'ellipsis';
    }).length;
    const expanded = [...document.querySelectorAll('.dc-detail')].filter(dom.visible);
    const invisibleFields = expanded.flatMap(detail => [...detail.querySelectorAll('textarea, input:not([type=hidden])')]).filter(element => {
      const style = getComputedStyle(element);
      return dom.visible(element) && (element.getBoundingClientRect().height < 28
        || ['none', 'hidden'].includes(style.borderTopStyle) && style.outlineStyle === 'none');
    }).length;
    const duplicateProofs = expanded.filter(detail => {
      const urls = [...detail.querySelectorAll('img[src]')].filter(dom.visible).map(image => image.getAttribute('src'));
      return new Set(urls).size !== urls.length;
    }).length;
    const emptyDetailColumns = expanded.filter(detail => [...detail.children].some(column => {
      const box = column.getBoundingClientRect();
      const blocks = [...column.children].filter(dom.visible);
      return box.height > 130 && blocks.some((block, index) => index > 0
        && block.getBoundingClientRect().top - blocks[index - 1].getBoundingClientRect().bottom > 88);
    })).length;
    return {
      layers, tabControls, headerAlignment, width, content,
      vertical: scrolling.length + Number(!modal && document.documentElement.scrollHeight > innerHeight + 1),
      clippedControls, textControls: textControls.length, height: innerHeight, invisibleFields, duplicateProofs, emptyDetailColumns,
      scrollHeight: Math.max(document.documentElement.scrollHeight, ...scrolling.map(element => element.scrollHeight)),
      raw,
    };
  });
  const readability = theme ? await measureDesignTextContrast(page, true)
    .catch(() => ({ measured: 0, low: 0, unknown: 1, media: 0, lowest: null, layout: undefined })) : undefined;
  return { ...layout, ...(readability ? { readability } : {}), ...(theme === 'dark' && readability ? { darkText: readability } : {}) };
}

type Observation = Omit<Awaited<ReturnType<typeof measureDesignPage>>, 'invisibleFields' | 'duplicateProofs' | 'emptyDetailColumns'> & {
  invisibleFields?: number; duplicateProofs?: number; emptyDetailColumns?: number;
};
const verdict = (passed: boolean, evidence: string): DesignVisualCheck => ({ status: passed ? 'passed' : 'failed', evidence });

export function designLayoutIssues(value: Observation, reference: Observation) {
  const { readability } = value;
  const headerOffset = value.layers[0] && reference.layers[0] ? Math.abs(value.layers[0][0] - reference.layers[0][0]) : 0;
  return [
    headerOffset >= 16 && `页头水平错位 ${Math.round(headerOffset)} 像素`,
    value.content > value.width && `页面横向溢出 ${value.content - value.width} 像素`,
    value.clippedControls > 0 && `${value.clippedControls} 个可见控件文字被裁切`,
    Boolean(value.invisibleFields) && `${value.invisibleFields} 个判定输入框缺少清晰边界或高度不足`,
    Boolean(value.duplicateProofs) && `${value.duplicateProofs} 处检查项重复显示同一张证据图`,
    Boolean(value.emptyDetailColumns) && `${value.emptyDetailColumns} 处检查项详情区出现大段空白`,
    Boolean(readability?.layout?.obscured) && `${readability!.layout!.obscured} 处文字被其他内容遮挡`,
    Boolean(readability?.layout?.small) && `${readability!.layout!.small} 处可见文字小于 12 像素`,
    Boolean(readability?.low) && `${readability!.low} 处可见文字对比度低于 4.5，最低 ${readability!.lowest?.toFixed(2)}`,
  ].filter((issue): issue is string => Boolean(issue));
}

function darkContrastCheck(contrast: Observation['darkText'], useDarkCapture: boolean): DesignVisualCheck {
  if (!contrast) return useDarkCapture
    ? { status: 'missing', evidence: '待核对同一画面和视口的深色实拍。', useDarkCapture: true }
    : { status: 'missing', evidence: '此图位尚无深色正文测量。' };
  const measured = `深色正文实测 ${contrast.measured} 处，${contrast.low} 处低于 4.5。最低 ${contrast.lowest?.toFixed(2) ?? '未测得'}。`;
  const pending = `另有 ${contrast.unknown} 处正文和 ${contrast.media} 处图片或嵌入画面待核对。`;
  if (contrast.low) return { status: 'failed', evidence: measured + pending };
  if (!contrast.measured || contrast.unknown || contrast.media) return { status: 'missing', evidence: measured + pending };
  return { status: 'passed', evidence: measured + '当前可视区域的正文背景均已核对。' };
}

export function compareDesignObservations(expected: Observation, actual: Observation, pixelDifference: number, useDarkCapture = false): DesignVisualChecks {
  const regions = ['页头', '标签', '主体', '浮层', '底部'];
  const distance = (reference: number[], box: number[]) => Math.max(...box.map((value, coordinate) => Math.abs(value - reference[coordinate])));
  const pixels = (value: number) => Math.round(value * 10) / 10;
  const sameTabCount = actual.tabControls.length === expected.tabControls.length;
  const deltas = actual.layers.map((actualBox, index) => {
    const reference = expected.layers[index];
    if (index === 1) {
      return sameTabCount ? pixels(Math.max(0, ...actual.tabControls.map((box, tab) => distance(expected.tabControls[tab], box)))) : null;
    }
    return actualBox && reference ? pixels(distance(reference, actualBox)) : actualBox === reference ? 0 : null;
  });
  const positions = regions.map((region, index) => {
    if (index === 1 && !sameTabCount) return `标签控件数不同，原型 ${expected.tabControls.length} 个，实现 ${actual.tabControls.length} 个`;
    if (actual.layers[index] === null && expected.layers[index] === null) return `${region}在两侧均未定位`;
    return `${region}${deltas[index] === null ? '只在一侧显示' : `偏差 ${deltas[index]} px`}`;
  }).join('，');
  const markers = Object.entries({ markdown: '原样 Markdown', html: '转义 HTML', json: '原样 JSON', credential: '疑似凭据' } as const)
    .flatMap(([key, label]) => {
      const count = actual.raw[key as keyof typeof actual.raw];
      return count ? [`${label} ${count} 处`] : [];
    });
  return {
    'V-01': {
      status: deltas.some(delta => delta === null || delta > 1) ? 'failed' : pixelDifference === 0 ? 'passed' : 'missing',
      evidence: `${positions}。相同视口像素差 ${pixelDifference.toFixed(2)}%。${pixelDifference > 0 ? '差异区域待按设计依据核对。' : ''}`,
    },
    'V-02': actual.headerAlignment !== null ? verdict(actual.headerAlignment <= 1,
      `各组同排页头控件顶边、底边和高度的最大差为 ${actual.headerAlignment.toFixed(1)} px。`) :
      { status: 'missing', evidence: '未定位可配对的同一行控件。' },
    'V-03': actual.clippedControls > 0 ? verdict(false, `扫描 ${actual.textControls} 个可见控件，${actual.clippedControls} 个出现文字裁切。`) :
      { status: 'missing', evidence: `扫描 ${actual.textControls} 个可见控件，文字裁切 0 处。浮层遮挡和断词待核对。` },
    'V-04': verdict(actual.content <= actual.width && actual.vertical <= 1,
      `文档可用宽度 ${actual.width} px，内容宽 ${actual.content} px，纵向滚动区 ${actual.vertical} 个。`),
    'V-05': markers.length ? verdict(false, `可见文本扫描发现 ${markers.join('、')}。`) :
      { status: 'missing', evidence: '可见文本扫描未发现未渲染的标记、JSON 或疑似凭据。内部编号及嵌入内容待核对。' },
    'V-06': { status: 'missing', evidence: '同数据图已生成，名称与徽标数量的逐处一致性待核对。' },
    'V-07': darkContrastCheck(actual.darkText, useDarkCapture),
    'V-08': { status: 'missing', evidence: `已取 ${actual.width} × ${actual.height} 的图。Windows 两档缩放与手机状态待关联。` },
    'V-09': { status: 'missing', evidence: '已进入当前声明的状态。待核对本版全部声明状态的同条件图证。', useSceneCoverage: true },
    'V-10': actual.scrollHeight > actual.height * 10 ? verdict(false, `内容高 ${actual.scrollHeight} px，超过当前视口的十屏。`) :
      { status: 'missing', evidence: `内容高 ${actual.scrollHeight} px，当前视口高 ${actual.height} px，长标题与数据规模覆盖待核对。` },
  };
}

export function observeDesignRules(rules: readonly DesignRule[], value: Pick<Observation, 'width' | 'content'>) {
  return Object.fromEntries(rules.map(rule => {
    if (rule.how === 'measure' && rule.probe?.type === 'horizontal-overflow') {
      const fits = value.content <= value.width + (rule.probe.tolerance ?? 0);
      const actual = `文档宽 ${value.width} px，内容宽 ${value.content} px。`;
      // These published expectations also require internal overflow, outside the document probe.
      if (fits && rule.expected?.includes('overflowCount')) {
        return [rule.id, { status: 'unverified', actual: actual + '容器内布局待核对。' }] as const;
      }
      return [rule.id, { status: fits ? 'passed' : 'failed', actual }] as const;
    }
    return [rule.id, { status: 'unverified', actual: '已生成同条件图证，按本版声明的验收标准核对。' }] as const;
  }));
}
