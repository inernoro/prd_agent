/** 产品的报表：规模、进度和几组占比。数据一次从 /products/{id}/analytics 取回，前端不再自己统计。 */
import { useCallback, useEffect, useState } from 'react';
import { Breakdown, FigureRow } from '@/components/charts/Breakdown';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { getProductAnalytics, type ProductAnalytics } from '@/services/real/productAgent';
import { ITEM_GRADE_LABEL, VERSION_LIFECYCLE_LABEL, defectStatusLabel } from './types';

export function ReportsTab({ productId }: { productId: string }) {
  const [data, setData] = useState<ProductAnalytics | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    setLoading(true);
    const res = await getProductAnalytics(productId);
    if (res.success) setData(res.data);
    setLoading(false);
  }, [productId]);
  useEffect(() => {
    void reload();
  }, [reload]);

  if (loading) return <MapSectionLoader text="正在生成报表…" />;
  if (!data) return <div className="text-sm text-token-muted py-10 text-center">加载失败</div>;

  const o = data.overall;
  const pct = o.total > 0 ? Math.round((o.done / o.total) * 100) : 0;

  const share = (value: number) => (o.total > 0 ? value / o.total : 0);
  const rows = (group: Record<string, number>, label: (key: string) => string) =>
    Object.entries(group).filter(([, value]) => value > 0).map(([key, value]) => ({ label: label(key), value }));

  return (
    <div className="flex flex-col gap-8">
      <FigureRow items={[
        { label: '版本', value: data.counts.versions },
        { label: '需求', value: data.counts.requirements },
        { label: '功能', value: data.counts.features },
        { label: '缺陷', value: data.counts.defects },
        { label: '需求完成率', value: `${pct}%` },
      ]} />
      <div className="grid grid-cols-1 gap-x-12 gap-y-8 lg:grid-cols-2 xl:grid-cols-3">
        <Breakdown title="需求进度" empty="还没有需求" rows={o.total === 0 ? [] : [
          { label: '已完成', value: o.done, ratio: share(o.done) },
          { label: '进行中', value: o.doing, ratio: share(o.doing) },
          { label: '待办', value: o.todo, ratio: share(o.todo) },
        ]} />
        <Breakdown title="版本进度" empty="新建版本后，这里显示每个版本完成了多少需求" rows={data.releaseProgress.map(r => ({
          label: r.versionName, value: r.done, text: `${r.done} / ${r.total}`, ratio: r.total > 0 ? r.done / r.total : 0,
        }))} />
        <Breakdown title="最近 8 周完成" empty="最近 8 周没有完成记录" rows={data.velocity.map(w => ({
          label: w.week, value: w.requirements + w.features, text: `需求 ${w.requirements}，功能 ${w.features}`,
        }))} />
        <Breakdown title="需求分级" empty="还没有需求" rows={rows(data.requirementsByGrade, key => ITEM_GRADE_LABEL[key as keyof typeof ITEM_GRADE_LABEL] ?? key)} />
        <Breakdown title="缺陷状态" empty="还没有关联的缺陷" rows={rows(data.defectsByStatus, defectStatusLabel)} />
        <Breakdown title="版本阶段" empty="还没有版本" rows={rows(data.versionsByLifecycle, key => VERSION_LIFECYCLE_LABEL[key as keyof typeof VERSION_LIFECYCLE_LABEL] ?? key)} />
      </div>
    </div>
  );
}
