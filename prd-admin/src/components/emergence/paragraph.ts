import type { EmergenceRef } from '@/services/contracts/emergence';

/** 引用在哪，说给人听。标题没有段号：以前标题也能引用，那时存下来的照实说是标题 */
export const whereOf = (r: Pick<EmergenceRef, 'quote' | 'materialTitle' | 'paragraph'>) => r.quote ? `${r.materialTitle} · ${placeOf(r)}` : '你没有权限查看这份材料';
export const placeOf = (r: Pick<EmergenceRef, 'paragraph'>) => r.paragraph > 0 ? `第 ${r.paragraph} 段` : '标题';
/** 同一段的认法，和服务端一致：按原文的指纹，不按段号 */
export const refKey = (r: Pick<EmergenceRef, 'materialId' | 'paragraph' | 'hash'>) => `${r.materialId}:${r.hash || r.paragraph}`;

/** 引用的那一段现在在第几段。原文改过、找不到了就是 0 */
export function locateParagraph(ref: Pick<EmergenceRef, 'paragraph' | 'hash'>, hashes: string[]) {
  if (hashes[ref.paragraph - 1] === ref.hash) return ref.paragraph;
  return hashes.indexOf(ref.hash) + 1;
}
