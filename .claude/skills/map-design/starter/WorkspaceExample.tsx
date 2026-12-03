import { useState } from 'react';
import { Download, FileText, Folder, Share2 } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { PageHeader } from '@/components/design/PageHeader';
import { KIND_LABELS, SAMPLES } from './demo-data';

/** 左右两栏：同一个面，靠留白分开；手机上整页上下滚动，宽屏各自滚动 */
export function WorkspaceExample() {
  const [active, setActive] = useState(SAMPLES[0].id);
  const current = SAMPLES.find((row) => row.id === active)!;

  return (
    <div data-page="workspace" className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="资料详情"
        onBack={() => undefined}
        actions={<><Button size="sm"><Download size={14} />下载</Button><Button size="sm" variant="primary"><Share2 size={14} />分享</Button></>}
      />
      <div className="grid min-h-0 flex-1 auto-rows-max content-start gap-6 overflow-y-auto lg:auto-rows-auto lg:grid-cols-[220px_minmax(0,1fr)] lg:content-stretch lg:overflow-hidden">
        <nav aria-label="资料目录" className="side-nav min-h-0 lg:overflow-y-auto">
          <div className="side-nav-heading"><span>最近</span></div>
          {SAMPLES.map((row) => (
            <button key={row.id} type="button" className="side-nav-item" data-active={row.id === active || undefined} onClick={() => setActive(row.id)}>
              {row.kind === 'plan' ? <Folder size={15} /> : <FileText size={15} />}
              <span className="truncate">{row.title}</span>
              <span className="side-nav-count">{row.count}</span>
            </button>
          ))}
        </nav>
        <article className="min-h-0 lg:overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
          <div className="max-w-[760px] pb-10">
            <h2 className="text-[22px] font-semibold leading-8 text-token-primary">{current.title}</h2>
            <p className="mt-1 text-[12px] text-token-muted">{KIND_LABELS[current.kind]} · {current.owner} · {current.updated}</p>
            <div className="mt-6 rounded-[12px] bg-token-nested px-5 py-4">
              <p className="text-[12px] text-token-muted">结论</p>
              <p className="mt-1 text-[15px] font-medium leading-7 text-token-primary">24 家门店里 21 家达标，3 家需要在本周补齐陈列。</p>
            </div>
            <h3 className="mt-8 text-[15px] font-semibold text-token-primary">依据</h3>
            <p className="mt-2 text-[14px] leading-7 text-token-secondary">巡检覆盖陈列、库存和接待三项。未达标的门店都集中在陈列一项，库存与接待和上季度持平。</p>
            <h3 className="mt-8 text-[15px] font-semibold text-token-primary">下一步</h3>
            <p className="mt-2 text-[14px] leading-7 text-token-secondary">由区域负责人在周五前确认整改照片，未提交的门店进入下一轮巡检。</p>
          </div>
        </article>
      </div>
    </div>
  );
}
