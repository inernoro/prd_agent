import { useId } from 'react';
import type { SiteChoiceGroup } from '@/services/real/webPages';

/** 用独立原生控件试选，预览中的勾选不会修改网页的默认值。 */
export function ChoicePreview({ group }: { group: SiteChoiceGroup }) {
  const name = useId();
  const single = group.type === 'checkbox';
  return <fieldset className="rewrite-choice">
    <legend>{group.title}</legend>
    <div className="rewrite-choice-mode">
      <del>{single ? '多选' : '单选'}</del><span aria-hidden="true">→</span>
      <ins>{single ? '单选' : '多选'}</ins>
      <span>{single ? '试选一项' : '试选多项'}</span>
    </div>
    {group.labels.map((label, i) => <label key={i}>
      <input name={name} type={single ? 'radio' : 'checkbox'}
        defaultChecked={single ? group.selected[0] === i : group.selected.includes(i)}
        disabled={group.disabled.includes(i)} />
      <span>{label}</span>
    </label>)}
    <small>试选不会保存。{single && group.selected.length > 1 && '发布后只保留第一个默认勾选。'}
      {group.renamesFields && '这组控件将共用新的表单字段名，请核对提交逻辑。'}</small>
  </fieldset>;
}
