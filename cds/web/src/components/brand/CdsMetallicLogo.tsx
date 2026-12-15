/** 旧组件入口与当前 CDS 黑洞标识共享渲染。 */
import type { SVGProps } from 'react';
import { CdsGem, CdsGemLoader } from './CdsGem';

export function CdsMetallicLogo({
  className,
  title = 'CDS',
  ...props
}: {
  className?: string;
  title?: string;
} & Omit<SVGProps<SVGSVGElement>, 'mode' | 'children'>): JSX.Element {
  return <CdsGem mode="brand" className={className} title={title} {...props} />;
}

export { CdsGemLoader as CdsLogoLoader };
