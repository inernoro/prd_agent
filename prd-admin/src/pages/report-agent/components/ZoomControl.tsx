import { SegmentPills } from '@/components/design/SegmentPills';

export type ZoomLevel = 'normal' | 'large' | 'extra';

export const ZOOM_SCALE: Record<ZoomLevel, number> = {
  normal: 1.0,
  large: 1.15,
  extra: 1.3,
};

const OPTIONS: { value: ZoomLevel; label: string }[] = [
  { value: 'normal', label: '标准' },
  { value: 'large', label: '大' },
  { value: 'extra', label: '特大' },
];

export interface ZoomControlProps {
  value: ZoomLevel;
  onChange: (value: ZoomLevel) => void;
}

export function ZoomControl({ value, onChange }: ZoomControlProps) {
  return <SegmentPills ariaLabel="字号" options={OPTIONS} value={value} onChange={onChange} />;
}
