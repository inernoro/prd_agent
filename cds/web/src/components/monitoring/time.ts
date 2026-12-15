export function formatRelativeTime(value?: string | null): string {
  if (!value) return '暂无';
  const ts = new Date(value).getTime();
  if (!Number.isFinite(ts)) return '暂无';
  const diff = Date.now() - ts;
  if (diff < 0) return '刚刚';
  const minutes = Math.max(1, Math.round(diff / 60_000));
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  return `${days} 天前`;
}


export function clock(ms: number, date = true) {
  const t = new Date(ms);
  const two = (n: number) => String(n).padStart(2,'0');
  return (date ? two(t.getMonth()+1)+'/'+two(t.getDate())+' ' : '')+two(t.getHours())+':'+two(t.getMinutes());
}
export function duration(ms: number | null | undefined) {
  if (ms == null) return '—';
  if (ms < 1000) return Math.round(ms)+' ms';
  if (ms < 60000) return (ms/1000).toFixed(2)+' 秒';
  return (ms/60000).toFixed(1)+' 分钟';
}
