// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { QcRun, QcWork } from '../../quick-creation-agent/types';
import { creativeId, projectPages, projectWorkRows, projectMessage, developmentPrompt, readDraftPage, workBrief } from '../projectCreation';

describe('项目创作交接', () => {
  it('多文件应用能识别为封面，保留取稿内容且不在工作台执行模块', () => {
    const page = readDraftPage('<title>骑行</title><div id="root"><p>湖心补水</p></div><script type="module" src="/src/RideApp.tsx"></script>');
    expect(page.application).toBe(true);
    expect(page.text).toBe('湖心补水');
    expect(page.documentHtml).not.toContain('RideApp.tsx');
    expect(readDraftPage('<main>普通网页</main>').application).toBe(false);
  });

  it('同一页面的两版视频可按风格和更新时间区分，缺少风格目录时仍能按标题查找', () => {
    const first = { runId: '1', title: '风从河面来', kind: 'video', templateId: 'note', updatedAt: '2026-12-19T11:10:00Z', project: { commit: '0cbfd15a4a' } } as QcWork;
    const works = [first, { ...first, runId: '2', templateId: 'paint', updatedAt: '2026-12-19T11:25:00Z' }];
    const styles = new Map([['note', '视觉笔记'], ['paint', '水彩笔刷']]);
    const rows = projectWorkRows(works, styles, '0CBFD15A');
    expect(rows.map(r => r.details)).toEqual([['视频', '0cbfd15a', '视觉笔记'], ['视频', '0cbfd15a', '水彩笔刷']]);
    expect(rows[0].time).not.toBe(rows[1].time);
    expect(projectWorkRows(works, styles, ' 水彩 ').map(r => r.work.runId)).toEqual(['2']);
    expect(projectWorkRows(works, new Map(), '风从河面来')).toHaveLength(2);
  });

  it('只从当前版本取稿，审批后刷新使用该提交保存的页面', () => {
    const file = { path: 'ride.html', diff: '+ride', previewHtml: '草稿' };
    const draft = { branch: 'ride', base: 'base', revision: 'r1', files: [file, { path: 'ride.css', diff: 'css' }] };
    expect(projectPages(draft)).toEqual([file]);
    expect(projectPages({ ...draft, commit: 'old' })).toEqual([]);
    const saved = { path: 'ride.html', previewHtml: '本次提交' };
    expect(projectPages({ ...draft, files: [], commit: 'new', approvedPages: [saved] })).toEqual([{ ...saved, diff: '' }]);
    expect(projectPages({ ...draft, approvedPages: [saved] })).toEqual([file]);
  });

  const run = {
    kind: 'web', isOwner: true, title: '夜骑', ask: '保留原来的明暗关系',
    attachments: [{ kind: 'doc', status: 'ready', excerpt: '原稿' }, { kind: 'image', status: 'ready', excerpt: '图片' },
      { kind: 'doc', status: 'failed', excerpt: '未读取' }], previewHtml: '<script>private</script>',
  } as QcRun;
  it('不带入他人的内容和原始代码', () => {
    expect(workBrief({ ...run, isOwner: false })).toBe('');
    expect(workBrief({ ...run, isOwner: undefined })).toBe('');
    expect(workBrief(run)).toBe('原稿');
    expect(workBrief({ ...run, sections: [{ title: '路线', body: '桥', anchor: 'a' }] })).toBe('路线\n桥');
  });
  it('先使用成片字幕，其次分镜，再回到原稿', () => {
    const video: QcRun = { ...run, kind: 'video', scenes: [{ index: 1, status: 'ready', title: '开场' }] };
    expect(workBrief(video)).toBe('开场');
    expect(workBrief({ ...video, captions: [{ fromSec: 0, toSec: 2, text: '出发' }] })).toBe('出发');
    expect(workBrief({ ...video, scenes: [] })).toBe('原稿');
  });
  it('仅包含用户确认的文字与风格', () => {
    const message = developmentPrompt(run.title, '版画', '新的文字', '增加选项');
    expect(message).toMatch(/增加选项[\s\S]+版画[\s\S]+新的文字/);
    expect(message).not.toMatch(/原稿|private/);
  });
  it('忽略非会话编号与额外参数', () => {
    const id = 'a'.repeat(32);
    expect(creativeId(id)).toBe(id);
    expect(creativeId(id + '&run=123')).toBeUndefined();
    expect(creativeId(null)).toBeUndefined();
  });
  it('隔离页面保留样式和可操作控件，提取的文稿排除脚本和控件', () => {
    const page = readDraftPage('<html><head><title>骑行</title><style>main{color:red}</style></head><body><main><input type="checkbox"><h1>欢迎</h1><button>忽略</button><p>出发</p><script>send()</script></main></body></html>');
    expect(page.title).toBe('骑行');
    expect(page.text).toBe('欢迎\n出发');
    expect(page.documentHtml).toContain('type="checkbox"');
    expect(page.documentHtml).toContain('main{color:red}');
    expect(page.documentHtml).toContain("default-src 'none'");
    expect(page.documentHtml).not.toContain('send()');
  });
  it('保留草稿中海报的可见文案，按正文顺序只取一次，不混入隐藏图层与图形定义', () => {
    const page = readDraftPage('<p>出发</p><details><summary>纪念卡</summary><svg>'
      + '<defs><text>样本</text></defs><g style="display:none"><text>隐藏</text></g>'
      + '<text>北岸<tspan>完骑</tspan></text><text>把这段晨光，留给下一次出发。</text>'
      + '<svg><text>终点</text></svg><desc>说明</desc></svg></details><p>下次见</p>');
    expect(page.text).toBe('出发\n纪念卡\n北岸完骑\n把这段晨光，留给下一次出发。\n终点\n下次见');
    expect(page.documentHtml).toContain('<text>北岸<tspan>完骑</tspan></text>');
  });
  it('在草稿内部跳转到路线和 SVG 章节，保留图形引用并移除外部跳转', () => {
    const page = readDraftPage('<a href="#try" target="_top">试选路线</a><section id="try">路线</section>'
      + '<svg><a href="#two"><text>第二站</text></a><use href="#bike"></use></svg>'
      + '<a href="https://example.org/#try">外部链接</a><a href="#top">返回起点</a>');
    expect(page.documentHtml).toContain('href="about:srcdoc#try"');
    expect(page.documentHtml).toContain('href="about:srcdoc#two"');
    expect(page.documentHtml).toContain('href="about:srcdoc#top"');
    expect(page.documentHtml).toContain('<use href="#bike"');
    expect(page.documentHtml).not.toMatch(/target=|example\.org|<script/);
    expect(page.text).toContain('试选路线');
    expect(page.text).not.toContain('about:srcdoc');
  });
  it('不接受草稿声明的跳转、外链和内嵌应用', () => {
    const page = readDraftPage('<meta http-equiv="refresh" content="0;url=/x"><base href="/test"><a href="https://example.org" onclick="x()">链接</a><iframe></iframe><form action="/submit"><input type="file"></form>');
    expect(page.documentHtml).not.toMatch(/refresh|href=|onclick|example\.org|iframe|action=|type="file"/);
  });
});

it('只附加作者确认的参考，不替用户决定另建文件或替换页面', () => {
  const request = '保留现有页面，只改标题';
  expect(projectMessage(request)).toBe(request);
  const body = projectMessage(request, { name: '沿江', text: '首站', style: '' });
  expect(body.startsWith(request)).toBe(true);
  expect(body).toContain('首站');
  expect(body).not.toMatch(/新建|独立 HTML|设计/);
});
