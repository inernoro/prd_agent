// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDesignArtifactRun, previewHostedSiteRevision, type DesignArtifactRunSummary, type HostedSiteRevision } from '@/services/real/webPages';
import { fail, ok } from '@/types/api';
import type { QcRun } from '../../quick-creation-agent/types';
import { getDesignReference } from '../designReference';

vi.mock('@/services/real/webPages', () => ({ getDesignArtifactRun: vi.fn(), previewHostedSiteRevision: vi.fn() }));

const run = { id: 'mine', isOwner: true, kind: 'web', status: 'done', previewSiteId: 'site', previewHtml: '可变的预览' } as QcRun;
const task = { runId: 'mine', status: 'Done', artifactType: 'web-page', artifactSiteId: 'site',
  artifactRevisionId: 'baseline_site_123' } as DesignArtifactRunSummary;
const revision = { id: 'baseline_site_123', siteId: 'site', status: 'published', sourceRunId: 'mine',
  isCurrent: false } as HostedSiteRevision;
const getTask = vi.mocked(getDesignArtifactRun);
const getPage = vi.mocked(previewHostedSiteRevision);

beforeEach(() => {
  vi.resetAllMocks();
  getTask.mockResolvedValue(ok(task));
  getPage.mockResolvedValue(ok({ revision, html: '<p>固定版</p>' }));
});

describe('项目引用固定版网页设计', () => {
  it('读取作品生成时的页面，预览、可编辑正文和设计线索来自同一版', async () => {
    getPage.mockResolvedValue(ok({ revision, html: '<style>:root{--ink:#123456;--bg:#eeeeee}html[lang=zh-CN]{--bg:#f8f2df;--fg:#123e98;--accent:#ff542e}main{display:grid;grid-template-columns:1fr 2fr;font-family:"宋体", serif}</style>'
      + '<main><h1>夜骑</h1><p style="color:rgb(10, 20, 30)">沿江出发</p>'
      + '<svg viewBox="0 0 500 300"><defs><linearGradient id="sky"><stop stop-color="#fff"/></linearGradient></defs>'
      + '<circle r="24" fill="url(#sky)"/></svg><img src="data:image/png;base64,YWJj"></main>' }));
    const result = await getDesignReference(run);
    expect(getTask).toHaveBeenCalledWith(run.id);
    expect(getPage).toHaveBeenCalledWith('site', 'baseline_site_123');
    expect(result?.documentHtml).toContain("default-src 'none'");
    expect(result?.documentHtml).toContain('data:image/png;base64,YWJj');
    expect(result?.documentHtml).not.toContain('可变的预览');
    expect(result?.text).toBe('夜骑\n沿江出发');
    for (const marker of ['#123456', 'rgb(10, 20, 30)', '宋体', 'display: grid', '1fr 2fr', '<circle', 'url(#sky)', 'linearGradient'])
      expect(result?.style).toContain(marker);
    expect(result?.style).not.toMatch(/data:image|base64/);
    expect(result?.style).toContain('配色 #f8f2df、#123e98、#ff542e');
  });

  it('图表标签保留为可编辑文字，忽略隐形元素和交互动效', async () => {
    getPage.mockResolvedValue(ok({ revision, html: '<svg><text>总计 70 人</text><g hidden><text>密钥</text></g>'
      + '<rect width="80" height="30"><animateTransform attributeName="transform"/></rect></svg>' }));
    const result = await getDesignReference(run);
    expect(result?.text).toBe('总计 70 人');
    expect(result?.documentHtml).not.toContain('animateTransform');
    expect(result?.style).toContain('<rect');
    expect(result?.style).not.toMatch(/密钥|总计/);
  });

  it('仅请求本人的已完成网页', async () => {
    for (const change of [{ isOwner: undefined }, { isOwner: false }, { kind: 'video' }, { status: 'running' }, { previewSiteId: '' }])
      expect(await getDesignReference({ ...run, ...change } as QcRun)).toBeNull();
    expect(getTask).not.toHaveBeenCalled();
    expect(getPage).not.toHaveBeenCalled();
  });

  it('任务标识、归属、版本与成品类型须一致，不能根据站点猜测版本', async () => {
    for (const change of [{ runId: 'other' }, { status: 'Error' }, { artifactType: 'html-ppt' },
      { artifactSiteId: 'other' }, { artifactRevisionId: null }, { artifactRevisionId: '../preview' }]) {
      getTask.mockResolvedValueOnce(ok({ ...task, ...change } as DesignArtifactRunSummary));
      expect(await getDesignReference(run)).toBeNull();
    }
    expect(getPage).not.toHaveBeenCalled();
    for (const change of [{ id: 'latest' }, { status: 'draft' }, { sourceRunId: 'other' }, { sourceRunId: null }, { siteId: 'other' }]) {
      getPage.mockResolvedValueOnce(ok({ revision: { ...revision, ...change } as HostedSiteRevision, html: '<p>新版本</p>' }));
      expect(await getDesignReference(run)).toBeNull();
    }
  });

  it('读取失败或无固定内容时保留调用方的文字退路', async () => {
    getTask.mockResolvedValueOnce(fail('NOT_FOUND', '无权限'));
    expect(await getDesignReference(run)).toBeNull();
    getPage.mockRejectedValueOnce(new Error('网络错误'));
    expect(await getDesignReference(run)).toBeNull();
    getPage.mockResolvedValueOnce(ok({ revision, html: ' ' }));
    expect(await getDesignReference(run)).toBeNull();
  });

  it('不会把脚本、跳转、任意属性、隐藏内容或资源请求当作设计线索', async () => {
    getPage.mockResolvedValue(ok({ revision, html: '<meta http-equiv="refresh" content="0;url=/go">'
      + '<style>.a{color:#eee;background:url(https://example.org/secret)}</style>'
      + '<script>alert(1)</script><p hidden>不公开</p><a href="https://example.org" onclick="alert(2)">正文</a>'
      + '<img src="https://example.org"><svg onload="alert(3)"><path d="M0 0L3 3" fill="url(https://example.org)" data-note="秘密"/>'
      + '<foreignObject><span>不公开</span></foreignObject><set attributeName="href" to="javascript:evil"/>'
      + '<use href="https://example.org/a"/><script>alert(4)</script></svg>' }));
    const result = await getDesignReference(run);
    expect(result?.documentHtml).not.toMatch(/<script|<foreignObject|<set|onclick|onload|refresh|href=|src=/i);
    expect(result?.text).toBe('正文');
    expect(result?.style).toContain('M0 0L3 3');
    expect(result?.style).not.toMatch(/example\.org|url\(|秘密|不公开|alert|onload|<use|<script|javascript|href|foreignObject/i);
  });

  it('超大矢量图只在预览中保留，引用的图形完整并优先展示主图', async () => {
    const icons = [1, 2, 3, 4].map(i => '<svg width="16" height="16"><circle r="' + i + '"/></svg>').join('');
    getPage.mockResolvedValue(ok({ revision, html: icons + '<svg viewBox="0 0 900 900"><path d="M' + '1 1 '.repeat(3000)
      + '"/></svg><svg viewBox="0 0 800 400"><rect width="800" height="400"/></svg>' }));
    const result = await getDesignReference(run);
    expect(result?.documentHtml).toContain('0 0 900 900');
    expect(result?.style).toContain('0 0 800 400');
    expect(result?.style).not.toContain('0 0 900 900');
    expect(result?.style.length).toBeLessThanOrEqual(7000);
    expect(result?.style.match(/<svg /g)?.length).toBe(result?.style.match(/<\/svg>/g)?.length);
  });
});
