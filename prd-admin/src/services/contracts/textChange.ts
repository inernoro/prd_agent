/** 作者版本记录中的原位差异，offset 指向正文，index 为从 0 开始的行或网页文字段。 */
export type TextChangeDetail = {
  kind?: 'choice' | null;
  offset: number;
  index: number;
  before: string;
  after: string;
  undo: boolean;
};
