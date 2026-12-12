import type { ReactNode, SVGProps } from 'react';
import { cdsHoleImage } from '../../../../src/shared/cds-hole';
import { cn } from '@/lib/utils';

// Keep the component API used by the shell, skeletons and loaders. The image
// is the fully expanded V13 shader, with no per-icon WebGL context.
type GemMineral = 'iris' | 'amber';
export interface CdsGemProps extends Omit<SVGProps<SVGSVGElement>, 'children' | 'mode'> {
  mode?: 'brand' | 'loader' | 'static';
  mineral?: GemMineral;
  entrance?: boolean;
  detail?: 'full' | 'simple';
  title?: string;
}

export function CdsGem({
  mode = 'static', mineral, entrance, detail, className, title = 'CDS', ...props
}: CdsGemProps): JSX.Element {
  return (
    <svg
      className={cn('cds-black-hole', className)}
      viewBox="0 0 192 192"
      role="img"
      aria-label={title}
      data-mode={mode}
      data-tone={mineral}
      data-entrance={entrance || undefined}
      data-detail={detail}
      {...props}
    >
      <image width="192" height="192" href={cdsHoleImage} />
    </svg>
  );
}

const gemLoaderSizes = {
  xs: 'h-3.5 w-3.5',
  sm: 'h-4 w-4',
  md: 'h-5 w-5',
  lg: 'h-8 w-8',
  xl: 'h-12 w-12',
} as const;

export type CdsGemLoaderSize = keyof typeof gemLoaderSizes;

export function CdsGemLoader({
  className,
  gemClassName,
  label,
  size = 'sm',
  mineral = 'iris',
  inline = true,
}: {
  className?: string;
  gemClassName?: string;
  label?: ReactNode;
  size?: CdsGemLoaderSize;
  mineral?: GemMineral;
  inline?: boolean;
}): JSX.Element {
  return (
    <span
      className={cn(
        'cds-logo-loader',
        inline ? 'inline-flex' : 'flex',
        label ? 'items-center gap-2' : 'items-center justify-center',
        className,
      )}
      role={label ? 'status' : 'img'}
      aria-live={label ? 'polite' : undefined}
      aria-label={label ? undefined : 'CDS 正在加载'}
    >
      <span className="cds-logo-loader-mark" aria-hidden="true">
        <CdsGem
          mode="loader"
          mineral={mineral}
          detail={size === 'lg' || size === 'xl' ? 'full' : 'simple'}
          className={cn(gemLoaderSizes[size], gemClassName)}
        />
      </span>
      {label ? <span>{label}</span> : null}
    </span>
  );
}
