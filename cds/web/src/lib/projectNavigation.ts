import { Activity, ChartNoAxesCombined, Clock, FileText, Layers, SearchCode, Target, Upload } from 'lucide-react';

export const projectDestinations = [
  { area: 'release-center', label: '发布中心', icon: Upload },
  { area: 'task-schedule', label: '任务中心', icon: Clock },
  { area: 'reports', label: '验收中心', icon: FileText },
  { area: 'status', label: '监控中心', icon: Activity },
  { area: 'improvements', label: '持续优化', icon: ChartNoAxesCombined },
  { area: 'code-reviews', label: '代码审查报告', icon: SearchCode },
  { area: 'engineering-planning', label: '工程规划', icon: Target },
  { area: 'design', label: '设计', icon: Layers },
] as const;

export function projectDestination(area: typeof projectDestinations[number]['area'], id?: string | null): string {
  if (!id) return `/${area}`;
  return area === 'status' ? `/status/${encodeURIComponent(id)}` : `/${area}?project=${encodeURIComponent(id)}`;
}
