/* 演示数据：人名、站点、标题全部虚构。形态照着真实资产库：长标题、多来源、跨年、无访问数据、多文件、大体积都有。 */
export interface DemoSite {
  id: string; title: string; folder: string; source: 'api' | 'upload' | 'workflow' | 'saved-share'; files: number; kb: number; visits: number | null;
  createdAt: string; edits?: number; isNew?: boolean; shared?: boolean; isPublic?: boolean; tags?: string[]; look: number;
}

const F = { review: '审查报告', tutorial: '教程', project: '项目复盘', none: '' };

export const demoSites: DemoSite[] = [
  { id: 's01', title: '星图项目审查结论', folder: F.review, source: 'api', files: 1, kb: 63.3, visits: 2, createdAt: '2026-12-01T09:12:00+08:00', shared: true, isNew: true, look: 0 },
  { id: 's02', title: '标识中台架构与性能审查报告 · REVIEW-2026-11-17.1', folder: F.review, source: 'api', files: 1, kb: 276.6, visits: 18, createdAt: '2026-11-17T20:51:00+08:00', shared: true, edits: 3, look: 1 },
  { id: 's03', title: '会员项目专项审查 · REVIEW-2026-10-29.2', folder: F.review, source: 'api', files: 1, kb: 482.7, visits: 2, createdAt: '2026-10-29T21:22:00+08:00', look: 2 },
  { id: 's04', title: '会员项目专项审查 · REVIEW-2026-10-29.1', folder: F.review, source: 'api', files: 1, kb: 482.9, visits: 26, createdAt: '2026-10-29T16:25:00+08:00', shared: true, look: 2 },
  { id: 's05', title: '专项审查中文汇总', folder: F.review, source: 'api', files: 1, kb: 122.4, visits: 0, createdAt: '2026-10-28T22:24:00+08:00', look: 3 },
  { id: 's06', title: '专项审查中文汇总（修订）', folder: F.review, source: 'api', files: 1, kb: 152.7, visits: 1, createdAt: '2026-10-28T21:54:00+08:00', look: 3 },
  { id: 's07', title: '审查报告通用机制改进建议', folder: F.review, source: 'api', files: 1, kb: 20.8, visits: 1, createdAt: '2026-10-28T21:47:00+08:00', look: 4 },
  { id: 's08', title: '新人上手：从需求到发布', folder: F.tutorial, source: 'upload', files: 24, kb: 3412, visits: 134, createdAt: '2026-11-26T10:05:00+08:00', isPublic: true, shared: true, edits: 12, tags: ['教程'], look: 5 },
  { id: 's09', title: '接口鉴权入门', folder: F.tutorial, source: 'workflow', files: 3, kb: 88.2, visits: 41, createdAt: '2026-09-18T15:40:00+08:00', shared: true, tags: ['教程'], look: 4 },
  { id: 's10', title: '季度复盘：交付节奏与质量', folder: F.project, source: 'upload', files: 1, kb: 910.5, visits: 57, createdAt: '2026-11-30T18:02:00+08:00', shared: true, isNew: true, edits: 1, look: 1 },
  { id: 's11', title: '供应链对接方案', folder: F.project, source: 'saved-share', files: 6, kb: 1204, visits: null, createdAt: '2025-12-19T11:30:00+08:00', look: 3 },
  { id: 's12', title: '评分结果 2026-11-30', folder: F.none, source: 'upload', files: 1, kb: 96.4, visits: 2, createdAt: '2026-12-01T08:20:00+08:00', shared: true, look: 0 },
  { id: 's13', title: '粘贴的正文', folder: F.none, source: 'upload', files: 1, kb: 4403, visits: 2, createdAt: '2026-11-30T09:41:00+08:00', look: 6 },
  { id: 's14', title: '什么是软件工程？最便宜的捷径', folder: F.none, source: 'workflow', files: 9, kb: 113.9, visits: 2, createdAt: '2026-11-29T09:10:00+08:00', tags: ['知识生成'], look: 4 },
  { id: 's15', title: 'architectural-decision-records', folder: F.none, source: 'workflow', files: 9, kb: 97.1, visits: 2, createdAt: '2026-11-27T09:00:00+08:00', tags: ['知识生成'], look: 6 },
  { id: 's16', title: '使用架构决策记录简化软件开发项目的技术决策，以及把它接进评审流程之后团队要改掉的几个老习惯', folder: F.none, source: 'workflow', files: 11, kb: 136.1, visits: 1, createdAt: '2026-11-26T09:30:00+08:00', isNew: true, tags: ['知识生成'], look: 5 },
  { id: 's17', title: '活动落地页', folder: F.none, source: 'upload', files: 38, kb: 15820, visits: 1286, createdAt: '2026-08-08T14:00:00+08:00', isPublic: true, edits: 27, look: 5 },
  { id: 's18', title: '周会纪要 11-24', folder: F.none, source: 'upload', files: 1, kb: 12.6, visits: 9, createdAt: '2026-11-24T17:30:00+08:00', look: 6 },
  { id: 's19', title: '指标口径说明', folder: F.none, source: 'api', files: 1, kb: 44.8, visits: 15, createdAt: '2026-11-12T13:15:00+08:00', edits: 2, look: 3 },
  { id: 's20', title: '发布检查清单', folder: F.none, source: 'api', files: 1, kb: 18.3, visits: 6, createdAt: '2026-10-11T10:10:00+08:00', look: 4 },
  { id: 's21', title: '版本说明 3.2', folder: F.none, source: 'workflow', files: 2, kb: 58.7, visits: 73, createdAt: '2026-07-02T09:20:00+08:00', shared: true, look: 1 },
  { id: 's22', title: '访谈记录整理', folder: F.none, source: 'upload', files: 1, kb: 230.4, visits: 4, createdAt: '2025-11-06T16:45:00+08:00', look: 6 },
];

