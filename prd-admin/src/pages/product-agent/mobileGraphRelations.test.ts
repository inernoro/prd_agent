import { describe, expect, it } from 'vitest';
import type { GraphNode } from '@/services/real/productAgent';
import { activeGraphVersion, mobileGraphRelations, traceTargetY } from './mobileGraphRelations';

const product: GraphNode = { type: 'product', id: 'product:p', label: '同名产品' };
const other = { ...product, id: 'product:q' };
const requirement: GraphNode = { type: 'requirement', id: 'requirement:r', label: '需求', productId: 'p' };

describe('手机图谱的产品归属', () => {
  it('上方长标题换行后给关系文字留空，原有间距够用时不移动', () => {
    expect(traceTargetY(0, 48, 156)).toBe(156);
    expect(traceTargetY(0, 180, 156)).toBe(244);
    expect(traceTargetY(-50, 224, 188)).toBe(238);
    expect(traceTargetY(0, 180, 300)).toBe(300);
  });

  it('按总览中的实际归属连到正确产品，不按同名或顺序猜测', () => {
    const edges = Object.freeze([]);
    expect(mobileGraphRelations([other, requirement, product], edges)).toEqual([
      expect.objectContaining({ source: product.id, target: requirement.id, type: 'ownership' }),
    ]);
    expect(edges).toHaveLength(0);
  });

  it('单产品图谱仅在范围和可见产品匹配时补充归属', () => {
    const feature: GraphNode = { type: 'feature', id: 'feature:f', label: '功能' };
    expect(mobileGraphRelations([product, feature], [], 'p')).toHaveLength(1);
    expect(mobileGraphRelations([product, feature], [])).toEqual([]);
    expect(mobileGraphRelations([product, requirement], [], 'q')).toEqual([]);
    expect(mobileGraphRelations([other, requirement], [])).toEqual([]);
  });

  it('不虚构客户归属，不把缺少端点的边算成关联', () => {
    const customer: GraphNode = { type: 'customer', id: 'customer:c', label: '客户', productId: 'p' };
    expect(mobileGraphRelations([product, customer], [
      { source: requirement.id, target: customer.id, type: 'from-customer', id: 'hidden' },
    ])).toEqual([]);
  });

  it('保留已有的版本和需求路径，不重复加线', () => {
    const version: GraphNode = { type: 'version', id: 'version:v', label: '版本' };
    const edges = [
      { source: product.id, target: version.id, type: 'contains', id: 'a' },
      { source: version.id, target: requirement.id, type: 'includes', id: 'b' },
    ];
    expect(mobileGraphRelations([product, requirement, version], edges)).toEqual(edges);
  });

  it('单独选择版本时，不能经过产品把其他未收录的需求算进两跳范围', () => {
    const version: GraphNode = { type: 'version', id: 'version:v', label: '版本' };
    const nodes = [product, requirement, version];
    const edges = [{ source: product.id, target: version.id, type: 'contains', id: 'a' }];
    expect(mobileGraphRelations(nodes, edges)).toHaveLength(2);
    expect(mobileGraphRelations(nodes, edges, undefined, version.id)).toEqual(edges);
    expect(mobileGraphRelations(nodes, edges, 'p', version.id)).toEqual(edges);
  });

  it('带着版本筛选搜索时保留产品归属，清空关键词后恢复版本范围', () => {
    const version: GraphNode = { type: 'version', id: 'version:v', label: '版本' };
    const visible = (keyword: string) => mobileGraphRelations(
      [product, requirement, version], [], undefined, activeGraphVersion(version.id, keyword),
    );
    expect(visible(' 需求 ')).toEqual([expect.objectContaining({ source: product.id, target: requirement.id })]);
    expect(visible('  ')).toEqual([]);
    expect(visible('')).toEqual([]);
  });
});
