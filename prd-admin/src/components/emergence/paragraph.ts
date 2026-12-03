import type { EmergenceRef } from '@/services/contracts/emergence';

/** 引用的那一段现在在第几段。原文改过、找不到了就是 0 */
export function locateParagraph(ref: Pick<EmergenceRef, 'paragraph' | 'hash'>, hashes: string[]) {
  if (hashes[ref.paragraph - 1] === ref.hash) return ref.paragraph;
  return hashes.indexOf(ref.hash) + 1;
}
