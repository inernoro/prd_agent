import { Activity, ChartNoAxesCombined, Clock, FileText, Layers, SearchCode, Target, Upload } from 'lucide-react';

export const projectDestinations = [
  { area: 'release-center', label: '发布中心', icon: Upload, tone: 'green' },
  { area: 'task-schedule', label: '任务中心', icon: Clock, tone: 'purple' },
  { area: 'reports', label: '验收中心', icon: FileText, tone: 'blue' },
  { area: 'status', label: '监控中心', icon: Activity, tone: 'green' },
  { area: 'improvements', label: '持续优化', icon: ChartNoAxesCombined, tone: 'orange' },
  { area: 'code-reviews', label: '代码审查报告', icon: SearchCode, tone: 'purple' },
  { area: 'engineering-planning', label: '工程规划', icon: Target, tone: 'orange' },
  { area: 'design', label: '设计', icon: Layers, tone: 'blue' },
] as const;

export function projectDestination(area: typeof projectDestinations[number]['area'], id?: string | null): string {
  if (!id) return `/${area}`;
  return area === 'status' ? `/status/${encodeURIComponent(id)}` : `/${area}?project=${encodeURIComponent(id)}`;
}
