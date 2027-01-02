import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { apiRequest } from '@/lib/api';
import { CARRY_DAYS, CURVE_DAYS, HEALTH_GOAL, MIN_SAMPLES, NOW_SAMPLES, REFRESH_MINUTES, dayStart, speedKinds, type SpeedStandards } from '../../../../src/shared/speed';

/** 全局标准与统计口径：所有托管系统共用一把尺。 */
export function StandardsDialog({ open, onOpenChange, value, canEdit, onSaved }: {
  open: boolean; onOpenChange: (v: boolean) => void; value: SpeedStandards; canEdit: boolean; onSaved: () => void;
}) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setDraft({}); setError(''); } }, [open]);
  const changed = speedKinds.filter(k => draft[k.kind] !== undefined && Number(draft[k.kind]) * 1000 !== value[k.kind]);

  async function save() {
    setBusy(true); setError('');
    try {
      const body = Object.fromEntries(changed.map(k => [k.kind, Math.round(Number(draft[k.kind]) * 1000)]));
      await apiRequest('/api/speed/standards', { method: 'PUT', body, retryTransient: false });
      onSaved(); onOpenChange(false);
    } catch (e) { setError(e instanceof Error ? e.message : '没有保存，请重试'); } finally { setBusy(false); }
  }

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="sp-dialog" frame style={{ width: '40rem', maxWidth: '40rem' }}>
      <div className="sp-d-head">
        <DialogTitle asChild><h2>什么算慢与统计周期</h2></DialogTitle>
        <DialogDescription>所有接入 CDS 的系统默认自动采集并共用这把尺：每 4 次访问有 1 次超过下表耗时（P75）就算慢，达标率达到 {HEALTH_GOAL}% 即为健康</DialogDescription>
      </div>
      <div className="sp-d-body">
        <section>
          <h3>六类全局标准</h3>
          <ul className="sp-stds">{speedKinds.map(k => <li key={k.kind}>
            <span><b>{k.name}</b><small>{k.about}</small></span>
            {canEdit ? <label><input type="number" inputMode="decimal" min={0.05} max={600} step={0.1} aria-label={`${k.name}，秒`}
              value={draft[k.kind] ?? String(value[k.kind] / 1000)} onChange={e => setDraft(d => ({ ...d, [k.kind]: e.target.value }))} />秒</label>
              : <strong>{value[k.kind] / 1000} 秒</strong>}</li>)}</ul>
        </section>

        <section>
          <h3>统计周期与效果展示</h3>
          <ul className="sp-stds">{[
            ['当前快慢', '取近 2 天最近真实访问的 P75，改完很快就能反映出来', `最近 ${NOW_SAMPLES} 次`],
            ['改完何时生效', '分支部署新版本后攒满访问即替换旧读数，合并主分支后转入「已改好」', `满 ${MIN_SAMPLES} 次 · 约 ${REFRESH_MINUTES} 分钟`],
            ['全局提升曲线', `一天一个点，每天 ${new Date(dayStart(Date.now())).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}（当地时间）切入新的一天`, `保留 ${CURVE_DAYS} 天`],
            ['静默自动退出', '连续多天无人访问的接口自动退出活跃统计，不拉低整体达标率', `${CARRY_DAYS} 天无访问`],
          ].map(([name, about, n]) => <li key={name}><span><b>{name}</b><small>{about}</small></span><strong>{n}</strong></li>)}</ul>
        </section>

        <section className="sp-std-notes">
          <h3>零配置采集与防爆库设计</h3>
          <p>接入 CDS 后自动记录所有业务接口转发耗时与浏览器页面打开耗时（自动排除静态资源、存活探活、长连接与 4xx 报错）。同一项目声明了独立入口（<code>cds.web-entry-name</code> + <code>cds.subdomain</code>）的多个网站自动分开统计，未声明时默认合并为一个系统。</p>
          <p>所有请求在内存中按 30 秒聚合为对数直方图写入，每个接口每天仅占 1 行（&lt; 4 KB）、40 天 TTL 自动清理且接口数量硬封顶，不会给业务带来额外延迟或撑爆数据库。</p>
        </section>
      </div>
      {canEdit && <div className="sp-d-foot"><span role={error ? 'alert' : undefined}>{error || (changed.length ? '保存后历史 30 天曲线也会立即按新标准重算' : '仅系统管理员可调整全局标准；单接口归类可在接口详情中修改')}</span>
        <Button disabled={!changed.length || busy} onClick={() => void save()}>保存标准</Button></div>}
    </DialogContent>
  </Dialog>;
}