/* 缩略图用的小网页：七种版式，只为让缩略图有可辨认的形状 */
const looks: [string, string, string][] = [
  ['#10131c', '#e8ecf8', '#5b8cff'], ['#0b1430', '#dbe6ff', '#3fb6a8'], ['#111214', '#e7e2d8', '#d97757'], ['#ffffff', '#1d2430', '#7b8cff'],
  ['#fbfaf6', '#22303a', '#c8772e'], ['#f3efe6', '#20302a', '#3f7d5a'], ['#f6f0dc', '#3a3222', '#8a6d2f'],
];
export function demoHtml(site: DemoSite): string {
  const [bg, fg, accent] = looks[site.look];
  const line = (w: number) => `<i style="width:${w}%"></i>`;
  const bodies = [
    `<div class="hero"><h1>${site.title}</h1><p>结论先行</p></div><div class="g">${[62, 48, 80].map(h => `<b style="height:${h * 4}px"></b>`).join('')}</div>`,
    `<aside>${[70, 55, 80, 60, 45, 66].map(line).join('')}</aside><main><h1>${site.title}</h1>${[96, 88, 92, 70].map(line).join('')}<div class="t"></div></main>`,
    `<h1>${site.title}</h1><div class="g">${[1, 2, 3, 4].map(() => '<b style="height:180px"></b>').join('')}</div>${[90, 84, 60].map(line).join('')}`,
    `<h1>${site.title}</h1>${[95, 90, 97, 64].map(line).join('')}<div class="t"></div>`,
  ];
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;padding:56px 72px;background:${bg};color:${fg};font:28px/1.6 system-ui,sans-serif;min-height:800px}
h1{font-size:60px;line-height:1.2;margin:0 0 36px}p{font-size:32px;opacity:.7}i{display:block;height:20px;margin:0 0 20px;border-radius:6px;background:${fg};opacity:.28}
.g{display:flex;gap:28px;align-items:flex-end;margin:36px 0}.g b{flex:1;border-radius:14px;background:${accent};opacity:.85}.t{height:260px;margin-top:36px;border-radius:14px;border:4px solid ${accent};background:${accent}33}
aside{float:left;width:280px;padding-right:40px}main{margin-left:320px}.hero{padding:40px;border-left:16px solid ${accent}}</style></head><body>${bodies[site.look % bodies.length]}</body></html>`;
}
